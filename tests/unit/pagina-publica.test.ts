// A raiz é a página pública do Nox Post (revisão do TikTok: site público, Privacidade e Termos visíveis sem login,
// favicon igual ao ícone do app). Sem banco.
import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app'

let app: Awaited<ReturnType<typeof buildApp>>
beforeAll(async () => {
  process.env.SECRETS_KEY ??= 'test-0123456789abcdef0123456789abcdef'
  app = await buildApp({ pool: {} as never, logger: false })
})
afterAll(async () => { await app.close() })

describe('página pública na raiz', () => {
  it('GET / é HTML em pt-BR com a versão em inglês, sem dado interno', async () => {
    const r = await app.inject({ method: 'GET', url: '/' })
    expect(r.statusCode).toBe(200)
    expect(r.headers['content-type']).toContain('text/html')
    expect(r.headers['x-powered-by']).toBeUndefined()
    expect(r.body).toMatch(/<html lang="pt-BR">/)
    expect(r.body).toMatch(/<div class="en" lang="en">/)
    expect(r.body).toMatch(/<link rel="canonical" href="https:\/\/post\.noxlabs\.com\.br\/">/)
    for (const rede of ['Instagram', 'Facebook', 'TikTok']) expect(r.body).toContain(rede)
    expect(r.body).not.toMatch(/version|fastify|postgres|tenant|ADMIN_TOKEN|SECRETS_KEY/i)
  })
  it('rodapé com Privacidade, Termos e Exclusão de dados do noxlabs.com.br, e o e-mail de contato', async () => {
    const r = await app.inject({ method: 'GET', url: '/' })
    const rodape = r.body.slice(r.body.indexOf('<footer>'))
    expect(rodape).toContain('<a href="https://noxlabs.com.br/privacidade.html">Privacidade / Privacy</a>')
    expect(rodape).toContain('<a href="https://noxlabs.com.br/termos.html">Termos / Terms</a>')
    expect(rodape).toContain('<a href="https://noxlabs.com.br/exclusao-de-dados.html">Exclusão de dados / Data deletion</a>')
    expect(r.body).toContain('mailto:contato@noxlabs.com.br')
  })
  it('página simples no estilo do /demo/: botão para a demonstração nos dois idiomas, sem seções de recursos', async () => {
    const r = await app.inject({ method: 'GET', url: '/' })
    expect(r.body).toContain('<a class="botao" href="/demo/">Ver demonstração</a>')
    expect(r.body).toContain('<a class="botao" href="/demo/">See demo</a>')
    expect(r.body).not.toMatch(/class="grade"|Para quem é|O que ele faz|<section/)
  })
  it('favicon.svg é o do noxlabs.com.br, e a página aponta para ele', async () => {
    const r = await app.inject({ method: 'GET', url: '/favicon.svg' })
    expect(r.statusCode).toBe(200)
    expect(r.headers['content-type']).toContain('image/svg+xml')
    expect(r.body).toBe(readFileSync(new URL('../../assets/brand/favicon.svg', import.meta.url), 'utf8'))
    expect(r.body).toContain('fill="#09090b"')
    expect((await app.inject({ method: 'GET', url: '/' })).body).toContain('<link rel="icon" href="/favicon.svg" type="image/svg+xml">')
  })
  it('as rotas de antes seguem: favicon.png, apple-touch-icon, retorno do OAuth e 404 em português', async () => {
    expect((await app.inject({ method: 'GET', url: '/favicon.png' })).headers['content-type']).toContain('image/png')
    expect((await app.inject({ method: 'GET', url: '/apple-touch-icon.png' })).statusCode).toBe(200)
    const nf = await app.inject({ method: 'GET', url: '/nao-existe' })
    expect(nf.statusCode).toBe(404)
    expect(nf.json().error.code).toBe('NOT_FOUND')
    const cb = await app.inject({ method: 'GET', url: '/oauth/rede-que-nao-existe/callback' })
    expect(cb.statusCode).not.toBe(200)
  })
})
