import type { FastifyReply, FastifyRequest } from 'fastify'
import { AppError } from './lib/errors'
import { AuthFailureLimiter } from './security/authFailures'
import { safeEqual } from './security/signature'
import { tenantByKey } from './services/tenants'

declare module 'fastify' {
  interface FastifyRequest { tenant: any }
  interface FastifyInstance { authFails: AuthFailureLimiter }
}

const tooMany = () => new AppError(429, 'RATE_LIMITED', 'Muitas tentativas com chave inválida; tente novamente em instantes')

const bearer = (req: FastifyRequest) => {
  const h = req.headers.authorization
  return typeof h === 'string' && h.startsWith('Bearer ') ? h.slice(7).trim() : undefined
}

/** Authorization: Bearer pnox_... (chave do tenant). */
export async function requireTenant(req: FastifyRequest, _reply: FastifyReply) {
  const fails = req.server.authFails
  const key = bearer(req)
  if (fails.blocked(req.ip) && !(key && fails.isAccepted(key)) && !fails.probe(req.ip)) throw tooMany()
  const tenant = key ? await tenantByKey(req.server.db, key) : null
  if (!tenant) { fails.fail(req.ip); throw new AppError(401, 'UNAUTHORIZED', 'chave de API inválida') }
  fails.accepted(key!)
  req.tenant = tenant
}

/** Authorization: Bearer <ADMIN_TOKEN> (só para criar e gerenciar tenants). */
export async function requireAdmin(req: FastifyRequest, _reply: FastifyReply) {
  const token = process.env.ADMIN_TOKEN
  if (!token || token.length < 32) throw new AppError(503, 'ADMIN_DISABLED', 'ADMIN_TOKEN não configurado')
  const fails = req.server.authFails
  if (fails.blocked(req.ip)) throw tooMany()
  if (!safeEqual(token, bearer(req))) { fails.fail(req.ip); throw new AppError(401, 'UNAUTHORIZED', 'token de admin inválido') }
}
