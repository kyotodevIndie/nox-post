import 'dotenv/config'
import pg from 'pg'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app'
import { ProviderError } from '../../src/lib/errors'
import { setProviders } from '../../src/providers'
import type { Provider } from '../../src/providers/types'
import { publishDue } from '../../src/services/publisher'

// Casos de borda da publicação, com rede falsa (nada sai de verdade e nenhum token real entra): token revogado, duplicidade,
// agendamento com fuso e erro passageiro da rede. Apaga os dados das tabelas antes de cada teste.

const ADMIN = 'test-admin-0123456789abcdef0123456789abcdef'
const log = { warn: () => {} }
const st = { publish: 0, refresh: 0, revoked: false, publishError: null as ProviderError | null, delay: 0 }

const fake: Provider = {
  network: 'facebook', label: 'Falso', requiredEnv: [],
  authUrl: ({ state, redirectUri }) => ({ url: `https://rede.test/auth?state=${state}&redirect_uri=${encodeURIComponent(redirectUri)}` }),
  async connect({ code }) { return [{ externalId: 'pg1', name: 'Página 1', credentials: { accessToken: `tok-${code}`, refreshToken: 'r1' }, expiresAt: new Date(Date.now() + 3600_000) }] },
  async refresh() {
    st.refresh++
    if (st.revoked) throw new ProviderError('reauth', 'token revogado pelo usuário')
    throw new ProviderError('fatal', 'não esperado')
  },
  validate: () => null,
  async publish() {
    st.publish++
    if (st.delay) await new Promise((r) => setTimeout(r, st.delay))
    if (st.revoked) throw new ProviderError('reauth', 'token revogado pelo usuário')
    if (st.publishError) throw st.publishError
    return { status: 'published', remoteId: `R${st.publish}`, remoteUrl: null }
  },
}

let pool: pg.Pool
let app: Awaited<ReturnType<typeof buildApp>>
let apiKey: string
let chId: string
const auth = () => ({ authorization: `Bearer ${apiKey}` })
const post = (payload: object) => app.inject({ method: 'POST', url: '/v1/posts', headers: auth(), payload: { channelId: chId, ...payload } })
const rows = async (sql: string, ...p: unknown[]) => (await pool.query(sql, p)).rows
const events = async (type: string) => (await rows(`SELECT payload FROM outbound_events WHERE type = $1 ORDER BY created_at`, type)).map((r) => r.payload)

beforeAll(async () => {
  process.env.ADMIN_TOKEN = ADMIN
  process.env.SECRETS_KEY ??= 'test-0123456789abcdef0123456789abcdef'
  process.env.PUBLIC_URL = 'https://api.test'
  process.env.MEDIA_DIR = mkdtempSync(join(tmpdir(), 'nox-post-media-'))
  setProviders([fake])
  pool = new pg.Pool({ connectionString: process.env.DATABASE_URL })
  app = await buildApp({ pool, logger: false })
})
afterAll(async () => { await app.close(); await pool.end() })
beforeEach(async () => {
  await pool.query('TRUNCATE outbound_events, posts, media, channels, oauth_states, tenants CASCADE')
  Object.assign(st, { publish: 0, refresh: 0, revoked: false, publishError: null, delay: 0 })
  const r = await app.inject({ method: 'POST', url: '/admin/tenants', headers: { authorization: `Bearer ${ADMIN}` },
    payload: { name: 'Suíte', webhookUrl: 'https://suite.test/hook', oauthReturnUrl: 'https://suite.test/canais' } })
  apiKey = r.json().apiKey
  const start = await app.inject({ method: 'POST', url: '/v1/channels/connect', headers: auth(), payload: { network: 'facebook', ref: 'p1' } })
  await app.inject({ method: 'GET', url: `/oauth/facebook/callback?code=abc&state=${new URL(start.json().url).searchParams.get('state')}` })
  chId = (await app.inject({ method: 'GET', url: '/v1/channels', headers: auth() })).json().channels[0].id
})

describe('token expirado ou revogado', () => {
  it('avisa uma vez, falha o post com motivo reauth e não tenta de novo nem nos posts seguintes', async () => {
    st.revoked = true
    const a = (await post({ text: 'a' })).json().post.id
    await publishDue(pool as any, log)
    expect(st.refresh).toBe(1) // renovou uma vez e desistiu
    expect((await rows(`SELECT status FROM channels`))[0].status).toBe('needs_reauth')
    expect((await rows(`SELECT status, error FROM posts WHERE id = $1`, a))[0]).toMatchObject({ status: 'failed', error: 'token revogado pelo usuário' })
    expect((await events('post.failed')).map((e) => e.data.reason)).toEqual(['reauth'])
    expect(await events('channel.needs_reauth')).toHaveLength(1)
    // posts que chegam depois: falham direto, sem chamar a rede nem renovar de novo, e o aviso do canal não repete
    const publishBefore = st.publish, refreshBefore = st.refresh
    const b = (await post({ text: 'b' })).json().post.id
    await publishDue(pool as any, log)
    await publishDue(pool as any, log)
    expect((await rows(`SELECT status, error FROM posts WHERE id = $1`, b))[0]).toMatchObject({ status: 'failed', error: 'canal precisa ser reconectado' })
    expect([st.publish, st.refresh]).toEqual([publishBefore, refreshBefore])
    expect(await events('channel.needs_reauth')).toHaveLength(1)
    expect((await events('post.failed')).map((e) => e.data.reason)).toEqual(['reauth', 'reauth'])
  })

  it('a resposta da API não carrega token', async () => {
    const out = JSON.stringify([(await app.inject({ method: 'GET', url: '/v1/channels', headers: auth() })).json(), await events('channel.needs_reauth')])
    expect(out).not.toMatch(/tok-abc|accessToken|refreshToken|credentials/)
  })
})

describe('duplicidade', () => {
  it('duplo clique com o mesmo externalRef, em paralelo: um post só', async () => {
    const rs = await Promise.all(Array.from({ length: 6 }, () => post({ text: 'oi', externalRef: 'clique-1' })))
    expect(rs.map((r) => r.statusCode).sort()).toEqual([200, 200, 200, 200, 200, 201])
    expect(new Set(rs.map((r) => r.json().post.id)).size).toBe(1)
    expect((await rows(`SELECT count(*)::int AS n FROM posts`))[0].n).toBe(1)
  })

  it('dois workers ao mesmo tempo: o post sai uma vez só', async () => {
    await post({ text: 'oi' })
    st.delay = 100
    await Promise.all([publishDue(pool as any, log), publishDue(pool as any, log), publishDue(pool as any, log)])
    expect(st.publish).toBe(1)
    expect(await events('post.published')).toHaveLength(1)
  })

  it('reenvio em paralelo de um post que falhou: um retry vale, os outros levam 409, e sai uma vez só', async () => {
    st.publishError = new ProviderError('fatal', 'recusou')
    const id = (await post({ text: 'x' })).json().post.id
    await publishDue(pool as any, log)
    st.publishError = null
    const rs = await Promise.all(Array.from({ length: 4 }, () => app.inject({ method: 'POST', url: `/v1/posts/${id}/retry`, headers: auth(), payload: {} })))
    expect(rs.map((r) => r.statusCode).sort()).toEqual([200, 409, 409, 409])
    const before = st.publish
    await publishDue(pool as any, log)
    await publishDue(pool as any, log)
    expect(st.publish - before).toBe(1)
  })
})

describe('agendamento e fuso', () => {
  it('data com fuso vale no instante certo; sem fuso é recusada; antes da hora nada sai', async () => {
    const at = new Date(Date.now() + 2 * 3600_000)
    const p = (off: string, shift: number) => new Date(at.getTime() + shift).toISOString().replace('Z', '').slice(0, 19) + off
    // o mesmo instante escrito em -03:00 e em +09:00
    const brt = p('-03:00', -3 * 3600_000), tok = p('+09:00', 9 * 3600_000)
    const a = (await post({ text: 'a', scheduledAt: brt })).json().post
    const b = (await post({ text: 'b', scheduledAt: tok })).json().post
    expect(new Date(a.scheduledAt).getTime()).toBe(new Date(b.scheduledAt).getTime())
    expect(Math.abs(new Date(a.scheduledAt).getTime() - at.getTime())).toBeLessThan(1000)
    expect((await post({ text: 'c', scheduledAt: at.toISOString().slice(0, 19) })).statusCode).toBe(400)
    expect((await post({ text: 'd', scheduledAt: '2027-02-30T10:00:00-03:00' })).statusCode).toBe(400)
    expect(await publishDue(pool as any, log)).toBe(0)
    expect(st.publish).toBe(0)
    // vence: passa a sair
    await pool.query(`UPDATE posts SET scheduled_at = now() - interval '1 minute' WHERE id = $1`, [a.id])
    expect(await publishDue(pool as any, log)).toBe(1)
    expect(st.publish).toBe(1)
  })
})

describe('limite de taxa e erro passageiro da rede', () => {
  it('erro passageiro (429/5xx que não passou): o post falha com motivo transient, avisa uma vez e pode ser reenviado', async () => {
    st.publishError = new ProviderError('transient', 'facebook: HTTP 429', '{"error":{"message":"rate limit"}}')
    const id = (await post({ text: 'x' })).json().post.id
    await publishDue(pool as any, log)
    await publishDue(pool as any, log) // não volta sozinho para a fila
    expect(st.publish).toBe(1)
    expect((await rows(`SELECT status FROM posts WHERE id = $1`, id))[0].status).toBe('failed')
    expect((await events('post.failed')).map((e) => e.data.reason)).toEqual(['transient'])
    expect((await rows(`SELECT status FROM channels`))[0].status).toBe('active') // limite de taxa não derruba o canal
    st.publishError = null
    expect((await app.inject({ method: 'POST', url: `/v1/posts/${id}/retry`, headers: auth(), payload: {} })).statusCode).toBe(200)
    await publishDue(pool as any, log)
    expect((await rows(`SELECT status FROM posts WHERE id = $1`, id))[0].status).toBe('published')
  })
})
