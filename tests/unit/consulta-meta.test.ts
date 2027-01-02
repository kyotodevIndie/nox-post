import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { facebook } from '../../src/providers/facebook'
import { setSleep } from '../../src/providers/http'
import { instagram } from '../../src/providers/instagram'

beforeAll(() => { setSleep(async () => {}); process.env.SECRETS_KEY = 'test-0123456789abcdef0123456789abcdef' })
afterEach(() => vi.unstubAllGlobals())
const res = (status: number, body: unknown) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })
const since = new Date('2027-01-02T10:00:00Z')
const channel = { externalId: '1789', name: 'Loja', username: 'loja', meta: {} }
const creds = { accessToken: 'tok' }
const post = (text: string, settings: Record<string, any> = {}) => ({ text, media: [], settings })
const graph = (data: unknown[], status = 200) => {
  const f = vi.fn(async (_url: string) => res(status, status === 200 ? { data } : { error: { message: 'x', code: 1 } }))
  vi.stubGlobal('fetch', f)
  return f
}

describe('facebook: findPublished', () => {
  it('acha o post recente da página com a mesma mensagem e devolve id e link', async () => {
    const f = graph([{ id: '1_2', message: 'outro', created_time: '2027-01-02T10:04:00+0000' }, { id: '1_3', message: 'promo', created_time: '2027-01-02T10:02:00+0000', permalink_url: 'https://fb.test/1_3' }])
    expect(await facebook.findPublished!(channel, creds, post('promo'), since)).toEqual({ remoteId: '1_3', remoteUrl: 'https://fb.test/1_3' })
    expect(String(f.mock.calls[0]![0])).toContain('/1789/feed?')
  })
  it('mensagem igual de antes do envio, outra mensagem, feed vazio ou post sem texto: null', async () => {
    graph([{ id: '1_3', message: 'promo', created_time: '2027-01-02T09:00:00+0000' }])
    expect(await facebook.findPublished!(channel, creds, post('promo'), since)).toBeNull()
    graph([{ id: '1_3', message: 'outra', created_time: '2027-01-02T10:02:00+0000' }])
    expect(await facebook.findPublished!(channel, creds, post('promo'), since)).toBeNull()
    graph([])
    expect(await facebook.findPublished!(channel, creds, post('promo'), since)).toBeNull()
    expect(await facebook.findPublished!(channel, creds, post(''), since)).toBeNull()
  })
  it('erro ao ler sobe para o worker', async () => {
    graph([], 400)
    await expect(facebook.findPublished!(channel, creds, post('promo'), since)).rejects.toMatchObject({ kind: 'fatal' })
  })
})

describe('instagram: findPublished', () => {
  it('acha a mídia recente com a mesma legenda e devolve id e link', async () => {
    const f = graph([{ id: 'M1', caption: 'outra', timestamp: '2027-01-02T10:04:00+0000' }, { id: 'M2', caption: 'legenda', timestamp: '2027-01-02T10:02:00+0000', permalink: 'https://instagram.com/p/M2' }])
    expect(await instagram.findPublished!(channel, creds, post('legenda'), since)).toEqual({ remoteId: 'M2', remoteUrl: 'https://instagram.com/p/M2' })
    expect(String(f.mock.calls[0]![0])).toContain('/1789/media?fields=id,caption,timestamp,permalink&limit=5')
  })
  it('legenda igual de antes do envio, legenda diferente, sem legenda ou story: null (story não aparece na lista)', async () => {
    graph([{ id: 'M2', caption: 'legenda', timestamp: '2027-01-02T09:00:00+0000' }])
    expect(await instagram.findPublished!(channel, creds, post('legenda'), since)).toBeNull()
    graph([{ id: 'M2', caption: 'legenda', timestamp: '2027-01-02T10:02:00+0000' }])
    expect(await instagram.findPublished!(channel, creds, post('legenda', { post_type: 'story' }), since)).toBeNull()
    expect(await instagram.findPublished!(channel, creds, post(''), since)).toBeNull()
  })
  it('erro ao ler sobe para o worker', async () => {
    graph([], 400)
    await expect(instagram.findPublished!(channel, creds, post('legenda'), since)).rejects.toMatchObject({ kind: 'fatal' })
  })
})
