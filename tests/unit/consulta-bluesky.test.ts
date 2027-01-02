import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { setSleep } from '../../src/providers/http'

beforeAll(() => { setSleep(async () => {}); process.env.SECRETS_KEY = 'test-0123456789abcdef0123456789abcdef' })
afterEach(() => vi.unstubAllGlobals())
const res = (status: number, body: unknown) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })
const since = new Date('2027-01-02T10:00:00Z')

import { bluesky } from '../../src/providers/bluesky'
const channel = { externalId: 'did:plc:me', name: 'Loja', username: 'loja.bsky.social', meta: {} }
const creds = { accessToken: 'app-pw', service: 'https://bsky.test', identifier: 'loja.bsky.social' }
const post = (text: string) => ({ text, media: [], settings: {} })
const graph = (feed: unknown[], feedStatus = 200) => {
  const f = vi.fn(async (url: string) => {
    if (url.includes('createSession')) return res(200, { accessJwt: 'jwt', did: 'did:plc:me', handle: 'loja.bsky.social' })
    if (url.includes('getAuthorFeed')) return res(feedStatus, feedStatus === 200 ? { feed } : 'erro')
    return res(404, 'inesperado')
  })
  vi.stubGlobal('fetch', f)
  return f
}
const item = (text: string, createdAt: string, uri = 'at://did:plc:me/app.bsky.feed.post/3abc') => ({ post: { uri, author: { did: 'did:plc:me' }, record: { text, createdAt } } })

describe('bluesky: findPublished', () => {
  it('acha o post recente com o mesmo texto e devolve uri e link', async () => {
    const f = graph([item('outro', '2027-01-02T10:03:00Z'), item('oi mundo', '2027-01-02T10:01:00Z')])
    const out = await bluesky.findPublished!(channel, creds, post('oi mundo'), since)
    expect(out).toEqual({ remoteId: 'at://did:plc:me/app.bsky.feed.post/3abc', remoteUrl: 'https://bsky.app/profile/loja.bsky.social/post/3abc' })
    expect(f.mock.calls.some((c) => String(c[0]).includes('actor=did%3Aplc%3Ame'))).toBe(true)
  })
  it('mesmo texto de antes do envio, texto diferente, feed vazio ou post só de imagem: null', async () => {
    graph([item('oi mundo', '2027-01-02T09:00:00Z')])
    expect(await bluesky.findPublished!(channel, creds, post('oi mundo'), since)).toBeNull()
    graph([item('tchau', '2027-01-02T10:03:00Z')])
    expect(await bluesky.findPublished!(channel, creds, post('oi mundo'), since)).toBeNull()
    graph([])
    expect(await bluesky.findPublished!(channel, creds, post('oi mundo'), since)).toBeNull()
    expect(await bluesky.findPublished!(channel, creds, post(''), since)).toBeNull()
  })
  it('erro ao ler o feed sobe para o worker, que mantém a falha com o aviso', async () => {
    graph([], 400)
    await expect(bluesky.findPublished!(channel, creds, post('oi'), since)).rejects.toMatchObject({ kind: 'fatal' })
  })
})
