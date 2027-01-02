import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { setSleep } from '../../src/providers/http'
import { linkedin, linkedinPage } from '../../src/providers/linkedin'

beforeAll(() => { setSleep(async () => {}); process.env.SECRETS_KEY = 'test-0123456789abcdef0123456789abcdef' })
afterEach(() => vi.unstubAllGlobals())
const res = (status: number, body: unknown) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })
const since = Date.parse('2027-01-02T10:00:00Z')
const channel = { externalId: '555', name: 'Loja', username: 'loja', meta: {} }
const creds = { accessToken: 'tok' }
const post = (text: string) => ({ text, media: [], settings: {} })
const api = (elements: unknown[], status = 200) => {
  const f = vi.fn(async (_url: string) => res(status, status === 200 ? { elements } : 'erro'))
  vi.stubGlobal('fetch', f)
  return f
}

describe('linkedin (página): findPublished', () => {
  it('acha o post recente da página com o mesmo texto e devolve o urn e o link', async () => {
    const f = api([{ id: 'urn:li:share:1', commentary: 'outro', createdAt: since + 120_000 }, { id: 'urn:li:share:2', commentary: 'novidade', createdAt: since + 60_000 }])
    expect(await linkedinPage.findPublished!(channel, creds, post('novidade'), new Date(since))).toEqual({ remoteId: 'urn:li:share:2', remoteUrl: 'https://www.linkedin.com/feed/update/urn:li:share:2' })
    expect(decodeURIComponent(String(f.mock.calls[0]![0]))).toContain('author=urn:li:organization:555&q=author&count=5')
  })
  it('o texto é comparado como vai para o LinkedIn (caracteres reservados escapados)', async () => {
    api([{ id: 'urn:li:share:3', commentary: 'oferta \\(10%\\) hoje', createdAt: since + 1000 }])
    expect(await linkedinPage.findPublished!(channel, creds, post('oferta (10%) hoje'), new Date(since))).toMatchObject({ remoteId: 'urn:li:share:3' })
  })
  it('mesmo texto de antes do envio, texto diferente, lista vazia ou post sem texto: null', async () => {
    api([{ id: 'urn:li:share:2', commentary: 'novidade', createdAt: since - 3_600_000 }])
    expect(await linkedinPage.findPublished!(channel, creds, post('novidade'), new Date(since))).toBeNull()
    api([{ id: 'urn:li:share:2', commentary: 'outra', createdAt: since + 1000 }])
    expect(await linkedinPage.findPublished!(channel, creds, post('novidade'), new Date(since))).toBeNull()
    api([])
    expect(await linkedinPage.findPublished!(channel, creds, post('novidade'), new Date(since))).toBeNull()
    expect(await linkedinPage.findPublished!(channel, creds, post(''), new Date(since))).toBeNull()
  })
  it('erro ao ler sobe para o worker, que mantém a falha com o aviso', async () => {
    api([], 403)
    await expect(linkedinPage.findPublished!(channel, creds, post('novidade'), new Date(since))).rejects.toBeTruthy()
  })
  it('perfil pessoal não consulta (o app não tem permissão de leitura dos posts do perfil)', () => {
    expect(linkedin.findPublished).toBeUndefined()
  })
})
