import type { Pool } from '../lib/db'
import { UNCERTAIN_TEXT } from '../providers/http'
import { ProviderError } from '../lib/errors'
import { getProvider } from '../providers'
import type { PublishOutcome } from '../providers/types'
import { channelCtx, freshCredentials } from './channels'
import { emit } from './events'
import { isMeasured, scheduleMetrics } from './metrics'
import { postView } from './views'

// Worker de publicação. Faz o papel do workflow de post do Postiz (Temporal), só com o Postgres:
// 1. pega posts vencidos com FOR UPDATE SKIP LOCKED e marca 'publishing' antes de chamar a rede;
// 2. publish() devolve published (fim) ou processing (vídeo/container sendo processado);
// 3. posts em processing são checados a cada CHECK_EVERY_S até MAX_CHECKS;
// 4. erro reauth: renova o token e tenta mais uma vez; se não der, o canal vira needs_reauth e o post falha.
// Nunca republica sozinho um post cujo resultado é incerto: 'publishing' parado há mais de STUCK_MIN vira falha
// (o processo caiu no meio do envio e a rede pode ter publicado). O tenant decide se reenvia.

export const CHECK_EVERY_S = 15
export const MAX_CHECKS = 240 // ~1 hora
export const STUCK_MIN = 120

type Log = { warn: (...a: any[]) => void; info?: (...a: any[]) => void }

/** `measured`: a rede lê métricas deste post; publicado, ele ganha os retratos de 1, 7 e 30 dias. */
/**
 * `confirmed`: o envio foi confirmado pela rede (não é palpite de consulta). Se o id já está em outro post do canal, foi uma
 * consulta de post incerto que pegou o post errado: o envio confirmado manda, e o outro volta a ser falha incerta.
 */
async function finish(pool: Pool, post: any, outcome: PublishOutcome, measured = false, confirmed = false) {
  const c = await pool.connect()
  try {
    await c.query('BEGIN')
    if (outcome.status === 'published') {
      const save = async () => (await c.query(
        `UPDATE posts SET status = 'published', remote_id = $2, remote_url = $3, published_at = now(), pending_data = NULL,
                next_check_at = NULL, error = NULL, updated_at = now() WHERE id = $1 RETURNING *`,
        [post.id, outcome.remoteId, outcome.remoteUrl],
      )).rows[0]
      let row: any
      if (!confirmed) row = await save()
      else {
        await c.query('SAVEPOINT pub')
        try { row = await save() } catch (e) {
          if ((e as any)?.code !== '23505') throw e
          await c.query('ROLLBACK TO SAVEPOINT pub')
          const outro = (await c.query(
            `UPDATE posts SET status = 'failed', remote_id = NULL, remote_url = NULL, published_at = NULL, error = $4, updated_at = now()
              WHERE channel_id = $1 AND remote_id = $2 AND id <> $3 RETURNING *`,
            [post.channel_id, outcome.remoteId, post.id, UNCERTAIN_TEXT],
          )).rows[0]
          if (outro) {
            await c.query('DELETE FROM post_metrics WHERE post_id = $1', [outro.id])
            await emit(c, outro.tenant_id, 'post.failed', { post: postView(outro), reason: 'uncertain', detail: 'a consulta tinha dado o id de outro post do canal' })
          }
          row = await save()
        }
      }
      await emit(c, post.tenant_id, 'post.published', { post: postView(row) })
      if (measured && row.remote_id) await scheduleMetrics(c, row)
    } else {
      await c.query(
        `UPDATE posts SET status = 'processing', pending_data = $2, checks = checks + 1,
                next_check_at = now() + make_interval(secs => $3), updated_at = now() WHERE id = $1`,
        [post.id, JSON.stringify(outcome.pendingData ?? null), CHECK_EVERY_S],
      )
    }
    await c.query('COMMIT')
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {})
    throw e
  } finally {
    c.release()
  }
}

/** Grava o post que a consulta achou. Se outro post do canal já ficou com esse id (índice único), é como se não tivesse achado. */
async function finishFound(pool: Pool, post: any, found: PublishOutcome, measured: boolean): Promise<boolean> {
  try { await finish(pool, post, found, measured); return true } catch (e) {
    if ((e as any)?.code === '23505') return false
    throw e
  }
}

async function fail(pool: Pool, post: any, err: unknown) {
  const message = err instanceof ProviderError ? err.message : `erro interno: ${(err as any)?.message ?? err}`
  const kind = err instanceof ProviderError ? err.kind : 'internal'
  const detail = err instanceof ProviderError ? err.detail : undefined
  const c = await pool.connect()
  try {
    await c.query('BEGIN')
    const row = (await c.query(
      `UPDATE posts SET status = 'failed', error = $2, next_check_at = NULL, updated_at = now() WHERE id = $1 RETURNING *`,
      [post.id, message.slice(0, 2000)],
    )).rows[0]
    await emit(c, post.tenant_id, 'post.failed', { post: postView(row), reason: kind, detail: detail?.slice(0, 1000) })
    await c.query('COMMIT')
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {})
    throw e
  } finally {
    c.release()
  }
}

/** Roda `fn` com credenciais frescas; em reauth renova uma vez e repete. */
async function withCredentials<T>(pool: Pool, channel: any, fn: (creds: any) => Promise<T>): Promise<T> {
  const creds = await freshCredentials(pool, channel)
  try {
    return await fn(creds)
  } catch (e) {
    if (!(e instanceof ProviderError) || e.kind !== 'reauth' || !getProvider(channel.network)?.refresh) throw e
    return fn(await freshCredentials(pool, channel, { force: true }))
  }
}

/** Folga para relógio diferente entre a rede e o servidor ao comparar a hora de criação. */
export const FIND_SLACK_MS = 30_000

/**
 * Envio que ficou sem resposta (`uncertain`): se a rede sabe dizer se o post saiu, confere antes de dar como falha. Achou = publicado
 * (sem reenviar nada). Não achou, ou a consulta falhou = segue como falha com o aviso; quem reenvia é o tenant.
 */
async function recoverUncertain(pool: Pool, log: Log, post: any, channel: any, err: unknown): Promise<PublishOutcome | null> {
  if (!(err instanceof ProviderError) || err.kind !== 'uncertain' || !channel) return null
  const provider = getProvider(channel.network)
  if (!provider?.findPublished) return null
  try {
    const since = new Date(new Date(post.started_at ?? Date.now()).getTime() - FIND_SLACK_MS)
    const found = await withCredentials(pool, channel, (creds) => provider.findPublished!(channelCtx(channel), creds, { text: post.text, media: post.media, settings: post.settings }, since))
    if (!found) return null
    // dois posts com o mesmo texto no mesmo canal: o que a rede achou já pode ser o outro post
    const usado = await pool.query('SELECT 1 FROM posts WHERE channel_id = $1 AND remote_id = $2 AND id <> $3 LIMIT 1', [channel.id, found.remoteId, post.id])
    if (usado.rowCount) return null
    return { status: 'published', remoteId: found.remoteId, remoteUrl: found.remoteUrl }
  } catch (e) {
    log.warn({ err: e instanceof ProviderError ? { kind: e.kind, message: e.message } : e, post: post.id }, 'não consegui conferir se o post saiu')
    return null
  }
}

async function loadChannel(pool: Pool, id: string) {
  return (await pool.query('SELECT * FROM channels WHERE id = $1', [id])).rows[0]
}

export async function publishDue(pool: Pool, log: Log, limit = 5): Promise<number> {
  const claimed = (await pool.query(
    `UPDATE posts SET status = 'publishing', started_at = now(), updated_at = now()
      WHERE id IN (SELECT id FROM posts WHERE status = 'scheduled' AND scheduled_at <= now()
                    ORDER BY scheduled_at FOR UPDATE SKIP LOCKED LIMIT $1)
      RETURNING *`,
    [limit],
  )).rows
  await Promise.all(claimed.map(async (post) => {
    let channel: any
    try {
      channel = await loadChannel(pool, post.channel_id)
      const provider = getProvider(channel?.network)
      if (!channel || !provider) throw new ProviderError('fatal', 'canal ou rede indisponível')
      if (channel.status !== 'active') throw new ProviderError('reauth', channel.status === 'needs_reauth' ? 'canal precisa ser reconectado' : 'canal desconectado')
      const input = { text: post.text, media: post.media, settings: post.settings }
      const outcome = await withCredentials(pool, channel, (creds) => provider.publish(channelCtx(channel), creds, input))
      if (outcome.status === 'processing' && !provider.check) throw new ProviderError('fatal', `${provider.network}: processing sem check`)
      await finish(pool, post, outcome, isMeasured(provider, post), true)
    } catch (err) {
      log.warn({ err: err instanceof ProviderError ? { kind: err.kind, message: err.message } : err, post: post.id }, 'publicação falhou')
      const found = await recoverUncertain(pool, log, post, channel, err)
      if (found && await finishFound(pool, post, found, isMeasured(getProvider(channel.network), post))) return
      await fail(pool, post, err)
    }
  }))
  return claimed.length
}

export async function checkProcessing(pool: Pool, log: Log, limit = 10): Promise<number> {
  const due = (await pool.query(
    `UPDATE posts SET next_check_at = now() + make_interval(secs => $2), updated_at = now()
      WHERE id IN (SELECT id FROM posts WHERE status = 'processing' AND next_check_at <= now()
                    ORDER BY next_check_at FOR UPDATE SKIP LOCKED LIMIT $1)
      RETURNING *`,
    [limit, CHECK_EVERY_S * 4],
  )).rows
  await Promise.all(due.map(async (post) => {
    let channel: any
    try {
      if (post.checks >= MAX_CHECKS) throw new ProviderError('fatal', 'a rede não terminou de processar em 1 hora; confira na conta antes de reenviar')
      channel = await loadChannel(pool, post.channel_id)
      const provider = getProvider(channel?.network)
      if (!channel || !provider?.check) throw new ProviderError('fatal', 'canal ou rede indisponível')
      const outcome = await withCredentials(pool, channel, (creds) => provider.check!(channelCtx(channel), creds, post.pending_data))
      await finish(pool, post, outcome, isMeasured(provider, post), true)
    } catch (err) {
      log.warn({ err: err instanceof ProviderError ? { kind: err.kind, message: err.message } : err, post: post.id }, 'checagem falhou')
      const found = await recoverUncertain(pool, log, post, channel, err)
      if (found && await finishFound(pool, post, found, isMeasured(getProvider(channel.network), post))) return
      await fail(pool, post, err)
    }
  }))
  return due.length
}

/** Posts presos em 'publishing' (processo caiu no meio) viram falha com aviso de resultado incerto. */
export async function failStuck(pool: Pool): Promise<number> {
  const rows = (await pool.query(
    `SELECT * FROM posts WHERE status = 'publishing' AND started_at < now() - make_interval(mins => $1) LIMIT 50`, [STUCK_MIN],
  )).rows
  for (const post of rows) {
    await fail(pool, post, new ProviderError('transient', 'o envio foi interrompido no meio; confira na rede se o post saiu antes de reenviar'))
  }
  return rows.length
}
