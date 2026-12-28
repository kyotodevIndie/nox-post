import type { FastifyServerOptions } from 'fastify'

/** Redes onde ficam os proxies do deploy (Caddy e nginx em containers): loopback, link-local e redes privadas. */
export const PRIVATE_NETWORKS = 'loopback,linklocal,uniquelocal'

/**
 * `TRUST_PROXY` diz em quem o servidor confia para ler o IP do cliente em X-Forwarded-For. Nunca vira `true` (confiar em
 * tudo): quem forja o cabeçalho ganharia um balde novo a cada tentativa nos limites por IP.
 * - vazio, "0", "false": não confia (usa o IP da conexão);
 * - "1" ou "true": confia só nos proxies de rede privada/loopback (Caddy e nginx do deploy, qualquer número de saltos). O
 *   primeiro endereço público, da direita para a esquerda, é o cliente; o que ele escreveu à esquerda é ignorado;
 * - número maior que 1: confia nesse número de saltos;
 * - outro texto (lista de redes): passa direto ao Fastify.
 */
export function trustProxySetting(raw: string | undefined = process.env.TRUST_PROXY): FastifyServerOptions['trustProxy'] {
  const v = (raw ?? '').trim()
  if (!v || v === '0' || v.toLowerCase() === 'false') return false
  if (v === '1' || v.toLowerCase() === 'true') return PRIVATE_NETWORKS
  if (/^\d{1,2}$/.test(v)) { const hops = Number(v); return (_addr: string, hop: number) => hop < hops }
  return v
}
