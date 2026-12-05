import type { Db, Pool } from '../lib/db'
import { ProviderError } from '../lib/errors'
import { allNetworks, getProvider } from '../providers'
import type { MetricsOutcome, Provider } from '../providers/types'
import { channelCtx, freshCredentials } from './channels'
import { emit } from './events'

// Métricas dos posts publicados: três retratos por post, 1, 7 e 30 dias depois de publicado. Nada de coleta contínua.
// - O retrato é agendado quando o post sai publicado (só redes com `metrics` e posts `measurable`).
// - O laço pega os vencidos com FOR UPDATE SKIP LOCKED. Erro (limite de chamadas, rede fora, token) tenta de novo na
//   volta seguinte, até 2 dias depois da hora; passou disso, o retrato fica `missed`.
// - Post apagado na rede: o retrato e os seguintes do mesmo post ficam `unavailable` e não são tentados de novo.
// - Rede com as métricas desligadas (`metricsEnabled`): nada é agendado, lido nem dado como perdido enquanto isso.
// - Canal sem a permissão de métricas: `needs_scope`. A publicação não para; reconectar faz o próximo retrato chegar.

export const WINDOWS = [
  { window: '1d', days: 1 },
  { window: '7d', days: 7 },
  { window: '30d', days: 30 },
] as const
export type MetricsWindow = (typeof WINDOWS)[number]['window']

export const METRICS_EVERY_MS = 15 * 60_000
/** Prazo depois da hora do retrato: passou disso sem conseguir ler, fica `missed`. */
export const GRACE_DAYS = 2

type Log = { warn: (...a: any[]) => void }

const ORDER: Record<string, number> = { '1d': 0, '7d': 1, '30d': 2 }

/** O post ganha retratos de métricas nesta rede? */
export const isMeasured = (provider: Provider | undefined, post: { settings: Record<string, any> }) =>
  !!provider?.metrics && (provider.metricsEnabled?.() ?? true) && (provider.measurable?.(post) ?? true)

/** Agenda os três retratos a partir de `published_at` (dentro da transação que marca o post publicado). */
export async function scheduleMetrics(db: Db, post: { id: string; tenant_id: string; published_at: Date | string }) {
  for (const w of WINDOWS) {
    await db.query(
      `INSERT INTO post_metrics (post_id, tenant_id, "window", due_at, next_attempt_at)
       VALUES ($1, $2, $3, $4::timestamptz + make_interval(days => $5), $4::timestamptz + make_interval(days => $5))
       ON CONFLICT (post_id, "window") DO NOTHING`,
      [post.id, post.tenant_id, w.window, post.published_at, w.days],
    )
  }
}

/** Corpo do evento `post.metrics`: um por retrato gravado. */
export const metricsEvent = (r: any, externalRef: string | null) => ({
  postId: r.post_id, externalRef, window: r.window as MetricsWindow, status: r.status as 'ok' | 'unavailable' | 'needs_scope',
  metrics: r.status === 'ok'
    ? { views: r.views, reach: r.reach, likes: r.likes, comments: r.comments, saved: r.saved, shares: r.shares, totalInteractions: r.total_interactions }
    : null,
  collectedAt: r.collected_at,
})

/**
 * Grava o resultado de um retrato e emite `post.metrics` na mesma transação (um evento por retrato que mudou).
 * Post apagado leva junto os retratos ainda pendentes do mesmo post (`onlyThisWindow` não).
 */
async function settle(pool: Pool, row: any, outcome: MetricsOutcome) {
  const c = await pool.connect()
  try {
    await c.query('BEGIN')
    let changed: any[]
    if (outcome.status === 'ok') {
      const m = outcome.metrics
      changed = (await c.query(
        `UPDATE post_metrics SET status = 'ok', views = $3, reach = $4, likes = $5, comments = $6, saved = $7, shares = $8,
                total_interactions = $9, collected_at = now(), last_error = NULL
          WHERE post_id = $1 AND "window" = $2 AND status = 'pending' RETURNING *`,
        [row.post_id, row.window, m.views, m.reach, m.likes, m.comments, m.saved, m.shares, m.totalInteractions],
      )).rows
    } else if (outcome.status === 'unavailable') {
      changed = (await c.query(
        `UPDATE post_metrics SET status = 'unavailable', collected_at = now(), last_error = NULL
          WHERE post_id = $1 AND status = 'pending' AND ($2::text IS NULL OR "window" = $2) RETURNING *`,
        [row.post_id, outcome.onlyThisWindow ? row.window : null],
      )).rows
    } else {
      changed = (await c.query(
        `UPDATE post_metrics SET status = 'needs_scope', collected_at = now(), last_error = NULL
          WHERE post_id = $1 AND "window" = $2 AND status = 'pending' RETURNING *`,
        [row.post_id, row.window],
      )).rows
    }
    if (changed.length) {
      const ref = (await c.query('SELECT external_ref FROM posts WHERE id = $1', [row.post_id])).rows[0]?.external_ref ?? null
      for (const r of changed.sort((a, b) => ORDER[a.window]! - ORDER[b.window]!)) await emit(c, r.tenant_id, 'post.metrics', metricsEvent(r, ref))
    }
    await c.query('COMMIT')
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {})
    throw e
  } finally {
    c.release()
  }
}

/** Erro: tenta na próxima volta (a hora já foi empurrada ao pegar) ou, fora do prazo, desiste. */
async function failAttempt(pool: Pool, row: any, err: unknown) {
  const message = (err instanceof ProviderError ? err.message : `erro interno: ${(err as any)?.message ?? err}`).slice(0, 1000)
  await pool.query(
    `UPDATE post_metrics SET last_error = $3,
            status = CASE WHEN now() > due_at + make_interval(days => $4) THEN 'missed' ELSE status END
      WHERE post_id = $1 AND "window" = $2 AND status = 'pending'`,
    [row.post_id, row.window, message, GRACE_DAYS],
  )
}

/** Filtro SQL: deixa quietos os retratos de posts em redes com as métricas desligadas (`$n` = lista dessas redes). */
const notPaused = (n: number) => `NOT EXISTS (SELECT 1 FROM posts p JOIN channels c ON c.id = p.channel_id
                                  WHERE p.id = post_metrics.post_id AND c.network = ANY($${n}::text[]))`

/** Uma volta do laço: lê os retratos vencidos. */
export async function collectMetrics(pool: Pool, log: Log, limit = 10): Promise<number> {
  const paused = allNetworks().filter((n) => getProvider(n)?.metricsEnabled?.() === false)
  // fora do prazo antes mesmo de tentar (worker parado): desiste sem chamar a rede
  await pool.query(
    `UPDATE post_metrics SET status = 'missed' WHERE status = 'pending' AND now() > due_at + make_interval(days => $1) AND ${notPaused(2)}`, [GRACE_DAYS, paused],
  )
  const due = (await pool.query(
    `UPDATE post_metrics SET next_attempt_at = now() + make_interval(secs => $2), attempts = attempts + 1
      WHERE (post_id, "window") IN (SELECT post_id, "window" FROM post_metrics WHERE status = 'pending' AND next_attempt_at <= now() AND ${notPaused(3)}
                                     ORDER BY next_attempt_at FOR UPDATE SKIP LOCKED LIMIT $1)
      RETURNING *`,
    [limit, METRICS_EVERY_MS / 1000, paused],
  )).rows
  for (const row of due) {
    try {
      const post = (await pool.query('SELECT * FROM posts WHERE id = $1', [row.post_id])).rows[0]
      const channel = post && (await pool.query('SELECT * FROM channels WHERE id = $1', [post.channel_id])).rows[0]
      const provider = getProvider(channel?.network)
      if (!post || post.status !== 'published' || !post.remote_id) { await settle(pool, row, { status: 'unavailable' }); continue }
      if (!channel || !provider?.metrics) throw new ProviderError('fatal', 'canal ou rede sem métricas')
      if (channel.status !== 'active') throw new ProviderError('reauth', 'canal precisa ser reconectado')
      const creds = await freshCredentials(pool, channel)
      const outcome = await provider.metrics(channelCtx(channel), creds, { remoteId: post.remote_id, settings: post.settings ?? {} })
      await settle(pool, row, outcome)
    } catch (err) {
      log.warn({ err: err instanceof ProviderError ? { kind: err.kind, message: err.message } : err, post: row.post_id, window: row.window }, 'métricas falharam')
      await failAttempt(pool, row, err)
    }
  }
  return due.length
}

/** Formato público de um retrato. */
export const metricsView = (r: any) => ({
  window: r.window as MetricsWindow, status: r.status as 'ok' | 'unavailable' | 'needs_scope',
  views: r.views, reach: r.reach, likes: r.likes, comments: r.comments, saved: r.saved, shares: r.shares,
  totalInteractions: r.total_interactions, collectedAt: r.collected_at,
})

/** Retratos já coletados de um post (o tenant já foi conferido por quem chama). */
export async function collectedMetrics(db: Db, postId: string) {
  const rows = (await db.query(
    `SELECT * FROM post_metrics WHERE post_id = $1 AND status IN ('ok', 'unavailable', 'needs_scope')`, [postId],
  )).rows
  return rows.sort((a, b) => ORDER[a.window]! - ORDER[b.window]!).map(metricsView)
}
