import 'dotenv/config'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../src/app'
import { AuthFailureLimiter } from '../../src/security/authFailures'

// Teto para chave inválida por IP: depois de N chaves erradas em 1 minuto o IP leva 429 antes de consultar o banco.
const ADMIN = 'test-admin-0123456789abcdef0123456789abcdef'
const MAX = 5
let pool: pg.Pool
let app: Awaited<ReturnType<typeof buildApp>>
let key: string
const get = (remoteAddress: string, token: string, url = '/v1/channels') =>
  app.inject({ method: 'GET', url, remoteAddress, headers: { authorization: `Bearer ${token}` } })

beforeAll(async () => {
  process.env.ADMIN_TOKEN = ADMIN
  process.env.SECRETS_KEY ??= 'test-0123456789abcdef0123456789abcdef'
  pool = new pg.Pool({ connectionString: process.env.DATABASE_URL })
})
afterAll(async () => { await pool.end() })
beforeEach(async () => {
  await app?.close()
  app = await buildApp({ pool, logger: false, authFailMax: MAX })
  await pool.query('TRUNCATE outbound_events, posts, media, channels, oauth_states, tenants CASCADE')
  const r = await app.inject({ method: 'POST', url: '/admin/tenants', remoteAddress: '10.9.9.9', headers: { authorization: `Bearer ${ADMIN}` }, payload: { name: 'App' } })
  expect(r.statusCode).toBe(201)
  key = r.json().apiKey
})

describe('teto para chave inválida por IP', () => {
  it(`depois de ${MAX} chaves inválidas o IP leva 429 antes de consultar o banco; a chave válida desse IP também espera`, async () => {
    for (let i = 0; i < MAX; i++) expect((await get('10.0.0.1', `pnox_inventada_${i}`)).statusCode).toBe(401)
    const spy = vi.spyOn(pool, 'query')
    const blocked = await get('10.0.0.1', `pnox_inventada_outra`)
    expect([blocked.statusCode, blocked.json().error.code]).toEqual([429, 'RATE_LIMITED'])
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
    // chave que nunca acertou neste processo, vinda do IP bloqueado, também espera (até a próxima vaga de 5 s)
    expect((await get('10.0.0.1', key)).statusCode).toBe(429)
  })

  it('IP bloqueado e cache vazio (reinício, ou produto que posta de hora em hora): a chave válida entra em até 5 s; a inventada segue 429', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const t0 = Date.now()
      for (let i = 0; i < MAX; i++) await get('10.0.0.7', `pnox_velha_${i}`)
      expect((await get('10.0.0.7', key)).statusCode).toBe(429)
      vi.setSystemTime(t0 + 5_100)
      const spy = vi.spyOn(pool, 'query')
      expect((await get('10.0.0.7', key)).statusCode).toBe(200) // a vaga de 1 pedido por IP
      expect(spy).toHaveBeenCalled()
      spy.mockClear()
      expect((await get('10.0.0.7', 'pnox_velha_retry')).statusCode).toBe(429) // sem vaga: nem chega ao banco
      expect(spy).not.toHaveBeenCalled()
      spy.mockRestore()
      expect((await get('10.0.0.7', key)).statusCode).toBe(200) // já no cache
      // vaga com chave inventada: chega ao banco, leva 401 e a próxima vaga só 5 s depois
      vi.setSystemTime(t0 + 10_200)
      expect((await get('10.0.0.7', 'pnox_outra_velha')).statusCode).toBe(401)
      expect((await get('10.0.0.7', 'pnox_outra_velha2')).statusCode).toBe(429)
    } finally { vi.useRealTimers() }
  })

  it('IP bloqueado e a chave velha repetida a cada 100 ms: ela não gasta a vaga de 5 s, e a chave boa entra dentro de 5 s', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const t0 = Date.now()
      for (let i = 0; i < MAX; i++) await get('10.0.1.1', `pnox_velha_${i}`)
      expect((await get('10.0.1.1', 'pnox_velha_0')).statusCode).toBe(429)
      let entrou = -1
      for (let ms = 100; ms <= 5_100 && entrou < 0; ms += 100) {
        vi.setSystemTime(t0 + ms)
        // o produto mal configurado insiste na chave velha; o bom tenta logo depois, a cada passo
        expect((await get('10.0.1.1', 'pnox_velha_0')).statusCode, `a chave velha em +${ms} ms deve levar 429, sem consultar o banco`).toBe(429)
        if ((await get('10.0.1.1', key)).statusCode === 200) entrou = ms
      }
      expect(entrou, 'a chave boa não entrou').toBeGreaterThan(0)
      expect(entrou).toBeLessThanOrEqual(5_100)
    } finally { vi.useRealTimers() }
  })

  it('a chave velha sabida só vale por alguns minutos e continua dando 401 (sem dizer se existe) com o IP livre', () => {
    const l = new AuthFailureLimiter(2, 60_000, 600_000, 5_000, 300_000)
    l.rejected('pnox_velha', 1000)
    expect([l.isRejected('pnox_velha', 1001), l.isRejected('pnox_outra', 1001)]).toEqual([true, false])
    expect(l.isRejected('pnox_velha', 301_001)).toBe(false)
    // chave que passou a valer sai da lista de recusadas
    l.rejected('pnox_nova', 2000); l.accepted('pnox_nova', 2001)
    expect(l.isRejected('pnox_nova', 2002)).toBe(false)
  })

  it('chave válida recente do mesmo IP passa enquanto uma chave errada desse IP está bloqueada (produtos dividem o IP)', async () => {
    expect((await get('10.0.0.6', key)).statusCode).toBe(200)
    for (let i = 0; i < MAX; i++) await get('10.0.0.6', `pnox_velha_${i}`)
    expect((await get('10.0.0.6', 'pnox_velha_retry')).statusCode).toBe(429)
    expect((await get('10.0.0.6', key)).statusCode).toBe(200)
    // chave revogada/inexistente continua barrada, e a chave boa não vale para outro valor
    expect((await get('10.0.0.6', key + 'x')).statusCode).toBe(429)
  })

  it('chave válida de outro IP não é afetada (e continua válida no IP que não errou)', async () => {
    for (let i = 0; i < MAX + 3; i++) await get('10.0.0.1', `pnox_inventada_${i}`)
    expect((await get('10.0.0.2', key)).statusCode).toBe(200)
    expect((await get('10.0.0.2', 'pnox_errada')).statusCode).toBe(401)
  })

  it('acertos não contam: muitos pedidos válidos não travam o IP', async () => {
    for (let i = 0; i < MAX * 3; i++) expect((await get('10.0.0.3', key)).statusCode).toBe(200)
  })

  it('vale também para o token de admin, e as duas portas dividem o mesmo teto do IP', async () => {
    for (let i = 0; i < MAX - 1; i++) expect((await get('10.0.0.4', `errado-${i}`, '/admin/tenants')).statusCode).toBe(401)
    expect((await get('10.0.0.4', 'pnox_errada')).statusCode).toBe(401)
    const spy = vi.spyOn(pool, 'query')
    expect([(await get('10.0.0.4', ADMIN, '/admin/tenants')).statusCode, (await get('10.0.0.4', 'outro-errado', '/admin/tenants')).statusCode]).toEqual([429, 429])
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
    expect((await get('10.0.0.5', ADMIN, '/admin/tenants')).statusCode).toBe(200)
  })

  it('a janela vence: passado 1 minuto o IP volta a ser atendido', () => {
    const l = new AuthFailureLimiter(2, 60_000)
    l.fail('ip', 1000); l.fail('ip', 1001)
    expect(l.blocked('ip', 1002)).toBe(true)
    expect(l.blocked('ip', 61_002)).toBe(false)
    l.fail('ip', 61_003)
    expect(l.blocked('ip', 61_004)).toBe(false)
  })
})
