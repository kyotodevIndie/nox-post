import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mastodon } from '../../src/providers/mastodon'
import { pfetch, setSleep } from '../../src/providers/http'
import { mediaBuffer, mediaChunk, mediaSize } from '../../src/providers/media'
import { nostr } from '../../src/providers/nostr'
import { isPublicAddress } from '../../src/security/outbound'

// `interno.test` e `misto.test` simulam domínios públicos que resolvem para dentro; o resto usa o DNS real.
vi.mock('node:dns', async (original) => {
  const real = await original<typeof import('node:dns')>()
  const fake: Record<string, { address: string; family: number }[]> = {
    'interno.test': [{ address: '127.0.0.1', family: 4 }],
    'misto.test': [{ address: '93.184.216.34', family: 4 }, { address: '10.0.200.1', family: 4 }],
  }
  const lookup = (host: string, opts: any, cb: any) => (fake[host] ? cb(null, fake[host]) : real.lookup(host, opts, cb))
  return { ...real, lookup, default: { ...real, lookup } }
})

let server: Server, port: number, hits: string[]
const publicUrl = process.env.PUBLIC_URL

beforeAll(async () => {
  setSleep(async () => { throw new Error('não deveria tentar de novo') })
  server = createServer((req, res) => {
    hits.push(req.url!)
    if (req.url === '/redireciona') return res.writeHead(302, { Location: `http://127.0.0.2:${port}/segredo` }).end()
    if (req.method === 'POST') { req.resume(); return req.on('end', () => res.end(req.headers['content-type'])) }
    res.end('conteudo')
  })
  await new Promise<void>((r) => server.listen(0, '0.0.0.0', r))
  port = (server.address() as AddressInfo).port
})
beforeEach(() => { hits = []; delete process.env.PUBLIC_URL })
afterEach(() => { if (publicUrl === undefined) delete process.env.PUBLIC_URL; else process.env.PUBLIC_URL = publicUrl })
afterAll(() => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()) }))

const blocked = { kind: 'fatal', message: expect.stringMatching(/endereço não permitido/) }

describe('isPublicAddress', () => {
  it.each(['127.0.0.1', '10.0.200.1', '172.17.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1',
    '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:8.8.8.8', '64:ff9b::a9fe:a9fe', '2002:7f00:1::', '2001:db8::1', 'x'])('recusa %s', (ip) => {
    expect(isPublicAddress(ip)).toBe(false)
  })
  it.each(['8.8.8.8', '93.184.216.34', '172.32.0.1', '2606:4700:4700::1111', '2a01:4f8::1'])('aceita %s', (ip) => {
    expect(isPublicAddress(ip)).toBe(true)
  })
})

describe('saída só para servidores públicos', () => {
  it.each(['http://169.254.169.254/hetzner/v1/metadata', 'http://127.0.0.1/', 'http://2130706433/', 'http://0x7f.1/', 'http://[::1]/',
    'http://[::ffff:127.0.0.1]/', 'http://localhost/', 'http://interno.test/', 'https://interno.test/', 'http://misto.test/',
    'http://93.184.216.34:8000/api/health'])('bloqueia %s sem tentar de novo', async (url) => {
    await expect(pfetch(url)).rejects.toMatchObject(blocked)
  })

  it('bloqueia as três leituras de mídia e não chega no servidor', async () => {
    const url = `http://127.0.0.1:${port}/a.jpg`
    await expect(mediaBuffer(url)).rejects.toMatchObject(blocked)
    await expect(mediaSize(url)).rejects.toMatchObject(blocked)
    await expect(mediaChunk(url, 0, 3)).rejects.toMatchObject(blocked)
    expect(hits).toEqual([])
  })

  it('bloqueia instância interna ao conectar', async () => {
    await expect(mastodon.connectWith!({ instance: 'https://interno.test', accessToken: 't' })).rejects.toMatchObject(blocked)
  })

  it('bloqueia relay interno do Nostr', async () => {
    let connections = 0
    const count = () => { connections++ }
    server.on('connection', count)
    const channel = { externalId: 'x', meta: {} } as any
    await expect(nostr.publish(channel, { accessToken: '3'.padStart(64, '0'), relays: [`wss://127.0.0.1:${port}`] } as any, { text: 'oi', media: [], settings: {} } as any))
      .rejects.toMatchObject({ message: /nenhum relay/ })
    server.off('connection', count)
    expect(connections).toBe(0)
  })

  it('lê a mídia da própria API (PUBLIC_URL) e envia multipart', async () => {
    process.env.PUBLIC_URL = `http://127.0.0.1:${port}`
    expect((await mediaBuffer(`http://127.0.0.1:${port}/media/1/a.jpg`)).toString()).toBe('conteudo')
    const body = new FormData()
    body.set('file', new Blob(['x']), 'a.jpg')
    const res = await pfetch(`http://127.0.0.1:${port}/envio`, { method: 'POST', body })
    expect(await res.text()).toMatch(/^multipart\/form-data; boundary=/)
  })

  it('não segue redirecionamento para dentro', async () => {
    process.env.PUBLIC_URL = `http://127.0.0.1:${port}`
    await expect(mediaBuffer(`http://127.0.0.1:${port}/redireciona`)).rejects.toMatchObject(blocked)
    expect(hits).toEqual(['/redireciona'])
  })
})
