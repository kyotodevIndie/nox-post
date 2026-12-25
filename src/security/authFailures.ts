/**
 * Tentativas com chave ou token inválido por IP (memória do processo): acima de `max` por janela, o pedido leva 429
 * antes de consultar o banco. Fecha o desvio do limite global, que conta por IP mas deixa cada chave inventada
 * custar uma consulta ao banco. Mesmo molde do `AuthFailureLimiter` do nox-pay.
 *
 * Todos os produtos chamam o nox-post do mesmo IP: um produto com chave velha em retry não pode derrubar os outros.
 * Por isso chave que acertou há pouco (guardada só pelo hash, na memória) continua passando com o IP bloqueado; a
 * chave inventada segue barrada antes do banco.
 */
import { createHash } from 'node:crypto'

export class AuthFailureLimiter {
  private hits = new Map<string, { n: number; reset: number; probeAt: number }>()
  private good = new Map<string, number>()
  private bad = new Map<string, number>()
  constructor(private readonly max = 20, private readonly windowMs = 60_000, private readonly goodMs = 600_000, private readonly probeMs = 5_000, private readonly badMs = 300_000) {}
  private static hash(key: string) { return createHash('sha256').update(key).digest('hex') }
  /** Chave que acabou de ser aceita: passa mesmo com o IP bloqueado, até `goodMs`. */
  accepted(key: string, now = Date.now()) {
    const h = AuthFailureLimiter.hash(key)
    this.good.set(h, now + this.goodMs)
    this.bad.delete(h)
    if (this.good.size > 10_000) for (const [k, v] of this.good) if (v <= now) this.good.delete(k)
  }
  isAccepted(key: string, now = Date.now()): boolean {
    const h = AuthFailureLimiter.hash(key)
    const until = this.good.get(h)
    if (until === undefined) return false
    if (until <= now) { this.good.delete(h); return false }
    return true
  }
  /** Chave que o banco acabou de recusar (só o hash, por `badMs`): repetir a mesma não gasta a vaga do probe. */
  rejected(key: string, now = Date.now()) {
    this.bad.set(AuthFailureLimiter.hash(key), now + this.badMs)
    if (this.bad.size > 10_000) for (const [k, v] of this.bad) if (v <= now) this.bad.delete(k)
  }
  isRejected(key: string, now = Date.now()): boolean {
    const h = AuthFailureLimiter.hash(key)
    const until = this.bad.get(h)
    if (until === undefined) return false
    if (until <= now) { this.bad.delete(h); return false }
    return true
  }
  blocked(ip: string, now = Date.now()): boolean {
    const h = this.hits.get(ip)
    return !!h && h.reset > now && h.n >= this.max
  }
  /**
   * IP bloqueado e chave fora do cache (produto que posta de hora em hora, ou nox-post recém-reiniciado): deixa 1 pedido
   * por IP a cada `probeMs` chegar ao banco, para a chave válida entrar. O custo no banco fica limitado a isso.
   */
  probe(ip: string, now = Date.now()): boolean {
    const h = this.hits.get(ip)
    if (!h || h.probeAt > now) return false
    h.probeAt = now + this.probeMs
    return true
  }
  fail(ip: string, now = Date.now()) {
    const h = this.hits.get(ip)
    if (!h || h.reset <= now) this.hits.set(ip, { n: 1, reset: now + this.windowMs, probeAt: 0 })
    else if (++h.n === this.max) h.probeAt = now + this.probeMs
    if (this.hits.size > 10_000) for (const [k, v] of this.hits) if (v.reset <= now) this.hits.delete(k)
  }
}
