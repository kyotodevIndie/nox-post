import 'dotenv/config'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../src/app'
import { ProviderError } from '../../src/lib/errors'
import { setProviders } from '../../src/providers'
import type { Provider } from '../../src/providers/types'
import { CONNECT_DENIED, CONNECT_NETWORK, finishConnect } from '../../src/services/channels'

// Tela de conexão de canal: a pessoa (e o cliente do tenant, pela returnUrl) vê uma frase curta em português; o texto cru
// da Meta/Google fica só no log, e a returnUrl leva um `code` curto. Nenhuma rede real é chamada.
const ADMIN = 'test-admin-0123456789abcdef0123456789abcdef'
const RAW = 'OAuthException: (#200) The user denied your request at graph.facebook.com/v19.0/oauth/access_token'
let connectError: ProviderError | null = null
const fake: Provider = {
  network: 'facebook', label: 'Falso', requiredEnv: [],
  authUrl: ({ state }) => ({ url: `https://rede.test/auth?state=${state}` }),
  async connect() {
    if (connectError) throw connectError
    return [{ externalId: 'pg1', name: 'Página 1', credentials: { accessToken: 't' }, expiresAt: null }]
  },
  validate: () => null,
  async publish() { return { status: 'published', remoteId: 'x', remoteUrl: null } },
}

let pool: pg.Pool
let app: Awaited<ReturnType<typeof buildApp>>
let key: string
const auth = () => ({ authorization: `Bearer ${key}` })
async function startState(returnUrl?: string) {
  const r = await app.inject({ method: 'POST', url: '/v1/channels/connect', headers: auth(), payload: { network: 'facebook', ...(returnUrl && { returnUrl }) } })
  return new URL(r.json().url).searchParams.get('state')!
}
const cb = (qs: string) => app.inject({ method: 'GET', url: `/oauth/facebook/callback?${qs}` })
const back = (res: { headers: any }) => new URL(res.headers.location as string).searchParams

beforeAll(async () => {
  process.env.ADMIN_TOKEN = ADMIN
  process.env.SECRETS_KEY ??= 'test-0123456789abcdef0123456789abcdef'
  process.env.PUBLIC_URL = 'https://api.test'
  setProviders([fake])
  pool = new pg.Pool({ connectionString: process.env.DATABASE_URL })
  app = await buildApp({ pool, logger: false })
})
afterAll(async () => { await app.close(); await pool.end() })
beforeEach(async () => {
  connectError = null
  await pool.query('TRUNCATE outbound_events, posts, media, channels, oauth_states, tenants CASCADE')
  key = (await app.inject({ method: 'POST', url: '/admin/tenants', headers: { authorization: `Bearer ${ADMIN}` }, payload: { name: 'App', oauthReturnUrl: 'https://suite.test/canais' } })).json().apiKey
})

describe('conexão de canal: erro da rede em português', () => {
  it('recusa ou cancelamento na rede: frase curta, code access_denied, sem o texto em inglês', async () => {
    const res = await cb(`state=${await startState()}&error=access_denied&error_description=${encodeURIComponent(RAW)}`)
    expect(res.statusCode).toBe(302)
    const q = back(res)
    expect([q.get('status'), q.get('error'), q.get('code')]).toEqual(['error', CONNECT_DENIED, 'access_denied'])
    expect(res.headers.location).not.toMatch(/OAuthException|graph\.facebook|denied your request/i)
  })

  it('a rede falhou ao trocar o código: A rede não respondeu agora, code provider_transient; o cru não chega ao cliente', async () => {
    connectError = new ProviderError('transient', `facebook: ${RAW}`, '{"error":{"message":"x"}}')
    const res = await cb(`state=${await startState()}&code=abc`)
    const q = back(res)
    expect([q.get('status'), q.get('error'), q.get('code')]).toEqual(['error', CONNECT_NETWORK, 'provider_transient'])
    expect(res.headers.location).not.toMatch(/OAuthException|graph\.facebook|facebook:/i)
    expect((await pool.query('SELECT 1 FROM channels')).rowCount).toBe(0)
  })

  it('a rede pede nova autorização (reauth): trata como permissão negada', async () => {
    connectError = new ProviderError('reauth', 'token inválido do graph')
    const q = back(await cb(`state=${await startState()}&code=abc`))
    expect([q.get('error'), q.get('code')]).toEqual([CONNECT_DENIED, 'provider_reauth'])
  })

  it('sem returnUrl, a página "Não deu para conectar" mostra a frase em português', async () => {
    await pool.query(`UPDATE tenants SET oauth_return_url = NULL`)
    connectError = new ProviderError('fatal', RAW)
    const res = await cb(`state=${await startState()}&code=abc`)
    expect(res.statusCode).toBe(200)
    expect(res.body).toContain(CONNECT_NETWORK)
    expect(res.body).not.toMatch(/OAuthException|graph\.facebook/i)
    const denied = await cb(`state=${await startState()}&error=access_denied&error_description=${encodeURIComponent(RAW)}`)
    expect(denied.body).toContain(CONNECT_DENIED)
    expect(denied.body).not.toMatch(/denied your request/i)
  })

  it('o code da rede só passa se parecer um código; texto livre vira unknown', async () => {
    const q = back(await cb(`state=${await startState()}&error=${encodeURIComponent('<script>alert(1)</script> muito texto livre')}`))
    expect([q.get('error'), q.get('code')]).toEqual([CONNECT_DENIED, 'unknown'])
  })

  it('o texto cru da rede vai para o log', async () => {
    const log = { warn: vi.fn() }
    connectError = new ProviderError('transient', RAW)
    const state = await startState()
    const r = await finishConnect(pool as any, 'facebook', { state, code: 'abc' }, log)
    expect(r.error).toBe(CONNECT_NETWORK)
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ kind: 'transient', reason: expect.stringContaining('OAuthException') }), expect.any(String))
  })

  it('conexão que dá certo continua igual', async () => {
    const q = back(await cb(`state=${await startState()}&code=abc`))
    expect(q.get('status')).toBe('ok')
    expect(q.get('code')).toBeNull()
  })
})
