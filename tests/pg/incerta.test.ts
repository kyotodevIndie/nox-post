import 'dotenv/config'
import pg from 'pg'
import { mkdtempSync } from 'node:fs'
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
const st = { publish: 0, refresh: 0, revoked: false, publishError: null as ProviderError | null, delay: 0 }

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
  async publish() {
    st.publish++
    if (st.delay) await new Promise((r) => setTimeout(r, st.delay))
    if (st.revoked) throw new ProviderError('reauth', 'token revogado pelo usuário')
    if (st.publishError) throw st.publishError
    return { status: 'published', remoteId: `R${st.publish}`, remoteUrl: null }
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
  Object.assign(st, { publish: 0, refresh: 0, revoked: false, publishError: null, delay: 0 })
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
})
