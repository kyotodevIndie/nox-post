import { lookup as dnsLookup, type LookupAllOptions } from 'node:dns'
import { BlockList, isIP } from 'node:net'
import { Agent, buildConnector } from 'undici'

// Saída de rede dos providers. Mídias, instâncias (Mastodon, WordPress...) e relays são endereços escolhidos pelo
// tenant, então só podem levar a servidores públicos em 80/443. A checagem é feita em cada conexão, já com o IP
// resolvido: vale também para redirecionamentos e para domínios que apontam (ou passam a apontar) para dentro.

const v4Blocked = new BlockList()
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) v4Blocked.addSubnet(net, bits, 'ipv4')

// IPv6: só o espaço global (2000::/3), menos as faixas especiais e as que embutem um IPv4 (Teredo, 6to4).
const v6Global = new BlockList()
v6Global.addSubnet('2000::', 3, 'ipv6')
const v6Blocked = new BlockList()
for (const [net, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) v6Blocked.addSubnet(net, bits, 'ipv6')

export function isPublicAddress(ip: string): boolean {
  const family = isIP(ip)
  if (family === 4) return !v4Blocked.check(ip, 'ipv4')
  if (family === 6) return v6Global.check(ip, 'ipv6') && !v6Blocked.check(ip, 'ipv6')
  return false
}

export class BlockedAddressError extends Error {
  code = 'BLOCKED_ADDRESS'
  constructor() { super('endereço não permitido (só servidores públicos, nas portas 80 e 443)') }
}

/** O fetch embrulha o erro da conexão em `cause` (às vezes mais de um nível). */
export function isBlockedAddress(e: any): boolean {
  for (let i = 0; e && i < 5; i++, e = e.cause) if (e.code === 'BLOCKED_ADDRESS') return true
  return false
}

/** Resolve o nome e recusa se qualquer IP for interno. A conexão usa exatamente os IPs conferidos aqui. */
function publicLookup(hostname: string, options: any, cb: (...args: any[]) => void) {
  dnsLookup(hostname, { ...options, all: true } as LookupAllOptions, (err, addresses) => {
    if (err) return cb(err)
    if (!addresses.length || addresses.some((a) => !isPublicAddress(a.address))) return cb(new BlockedAddressError())
    if (options?.all) return cb(null, addresses)
    cb(null, addresses[0].address, addresses[0].family)
  })
}

const portOf = (protocol: string, port?: string | null) => port || (protocol === 'https:' ? '443' : '80')

/** As mídias enviadas para a própria API são lidas em PUBLIC_URL, que em desenvolvimento é localhost. */
function isOwnApi(protocol: string, hostname: string, port: string): boolean {
  if (!process.env.PUBLIC_URL) return false
  try {
    const own = new URL(process.env.PUBLIC_URL)
    return own.protocol === protocol && own.hostname === hostname && portOf(own.protocol, own.port) === port
  } catch { return false }
}

const openConnect = buildConnector({})
const publicConnect = buildConnector({ lookup: publicLookup } as buildConnector.BuildOptions)

const connect: buildConnector.connector = (opts, cb) => {
  const port = portOf(opts.protocol, opts.port)
  if (isOwnApi(opts.protocol, opts.hostname, port)) return openConnect(opts, cb)
  // IP escrito direto na URL não passa pelo lookup.
  const literal = opts.hostname.replace(/^\[|\]$/g, '')
  if (!['80', '443'].includes(port) || (isIP(literal) && !isPublicAddress(literal))) return cb(new BlockedAddressError(), null)
  return publicConnect(opts, cb)
}

/** Dispatcher para todo fetch/WebSocket dos providers. */
export const publicDispatcher = new Agent({ connect })

/** fetch que só alcança servidores públicos (veja o topo do arquivo). */
export const publicFetch = (url: string, init: RequestInit = {}): Promise<Response> =>
  fetch(url, { ...init, dispatcher: publicDispatcher } as unknown as RequestInit)
