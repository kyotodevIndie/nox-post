import 'dotenv/config'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app'

// A raiz do endereço responde uma linha em português (antes: "Route GET:/ not found" cru, em inglês).
let pool: pg.Pool
let app: Awaited<ReturnType<typeof buildApp>>
beforeAll(async () => {
  process.env.SECRETS_KEY ??= 'test-0123456789abcdef0123456789abcdef'
  pool = new pg.Pool({ connectionString: process.env.DATABASE_URL })
  app = await buildApp({ pool, logger: false })
})
afterAll(async () => { await app.close(); await pool.end() })

describe('raiz do nox-post', () => {
  it('GET / responde 200 com uma linha em português, sem versão nem dado interno', async () => {
    const r = await app.inject({ method: 'GET', url: '/' })
    expect(r.statusCode).toBe(200)
    expect(r.headers['content-type']).toContain('text/plain')
    expect(r.body).toBe('nox-post: serviço interno da NoxLabs')
    expect(r.body).not.toMatch(/\d|version|fastify|node|postgres/i)
    expect(r.headers['x-powered-by']).toBeUndefined()
  })
  it('as outras rotas desconhecidas seguem em 404 em português', async () => {
    const r = await app.inject({ method: 'GET', url: '/nao-existe' })
    expect(r.statusCode).toBe(404)
    expect(r.json().error.code).toBe('NOT_FOUND')
    expect(r.body).not.toMatch(/Route|not found/i)
  })
})
