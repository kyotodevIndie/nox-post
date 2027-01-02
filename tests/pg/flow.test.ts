import 'dotenv/config'
import pg from 'pg'
import { Readable } from 'node:stream'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app'
import { ProviderError } from '../../src/lib/errors'
import { setProviders } from '../../src/providers'
import type { MetricsOutcome, Provider } from '../../src/providers/types'
import { collectMetrics } from '../../src/services/metrics'
import { deliverDue } from '../../src/services/outbox'
import { checkProcessing, publishDue } from '../../src/services/publisher'
import { signWebhook } from '../../src/security/signature'

// Fluxo completo contra um Postgres de verdade (DATABASE_URL do .env; rode `docker compose up -d postgres` e
// `pnpm migrate`). Usa um provider falso no lugar das redes. Apaga os dados das tabelas antes de cada teste.

const ADMIN = 'test-admin-0123456789abcdef0123456789abcdef'
const log = { warn: () => {} }
const state: { publish: any[]; refreshCalls: number; failNextWithReauth: boolean; checks: number; metricsCalls: string[]; metricsOn: boolean; metrics: () => MetricsOutcome | Promise<MetricsOutcome> } = {
  publish: [], refreshCalls: 0, failNextWithReauth: false, checks: 0, metricsCalls: [], metricsOn: true, metrics: () => ({ status: 'unavailable' }),
}
const NUMBERS = { views: 100, reach: 80, likes: 10, comments: 2, saved: 3, shares: 1, totalInteractions: 16 }

const fake: Provider = {
  network: 'facebook',
  label: 'Falso',
  requiredEnv: [],
  authUrl: ({ state: s, redirectUri }) => ({ url: `https://rede.test/auth?state=${s}&redirect_uri=${encodeURIComponent(redirectUri)}`, codeVerifier: 'verif' }),
  async connect({ code, codeVerifier }) {
    if (codeVerifier !== 'verif') throw new Error('codeVerifier não voltou')
    return [
      { externalId: 'pg1', name: 'Página 1', credentials: { accessToken: `tok-${code}`, refreshToken: 'r1' }, expiresAt: new Date(Date.now() + 3600_000) },
      { externalId: 'pg2', name: 'Página 2', credentials: { accessToken: `tok-${code}` }, expiresAt: null },
    ]
  },
  async refresh(creds) {
    state.refreshCalls++
    return { credentials: { ...creds, accessToken: 'tok-renovado' }, expiresAt: new Date(Date.now() + 3600_000) }
  },
  validate: (p) => (p.text.includes('proibido') ? 'texto proibido' : null),
  async publish(_c, creds, post) {
    if (state.failNextWithReauth && creds.accessToken !== 'tok-renovado') throw new ProviderError('reauth', 'token velho')
    state.publish.push({ token: creds.accessToken, text: post.text })
    if (post.media.length) return { status: 'processing', pendingData: { step: 1 } }
    if (post.text === 'falha') throw new ProviderError('fatal', 'a rede recusou', '{"error":"x"}')
    // id único por post no canal (como nas redes de verdade; o banco não aceita o mesmo id em dois posts do canal)
    const n = state.publish.length
    return { status: 'published', remoteId: `R${n}`, remoteUrl: `https://rede.test/p/R${n}` }
  },
  async check(_c, _creds, pending) {
    state.checks++
    if (pending.step < 2) return { status: 'processing', pendingData: { step: pending.step + 1 } }
    return { status: 'published', remoteId: 'R2', remoteUrl: null }
  },
  // Graph falsa das métricas: o teste escolhe o resultado (ou um erro) em state.metrics
  measurable: (p) => p.settings?.post_type !== 'story',
  metricsEnabled: () => state.metricsOn,
  async metrics(_c, _creds, post) {
    state.metricsCalls.push(post.remoteId)
    return state.metrics()
  },
}

// Rede por credenciais (como Telegram/Bluesky): connectWith no lugar do OAuth.
const fakeCreds: Provider = {
  network: 'telegram',
  label: 'Falso por token',
  requiredEnv: [],
  credentialFields: ['token', 'extra?'],
  async connectWith({ token }) {
    if (token === 'ruim') throw new ProviderError('reauth', 'token recusado pela rede')
    return [{ externalId: 'chat1', name: 'Canal', credentials: { accessToken: token }, expiresAt: null }]
  },
  validate: () => null,
  async publish(_c, creds) { return { status: 'published', remoteId: `T-${creds.accessToken}`, remoteUrl: null } },
}

// TikTok falso: só o OAuth e o creator_info (a rota da tela de publicar)
const tk: { creator: any; fail: ProviderError | null; calls: string[]; revoked: string[]; revokeFails: boolean } = { creator: null, fail: null, calls: [], revoked: [], revokeFails: false }
const fakeTiktok: Provider = {
  network: 'tiktok',
  label: 'TikTok falso',
  requiredEnv: [],
  authUrl: ({ state: s }) => ({ url: `https://tiktok.test/auth?state=${s}` }),
  async connect() {
    return [{ externalId: 'tk1', name: 'Café no TikTok', username: 'cafe.estudio', credentials: { accessToken: 'tk-tok', refreshToken: 'tk-r' }, expiresAt: new Date(Date.now() + 86_400_000) }]
  },
  async refresh(creds) { return { credentials: { ...creds, accessToken: 'tk-novo' }, expiresAt: new Date(Date.now() + 86_400_000) } },
  async revoke(creds) {
    if (tk.revokeFails) throw new ProviderError('transient', 'tiktok: revogar acesso: HTTP 503')
    tk.revoked.push(creds.accessToken)
  },
  validate: () => null,
  async publish() { return { status: 'published', remoteId: 'x', remoteUrl: null } },
  async creatorInfo(_c, creds) {
    tk.calls.push(creds.accessToken)
    if (tk.fail) throw tk.fail
    return tk.creator
  },
}

let pool: pg.Pool
let app: Awaited<ReturnType<typeof buildApp>>
let apiKey: string
let webhookSecret: string
const auth = () => ({ authorization: `Bearer ${apiKey}` })

beforeAll(async () => {
  process.env.ADMIN_TOKEN = ADMIN
  process.env.SECRETS_KEY ??= 'test-0123456789abcdef0123456789abcdef'
  process.env.PUBLIC_URL = 'https://api.test'
  process.env.MEDIA_DIR = mkdtempSync(join(tmpdir(), 'nox-post-media-'))
  setProviders([fake, fakeCreds, fakeTiktok])
  pool = new pg.Pool({ connectionString: process.env.DATABASE_URL })
  app = await buildApp({ pool, logger: false })
})

afterAll(async () => {
  await app.close()
  await pool.end()
})

beforeEach(async () => {
  await pool.query('TRUNCATE outbound_events, posts, media, channels, oauth_states, tenants CASCADE')
  Object.assign(state, { publish: [], refreshCalls: 0, failNextWithReauth: false, checks: 0, metricsCalls: [], metricsOn: true, metrics: () => ({ status: 'ok', metrics: NUMBERS }) })
  const r = await app.inject({ method: 'POST', url: '/admin/tenants', headers: { authorization: `Bearer ${ADMIN}` },
    payload: { name: 'Suíte', webhookUrl: 'https://suite.test/hook', oauthReturnUrl: 'https://suite.test/canais' } })
  expect(r.statusCode).toBe(201)
  ;({ apiKey, webhookSecret } = r.json())
})

async function connect(ref = 'persona-1') {
  const start = await app.inject({ method: 'POST', url: '/v1/channels/connect', headers: auth(), payload: { network: 'facebook', ref } })
  expect(start.statusCode).toBe(200)
  const st = new URL(start.json().url).searchParams.get('state')!
  const cb = await app.inject({ method: 'GET', url: `/oauth/facebook/callback?code=abc&state=${st}` })
  return { cb, st }
}

describe('fluxo completo', () => {
  it('admin exige token e tenant exige chave', async () => {
    expect((await app.inject({ method: 'GET', url: '/admin/tenants' })).statusCode).toBe(401)
    expect((await app.inject({ method: 'GET', url: '/v1/channels', headers: { authorization: 'Bearer pnox_errada' } })).statusCode).toBe(401)
  })

  it('conecta canais pelo OAuth e redireciona com os ids e o ref', async () => {
    const { cb, st } = await connect()
    expect(cb.statusCode).toBe(302)
    const back = new URL(cb.headers.location as string)
    expect(back.origin + back.pathname).toBe('https://suite.test/canais')
    expect(back.searchParams.get('status')).toBe('ok')
    expect(back.searchParams.get('ref')).toBe('persona-1')
    expect(back.searchParams.get('channels')!.split(',')).toHaveLength(2)

    const list = (await app.inject({ method: 'GET', url: '/v1/channels?ref=persona-1', headers: auth() })).json()
    expect(list.channels.map((c: any) => c.name)).toEqual(['Página 1', 'Página 2'])
    expect(JSON.stringify(list)).not.toContain('tok-abc')

    // state é de uso único
    const reused = await app.inject({ method: 'GET', url: `/oauth/facebook/callback?code=abc&state=${st}` })
    expect(reused.statusCode).toBe(400)
    expect(reused.body).toContain('/brand/nox-post.png')
    for (const path of ['/favicon.png', '/apple-touch-icon.png', '/brand/nox-post.png', '/brand/nox-simbolo.png']) {
      const r = await app.inject({ method: 'GET', url: path })
      expect([r.statusCode, r.headers['content-type'], r.rawPayload.subarray(1, 4).toString()]).toEqual([200, 'image/png', 'PNG'])
    }
    const ev = (await pool.query(`SELECT type FROM outbound_events`)).rows
    expect(ev.map((e) => e.type)).toEqual(['channel.connected'])
  })

  it('conecta por credenciais, grava cifrado e publica', async () => {
    const go = (payload: any) => app.inject({ method: 'POST', url: '/v1/channels/connect', headers: auth(), payload })
    expect((await go({ network: 'telegram' })).json().error.code).toBe('CREDENTIALS_REQUIRED')
    expect((await go({ network: 'facebook', credentials: { token: 'x' } })).json().error.code).toBe('OAUTH_REQUIRED')
    const missing = await go({ network: 'telegram', credentials: { extra: 'x' } })
    expect([missing.statusCode, missing.json().error.message]).toEqual([422, 'faltam campos em credentials: token'])
    const refused = await go({ network: 'telegram', credentials: { token: 'ruim' } })
    expect([refused.statusCode, refused.json().error.code]).toEqual([422, 'CREDENTIALS_INVALID'])

    const ok = await go({ network: 'telegram', credentials: { token: 'segredo-123' }, ref: 'persona-9' })
    expect(ok.statusCode).toBe(201)
    const [ch] = ok.json().channels
    expect(ch).toMatchObject({ network: 'telegram', name: 'Canal', ref: 'persona-9', status: 'active' })
    const row = (await pool.query('SELECT credentials_enc FROM channels WHERE id = $1', [ch.id])).rows[0]
    expect(row.credentials_enc).not.toContain('segredo-123')

    const nets = (await app.inject({ method: 'GET', url: '/v1/networks', headers: auth() })).json().networks
    expect(nets.find((n: any) => n.network === 'telegram')).toEqual({ network: 'telegram', label: 'Falso por token', connect: 'credentials', credentialFields: ['token', 'extra?'] })
    expect(nets.find((n: any) => n.network === 'facebook').connect).toBe('oauth')

    const post = await app.inject({ method: 'POST', url: '/v1/posts', headers: auth(), payload: { channelId: ch.id, text: 'oi' } })
    expect(await publishDue(pool as any, log)).toBe(1)
    const done = (await app.inject({ method: 'GET', url: `/v1/posts/${post.json().post.id}`, headers: auth() })).json().post
    expect(done).toMatchObject({ status: 'published', remoteId: 'T-segredo-123' })
    expect((await pool.query(`SELECT type FROM outbound_events ORDER BY created_at`)).rows.map((e) => e.type)).toEqual(['channel.connected', 'post.published'])
  })

  it('publica na hora, emite post.published e entrega o webhook assinado', async () => {
    await connect()
    const ch = (await app.inject({ method: 'GET', url: '/v1/channels', headers: auth() })).json().channels.find((c: any) => c.name === 'Página 2')
    const created = await app.inject({ method: 'POST', url: '/v1/posts', headers: auth(), payload: { channelId: ch.id, text: 'olá', externalRef: 'p-1' } })
    expect(created.statusCode).toBe(201)
    // idempotente por externalRef
    const again = await app.inject({ method: 'POST', url: '/v1/posts', headers: auth(), payload: { channelId: ch.id, text: 'olá', externalRef: 'p-1' } })
    expect(again.statusCode).toBe(200)
    expect(again.json().post.id).toBe(created.json().post.id)

    expect(await publishDue(pool as any, log)).toBe(1)
    const post = (await app.inject({ method: 'GET', url: `/v1/posts/${created.json().post.id}`, headers: auth() })).json().post
    expect(post).toMatchObject({ status: 'published', remoteId: 'R1', remoteUrl: 'https://rede.test/p/R1' })

    const sent: any[] = []
    const r = await deliverDue(pool as any, { fetch: async (url, init) => { sent.push({ url, ...init }); return { status: 200, ok: true } } })
    expect(r.delivered).toBe(2)
    const hook = sent.find((s) => JSON.parse(s.body).type === 'post.published')
    expect(hook.url).toBe('https://suite.test/hook')
    expect(hook.headers['X-Nox-Signature']).toBe(signWebhook(webhookSecret, hook.headers['X-Nox-Timestamp'], hook.body))
    expect(JSON.parse(hook.body).data.post.externalRef).toBe('p-1')
  })

  it('post com mídia passa por processing até publicar', async () => {
    await connect()
    const ch = (await app.inject({ method: 'GET', url: '/v1/channels', headers: auth() })).json().channels[1]
    const id = (await app.inject({ method: 'POST', url: '/v1/posts', headers: auth(),
      payload: { channelId: ch.id, text: 'vídeo', media: [{ url: 'https://cdn.test/v.mp4', type: 'video' }] } })).json().post.id
    await publishDue(pool as any, log)
    expect((await pool.query('SELECT status FROM posts WHERE id = $1', [id])).rows[0].status).toBe('processing')
    for (let i = 0; i < 2; i++) {
      await pool.query(`UPDATE posts SET next_check_at = now() WHERE id = $1`, [id])
      await checkProcessing(pool as any, log)
    }
    expect((await pool.query('SELECT status, remote_id FROM posts WHERE id = $1', [id])).rows[0]).toEqual({ status: 'published', remote_id: 'R2' })
    expect(state.checks).toBe(2)
  })

  it('reauth: renova o token e tenta de novo uma vez', async () => {
    await connect()
    const ch = (await app.inject({ method: 'GET', url: '/v1/channels', headers: auth() })).json().channels.find((c: any) => c.name === 'Página 1')
    state.failNextWithReauth = true
    await app.inject({ method: 'POST', url: '/v1/posts', headers: auth(), payload: { channelId: ch.id, text: 'oi' } })
    await publishDue(pool as any, log)
    expect(state.refreshCalls).toBe(1)
    expect(state.publish).toEqual([{ token: 'tok-renovado', text: 'oi' }])
  })

  it('falha da rede vira post.failed com motivo; retry recoloca na fila', async () => {
    await connect()
    const ch = (await app.inject({ method: 'GET', url: '/v1/channels', headers: auth() })).json().channels[1]
    const id = (await app.inject({ method: 'POST', url: '/v1/posts', headers: auth(), payload: { channelId: ch.id, text: 'falha' } })).json().post.id
    await publishDue(pool as any, log)
    const failed = (await app.inject({ method: 'GET', url: `/v1/posts/${id}`, headers: auth() })).json().post
    expect(failed).toMatchObject({ status: 'failed', error: 'a rede recusou' })
    const ev = (await pool.query(`SELECT payload FROM outbound_events WHERE type = 'post.failed'`)).rows[0].payload
    expect(ev.data.reason).toBe('fatal')
    const retried = await app.inject({ method: 'POST', url: `/v1/posts/${id}/retry`, headers: auth(), payload: {} })
    expect(retried.json().post.status).toBe('scheduled')
  })

  it('valida pelo provider, agenda no futuro, edita e cancela', async () => {
    await connect()
    const ch = (await app.inject({ method: 'GET', url: '/v1/channels', headers: auth() })).json().channels[0]
    const bad = await app.inject({ method: 'POST', url: '/v1/posts', headers: auth(), payload: { channelId: ch.id, text: 'proibido' } })
    expect(bad.statusCode).toBe(422)
    const future = new Date(Date.now() + 86400_000).toISOString()
    const id = (await app.inject({ method: 'POST', url: '/v1/posts', headers: auth(), payload: { channelId: ch.id, text: 'amanhã', scheduledAt: future } })).json().post.id
    expect(await publishDue(pool as any, log)).toBe(0)
    const edited = await app.inject({ method: 'PATCH', url: `/v1/posts/${id}`, headers: auth(), payload: { text: 'amanhã cedo' } })
    expect(edited.json().post.text).toBe('amanhã cedo')
    expect((await app.inject({ method: 'DELETE', url: `/v1/posts/${id}`, headers: auth() })).json().post.status).toBe('cancelled')
    expect((await app.inject({ method: 'DELETE', url: `/v1/posts/${id}`, headers: auth() })).statusCode).toBe(409)
  })

  it('outro tenant não enxerga os canais', async () => {
    await connect()
    const other = (await app.inject({ method: 'POST', url: '/admin/tenants', headers: { authorization: `Bearer ${ADMIN}` }, payload: { name: 'Outro app' } })).json()
    const list = (await app.inject({ method: 'GET', url: '/v1/channels', headers: { authorization: `Bearer ${other.apiKey}` } })).json()
    expect(list.channels).toEqual([])
  })

  it('upload de mídia e download com Range', async () => {
    const up = await app.inject({ method: 'PUT', url: '/v1/media?filename=teste.mp4', headers: { ...auth(), 'content-type': 'application/octet-stream' },
      payload: Readable.from([Buffer.from('0123456789')]) })
    expect(up.statusCode).toBe(201)
    const media = up.json().media
    expect(media).toMatchObject({ size: 10, type: 'video', mime: 'video/mp4' })
    const path = new URL(media.url).pathname
    const full = await app.inject({ method: 'GET', url: path })
    expect(full.body).toBe('0123456789')
    const part = await app.inject({ method: 'GET', url: path, headers: { range: 'bytes=2-5' } })
    expect(part.statusCode).toBe(206)
    expect(part.body).toBe('2345')
    expect(part.headers['content-range']).toBe('bytes 2-5/10')
    const head = await app.inject({ method: 'HEAD', url: path })
    expect(head.headers['content-length']).toBe('10')
    const bad = await app.inject({ method: 'PUT', url: '/v1/media?filename=x.exe', headers: { ...auth(), 'content-type': 'application/octet-stream' }, payload: 'x' })
    expect(bad.statusCode).toBe(415)
  })

  it('desconectar cancela os agendados', async () => {
    await connect()
    const ch = (await app.inject({ method: 'GET', url: '/v1/channels', headers: auth() })).json().channels[0]
    const future = new Date(Date.now() + 86400_000).toISOString()
    await app.inject({ method: 'POST', url: '/v1/posts', headers: auth(), payload: { channelId: ch.id, text: 'x', scheduledAt: future } })
    const del = (await app.inject({ method: 'DELETE', url: `/v1/channels/${ch.id}`, headers: auth() })).json()
    expect(del).toMatchObject({ channel: { status: 'disabled' }, cancelledPosts: 1 })
  })
})

describe('métricas dos posts publicados', () => {
  // publica um post na hora e devolve o id
  async function published(settings: Record<string, any> = {}) {
    await connect()
    const ch = (await app.inject({ method: 'GET', url: '/v1/channels', headers: auth() })).json().channels.find((c: any) => c.name === 'Página 2')
    const id = (await app.inject({ method: 'POST', url: '/v1/posts', headers: auth(), payload: { channelId: ch.id, text: 'medido', settings } })).json().post.id
    await publishDue(pool as any, log)
    return id as string
  }
  const rows = async (id: string) => (await pool.query(
    `SELECT "window", status, attempts, last_error, reach, total_interactions,
            round(extract(epoch FROM due_at - (SELECT published_at FROM posts WHERE id = $1)) / 86400) AS days
       FROM post_metrics WHERE post_id = $1 ORDER BY array_position(ARRAY['1d', '7d', '30d'], "window")`, [id])).rows
  /** Faz a hora do retrato chegar (ou passar `late` dias do prazo). */
  const dueNow = (id: string, window: string, late = 0) =>
    pool.query(`UPDATE post_metrics SET due_at = now() - make_interval(days => $3), next_attempt_at = now() - interval '1 second' WHERE post_id = $1 AND "window" = $2`, [id, window, late])
  // ordenado pela janela: o worker não garante a ordem entre retratos que vencem juntos
  const metricEvents = async () => (await pool.query(`SELECT payload FROM outbound_events WHERE type = 'post.metrics' ORDER BY array_position(ARRAY['1d', '7d', '30d'], payload->'data'->>'window')`)).rows.map((r) => r.payload.data)
  const metricsOf = (id: string, key = apiKey) => app.inject({ method: 'GET', url: `/v1/posts/${id}/metrics`, headers: { authorization: `Bearer ${key}` } })

  it('post publicado ganha os retratos de 1, 7 e 30 dias; story não ganha', async () => {
    const id = await published()
    expect((await rows(id)).map((r) => [r.window, r.status, Number(r.days)])).toEqual([['1d', 'pending', 1], ['7d', 'pending', 7], ['30d', 'pending', 30]])
    const story = await published({ post_type: 'story' })
    expect(await rows(story)).toEqual([])
    // antes da hora não lê nada
    expect(await collectMetrics(pool as any, log)).toBe(0)
    expect(state.metricsCalls).toEqual([])
    expect((await metricsOf(id)).json()).toEqual({ postId: id, metrics: [] })
  })

  it('métricas desligadas: não agenda, não lê, não dá como perdido e a conexão segue', async () => {
    const before = await published() // agendado enquanto ligadas
    await dueNow(before, '1d')
    await dueNow(before, '7d', 3) // já fora do prazo
    state.metricsOn = false
    const id = await published() // conecta e publica normalmente
    expect(await rows(id)).toEqual([])
    expect(await collectMetrics(pool as any, log)).toBe(0)
    expect(state.metricsCalls).toEqual([])
    expect((await rows(before)).map((r) => [r.status, r.attempts])).toEqual([['pending', 0], ['pending', 0], ['pending', 0]])
    // religadas: o que ainda cabe no prazo é lido, o que passou fica missed
    state.metricsOn = true
    expect(await collectMetrics(pool as any, log)).toBe(1)
    expect((await rows(before)).map((r) => r.status)).toEqual(['ok', 'missed', 'pending'])
  })

  it('retrato nas três janelas e GET /v1/posts/:id/metrics com os já coletados', async () => {
    const id = await published()
    await dueNow(id, '1d')
    expect(await collectMetrics(pool as any, log)).toBe(1)
    expect(state.metricsCalls).toEqual(['R1'])
    let r = (await metricsOf(id)).json()
    expect(r.metrics).toEqual([{ window: '1d', status: 'ok', ...NUMBERS, collectedAt: expect.any(String) }])
    // webhook post.metrics: um evento por retrato, entregue assinado
    expect(await metricEvents()).toEqual([{ postId: id, externalRef: null, window: '1d', status: 'ok', metrics: NUMBERS, collectedAt: expect.any(String) }])
    const sent: any[] = []
    await deliverDue(pool as any, { fetch: async (url, init) => { sent.push({ url, ...init }); return { status: 200, ok: true } } })
    const hook = sent.find((x) => JSON.parse(x.body).type === 'post.metrics')
    expect(hook.headers['X-Nox-Signature']).toBe(signWebhook(webhookSecret, hook.headers['X-Nox-Timestamp'], hook.body))
    expect(JSON.parse(hook.body).data).toMatchObject({ postId: id, window: '1d', metrics: { reach: 80 } })
    state.metrics = () => ({ status: 'ok', metrics: { ...NUMBERS, reach: 500 } })
    await dueNow(id, '7d')
    await dueNow(id, '30d')
    await collectMetrics(pool as any, log)
    r = (await metricsOf(id)).json()
    expect(r.metrics.map((m: any) => [m.window, m.reach])).toEqual([['1d', 80], ['7d', 500], ['30d', 500]])
    // já coletado não é lido de novo
    state.metricsCalls = []
    await collectMetrics(pool as any, log)
    expect(state.metricsCalls).toEqual([])
    expect((await metricEvents()).map((e) => [e.window, e.metrics.reach])).toEqual([['1d', 80], ['7d', 500], ['30d', 500]])
    // outro tenant não vê
    const other = (await app.inject({ method: 'POST', url: '/admin/tenants', headers: { authorization: `Bearer ${ADMIN}` }, payload: { name: 'Outro app' } })).json()
    expect((await metricsOf(id, other.apiKey)).statusCode).toBe(404)
  })

  it('canal sem a permissão: needs_scope naquele retrato; os próximos continuam agendados', async () => {
    const id = await published()
    state.metrics = () => ({ status: 'needs_scope' })
    await dueNow(id, '1d')
    await collectMetrics(pool as any, log)
    expect((await rows(id)).map((r) => [r.window, r.status])).toEqual([['1d', 'needs_scope'], ['7d', 'pending'], ['30d', 'pending']])
    expect((await metricsOf(id)).json().metrics).toMatchObject([{ window: '1d', status: 'needs_scope', reach: null }])
    expect(await metricEvents()).toEqual([{ postId: id, externalRef: null, window: '1d', status: 'needs_scope', metrics: null, collectedAt: expect.any(String) }])
    // reconectou: o próximo retrato chega
    state.metrics = () => ({ status: 'ok', metrics: NUMBERS })
    await dueNow(id, '7d')
    await collectMetrics(pool as any, log)
    expect((await rows(id)).map((r) => r.status)).toEqual(['needs_scope', 'ok', 'pending'])
  })

  it('post apagado na rede: unavailable e o laço não tenta de novo nem os retratos seguintes', async () => {
    const id = await published()
    state.metrics = () => ({ status: 'unavailable' })
    await dueNow(id, '1d')
    await collectMetrics(pool as any, log)
    expect((await rows(id)).map((r) => r.status)).toEqual(['unavailable', 'unavailable', 'unavailable'])
    expect((await metricEvents()).map((e) => [e.window, e.status, e.metrics])).toEqual([['1d', 'unavailable', null], ['7d', 'unavailable', null], ['30d', 'unavailable', null]])
    await dueNow(id, '7d')
    await dueNow(id, '30d')
    state.metricsCalls = []
    expect(await collectMetrics(pool as any, log)).toBe(0)
    expect(state.metricsCalls).toEqual([])
  })

  it('cota esgotada: unavailable só naquele retrato; os próximos continuam agendados', async () => {
    const id = await published()
    state.metrics = () => ({ status: 'unavailable', onlyThisWindow: true })
    await dueNow(id, '1d')
    await collectMetrics(pool as any, log)
    expect((await rows(id)).map((r) => r.status)).toEqual(['unavailable', 'pending', 'pending'])
    expect((await metricEvents()).map((e) => [e.window, e.status])).toEqual([['1d', 'unavailable']])
    state.metrics = () => ({ status: 'ok', metrics: NUMBERS })
    await dueNow(id, '7d')
    await collectMetrics(pool as any, log)
    expect((await rows(id)).map((r) => r.status)).toEqual(['unavailable', 'ok', 'pending'])
  })

  it('a Meta recusa (limite de chamadas): tenta na próxima volta, sem passar da janela + 2 dias', async () => {
    const id = await published()
    state.metrics = () => { throw new ProviderError('transient', 'instagram: limite de chamadas') }
    await dueNow(id, '1d')
    await collectMetrics(pool as any, log)
    let r1 = (await rows(id))[0]
    expect(r1).toMatchObject({ status: 'pending', attempts: 1, last_error: 'instagram: limite de chamadas' })
    // a próxima tentativa fica para a volta seguinte do laço
    expect(await collectMetrics(pool as any, log)).toBe(0)
    // na volta seguinte, dentro do prazo: tenta de novo e consegue
    state.metrics = () => ({ status: 'ok', metrics: NUMBERS })
    await dueNow(id, '1d', 1)
    await collectMetrics(pool as any, log)
    r1 = (await rows(id))[0]
    expect(r1).toMatchObject({ status: 'ok', attempts: 2, last_error: null, reach: 80 })
    // erro com o prazo estourado durante a tentativa: missed
    // (o prazo passa enquanto a rede responde)
    await dueNow(id, '7d', 1)
    state.metrics = async () => {
      await pool.query(`UPDATE post_metrics SET due_at = now() - interval '3 days' WHERE post_id = $1 AND "window" = '7d'`, [id])
      throw new ProviderError('transient', 'fora')
    }
    expect(await collectMetrics(pool as any, log)).toBe(1)
    expect((await rows(id))[1]).toMatchObject({ window: '7d', status: 'missed' })
    // passou do prazo sem tentar (worker parado): missed sem chamar a rede
    state.metricsCalls = []
    await dueNow(id, '30d', 3)
    expect(await collectMetrics(pool as any, log)).toBe(0)
    expect(state.metricsCalls).toEqual([])
    expect((await rows(id))[2]).toMatchObject({ window: '30d', status: 'missed' })
    // missed não vira evento: só o retrato que deu certo
    expect((await metricEvents()).map((e) => [e.window, e.status])).toEqual([['1d', 'ok']])
  })
})

describe('TikTok: creator_info para a tela de publicar', () => {
  const connectTiktok = async () => {
    const start = await app.inject({ method: 'POST', url: '/v1/channels/connect', headers: auth(), payload: { network: 'tiktok', ref: 'persona-1' } })
    const st = new URL(start.json().url).searchParams.get('state')!
    await app.inject({ method: 'GET', url: `/oauth/tiktok/callback?code=abc&state=${st}` })
    return (await app.inject({ method: 'GET', url: '/v1/channels?network=tiktok', headers: auth() })).json().channels[0].id as string
  }
  const creator = {
    nickname: 'Café Estúdio', username: 'cafe.estudio', avatarUrl: null, privacyLevelOptions: ['SELF_ONLY'],
    commentDisabled: false, duetDisabled: true, stitchDisabled: false, maxVideoPostDurationSec: 300,
  }
  beforeEach(() => Object.assign(tk, { creator, fail: null, calls: [] }))

  it('devolve o que a conta permite, com o token do canal', async () => {
    const id = await connectTiktok()
    const r = await app.inject({ method: 'GET', url: `/v1/channels/${id}/tiktok-creator`, headers: auth() })
    expect(r.statusCode, r.body).toBe(200)
    expect(r.json()).toEqual({ creator })
    expect(tk.calls).toEqual(['tk-tok'])
  })

  it('canal de outra rede, de outro tenant ou desconectado: não chama o TikTok', async () => {
    await connect()
    const fb = (await app.inject({ method: 'GET', url: '/v1/channels?network=facebook', headers: auth() })).json().channels[0].id
    expect((await app.inject({ method: 'GET', url: `/v1/channels/${fb}/tiktok-creator`, headers: auth() })).json().error.code).toBe('NOT_TIKTOK')
    const id = await connectTiktok()
    const other = (await app.inject({ method: 'POST', url: '/admin/tenants', headers: { authorization: `Bearer ${ADMIN}` }, payload: { name: 'Outro' } })).json().apiKey
    expect((await app.inject({ method: 'GET', url: `/v1/channels/${id}/tiktok-creator`, headers: { authorization: `Bearer ${other}` } })).statusCode).toBe(404)
    await app.inject({ method: 'DELETE', url: `/v1/channels/${id}`, headers: auth() })
    expect((await app.inject({ method: 'GET', url: `/v1/channels/${id}/tiktok-creator`, headers: auth() })).statusCode).toBe(404)
    expect(tk.calls).toEqual([])
  })

  it('token recusado: o canal pede reconexão; TikTok fora do ar dá 503; recusa da rede dá 502', async () => {
    const id = await connectTiktok()
    const get = () => app.inject({ method: 'GET', url: `/v1/channels/${id}/tiktok-creator`, headers: auth() })
    tk.fail = new ProviderError('transient', 'tiktok: creator_info: HTTP 503')
    expect([(await get()).statusCode, (await get()).json().error.code]).toEqual([503, 'NETWORK_UNAVAILABLE'])
    tk.fail = new ProviderError('fatal', 'tiktok: creator_info (banned)')
    expect((await get()).json().error).toEqual({ code: 'NETWORK_ERROR', message: 'tiktok: creator_info (banned)' })
    tk.fail = new ProviderError('reauth', 'token do TikTok inválido, reconecte o canal')
    expect((await get()).json().error.code).toBe('CHANNEL_NEEDS_REAUTH')
    const ch = (await app.inject({ method: 'GET', url: `/v1/channels/${id}`, headers: auth() })).json().channel
    expect(ch.status).toBe('needs_reauth')
    const calls = tk.calls.length
    expect((await get()).json().error.code).toBe('CHANNEL_NEEDS_REAUTH')
    expect(tk.calls.length).toBe(calls)
    expect((await pool.query(`SELECT type FROM outbound_events WHERE type = 'channel.needs_reauth'`)).rowCount).toBe(1)
  })
})

describe('desconectar canal', () => {
  beforeEach(() => Object.assign(tk, { revoked: [], revokeFails: false, fail: null }))
  const connectTiktok = async () => {
    const start = await app.inject({ method: 'POST', url: '/v1/channels/connect', headers: auth(), payload: { network: 'tiktok', ref: 'persona-1' } })
    const st = new URL(start.json().url).searchParams.get('state')!
    await app.inject({ method: 'GET', url: `/oauth/tiktok/callback?code=abc&state=${st}` })
    return (await app.inject({ method: 'GET', url: '/v1/channels?network=tiktok', headers: auth() })).json().channels[0].id as string
  }
  const remove = (id: string, headers = auth()) => app.inject({ method: 'DELETE', url: `/v1/channels/${id}`, headers })
  const stored = async (id: string) => (await pool.query('SELECT status, credentials_enc FROM channels WHERE id = $1', [id])).rows[0]
  const otherTenant = async () => (await app.inject({ method: 'POST', url: '/admin/tenants', headers: { authorization: `Bearer ${ADMIN}` }, payload: { name: 'Outro' } })).json().apiKey as string

  it('revoga na rede, apaga o token e cancela o agendado; repetir não revoga de novo', async () => {
    const id = await connectTiktok()
    const later = new Date(Date.now() + 86_400_000).toISOString()
    const post = (await app.inject({ method: 'POST', url: '/v1/posts', headers: auth(), payload: { channelId: id, text: 'depois', scheduledAt: later } })).json().post
    const res = (await remove(id)).json()
    expect([res.revoked, res.cancelledPosts]).toEqual([true, 1])
    expect(tk.revoked).toEqual(['tk-tok'])
    expect(await stored(id)).toEqual({ status: 'disabled', credentials_enc: 'v0' })
    expect((await app.inject({ method: 'GET', url: `/v1/posts/${post.id}`, headers: auth() })).json().post.status).toBe('cancelled')
    expect((await remove(id)).json().revoked).toBe(false)
    expect(tk.revoked).toHaveLength(1)
  })

  it('token vencido é renovado antes de revogar', async () => {
    const id = await connectTiktok()
    await pool.query(`UPDATE channels SET expires_at = now() - interval '1 hour' WHERE id = $1`, [id])
    expect((await remove(id)).json().revoked).toBe(true)
    expect(tk.revoked).toEqual(['tk-novo'])
  })

  it('falha na revogação não impede apagar o token', async () => {
    const id = await connectTiktok()
    tk.revokeFails = true
    expect((await remove(id)).json().revoked).toBe(false)
    expect(await stored(id)).toEqual({ status: 'disabled', credentials_enc: 'v0' })
  })

  it('conta ligada em outro tenant não é revogada; outro tenant não desconecta o canal', async () => {
    const id = await connectTiktok()
    const other = await otherTenant()
    expect((await remove(id, { authorization: `Bearer ${other}` })).statusCode).toBe(404)
    await pool.query(
      `INSERT INTO channels (tenant_id, network, external_id, name, credentials_enc, meta)
       SELECT (SELECT id FROM tenants WHERE name = 'Outro'), network, external_id, name, credentials_enc, meta FROM channels WHERE id = $1`, [id])
    expect((await remove(id)).json().revoked).toBe(false)
    expect(tk.revoked).toEqual([])
    expect((await stored(id)).credentials_enc).toBe('v0')
  })
})
