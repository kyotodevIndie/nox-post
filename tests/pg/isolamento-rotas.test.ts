import 'dotenv/config'
import pg from 'pg'
import { Readable } from 'node:stream'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app'
import { ProviderError } from '../../src/lib/errors'
import { setProviders } from '../../src/providers'
import type { Provider } from '../../src/providers/types'
import { publishDue } from '../../src/services/publisher'

// Isolamento entre tenants em TODA rota com :id (posts, mídia, métricas, retry, TikTok e canais): o tenant B recebe 404
// nas rotas do tenant A, nada muda em A e nenhuma rede é chamada. Rota nova com :id sem linha na tabela reprova.
// Postgres de verdade (DATABASE_URL); redes falsas que contam as chamadas.

const ADMIN = 'test-admin-0123456789abcdef0123456789abcdef'
const log = { warn: () => {} }
const calls = { publish: [] as string[], creator: [] as string[], revoke: [] as string[], other: 0 }

const fb: Provider = {
  network: 'facebook', label: 'Falso', requiredEnv: [],
  authUrl: ({ state }) => ({ url: `https://rede.test/auth?state=${state}` }),
  async connect() { return [{ externalId: 'pg1', name: 'Página A', credentials: { accessToken: 'tok-a' }, expiresAt: null }] },
  async refresh(c) { calls.other++; return { credentials: c, expiresAt: null } },
  async revoke() { calls.revoke.push('fb') },
  validate: () => null,
  async publish(_c, _creds, post) {
    calls.publish.push(post.text)
    if (post.text === 'falha') throw new ProviderError('fatal', 'a rede recusou')
    return { status: 'published', remoteId: 'R1', remoteUrl: null }
  },
}
const tk: Provider = {
  network: 'tiktok', label: 'TikTok falso', requiredEnv: [],
  authUrl: ({ state }) => ({ url: `https://tiktok.test/auth?state=${state}` }),
  async connect() { return [{ externalId: 'tk1', name: 'Conta TikTok', credentials: { accessToken: 'tk-tok' }, expiresAt: null }] },
  async revoke() { calls.revoke.push('tk') },
  validate: () => null,
  async publish() { calls.publish.push('tk'); return { status: 'published', remoteId: 'x', remoteUrl: null } },
  async creatorInfo() { calls.creator.push('tk'); return { nickname: 'cafe' } as any },
}

let pool: pg.Pool
let app: Awaited<ReturnType<typeof buildApp>>
let keyA: string, keyB: string
const hdr = (k: string) => ({ authorization: `Bearer ${k}` })
const ids = {} as { fbChannel: string; tkChannel: string; scheduled: string; failed: string; published: string; media: string }

async function newTenant(name: string) {
  const r = await app.inject({ method: 'POST', url: '/admin/tenants', headers: { authorization: `Bearer ${ADMIN}` }, payload: { name, oauthReturnUrl: 'https://suite.test/canais' } })
  expect(r.statusCode).toBe(201)
  return r.json().apiKey as string
}
async function connect(key: string, network: string) {
  const start = await app.inject({ method: 'POST', url: '/v1/channels/connect', headers: hdr(key), payload: { network } })
  const st = new URL(start.json().url).searchParams.get('state')!
  const cb = await app.inject({ method: 'GET', url: `/oauth/${network}/callback?code=abc&state=${st}` })
  expect(cb.statusCode).toBe(302)
  return new URL(cb.headers.location as string).searchParams.get('channels')!.split(',')[0]!
}
const post = async (key: string, payload: any) => (await app.inject({ method: 'POST', url: '/v1/posts', headers: hdr(key), payload })).json().post.id as string

beforeAll(async () => {
  process.env.ADMIN_TOKEN = ADMIN
  process.env.SECRETS_KEY ??= 'test-0123456789abcdef0123456789abcdef'
  process.env.PUBLIC_URL = 'https://api.test'
  process.env.MEDIA_DIR = mkdtempSync(join(tmpdir(), 'nox-post-media-'))
  setProviders([fb, tk])
  pool = new pg.Pool({ connectionString: process.env.DATABASE_URL })
  app = await buildApp({ pool, logger: false })
})
afterAll(async () => { await app.close(); await pool.end() })

beforeEach(async () => {
  await pool.query('TRUNCATE outbound_events, posts, media, channels, oauth_states, tenants CASCADE')
  Object.assign(calls, { publish: [], creator: [], revoke: [], other: 0 })
  keyA = await newTenant('App A')
  keyB = await newTenant('App B')
  ids.fbChannel = await connect(keyA, 'facebook')
  ids.tkChannel = await connect(keyA, 'tiktok')
  const future = new Date(Date.now() + 86400_000).toISOString()
  ids.scheduled = await post(keyA, { channelId: ids.fbChannel, text: 'amanhã', scheduledAt: future })
  ids.failed = await post(keyA, { channelId: ids.fbChannel, text: 'falha' })
  ids.published = await post(keyA, { channelId: ids.fbChannel, text: 'ok' })
  await publishDue(pool as any, log)
  const up = await app.inject({ method: 'PUT', url: '/v1/media?filename=foto.png', headers: { ...hdr(keyA), 'content-type': 'application/octet-stream' }, payload: Readable.from([Buffer.from('0123456789')]) })
  expect(up.statusCode).toBe(201)
  ids.media = up.json().media.id
  const st = (id: string) => pool.query('SELECT status FROM posts WHERE id = $1', [id]).then((r) => r.rows[0].status)
  expect([await st(ids.scheduled), await st(ids.failed), await st(ids.published)]).toEqual(['scheduled', 'failed', 'published'])
  Object.assign(calls, { publish: [], creator: [], revoke: [], other: 0 })
})

const TABLES = ['tenants', 'channels', 'posts', 'media', 'post_metrics', 'outbound_events']
async function snapshot() {
  const out: Record<string, string> = {}
  for (const t of TABLES) out[t] = JSON.stringify((await pool.query(`SELECT to_jsonb(t) AS j FROM ${t} t ORDER BY to_jsonb(t)::text`)).rows.map((r) => r.j))
  return out
}

// [método, rota, quem é o :id] — o corpo vale para quem exige um
const ROUTES: [string, string, keyof typeof ids, any?][] = [
  ['GET', '/v1/channels/:id', 'fbChannel'],
  ['PATCH', '/v1/channels/:id', 'fbChannel', { ref: 'invasor' }],
  ['DELETE', '/v1/channels/:id', 'fbChannel'],
  ['GET', '/v1/channels/:id/tiktok-creator', 'tkChannel'],
  ['GET', '/v1/posts/:id', 'scheduled'],
  ['PATCH', '/v1/posts/:id', 'scheduled', { text: 'trocado pelo B' }],
  ['DELETE', '/v1/posts/:id', 'scheduled'],
  ['POST', '/v1/posts/:id/retry', 'failed', {}],
  ['GET', '/v1/posts/:id/metrics', 'published'],
  ['DELETE', '/v1/media/:id', 'media'],
]

describe('isolamento entre tenants nas rotas com :id', () => {
  it.each(ROUTES)('%s %s: o tenant B recebe 404, nada muda em A e nenhuma rede é chamada', async (method, route, who, payload) => {
    const before = await snapshot()
    const res = await app.inject({ method: method as any, url: route.replace(':id', ids[who]), headers: hdr(keyB), ...(payload ? { payload } : {}) })
    expect(res.statusCode).toBe(404)
    expect(res.body).not.toContain(ids[who] === ids.media ? 'foto.png' : 'Página A')
    expect(await snapshot()).toEqual(before)
    expect(calls).toEqual({ publish: [], creator: [], revoke: [], other: 0 })
    expect(existsSync(join(process.env.MEDIA_DIR!, ids.media))).toBe(true)
  })

  it('B não vê nada de A nas listas e não posta no canal de A', async () => {
    expect((await app.inject({ method: 'GET', url: '/v1/posts', headers: hdr(keyB) })).json().posts).toEqual([])
    expect((await app.inject({ method: 'GET', url: '/v1/channels', headers: hdr(keyB) })).json().channels).toEqual([])
    const before = await snapshot()
    const res = await app.inject({ method: 'POST', url: '/v1/posts', headers: hdr(keyB), payload: { channelId: ids.fbChannel, text: 'no canal do vizinho' } })
    expect([res.statusCode, res.json().error.code]).toEqual([404, 'CHANNEL_NOT_FOUND'])
    expect(await snapshot()).toEqual(before)
    expect(calls.publish).toEqual([])
  })

  it('controle: A continua alcançando as próprias rotas (o 404 do B não é rota quebrada)', async () => {
    const get = (url: string) => app.inject({ method: 'GET', url, headers: hdr(keyA) })
    expect((await get(`/v1/posts/${ids.scheduled}`)).statusCode).toBe(200)
    expect((await get(`/v1/posts/${ids.published}/metrics`)).statusCode).toBe(200)
    expect((await get(`/v1/channels/${ids.fbChannel}`)).statusCode).toBe(200)
    expect((await get(`/v1/channels/${ids.tkChannel}/tiktok-creator`)).statusCode).toBe(200)
    expect((await app.inject({ method: 'PATCH', url: `/v1/posts/${ids.scheduled}`, headers: hdr(keyA), payload: { text: 'editado' } })).statusCode).toBe(200)
    expect((await app.inject({ method: 'POST', url: `/v1/posts/${ids.failed}/retry`, headers: hdr(keyA), payload: {} })).statusCode).toBe(200)
    expect((await app.inject({ method: 'DELETE', url: `/v1/posts/${ids.scheduled}`, headers: hdr(keyA) })).statusCode).toBe(200)
    expect((await app.inject({ method: 'DELETE', url: `/v1/media/${ids.media}`, headers: hdr(keyA) })).statusCode).toBe(204)
  })

  it('rota nova com :id sem linha na tabela reprova', () => {
    const src = readFileSync(join(__dirname, '../../src/routes/api.ts'), 'utf8')
    const found = [...src.matchAll(/app\.(get|post|patch|delete|put)\('(\/v1\/[^']*:id[^']*)'/g)].map((m) => `${m[1]!.toUpperCase()} ${m[2]}`)
    expect(found.length).toBeGreaterThan(0)
    expect(found.sort()).toEqual(ROUTES.map(([m, r]) => `${m} ${r}`).sort())
  })
})
