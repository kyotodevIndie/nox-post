import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { setSleep } from '../../src/providers/http'

beforeAll(() => { setSleep(async () => {}); process.env.SECRETS_KEY = 'test-0123456789abcdef0123456789abcdef' })
afterEach(() => vi.unstubAllGlobals())
const res = (status: number, body: unknown) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })
const since = new Date('2027-01-02T10:00:00Z')

import { x } from '../../src/providers/x'
const channel = { externalId: '42', name: 'Loja', username: 'loja', meta: {} }
const post = (text: string) => ({ text, media: [], settings: {} })
const timeline = (data: unknown[]) => vi.stubGlobal('fetch', vi.fn(async () => res(200, { data })))

describe('x: findPublished', () => {
  it('acha o tweet recente com o mesmo texto (links encurtados e &amp; não atrapalham) e devolve id e link', async () => {
    const f = vi.fn(async () => res(200, { data: [
      { id: '9', text: 'outra coisa', created_at: '2027-01-02T10:05:00Z' },
      { id: '8', text: 'Promo &amp; café https://t.co/abc', created_at: '2027-01-02T10:01:00Z' },
    ] }))
    vi.stubGlobal('fetch', f)
    const out = await x.findPublished!(channel, { accessToken: 't' }, post('Promo & café https://loja.com/promo'), since)
    expect(out).toEqual({ remoteId: '8', remoteUrl: 'https://x.com/loja/status/8' })
    expect(String((f.mock.calls[0] as any)[0])).toContain('/users/42/tweets?max_results=5')
    expect((f.mock.calls[0] as any)[1].method ?? 'GET').toBe('GET')
  })
  it('mesmo texto mas de antes do envio (post antigo igual): não conta', async () => {
    timeline([{ id: '7', text: 'oi', created_at: '2027-01-02T09:00:00Z' }])
    expect(await x.findPublished!(channel, { accessToken: 't' }, post('oi'), since)).toBeNull()
  })
  it('sem tweet igual, sem tweets ou post só de mídia: null', async () => {
    timeline([{ id: '7', text: 'tchau', created_at: '2027-01-02T10:02:00Z' }])
    expect(await x.findPublished!(channel, { accessToken: 't' }, post('oi'), since)).toBeNull()
    timeline([])
    expect(await x.findPublished!(channel, { accessToken: 't' }, post('oi'), since)).toBeNull()
    expect(await x.findPublished!(channel, { accessToken: 't' }, post(''), since)).toBeNull()
  })
  it('erro ao ler (ex.: 403 sem permissão de leitura) sobe para o worker, que mantém a falha com o aviso', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => res(403, 'forbidden')))
    await expect(x.findPublished!(channel, { accessToken: 't' }, post('oi'), since)).rejects.toMatchObject({ kind: 'fatal' })
  })
})
