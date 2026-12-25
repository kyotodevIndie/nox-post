import 'dotenv/config'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app'
import { MAX_ATTEMPTS, backoffSeconds, deliverDue, type FetchLike } from '../../src/services/outbox'

// Entrega de webhook que falha (outbox) e o reenvio do admin, contra um Postgres de verdade (DATABASE_URL do .env).
// O relógio é simulado pelo `now` de deliverDue; nenhuma rede é chamada.

const ADMIN = 'test-admin-0123456789abcdef0123456789abcdef'
const T0 = new Date('2030-01-01T12:00:00Z')
const at = (secs: number) => new Date(T0.getTime() + secs * 1000)

let pool: pg.Pool
let app: Awaited<ReturnType<typeof buildApp>>
let tenantId: string

beforeAll(async () => {
  process.env.ADMIN_TOKEN = ADMIN
  process.env.SECRETS_KEY ??= 'test-0123456789abcdef0123456789abcdef'
  process.env.PUBLIC_URL = 'https://api.test'
  pool = new pg.Pool({ connectionString: process.env.DATABASE_URL })
  app = await buildApp({ pool, logger: false })
})
afterAll(async () => {
  await app.close()
  await pool.end()
})
beforeEach(async () => {
  await pool.query('TRUNCATE outbound_events, posts, media, channels, oauth_states, tenants CASCADE')
  const r = await app.inject({ method: 'POST', url: '/admin/tenants', headers: { authorization: `Bearer ${ADMIN}` },
    payload: { name: 'Suíte', webhookUrl: 'https://suite.test/hook', oauthReturnUrl: 'https://suite.test/canais' } })
  expect(r.statusCode).toBe(201)
  tenantId = r.json().tenant?.id ?? (await pool.query('SELECT id FROM tenants')).rows[0].id
})

async function addEvent(over: { attempts?: number; status?: string; tenant?: string } = {}) {
  const r = await pool.query(
    `INSERT INTO outbound_events (tenant_id, type, payload, attempts, status, next_attempt_at) VALUES ($1, 'post.published', '{"a":1}', $2, $3, $4) RETURNING id`,
    [over.tenant ?? tenantId, over.attempts ?? 0, over.status ?? 'pending', at(-60)])
  return r.rows[0].id as string
}
const ev = async (id: string) => (await pool.query('SELECT * FROM outbound_events WHERE id = $1', [id])).rows[0]
const status = (code: number): FetchLike => async () => ({ status: code, ok: code >= 200 && code < 300 })
const counting = (inner: FetchLike) => {
  const calls: { url: string; id: string }[] = []
  const fn: FetchLike = async (url, init) => { calls.push({ url, id: init.headers['X-Nox-Event-Id'] }); return inner(url, init) }
  return { fn, calls }
}

describe('outbox: entrega que falha', () => {
  it('resposta 500 deixa o evento pending, soma uma tentativa e espera 30 s, 1 min, 2 min', async () => {
    const id = await addEvent()
    expect(await deliverDue(pool as any, { fetch: status(500), now: () => T0 })).toEqual({ delivered: 0, failed: 1 })
    let e = await ev(id)
    expect(e).toMatchObject({ status: 'pending', attempts: 1, last_status_code: 500, last_error: 'HTTP 500' })
    expect(new Date(e.next_attempt_at)).toEqual(at(30))

    // antes da hora, nada é entregue
    const early = counting(status(500))
    expect(await deliverDue(pool as any, { fetch: early.fn, now: () => at(29) })).toEqual({ delivered: 0, failed: 0 })
    expect(early.calls).toHaveLength(0)

    await deliverDue(pool as any, { fetch: status(500), now: () => at(30) })
    e = await ev(id)
    expect(e).toMatchObject({ status: 'pending', attempts: 2 })
    expect(new Date(e.next_attempt_at)).toEqual(at(30 + 60))

    await deliverDue(pool as any, { fetch: status(502), now: () => at(90) })
    e = await ev(id)
    expect(e).toMatchObject({ status: 'pending', attempts: 3, last_status_code: 502 })
    expect(new Date(e.next_attempt_at)).toEqual(at(90 + 120))
  })

  it('erro de rede também deixa pending e guarda o motivo, sem código de resposta', async () => {
    const id = await addEvent()
    const down: FetchLike = async () => { throw new Error('connect ECONNREFUSED 10.0.0.1:443') }
    expect(await deliverDue(pool as any, { fetch: down, now: () => T0 })).toEqual({ delivered: 0, failed: 1 })
    expect(await ev(id)).toMatchObject({ status: 'pending', attempts: 1, last_status_code: null, last_error: 'connect ECONNREFUSED 10.0.0.1:443' })
  })

  it('depois de uma falha, a entrega que dá certo marca delivered e limpa o erro', async () => {
    const id = await addEvent()
    await deliverDue(pool as any, { fetch: status(500), now: () => T0 })
    expect(await deliverDue(pool as any, { fetch: status(200), now: () => at(30) })).toEqual({ delivered: 1, failed: 0 })
    expect(await ev(id)).toMatchObject({ status: 'delivered', attempts: 2, last_status_code: 200, last_error: null })
  })

  it('a espera dobra a cada tentativa e para em 6 horas', () => {
    expect([1, 2, 3, 4].map(backoffSeconds)).toEqual([30, 60, 120, 240])
    expect(backoffSeconds(MAX_ATTEMPTS)).toBe(6 * 3600)
    expect(backoffSeconds(40)).toBe(6 * 3600)
  })

  it(`na tentativa ${MAX_ATTEMPTS} o evento vira dead e deixa de ser entregue; antes disso segue pending`, async () => {
    const id = await addEvent({ attempts: MAX_ATTEMPTS - 2 })
    await deliverDue(pool as any, { fetch: status(500), now: () => T0 })
    expect(await ev(id)).toMatchObject({ status: 'pending', attempts: MAX_ATTEMPTS - 1 })
    await deliverDue(pool as any, { fetch: status(500), now: () => at(10 * 3600) })
    expect(await ev(id)).toMatchObject({ status: 'dead', attempts: MAX_ATTEMPTS, last_error: 'HTTP 500' })
    const after = counting(status(200))
    expect(await deliverDue(pool as any, { fetch: after.fn, now: () => at(100 * 3600) })).toEqual({ delivered: 0, failed: 0 })
    expect(after.calls).toHaveLength(0)
  })

  it('tenant inativo não chama o fetch e grava o motivo', async () => {
    const id = await addEvent()
    await pool.query('UPDATE tenants SET active = false WHERE id = $1', [tenantId])
    const c = counting(status(200))
    expect(await deliverDue(pool as any, { fetch: c.fn, now: () => T0 })).toEqual({ delivered: 0, failed: 1 })
    expect(c.calls).toHaveLength(0)
    expect(await ev(id)).toMatchObject({ status: 'pending', attempts: 1, last_status_code: null, last_error: 'TENANT_INACTIVE' })
  })

  it('tenant sem URL de webhook não chama o fetch e grava o motivo', async () => {
    const id = await addEvent()
    await pool.query('UPDATE tenants SET webhook_url = NULL WHERE id = $1', [tenantId])
    const c = counting(status(200))
    await deliverDue(pool as any, { fetch: c.fn, now: () => T0 })
    expect(c.calls).toHaveLength(0)
    expect(await ev(id)).toMatchObject({ status: 'pending', attempts: 1, last_error: 'NO_WEBHOOK_URL' })
  })

  it('duas entregas ao mesmo tempo não mandam o mesmo evento duas vezes', async () => {
    const ids = await Promise.all([1, 2, 3, 4, 5, 6].map(() => addEvent()))
    const slow = counting(async () => { await new Promise((r) => setTimeout(r, 80)); return { status: 200, ok: true } })
    const [a, b] = await Promise.all([
      deliverDue(pool as any, { fetch: slow.fn, now: () => T0, limit: 4 }),
      deliverDue(pool as any, { fetch: slow.fn, now: () => T0, limit: 4 }),
    ])
    expect(a.delivered + b.delivered).toBe(6)
    expect(slow.calls).toHaveLength(6)
    expect(new Set(slow.calls.map((c) => c.id))).toEqual(new Set(ids))
    for (const id of ids) expect(await ev(id)).toMatchObject({ status: 'delivered', attempts: 1 })
  })
})

describe('admin: reenviar evento', () => {
  const requeue = (id: string, token: string | null = ADMIN) =>
    app.inject({ method: 'POST', url: `/admin/events/${id}/requeue`, headers: token ? { authorization: `Bearer ${token}` } : {} })

  it('exige o token de admin e não muda nada sem ele', async () => {
    const id = await addEvent({ status: 'dead', attempts: MAX_ATTEMPTS })
    expect((await requeue(id, null)).statusCode).toBe(401)
    expect((await requeue(id, 'token-errado-0123456789abcdef0123456789abcdef')).statusCode).toBe(401)
    expect(await ev(id)).toMatchObject({ status: 'dead', attempts: MAX_ATTEMPTS })
  })

  it('volta o dead para pending com tentativas zeradas, e ele é entregue na volta seguinte', async () => {
    const id = await addEvent({ status: 'dead', attempts: MAX_ATTEMPTS })
    const r = await requeue(id)
    expect(r.statusCode).toBe(200)
    expect(r.json()).toEqual({ ok: true })
    expect(await ev(id)).toMatchObject({ status: 'pending', attempts: 0 })
    expect(await deliverDue(pool as any, { fetch: status(200), now: () => at(3600) })).toEqual({ delivered: 1, failed: 0 })
    expect(await ev(id)).toMatchObject({ status: 'delivered', attempts: 1 })
  })

  it('evento já entregue ou que não existe devolve 404 e não muda nada', async () => {
    const done = await addEvent({ status: 'delivered', attempts: 1 })
    expect((await requeue(done)).statusCode).toBe(404)
    expect(await ev(done)).toMatchObject({ status: 'delivered', attempts: 1 })
    expect((await requeue('11111111-1111-4111-8111-111111111111')).statusCode).toBe(404)
  })
})
