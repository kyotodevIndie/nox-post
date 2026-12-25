import 'dotenv/config'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app'
import { ProviderError } from '../../src/lib/errors'
import { setProviders } from '../../src/providers'
import type { Provider } from '../../src/providers/types'
import { openJson, sealJson } from '../../src/security/secretBox'
import { refreshExpiring } from '../../src/services/channels'
import { STUCK_MIN, failStuck } from '../../src/services/publisher'

// Manutenção do worker contra um Postgres de verdade: post preso em 'publishing' e renovação de token. Sem rede.

const ADMIN = 'test-admin-0123456789abcdef0123456789abcdef'
const log = { warn: () => {} }
const calls: string[] = []
const mk = (network: string, refresh?: Provider['refresh']): Provider => ({
  network: network as any, label: network, requiredEnv: [], validate: () => null,
  async publish() { return { status: 'published', remoteId: 'x', remoteUrl: null } },
  ...(refresh ? { refresh } : {}),
})
const good = mk('facebook', async (creds) => { calls.push(`ok:${creds.accessToken}`); return { credentials: { ...creds, accessToken: 'novo' }, expiresAt: new Date(Date.now() + 86_400_000) } })
const broken = mk('linkedin', async () => { calls.push('quebra'); throw new ProviderError('transient', 'a rede caiu') })
const noRefresh = mk('telegram')

let pool: pg.Pool
let app: Awaited<ReturnType<typeof buildApp>>
let tenantId: string

beforeAll(async () => {
  process.env.ADMIN_TOKEN = ADMIN
  process.env.SECRETS_KEY ??= 'test-0123456789abcdef0123456789abcdef'
  process.env.PUBLIC_URL = 'https://api.test'
  setProviders([good, broken, noRefresh])
  pool = new pg.Pool({ connectionString: process.env.DATABASE_URL })
  app = await buildApp({ pool, logger: false })
})
afterAll(async () => {
  await app.close()
  await pool.end()
})
beforeEach(async () => {
  calls.length = 0
  await pool.query('TRUNCATE outbound_events, posts, media, channels, oauth_states, tenants CASCADE')
  const r = await app.inject({ method: 'POST', url: '/admin/tenants', headers: { authorization: `Bearer ${ADMIN}` },
    payload: { name: 'Suíte', webhookUrl: 'https://suite.test/hook', oauthReturnUrl: 'https://suite.test/canais' } })
  expect(r.statusCode).toBe(201)
  tenantId = (await pool.query('SELECT id FROM tenants')).rows[0].id
})

async function addChannel(network: string, externalId: string, expiresInMin: number | null, status = 'active') {
  const r = await pool.query(
    `INSERT INTO channels (tenant_id, network, external_id, name, credentials_enc, expires_at, status)
     VALUES ($1, $2, $3, $3, $4, ${expiresInMin === null ? 'NULL' : `now() + make_interval(mins => ${expiresInMin})`}, $5) RETURNING id`,
    [tenantId, network, externalId, sealJson({ accessToken: `velho-${externalId}`, refreshToken: 'r' }), status])
  return r.rows[0].id as string
}
const channel = async (id: string) => (await pool.query('SELECT * FROM channels WHERE id = $1', [id])).rows[0]
const token = async (id: string) => openJson<{ accessToken: string }>((await channel(id)).credentials_enc).accessToken

describe('post preso em publishing', () => {
  async function addPost(status: string, startedMinAgo: number | null) {
    const ch = await addChannel('facebook', `c-${Math.random()}`, null)
    const r = await pool.query(
      `INSERT INTO posts (tenant_id, channel_id, text, scheduled_at, status, started_at)
       VALUES ($1, $2, 'oi', now(), $3, ${startedMinAgo === null ? 'NULL' : `now() - make_interval(mins => ${startedMinAgo})`}) RETURNING id`,
      [tenantId, ch, status])
    return r.rows[0].id as string
  }
  const post = async (id: string) => (await pool.query('SELECT status, error FROM posts WHERE id = $1', [id])).rows[0]

  it('mais tempo que o limite vira falha com o aviso de resultado incerto, e o tenant recebe post.failed', async () => {
    const stuck = await addPost('publishing', STUCK_MIN + 1)
    expect(await failStuck(pool as any)).toBe(1)
    expect(await post(stuck)).toEqual({ status: 'failed', error: 'o envio foi interrompido no meio; confira na rede se o post saiu antes de reenviar' })
    const events = (await pool.query(`SELECT type, payload FROM outbound_events`)).rows
    expect(events.map((e) => e.type)).toEqual(['post.failed'])
    expect(events[0].payload.data.post.id).toBe(stuck)
  })

  it('dentro do limite fica como está, sem evento', async () => {
    const fresh = await addPost('publishing', STUCK_MIN - 5)
    expect(await failStuck(pool as any)).toBe(0)
    expect(await post(fresh)).toMatchObject({ status: 'publishing', error: null })
    expect((await pool.query('SELECT 1 FROM outbound_events')).rows).toHaveLength(0)
  })

  it('só olha posts em publishing: agendado, processando e publicado antigos não mudam', async () => {
    const ids = [await addPost('scheduled', null), await addPost('processing', STUCK_MIN + 60), await addPost('published', STUCK_MIN + 60)]
    expect(await failStuck(pool as any)).toBe(0)
    expect((await Promise.all(ids.map(post))).map((p) => p.status)).toEqual(['scheduled', 'processing', 'published'])
  })

  it('numa mesma volta falha só os presos', async () => {
    const stuck = await addPost('publishing', STUCK_MIN + 30)
    const fresh = await addPost('publishing', 1)
    expect(await failStuck(pool as any)).toBe(1)
    expect((await post(stuck)).status).toBe('failed')
    expect((await post(fresh)).status).toBe('publishing')
  })
})

describe('renovação de token em segundo plano', () => {
  it('renova o que vence em menos de 1 hora e guarda o token novo com o novo vencimento', async () => {
    const id = await addChannel('facebook', 'perto', 30)
    expect(await refreshExpiring(pool as any, log)).toBe(1)
    expect(calls).toEqual(['ok:velho-perto'])
    expect(await token(id)).toBe('novo')
    expect(new Date((await channel(id)).expires_at).getTime()).toBeGreaterThan(Date.now() + 23 * 3600_000)
  })

  it('não mexe no que vence só depois de 1 hora, no que não vence, nem em canal que já pede reconexão', async () => {
    const longe = await addChannel('facebook', 'longe', 120)
    const semFim = await addChannel('facebook', 'sem-fim', null)
    const reauth = await addChannel('facebook', 'reauth', 10, 'needs_reauth')
    expect(await refreshExpiring(pool as any, log)).toBe(0)
    expect(calls).toEqual([])
    for (const id of [longe, semFim, reauth]) expect(await token(id)).toMatch(/^velho-/)
  })

  it('rede sem renovação é pulada, sem marcar o canal', async () => {
    const id = await addChannel('telegram', 'sem-refresh', 10)
    expect(await refreshExpiring(pool as any, log)).toBe(0)
    expect(await channel(id)).toMatchObject({ status: 'active', last_error: null })
  })

  it('a falha de um canal não impede a renovação dos outros', async () => {
    const warned: any[] = []
    const ruim = await addChannel('linkedin', 'ruim', 5)
    const bom1 = await addChannel('facebook', 'bom1', 10)
    const bom2 = await addChannel('facebook', 'bom2', 20)
    const n = await refreshExpiring(pool as any, { warn: (...a: any[]) => warned.push(a) })
    expect(n).toBe(2)
    expect(await token(bom1)).toBe('novo')
    expect(await token(bom2)).toBe('novo')
    expect(await token(ruim)).toBe('velho-ruim')
    expect(warned).toHaveLength(1)
    expect(warned[0][0].channel).toBe(ruim)
    // falha passageira não tira o canal do ar
    expect((await channel(ruim)).status).toBe('active')
  })
})
