import 'dotenv/config'
import pg from 'pg'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app'
import { ProviderError } from '../../src/lib/errors'
import { setProviders } from '../../src/providers'
import type { Provider } from '../../src/providers/types'
import { publishDue } from '../../src/services/publisher'

// Envio final sem resposta, com rede falsa (nada sai de verdade e nenhum token real entra): token revogado, duplicidade,
// agendamento com fuso e erro passageiro da rede. Apaga os dados das tabelas antes de cada teste.

const ADMIN = 'test-admin-0123456789abcdef0123456789abcdef'
const log = { warn: () => {} }
const st = { found: null as any, findError: null as Error | null, finds: [] as Date[], publish: 0, refresh: 0, revoked: false, publishError: null as ProviderError | null, delay: 0, barrier: 0, publishId: '' }

const fake: Provider = {
  network: 'facebook', label: 'Falso', requiredEnv: [],
  authUrl: ({ state, redirectUri }) => ({ url: `https://rede.test/auth?state=${state}&redirect_uri=${encodeURIComponent(redirectUri)}` }),
  async connect({ code }) { return [{ externalId: 'pg1', name: 'Página 1', credentials: { accessToken: `tok-${code}`, refreshToken: 'r1' }, expiresAt: new Date(Date.now() + 3600_000) }] },
  async refresh() {
    st.refresh++
    if (st.revoked) throw new ProviderError('reauth', 'token revogado pelo usuário')
    throw new ProviderError('fatal', 'não esperado')
  },
  validate: () => null,
  async findPublished(_c, _creds, post, since) {
    st.finds.push(since)
    // com barrier, as consultas só respondem quando todas chegaram: os posts são conferidos no mesmo instante
    while (st.barrier && st.finds.length < st.barrier) await new Promise((r) => setTimeout(r, 5))
    expect(post.text).toBe('x')
    if (st.findError) throw st.findError
    return st.found
  },
  async publish() {
    st.publish++
    if (st.delay) await new Promise((r) => setTimeout(r, st.delay))
    if (st.revoked) throw new ProviderError('reauth', 'token revogado pelo usuário')
    if (st.publishError) throw st.publishError
    return { status: 'published', remoteId: st.publishId || `R${st.publish}`, remoteUrl: null }
  },
}

let pool: pg.Pool
let app: Awaited<ReturnType<typeof buildApp>>
let apiKey: string
let chId: string
const auth = () => ({ authorization: `Bearer ${apiKey}` })
const post = (payload: object) => app.inject({ method: 'POST', url: '/v1/posts', headers: auth(), payload: { channelId: chId, ...payload } })
const rows = async (sql: string, ...p: unknown[]) => (await pool.query(sql, p)).rows
const events = async (type: string) => (await rows(`SELECT payload FROM outbound_events WHERE type = $1 ORDER BY created_at`, type)).map((r) => r.payload)

beforeAll(async () => {
  process.env.ADMIN_TOKEN = ADMIN
  process.env.SECRETS_KEY ??= 'test-0123456789abcdef0123456789abcdef'
  process.env.PUBLIC_URL = 'https://api.test'
  process.env.MEDIA_DIR = mkdtempSync(join(tmpdir(), 'nox-post-media-'))
  setProviders([fake])
  pool = new pg.Pool({ connectionString: process.env.DATABASE_URL })
  app = await buildApp({ pool, logger: false })
})
afterAll(async () => { await app.close(); await pool.end() })
beforeEach(async () => {
  await pool.query('TRUNCATE outbound_events, posts, media, channels, oauth_states, tenants CASCADE')
  Object.assign(st, { found: null, findError: null, finds: [], publish: 0, refresh: 0, revoked: false, publishError: null, delay: 0, barrier: 0, publishId: '' })
  const r = await app.inject({ method: 'POST', url: '/admin/tenants', headers: { authorization: `Bearer ${ADMIN}` },
    payload: { name: 'Suíte', webhookUrl: 'https://suite.test/hook', oauthReturnUrl: 'https://suite.test/canais' } })
  apiKey = r.json().apiKey
  const start = await app.inject({ method: 'POST', url: '/v1/channels/connect', headers: auth(), payload: { network: 'facebook', ref: 'p1' } })
  await app.inject({ method: 'GET', url: `/oauth/facebook/callback?code=abc&state=${new URL(start.json().url).searchParams.get('state')}` })
  chId = (await app.inject({ method: 'GET', url: '/v1/channels', headers: auth() })).json().channels[0].id
})

describe('publicação sem resposta da rede', () => {
  it('post falha como uncertain com o aviso, 1 webhook, e não volta sozinho para a fila', async () => {
    st.publishError = new ProviderError('uncertain', 'Pode ter sido publicado. Confira na rede antes de reenviar.', 'fake: timeout')
    const id = (await post({ text: 'x' })).json().post.id
    await publishDue(pool as any, log)
    await publishDue(pool as any, log)
    expect(st.publish).toBe(1)
    expect((await rows(`SELECT status, error FROM posts WHERE id = $1`, id))[0]).toEqual({ status: 'failed', error: 'Pode ter sido publicado. Confira na rede antes de reenviar.' })
    expect((await events('post.failed')).map((e) => e.data.reason)).toEqual(['uncertain'])
    expect((await rows(`SELECT status FROM channels`))[0].status).toBe('active')
  })

  it('a rede sabe dizer: se o post saiu, vira publicado (sem reenviar e sem post.failed); se não saiu, segue falha com o aviso', async () => {
    st.publishError = new ProviderError('uncertain', 'Pode ter sido publicado. Confira na rede antes de reenviar.')
    st.found = { remoteId: 'RN1', remoteUrl: 'https://rede.test/p/RN1' }
    const a = (await post({ text: 'x' })).json().post.id
    await publishDue(pool as any, log)
    expect((await rows(`SELECT status, remote_id, remote_url, error FROM posts WHERE id = $1`, a))[0]).toEqual({ status: 'published', remote_id: 'RN1', remote_url: 'https://rede.test/p/RN1', error: null })
    expect(await events('post.published')).toHaveLength(1)
    expect(await events('post.failed')).toHaveLength(0)
    expect(st.publish).toBe(1)
    // a consulta usa a hora em que o envio começou (com folga), não a do agendamento
    const started = new Date((await rows(`SELECT started_at FROM posts WHERE id = $1`, a))[0].started_at).getTime()
    expect(st.finds[0]!.getTime()).toBeLessThanOrEqual(started)
    expect(started - st.finds[0]!.getTime()).toBeLessThan(60_000)

    st.found = null
    const b = (await post({ text: 'x' })).json().post.id
    await publishDue(pool as any, log)
    expect((await rows(`SELECT status, error FROM posts WHERE id = $1`, b))[0]).toEqual({ status: 'failed', error: 'Pode ter sido publicado. Confira na rede antes de reenviar.' })
    expect(st.publish).toBe(2) // não reenviou
  })

  it('dois posts com o mesmo texto: o mesmo post da rede não vale para os dois; o segundo segue falha com o aviso', async () => {
    st.publishError = new ProviderError('uncertain', 'Pode ter sido publicado. Confira na rede antes de reenviar.')
    st.found = { remoteId: 'RN1', remoteUrl: 'https://rede.test/p/RN1' }
    const a = (await post({ text: 'x' })).json().post.id
    const b = (await post({ text: 'x' })).json().post.id
    await rows(`UPDATE posts SET scheduled_at = now() - interval '1 minute' WHERE id = $1`, a)
    await publishDue(pool as any, log, 1)
    await publishDue(pool as any, log, 1)
    expect((await rows(`SELECT status, remote_id FROM posts WHERE id = $1`, a))[0]).toEqual({ status: 'published', remote_id: 'RN1' })
    expect((await rows(`SELECT status, remote_id, error FROM posts WHERE id = $1`, b))[0]).toEqual({ status: 'failed', remote_id: null, error: 'Pode ter sido publicado. Confira na rede antes de reenviar.' })
    expect(st.publish).toBe(2)
  })

  it('dois posts conferidos no mesmo instante: só um fica com o id da rede; o outro falha com o aviso', async () => {
    st.publishError = new ProviderError('uncertain', 'Pode ter sido publicado. Confira na rede antes de reenviar.')
    st.found = { remoteId: 'RN1', remoteUrl: null }
    st.barrier = 2
    const a = (await post({ text: 'x' })).json().post.id
    const b = (await post({ text: 'x' })).json().post.id
    await publishDue(pool as any, log, 5)
    const r = await rows(`SELECT status, remote_id FROM posts WHERE id IN ($1, $2) ORDER BY status`, a, b)
    expect(r).toEqual([{ status: 'failed', remote_id: null }, { status: 'published', remote_id: 'RN1' }])
    expect(st.publish).toBe(2)
    expect((await events('post.published')).length + (await events('post.failed')).length).toBe(2)
  })

  it('o envio confirmado com o id que uma consulta já deu a outro post: o confirmado fica publicado, o outro volta a incerto, ninguém reenvia', async () => {
    st.publishError = new ProviderError('uncertain', 'Pode ter sido publicado. Confira na rede antes de reenviar.')
    st.found = { remoteId: 'X', remoteUrl: 'https://rede.test/p/X' }
    const a = (await post({ text: 'x' })).json().post.id
    await publishDue(pool as any, log, 1) // A incerto; a consulta pega o post X (que na rede é de B)
    expect((await rows(`SELECT status, remote_id FROM posts WHERE id = $1`, a))[0]).toEqual({ status: 'published', remote_id: 'X' })
    st.publishError = null
    st.publishId = 'X' // o envio normal de B devolve o mesmo id
    const b = (await post({ text: 'x' })).json().post.id
    await publishDue(pool as any, log, 1)
    expect((await rows(`SELECT status, remote_id, error FROM posts WHERE id = $1`, b))[0]).toMatchObject({ status: 'published', remote_id: 'X', error: null })
    expect((await rows(`SELECT status, remote_id, remote_url, published_at, error FROM posts WHERE id = $1`, a))[0])
      .toEqual({ status: 'failed', remote_id: null, remote_url: null, published_at: null, error: 'Pode ter sido publicado. Confira na rede antes de reenviar.' })
    const failed = await events('post.failed')
    expect(failed.map((e) => [e.data.post.id, e.data.reason])).toEqual([[a, 'uncertain']])
    expect(st.finds).toHaveLength(1) // não consultou a rede de novo
    expect(st.publish).toBe(2) // nada foi reenviado
  })

  it('a migração do índice para se já houver remote_id repetido no canal', async () => {
    const id = (await post({ text: 'x' })).json().post.id
    const id2 = (await post({ text: 'y' })).json().post.id
    await pool.query('DROP INDEX posts_channel_remote_id_key')
    try {
      await pool.query(`UPDATE posts SET remote_id = 'Z' WHERE id IN ($1, $2)`, [id, id2])
      await expect(pool.query(readFileSync(join(__dirname, '../../migrations/003_remote_id_unico.up.sql'), 'utf8'))).rejects.toThrow(/mesmo remote_id/)
    } finally {
      await pool.query(`UPDATE posts SET remote_id = NULL`)
      await pool.query('CREATE UNIQUE INDEX posts_channel_remote_id_key ON posts (channel_id, remote_id) WHERE remote_id IS NOT NULL')
    }
  })

  it('a consulta falhar não esconde o aviso: o post falha como uncertain', async () => {
    st.publishError = new ProviderError('uncertain', 'Pode ter sido publicado. Confira na rede antes de reenviar.')
    st.findError = new ProviderError('transient', 'rede fora do ar')
    const id = (await post({ text: 'x' })).json().post.id
    await publishDue(pool as any, log)
    expect((await rows(`SELECT status, error FROM posts WHERE id = $1`, id))[0].status).toBe('failed')
    expect((await events('post.failed')).map((e) => e.data.reason)).toEqual(['uncertain'])
  })

  it('erro que não é uncertain não consulta a rede', async () => {
    st.publishError = new ProviderError('fatal', 'recusou')
    await post({ text: 'x' })
    await publishDue(pool as any, log)
    expect(st.finds).toHaveLength(0)
  })
})
