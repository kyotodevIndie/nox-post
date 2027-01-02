import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { ProviderError } from '../../src/lib/errors'
import { MAX_RETRY_AFTER_MS, UNCERTAIN_TEXT, pfetch, retryAfterMs, setSleep } from '../../src/providers/http'
import { getProvider } from '../../src/providers'

// Sem resposta no envio final (timeout, conexão caída): a rede pode ter publicado, então nada repete sozinho. Rede falsa: nada sai de verdade.
const sleeps: number[] = []
beforeAll(() => {
  setSleep(async (ms) => { sleeps.push(ms) })
  process.env.SECRETS_KEY = 'test-0123456789abcdef0123456789abcdef'
  process.env.TWITCH_CLIENT_ID = 'id'; process.env.KICK_CLIENT_ID = 'id'
})
afterEach(() => { vi.unstubAllGlobals(); sleeps.length = 0 })

const res = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers })
const timeout = () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })
const OK = { id: '1', ok: true, result: { message_id: 1 }, data: { id: '1', message_id: '1' }, uri: 'at://x/app.bsky.feed.post/1', cid: 'c', cast: { hash: '0x1', author: { username: 'u' } }, response: { id: '1' }, name: 'n', accessJwt: 'jwt', did: 'did:x', handle: 'h', message: 'm', path: '/p', jwt: 'j', community_view: { community: { id: 1 } }, items: [{ id: 'b1', name: 'b1' }], status_code: 'FINISHED', status: 'FINISHED' }

describe('pfetch: publicação sem resposta', () => {
  it('publish: timeout não repete e vira uncertain com o texto combinado', async () => {
    const f = vi.fn(async () => { throw timeout() })
    vi.stubGlobal('fetch', f)
    const e = await pfetch('https://rede.test/publicar', { method: 'POST', publish: true, label: 'rede: publicar' }).catch((x) => x)
    expect(e).toBeInstanceOf(ProviderError)
    expect(e).toMatchObject({ kind: 'uncertain', message: UNCERTAIN_TEXT })
    expect(e.message).toBe('Pode ter sido publicado. Confira na rede antes de reenviar.')
    expect(f).toHaveBeenCalledTimes(1)
  })
  it('publish: erro de DNS/conexão recusada (nada foi enviado) ainda tenta de novo', async () => {
    const f = vi.fn().mockRejectedValueOnce(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })).mockResolvedValue(res(200, {}))
    vi.stubGlobal('fetch', f)
    await pfetch('https://rede.test/publicar', { method: 'POST', publish: true })
    expect(f).toHaveBeenCalledTimes(2)
  })
  it('publish: 429, 503 e 500 recebidos seguem com a retentativa normal', async () => {
    const f = vi.fn().mockResolvedValueOnce(res(429, 'rate limit')).mockResolvedValueOnce(res(503, 'fora')).mockResolvedValueOnce(res(500, 'erro')).mockResolvedValue(res(200, {}))
    vi.stubGlobal('fetch', f)
    await pfetch('https://rede.test/publicar', { method: 'POST', publish: true })
    expect(f).toHaveBeenCalledTimes(4)
  })
  it.each([502, 504])('publish: %i recebido (gateway pode ter repassado o pedido) vira uncertain sem repetir', async (status) => {
    const f = vi.fn(async () => res(status, 'gateway'))
    vi.stubGlobal('fetch', f)
    const e = await pfetch('https://rede.test/publicar', { method: 'POST', publish: true, label: 'rede: publicar' }).catch((x) => x)
    expect(e).toMatchObject({ kind: 'uncertain', message: UNCERTAIN_TEXT })
    expect(f).toHaveBeenCalledTimes(1)
  })
  it.each([502, 504])('sem publish: %i continua repetindo', async (status) => {
    const f = vi.fn().mockResolvedValueOnce(res(status, 'gateway')).mockResolvedValue(res(200, {}))
    vi.stubGlobal('fetch', f)
    await pfetch('https://rede.test/upload', { method: 'POST' })
    expect(f).toHaveBeenCalledTimes(2)
  })
  it('sem publish (upload, leitura): timeout continua tentando de novo', async () => {
    const f = vi.fn().mockRejectedValueOnce(timeout()).mockResolvedValue(res(200, {}))
    vi.stubGlobal('fetch', f)
    await pfetch('https://rede.test/upload', { method: 'POST' })
    expect(f).toHaveBeenCalledTimes(2)
  })
})

describe('pfetch: Retry-After', () => {
  it('lê segundos e data HTTP; lixo e ausência viram null', () => {
    expect(retryAfterMs('7')).toBe(7000)
    expect(retryAfterMs('0')).toBe(0)
    expect(retryAfterMs(new Date(1_000_000 + 12_000).toUTCString(), 1_000_000)).toBe(12_000)
    expect(retryAfterMs(new Date(1_000_000 - 5_000).toUTCString(), 1_000_000)).toBe(0)
    expect(retryAfterMs('amanhã')).toBeNull()
    expect(retryAfterMs(null)).toBeNull()
  })
  it('429 com Retry-After: espera o que a rede pediu, não os 5 s fixos', async () => {
    const f = vi.fn().mockResolvedValueOnce(res(429, 'x', { 'retry-after': '12' })).mockResolvedValue(res(200, {}))
    vi.stubGlobal('fetch', f)
    await pfetch('https://rede.test/a')
    expect(sleeps).toEqual([12_000])
  })
  it('sem o cabeçalho segue 5 s', async () => {
    const f = vi.fn().mockResolvedValueOnce(res(503, 'x')).mockResolvedValue(res(200, {}))
    vi.stubGlobal('fetch', f)
    await pfetch('https://rede.test/a')
    expect(sleeps).toEqual([5_000])
  })
  it('pediu mais que o teto: não espera nem tenta de novo; falha como passageiro dizendo quanto', async () => {
    const f = vi.fn().mockResolvedValue(res(429, 'x', { 'retry-after': String(MAX_RETRY_AFTER_MS / 1000 + 1) }))
    vi.stubGlobal('fetch', f)
    const e = await pfetch('https://rede.test/a').catch((x) => x)
    expect(e).toMatchObject({ kind: 'transient', message: expect.stringContaining('esperar 31 s') })
    expect(f).toHaveBeenCalledTimes(1)
    expect(sleeps).toEqual([])
  })
})

// Cada rede: o envio final sem resposta vira `uncertain` e o POST final é chamado uma vez só (as etapas anteriores respondem).
const channel = { externalId: '77', name: 'Canal', username: 'canal', meta: { guild: 'g', channel: 'c', account: 'accounts/1' } }
const text = { text: 'olá', media: [] as { url: string; type: 'image' | 'video' }[], settings: {} as Record<string, any> }
type Case = { net: string; creds: Record<string, any>; final: RegExp; post?: Partial<typeof text>; check?: any; channel?: any }
const CASES: Case[] = [
  { net: 'x', creds: { accessToken: 't' }, final: /api\.x\.com\/2\/tweets|api\.twitter\.com\/2\/tweets/ },
  { net: 'discord', creds: { accessToken: 'https://discord.com/api/webhooks/1/abc' }, final: /discord\.com\/api\/webhooks/ },
  { net: 'slack', creds: { webhookUrl: 'https://hooks.slack.com/services/T/B/x' }, final: /hooks\.slack\.com/ },
  { net: 'telegram', creds: { accessToken: 'bot', chatId: '1' }, final: /sendMessage/ },
  { net: 'facebook', creds: { accessToken: 't' }, final: /\/77\/feed/ },
  { net: 'farcaster', creds: { accessToken: 't', signerUuid: 's' }, final: /cast/ },
  { net: 'kick', creds: { accessToken: 't' }, final: /chat/ },
  { net: 'twitch', creds: { accessToken: 't' }, final: /chat\/messages/ },
  { net: 'tumblr', creds: { accessToken: 't' }, final: /posts/ },
  { net: 'gmb', creds: { accessToken: 't' }, final: /localPosts/ },
  { net: 'devto', creds: { accessToken: 't' }, final: /dev\.to\/api\/articles/, post: { settings: { title: 'T' } } },
  { net: 'medium', creds: { accessToken: 't' }, final: /medium\.com/, post: { settings: { title: 'T' } } },
  { net: 'bluesky', creds: { accessToken: 'x', service: 'https://bsky.test', identifier: 'h', password: 'p' }, final: /createRecord/ },
  { net: 'lemmy', creds: { accessToken: 'jwt', instance: 'https://lemmy.test' }, final: /api\/v3\/post$/, post: { settings: { community: 'c', title: 'T' } } },
  { net: 'vk', creds: { accessToken: 't' }, final: /wall\.post/ },
  { net: 'pinterest', creds: { accessToken: 't' }, final: /\/pins$/, post: { media: [{ url: 'https://cdn.test/a.jpg', type: 'image' as const }], settings: { board: 'b1', title: 'T' } } },
  { net: 'linkedin', creds: { accessToken: 't' }, final: /rest\/posts/ },
  { net: 'instagram', creds: { accessToken: 't' }, final: /media_publish/, check: { postType: 'single', containers: ['C1'], message: '' } },
  { net: 'instagram', creds: { accessToken: 't' }, final: /media_publish/, check: { postType: 'stories', containers: ['S1', 'S2'], message: '' } },
  { net: 'threads', creds: { accessToken: 't' }, final: /threads_publish/, check: { children: ['T1'], carousel: false, text: '' } },
  { net: 'hashnode', creds: { accessToken: 't' }, final: /gql\.hashnode\.com/, post: { settings: { title: 'T' } }, channel: {} },
  { net: 'reddit', creds: { accessToken: 't' }, final: /api\/submit/, post: { settings: { subreddit: 'r', title: 'T' } } },
]

describe('publicação sem resposta, rede por rede', () => {
  for (const c of CASES) {
    it(`${c.net}${c.check ? ` (${c.check.postType ?? 'check'})` : ''}: timeout no envio final vira uncertain e o POST final sai uma vez só`, async () => {
      const provider = getProvider(c.net)!
      expect(provider).toBeTruthy()
      const calls: string[] = []
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        calls.push(String(url))
        if (c.final.test(String(url))) throw timeout()
        return res(200, OK)
      }))
      const post = { ...text, ...c.post, settings: { ...text.settings, ...c.post?.settings } } as any
      const e = await (c.check ? provider.check!({ ...channel }, c.creds as any, c.check) : provider.publish({ ...channel, ...c.channel }, c.creds as any, post)).catch((x: unknown) => x)
      expect(e, `${c.net}: ${(e as Error)?.message}`).toBeInstanceOf(ProviderError)
      expect(e).toMatchObject({ kind: 'uncertain', message: UNCERTAIN_TEXT })
      expect(calls.filter((u) => c.final.test(u))).toHaveLength(1)
    })
  }
})

describe('mastodon: chave de idempotência', () => {
  it('a mesma Idempotency-Key em todas as tentativas do status (o servidor não duplica)', async () => {
    const keys: string[] = []
    const f = vi.fn(async (_u: string, init?: RequestInit) => {
      keys.push(String((init?.headers as Record<string, string>)['Idempotency-Key']))
      return keys.length < 3 ? res(503, 'fora') : res(200, { id: '9', url: 'https://m.test/9' })
    })
    vi.stubGlobal('fetch', f)
    const out = await getProvider('mastodon')!.publish({ ...channel }, { accessToken: 't', instance: 'https://m.test' } as any, text as any)
    expect(out).toMatchObject({ status: 'published' })
    expect(keys).toHaveLength(3)
    expect(new Set(keys).size).toBe(1)
    expect(keys[0]).not.toBe('undefined')
  })
})
