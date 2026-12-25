// S205 (nox-post): TRUST_PROXY=1 não pode virar "confiar em qualquer X-Forwarded-For": o IP que os limites usam (o do limite global
// por minuto e, mais adiante, o do teto de chave inválida) ficaria nas mãos de quem forja o cabeçalho. Sem banco.
import { afterEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app'
import { PRIVATE_NETWORKS, trustProxySetting } from '../../src/lib/trustProxy'

describe('trustProxySetting', () => {
  it('nunca devolve `true`; "1" e "true" confiam só em redes privadas; N > 1 conta saltos', () => {
    for (const v of [undefined, '', '0', 'false', '1', 'true', 'TRUE', '2', 'loopback']) expect(trustProxySetting(v)).not.toBe(true)
    expect(trustProxySetting(undefined)).toBe(false)
    expect(trustProxySetting('1')).toBe(PRIVATE_NETWORKS)
    expect(trustProxySetting('true')).toBe(PRIVATE_NETWORKS)
    const f = trustProxySetting('2') as (a: string, hop: number) => boolean
    expect([f('x', 0), f('x', 1), f('x', 2)]).toEqual([true, true, false])
  })
})

describe('IP forjado em X-Forwarded-For não muda o IP contado', () => {
  const old = process.env.TRUST_PROXY
  afterEach(() => { if (old === undefined) delete process.env.TRUST_PROXY; else process.env.TRUST_PROXY = old })
  /** Devolve o `req.ip` que os limites enxergam (rota só do teste, antes do primeiro pedido). */
  async function ipsVistos(trust: string | undefined, peer: string, xffs: string[]) {
    if (trust === undefined) delete process.env.TRUST_PROXY; else process.env.TRUST_PROXY = trust
    const app = await buildApp({ pool: {} as never, logger: false })
    app.get('/teste/ip', async (req) => ({ ip: req.ip }))
    try {
      const out: string[] = []
      for (const xff of xffs) out.push((await app.inject({ method: 'GET', url: '/teste/ip', remoteAddress: peer, headers: { 'x-forwarded-for': xff } })).json().ip)
      return out
    } finally { await app.close() }
  }
  const forjados = (suffix: string) => Array.from({ length: 4 }, (_, i) => `198.51.100.${i}${suffix}`)

  it('TRUST_PROXY=1, um proxy (Caddy): o forjado à esquerda é ignorado; o IP é o do cliente real', async () => {
    expect(await ipsVistos('1', '10.0.0.5', forjados(', 203.0.113.9'))).toEqual(Array(4).fill('203.0.113.9'))
  })
  it('TRUST_PROXY=1, dois proxies (Caddy e nginx): o IP é o primeiro público da direita', async () => {
    expect(await ipsVistos('1', '172.20.0.3', forjados(', 203.0.113.9, 172.20.0.2'))).toEqual(Array(4).fill('203.0.113.9'))
  })
  it('TRUST_PROXY=1, peer público (sem proxy): o cabeçalho é ignorado e vale o IP da conexão', async () => {
    expect(await ipsVistos('1', '203.0.113.50', forjados(''))).toEqual(Array(4).fill('203.0.113.50'))
  })
  it('sem TRUST_PROXY: o cabeçalho é ignorado', async () => {
    expect(await ipsVistos(undefined, '10.0.0.5', forjados(''))).toEqual(Array(4).fill('10.0.0.5'))
  })
  it('contraprova: clientes reais diferentes atrás do proxy aparecem com IPs diferentes', async () => {
    expect(await ipsVistos('1', '10.0.0.5', ['203.0.113.21', '203.0.113.22'])).toEqual(['203.0.113.21', '203.0.113.22'])
  })
})
