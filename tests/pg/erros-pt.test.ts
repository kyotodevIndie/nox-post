import 'dotenv/config'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app'

// Erros que o próprio Fastify gera saem em português, com código estável e sem vazar o texto em inglês do framework.
const ADMIN = 'test-admin-0123456789abcdef0123456789abcdef'
let pool: pg.Pool
let app: Awaited<ReturnType<typeof buildApp>>
let key: string
const EN = /\b(Route|not found|Unexpected|Request body|Unsupported|Media Type|Rate limit|Bad Request|invalid|JSON|Body|too large|Content-Type)\b/i

beforeAll(async () => {
  process.env.ADMIN_TOKEN = ADMIN
  process.env.SECRETS_KEY ??= 'test-0123456789abcdef0123456789abcdef'
  pool = new pg.Pool({ connectionString: process.env.DATABASE_URL })
  app = await buildApp({ pool, logger: false })
  await pool.query('TRUNCATE outbound_events, posts, media, channels, oauth_states, tenants CASCADE')
  key = (await app.inject({ method: 'POST', url: '/admin/tenants', headers: { authorization: `Bearer ${ADMIN}` }, payload: { name: 'App' } })).json().apiKey
})
afterAll(async () => { await app.close(); await pool.end() })

const auth = () => ({ authorization: `Bearer ${key}` })
const expectPt = (res: { statusCode: number; json: () => any; body: string }, status: number, code: string, message: string) => {
  expect([res.statusCode, res.json().error.code, res.json().error.message]).toEqual([status, code, message])
  expect(res.body).not.toMatch(EN)
}

describe('erros do Fastify em português', () => {
  it('rota que não existe: 404 NOT_FOUND', async () => {
    expectPt(await app.inject({ method: 'GET', url: '/v1/nao-existe', headers: auth() }), 404, 'NOT_FOUND', 'Endereço não encontrado.')
    expectPt(await app.inject({ method: 'POST', url: '/nada' }), 404, 'NOT_FOUND', 'Endereço não encontrado.')
  })

  it('JSON quebrado: 400, sem o "Unexpected token" do framework', async () => {
    const res = await app.inject({ method: 'POST', url: '/v1/posts', headers: { ...auth(), 'content-type': 'application/json' }, payload: '{"text": ' })
    expect(res.statusCode).toBe(400)
    expect(res.json().error.message).toBe('Pedido inválido.')
    expect(res.body).not.toMatch(EN)
  })

  it('corpo acima do limite: 413', async () => {
    const res = await app.inject({ method: 'POST', url: '/v1/posts', headers: { ...auth(), 'content-type': 'application/json' }, payload: JSON.stringify({ text: 'x'.repeat(1024 * 1024 + 10) }) })
    expect(res.statusCode).toBe(413)
    expect(res.json().error.message).toBe('Conteúdo grande demais.')
    expect(res.body).not.toMatch(EN)
  })

  it('limite de pedidos por minuto: 429 RATE_LIMITED em português', async () => {
    const limited = await buildApp({ pool, logger: false })
    let last: any
    for (let i = 0; i < 605; i++) last = await limited.inject({ method: 'GET', url: '/favicon.ico', remoteAddress: '10.7.7.7' })
    await limited.close()
    expectPt(last, 429, 'RATE_LIMITED', 'Muitas tentativas. Tente de novo em instantes.')
  })

  it('os erros do próprio app continuam como eram (validação e domínio)', async () => {
    const v = await app.inject({ method: 'POST', url: '/v1/posts', headers: { ...auth(), 'content-type': 'application/json' }, payload: {} })
    expect([v.statusCode, v.json().error.code]).toEqual([400, 'VALIDATION'])
    expect((await app.inject({ method: 'GET', url: '/v1/channels', headers: { authorization: 'Bearer x' } })).json().error.message).toBe('chave de API inválida')
  })
})
