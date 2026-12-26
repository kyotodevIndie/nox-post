import { randomUUID } from 'node:crypto'
import helmet from '@fastify/helmet'
import rateLimit from '@fastify/rate-limit'
import Fastify, { type FastifyInstance } from 'fastify'
import { ZodError } from 'zod'
import { createPool, type Pool } from './lib/db'
import { AppError, frameworkMessage } from './lib/errors'
import { AuthFailureLimiter } from './security/authFailures'
import adminRoutes from './routes/admin'
import apiRoutes from './routes/api'
import publicRoutes from './routes/public'
import { trustProxySetting } from './lib/trustProxy'

declare module 'fastify' {
  interface FastifyInstance { db: Pool }
}

export interface BuildOptions { pool?: Pool; logger?: boolean; /** Chaves inválidas por IP e minuto antes do 429 (padrão 20). */ authFailMax?: number }

/** Monta o app sem escutar porta (server.ts sobe; os testes usam inject). */
export async function buildApp(opts: BuildOptions = {}): Promise<FastifyInstance> {
  const isProd = process.env.NODE_ENV === 'production'
  const app = Fastify({
    trustProxy: trustProxySetting(),
    genReqId: () => randomUUID(),
    bodyLimit: 1024 * 1024,
    logger: opts.logger === false ? false : isProd ? { level: 'warn' } : { level: process.env.LOG_LEVEL ?? 'info' },
  })

  // Upload de mídia chega cru (qualquer content-type que não seja JSON): a rota lê o stream direto.
  app.addContentTypeParser('*', (_req, _payload, done) => done(null))

  await app.register(helmet, { contentSecurityPolicy: false, crossOriginResourcePolicy: { policy: 'cross-origin' } })
  await app.register(rateLimit, { global: true, max: 600, timeWindow: '1 minute' })

  const pool = opts.pool ?? createPool({ connectionString: process.env.DATABASE_URL, max: Number(process.env.PG_POOL_MAX ?? 10) }, app.log)
  app.decorate('db', pool)
  app.decorate('authFails', new AuthFailureLimiter(opts.authFailMax ?? 20))
  if (!opts.pool) app.addHook('onClose', async () => { await pool.end() })

  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof AppError) return reply.status(err.status).send({ error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } })
    if (err instanceof ZodError) {
      return reply.status(400).send({ error: { code: 'VALIDATION', message: 'dados inválidos', details: { issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) } } })
    }
    // Erro do próprio Fastify (JSON quebrado, corpo grande, tipo de conteúdo, limite de pedidos): mensagem em português;
    // o detalhe em inglês do framework fica só no log.
    if (err.statusCode && err.statusCode >= 400 && err.statusCode < 500) {
      req.log.info({ err }, 'erro do framework')
      return reply.status(err.statusCode).send({ error: { code: err.statusCode === 429 ? 'RATE_LIMITED' : err.code ?? 'BAD_REQUEST', message: frameworkMessage(err.statusCode) } })
    }
    req.log.error({ err }, 'erro interno')
    return reply.status(500).send({ error: { code: 'INTERNAL', message: 'erro interno' } })
  })

  app.setNotFoundHandler((_req, reply) => reply.status(404).send({ error: { code: 'NOT_FOUND', message: frameworkMessage(404) } }))

  // A raiz do endereço (quem abre no navegador): uma linha, sem versão nem dado interno. As outras rotas desconhecidas dão o 404 acima.
  app.get('/', async (_req, reply) => reply.type('text/plain; charset=utf-8').send('nox-post: serviço interno da NoxLabs'))

  await app.register(publicRoutes)
  await app.register(adminRoutes)
  await app.register(apiRoutes)
  return app
}
