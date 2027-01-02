import { ProviderError } from '../lib/errors'
import { isBlockedAddress, publicFetch } from '../security/outbound'

// fetch dos providers, no espírito do SocialAbstract.fetch do Postiz: 200/201 passa; 429 e 5xx tentam de novo
// (até 3 vezes, 5 s entre elas); 401 ou um corpo reconhecido pelo `classify` do provider vira reauth; o resto
// vira fatal com o corpo da resposta para diagnóstico.

export type Classify = (body: string, status: number) => { kind: 'reauth' | 'fatal' | 'retry'; message: string } | undefined

export interface FetchOpts extends RequestInit {
  classify?: Classify
  /** Rótulo para a mensagem de erro (ex.: 'instagram: criar container'). */
  label?: string
  /** Aceita qualquer 2xx (ex.: PUT de upload que responde 204). */
  any2xx?: boolean
  retries?: number
  /**
   * Envio final de publicação, que não se repete sem conferir: se não houver resposta (timeout, conexão caída depois de enviar),
   * a rede pode ter publicado, então não tenta de novo e devolve `uncertain`. Resposta com erro (429, 500, 503) segue com retentativa normal; 502/504 contam como sem resposta.
   */
  publish?: boolean
}

export const UNCERTAIN_TEXT = 'Pode ter sido publicado. Confira na rede antes de reenviar.'
/** Teto da espera pedida pela rede no Retry-After; se pedir mais que isso, não esperamos aqui: o post falha e o tenant reenvia depois. */
export const MAX_RETRY_AFTER_MS = 30_000
const DEFAULT_RETRY_MS = 5_000
// Erros de conexão que só acontecem antes de qualquer byte chegar na rede: repetir é seguro mesmo numa publicação.
const NEVER_SENT = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED'])

/** Segundos ou data HTTP do cabeçalho Retry-After, em ms; null se ausente ou ilegível. */
export function retryAfterMs(value: string | null | undefined, now = Date.now()): number | null {
  const v = value?.trim()
  if (!v) return null
  if (/^\d+$/.test(v)) return Number(v) * 1000
  const at = Date.parse(v)
  return Number.isNaN(at) ? null : Math.max(0, at - now)
}

export let sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
/** Testes trocam a espera por zero. */
export function setSleep(fn: typeof sleep) { sleep = fn }

const MAX_BODY_IN_ERROR = 1_000

export async function pfetch(url: string, opts: FetchOpts = {}, attempt = 0): Promise<Response> {
  const { classify, label, any2xx, retries = 3, publish, ...init } = opts
  let res: Response
  try {
    res = await publicFetch(url, { ...init, signal: init.signal ?? AbortSignal.timeout(120_000) })
  } catch (e: any) {
    if (isBlockedAddress(e)) throw new ProviderError('fatal', `${label ?? 'rede'}: endereço não permitido`)
    const code = e?.cause?.code ?? e?.code
    if (publish && !NEVER_SENT.has(code)) throw new ProviderError('uncertain', UNCERTAIN_TEXT, `${label ?? 'rede'}: ${String(e?.message ?? e).slice(0, 300)}`)
    if (attempt < retries) { await sleep(DEFAULT_RETRY_MS); return pfetch(url, opts, attempt + 1) }
    throw new ProviderError('transient', `${label ?? 'rede'}: sem resposta (${e?.message ?? e})`)
  }
  if (res.status === 200 || res.status === 201 || (any2xx && res.ok)) return res

  const body = await res.text().catch(() => '')
  const known = classify?.(body, res.status)
  const rateLimited = res.status === 429 || /rate.?limit/i.test(body)
  const detail = body.slice(0, MAX_BODY_IN_ERROR)
  const prefix = label ? `${label}: ` : ''
  // 502/504 no envio final: o gateway pode ter repassado o pedido e perdido só a resposta, igual a um timeout. Não repete.
  if (publish && !known && !rateLimited && (res.status === 502 || res.status === 504)) throw new ProviderError('uncertain', UNCERTAIN_TEXT, `${prefix}HTTP ${res.status} ${detail}`.slice(0, MAX_BODY_IN_ERROR))
  if ((rateLimited || (res.status >= 500 && !known) || known?.kind === 'retry') && attempt < retries) {
    // A rede diz quanto esperar (Retry-After); respeita até o teto. Pediu mais que isso: não segura o worker, falha como passageiro.
    const asked = retryAfterMs(res.headers.get('retry-after'))
    if (asked !== null && asked > MAX_RETRY_AFTER_MS) throw new ProviderError('transient', `${prefix}a rede pediu para esperar ${Math.ceil(asked / 1000)} s; reenvie depois`, detail)
    await sleep(asked ?? DEFAULT_RETRY_MS)
    return pfetch(url, opts, attempt + 1)
  }
  if (known?.kind === 'reauth' || (res.status === 401 && !known)) {
    throw new ProviderError('reauth', prefix + (known?.message ?? 'token recusado, reconecte o canal'), detail)
  }
  if (rateLimited || res.status >= 500) throw new ProviderError('transient', prefix + (known?.message ?? `HTTP ${res.status}`), detail)
  throw new ProviderError('fatal', prefix + (known?.message ?? `HTTP ${res.status}`), detail)
}

export async function pjson<T = any>(url: string, opts: FetchOpts = {}): Promise<T> {
  const res = await pfetch(url, opts)
  const text = await res.text()
  try { return (text ? JSON.parse(text) : {}) as T } catch {
    throw new ProviderError('fatal', `${opts.label ?? 'rede'}: resposta não é JSON`, text.slice(0, MAX_BODY_IN_ERROR))
  }
}

export const form = (o: Record<string, string>) => new URLSearchParams(o)

/** Exige que as variáveis existam (chamado só quando a rede é usada). */
export function env(name: string): string {
  const v = process.env[name]
  if (!v) throw new ProviderError('fatal', `${name} não configurada no servidor`)
  return v
}

/** Garante que o escopo concedido inclui o necessário (o usuário pode desmarcar permissões na tela da rede). */
export function requireScopes(required: string[], got: string | string[] | undefined, network: string) {
  const list = Array.isArray(got) ? got : decodeURIComponent(got ?? '').split(/[ ,]+/)
  const missing = required.filter((s) => !list.includes(s))
  if (missing.length) throw new ProviderError('fatal', `${network}: faltaram permissões na autorização (${missing.join(', ')}). Conecte de novo e aceite todas.`)
}

/** Endereço base de instância informado pelo tenant (Mastodon, Lemmy, WordPress...): só HTTPS, sem barra no fim. */
export function httpsBase(raw: string | undefined, field: string): string {
  let u: URL
  try { u = new URL(raw?.includes('://') ? raw : `https://${raw}`) } catch { throw new ProviderError('fatal', `${field} não é um endereço válido`) }
  if (u.protocol !== 'https:') throw new ProviderError('fatal', `${field} precisa ser HTTPS`)
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`
}
