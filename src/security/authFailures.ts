/**
 * Tentativas com chave ou token inválido por IP (memória do processo): acima de `max` por janela, o pedido leva 429
 * antes de consultar o banco. Fecha o desvio do limite global, que conta por IP mas deixa cada chave inventada
 * custar uma consulta ao banco. Mesmo molde do `AuthFailureLimiter` do nox-pay.
 */
export class AuthFailureLimiter {
  private hits = new Map<string, { n: number; reset: number }>()
  constructor(private readonly max = 20, private readonly windowMs = 60_000) {}
  blocked(ip: string, now = Date.now()): boolean {
    const h = this.hits.get(ip)
    return !!h && h.reset > now && h.n >= this.max
  }
  fail(ip: string, now = Date.now()) {
    const h = this.hits.get(ip)
    if (!h || h.reset <= now) this.hits.set(ip, { n: 1, reset: now + this.windowMs })
    else h.n++
    if (this.hits.size > 10_000) for (const [k, v] of this.hits) if (v.reset <= now) this.hits.delete(k)
  }
}
