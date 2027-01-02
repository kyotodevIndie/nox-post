import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { ProviderError } from '../../src/lib/errors'
import { facebook } from '../../src/providers/facebook'
import { pfetch, setSleep } from '../../src/providers/http'
import { instagram } from '../../src/providers/instagram'
import { fixText, linkedin } from '../../src/providers/linkedin'
import { FACEBOOK_RULES, INSTAGRAM_RULES, classifyWith } from '../../src/providers/meta'
import { postIdFromRaw, tiktok } from '../../src/providers/tiktok'
import { youtube } from '../../src/providers/youtube'
import { backoffSeconds } from '../../src/services/outbox'
import { signWebhook, signaturesMatch } from '../../src/security/signature'
import { open, seal } from '../../src/security/secretBox'

beforeAll(() => {
  setSleep(async () => {})
  process.env.SECRETS_KEY = 'test-0123456789abcdef0123456789abcdef'
})
afterEach(() => vi.unstubAllGlobals())

const res = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers })

describe('pfetch', () => {
  it('tenta de novo em 429 e devolve a resposta boa', async () => {
    const f = vi.fn().mockResolvedValueOnce(res(429, 'slow down')).mockResolvedValueOnce(res(200, { ok: 1 }))
    vi.stubGlobal('fetch', f)
    const r = await pfetch('https://x.test')
    expect(await r.json()).toEqual({ ok: 1 })
    expect(f).toHaveBeenCalledTimes(2)
  })

  it('401 vira reauth, 400 vira fatal com o corpo no detalhe', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(res(401, 'nope')))
    await expect(pfetch('https://x.test')).rejects.toMatchObject({ kind: 'reauth' })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(res(400, '{"error":"bad"}')))
    await expect(pfetch('https://x.test', { label: 'teste' })).rejects.toMatchObject({ kind: 'fatal', message: 'teste: HTTP 400', detail: '{"error":"bad"}' })
  })

  it('usa a tabela de erros do provider', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(res(400, '{"error":{"message":"Error validating access token"}}')))
    await expect(pfetch('https://x.test', { classify: classifyWith(FACEBOOK_RULES) })).rejects.toMatchObject({ kind: 'reauth' })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(res(400, '{"error":{"code":2207042}}')))
    await expect(pfetch('https://x.test', { classify: classifyWith(INSTAGRAM_RULES) })).rejects.toMatchObject({ kind: 'fatal', message: 'limite de 25 posts por dia da conta atingido' })
  })

  it('5xx que não passa vira transient', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(res(503, 'down')))
    await expect(pfetch('https://x.test', { retries: 1 })).rejects.toMatchObject({ kind: 'transient' })
  })
})

describe('validações', () => {
  const p = (o: any) => ({ text: '', media: [], settings: {}, ...o })
  const img = { url: 'https://cdn.test/a.jpg', type: 'image' as const }
  const vid = { url: 'https://cdn.test/a.mp4', type: 'video' as const }

  it('instagram exige mídia', () => {
    expect(instagram.validate(p({ text: 'oi' }))).toMatch(/pelo menos uma/)
    expect(instagram.validate(p({ media: [img] }))).toBeNull()
  })
  it('youtube exige um vídeo e título', () => {
    expect(youtube.validate(p({ media: [vid] }))).toMatch(/title/)
    expect(youtube.validate(p({ media: [vid], settings: { title: 'Vídeo' } }))).toBeNull()
    expect(youtube.validate(p({ media: [img], settings: { title: 'x' } }))).toMatch(/um vídeo/)
  })
  it('tiktok sempre mostra a tela de autorização (dá para trocar de conta)', () => {
    process.env.TIKTOK_CLIENT_KEY ??= 'tk'
    const { url } = tiktok.authUrl!({ state: 's', redirectUri: 'https://api.test/oauth/tiktok/callback' })
    expect(new URL(url).searchParams.get('disable_auto_auth')).toBe('1')
  })
  it('tiktok pede só os escopos que usa (video.upload é do envio como rascunho, que não fazemos)', () => {
    process.env.TIKTOK_CLIENT_KEY ??= 'tk'
    const { url } = tiktok.authUrl!({ state: 's', redirectUri: 'https://api.test/oauth/tiktok/callback' })
    expect(new URL(url).searchParams.get('scope')!.split(',')).toEqual(['user.info.basic', 'user.info.profile', 'video.publish'])
  })
  it('tiktok creator_info: uma chamada só, no formato da API', async () => {
    const f = vi.fn().mockResolvedValue(res(200, {
      data: {
        creator_avatar_url: 'https://p16.tiktok.test/a.jpg', creator_username: 'cafe.estudio', creator_nickname: 'Café Estúdio',
        privacy_level_options: ['FOLLOWER_OF_CREATOR', 'SELF_ONLY'], comment_disabled: false, duet_disabled: true, stitch_disabled: true, max_video_post_duration_sec: 600,
      },
      error: { code: 'ok', message: '', log_id: 'x' },
    }))
    vi.stubGlobal('fetch', f)
    const creator = await tiktok.creatorInfo!({ externalId: 'o1', name: 'Café', username: 'cafe.estudio', meta: {} }, { accessToken: 'tok' })
    expect(creator).toEqual({
      nickname: 'Café Estúdio', username: 'cafe.estudio', avatarUrl: 'https://p16.tiktok.test/a.jpg',
      privacyLevelOptions: ['FOLLOWER_OF_CREATOR', 'SELF_ONLY'], commentDisabled: false, duetDisabled: true, stitchDisabled: true, maxVideoPostDurationSec: 600,
    })
    const [url, init] = f.mock.calls[0]
    expect([url, init.method, init.headers.Authorization]).toEqual(['https://open.tiktokapis.com/v2/post/publish/creator_info/query/', 'POST', 'Bearer tok'])

    // token recusado: reauth, sem tentar de novo; 429: não fica esperando
    f.mockReset().mockResolvedValue(res(401, { error: { code: 'access_token_invalid' } }))
    await expect(tiktok.creatorInfo!({ externalId: 'o1', name: 'Café', username: null, meta: {} }, { accessToken: 'tok' })).rejects.toMatchObject({ kind: 'reauth' })
    f.mockReset().mockResolvedValue(res(429, { error: { code: 'rate_limit_exceeded' } }))
    await expect(tiktok.creatorInfo!({ externalId: 'o1', name: 'Café', username: null, meta: {} }, { accessToken: 'tok' })).rejects.toMatchObject({ kind: 'transient' })
    expect(f).toHaveBeenCalledTimes(1)
    // 200 com erro no corpo
    f.mockReset().mockResolvedValue(res(200, { data: {}, error: { code: 'spam_risk_user_banned_from_posting', message: 'banned' } }))
    await expect(tiktok.creatorInfo!({ externalId: 'o1', name: 'Café', username: null, meta: {} }, { accessToken: 'tok' })).rejects.toMatchObject({ kind: 'fatal', message: 'tiktok: creator_info (banned)' })
  })

  it('tiktok exige um vídeo', () => {
    expect(tiktok.validate(p({ media: [vid] }))).toBeNull()
    expect(tiktok.validate(p({ media: [img] }))).toMatch(/um vídeo/)
  })
  it('facebook e linkedin não misturam vídeo com foto', () => {
    expect(facebook.validate(p({ media: [img, vid] }))).toMatch(/misturar/)
    expect(linkedin.validate(p({ media: [img, vid] }))).toMatch(/misturar/)
    expect(linkedin.validate(p({ text: 'só texto' }))).toBeNull()
  })
})

describe('instagram', () => {
  const channel = { externalId: '1789', name: 'Loja', username: 'loja', meta: { pageId: '55' } }
  const creds = { accessToken: 'tok' }

  it('carrossel: cria containers, espera, cria o carrossel e publica', async () => {
    const calls: string[] = []
    let n = 0
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${url.split('?')[0]}`)
      if (url.includes('/1789/media_publish')) return res(200, { id: 'MEDIA1' })
      if (url.includes('/1789/media?') && url.includes('CAROUSEL')) return res(200, { id: 'CAR' })
      if (url.includes('/1789/media?')) return res(200, { id: `C${++n}` })
      if (url.includes('fields=status_code')) return res(200, { status_code: 'FINISHED' })
      if (url.includes('fields=permalink')) return res(200, { permalink: 'https://instagram.com/p/xyz' })
      return res(404, 'inesperado')
    }))
    const media = [{ url: 'https://cdn.test/a.jpg', type: 'image' as const }, { url: 'https://cdn.test/b.jpg', type: 'image' as const }]
    const first = await instagram.publish(channel, creds, { text: 'legenda', media, settings: {} })
    expect(first).toMatchObject({ status: 'processing', pendingData: { postType: 'carousel', containers: ['C1', 'C2'] } })
    const second = await instagram.check!(channel, creds, (first as any).pendingData)
    expect(second).toMatchObject({ status: 'processing', pendingData: { carouselId: 'CAR' } })
    const third = await instagram.check!(channel, creds, (second as any).pendingData)
    expect(third).toEqual({ status: 'published', remoteId: 'MEDIA1', remoteUrl: 'https://instagram.com/p/xyz' })
  })

  describe('stories com várias mídias: falha no meio', () => {
    const pending = { postType: 'stories' as const, containers: ['S1', 'S2', 'S3'], message: '' }
    const graph = (failOn: string, status: number) => {
      const published: string[] = []
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        const id = /creation_id=(\w+)/.exec(url)?.[1]
        if (url.includes('/1789/media_publish')) {
          if (failOn && id === failOn) return res(status, { error: { message: 'x' } })
          published.push(id!)
          return res(200, { id: `M-${id}` })
        }
        if (url.includes('fields=status_code')) return res(200, { status_code: 'FINISHED' })
        return res(404, 'inesperado')
      }))
      return published
    }

    it('erro passageiro no 2º: guarda o que já saiu e a checagem seguinte publica só os que faltam (sem repetir o 1º)', async () => {
      const published = graph('S2', 503)
      const first = await instagram.check!(channel, creds, pending)
      expect(first).toMatchObject({ status: 'processing', pendingData: { published: ['S1'] } })
      expect(published).toEqual(['S1'])
      const again = graph('', 200)
      const done = await instagram.check!(channel, creds, (first as any).pendingData)
      expect(done).toMatchObject({ status: 'published' })
      expect(again).toEqual(['S2', 'S3'])
    })

    it('erro definitivo no 3º: o post falha dizendo quantos stories já saíram', async () => {
      const published = graph('S3', 400)
      await expect(instagram.check!(channel, creds, pending)).rejects.toMatchObject({ kind: 'fatal', message: expect.stringContaining('2 de 3 stories já foram publicados') })
      expect(published).toEqual(['S1', 'S2'])
    })

    it('erro no 1º (nada saiu): segue como antes, sem mensagem de progresso', async () => {
      graph('S1', 400)
      const e = await instagram.check!(channel, creds, pending).catch((x) => x)
      expect(e).toBeInstanceOf(ProviderError)
      expect(e.message).not.toContain('já foram publicados')
    })
  })

  it('container com ERROR vira falha com a mensagem traduzida', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => res(200, { status_code: 'ERROR', status: 'Error: 2207026' })))
    await expect(instagram.check!(channel, creds, { postType: 'single', containers: ['C1'], message: '' }))
      .rejects.toMatchObject({ kind: 'fatal', message: 'instagram: formato de vídeo não suportado' })
  })
})

describe('youtube: métricas (Data API falsa)', () => {
  const read = () => youtube.metrics!({} as any, { accessToken: 't' }, { remoteId: 'vid1', settings: {} })

  it('nasce desligada e liga por YOUTUBE_METRICS_ENABLED', () => {
    delete process.env.YOUTUBE_METRICS_ENABLED
    expect(youtube.metricsEnabled!()).toBe(false)
    process.env.YOUTUBE_METRICS_ENABLED = 'true'
    expect(youtube.metricsEnabled!()).toBe(true)
    delete process.env.YOUTUBE_METRICS_ENABLED
  })

  it('lê visualizações, curtidas e comentários; o que a rede esconde vem null', async () => {
    const f = vi.fn(async () => res(200, { items: [{ statistics: { viewCount: '120', likeCount: '8', commentCount: '2' } }] }))
    vi.stubGlobal('fetch', f)
    expect(await read()).toEqual({ status: 'ok', metrics: { views: 120, likes: 8, comments: 2, totalInteractions: 10, reach: null, saved: null, shares: null } })
    expect((f.mock.calls[0] as any)[0]).toBe('https://www.googleapis.com/youtube/v3/videos?part=statistics&id=vid1')
    vi.stubGlobal('fetch', vi.fn(async () => res(200, { items: [{ statistics: { viewCount: '3' } }] })))
    expect(await read()).toMatchObject({ metrics: { views: 3, likes: null, comments: null, totalInteractions: null } })
  })

  it('vídeo apagado: unavailable; cota esgotada: unavailable só naquele retrato', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => res(200, { items: [] })))
    expect(await read()).toEqual({ status: 'unavailable' })
    vi.stubGlobal('fetch', vi.fn(async () => res(403, { error: { errors: [{ reason: 'quotaExceeded' }] } })))
    expect(await read()).toEqual({ status: 'unavailable', onlyThisWindow: true })
  })

  it('limite de ritmo ou queda é erro passageiro (o worker tenta depois)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => res(403, { error: { errors: [{ reason: 'rateLimitExceeded' }] } })))
    await expect(read()).rejects.toMatchObject({ kind: 'transient' })
    vi.stubGlobal('fetch', vi.fn(async () => res(503, 'down')))
    await expect(read()).rejects.toMatchObject({ kind: 'transient' })
  })
})

describe('instagram: métricas (Graph falsa)', () => {
  const channel = { externalId: '1789', name: 'Loja', username: 'loja', meta: { pageId: '55', scopes: ['instagram_basic', 'instagram_manage_insights'] } }
  const creds = { accessToken: 'tok' }
  const post = { remoteId: '17900001', settings: {} }
  const graphError = (code: number, message: string, subcode?: number) => res(400, { error: { message, type: 'OAuthException', code, error_subcode: subcode } })

  it('lê as sete métricas (values ou total_value) e pede só as que existem desde 2025', async () => {
    const urls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      urls.push(url)
      return res(200, { data: [
        { name: 'views', period: 'lifetime', values: [{ value: 1200 }] },
        { name: 'reach', period: 'lifetime', values: [{ value: 900 }] },
        { name: 'likes', total_value: { value: 80 } },
        { name: 'comments', values: [{ value: 7 }] },
        { name: 'saved', values: [{ value: 12 }] },
        { name: 'shares', values: [{ value: 3 }] },
        { name: 'total_interactions', values: [{ value: 102 }] },
      ] })
    }))
    expect(await instagram.metrics!(channel, creds, post)).toEqual({
      status: 'ok', metrics: { views: 1200, reach: 900, likes: 80, comments: 7, saved: 12, shares: 3, totalInteractions: 102 },
    })
    const u = new URL(urls[0]!)
    expect(u.pathname).toBe('/v25.0/17900001/insights')
    expect(u.searchParams.get('metric')).toBe('views,reach,likes,comments,saved,shares,total_interactions')
    expect(urls[0]).not.toMatch(/impressions|plays/)
  })

  it('número que a rede não devolve fica null', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => res(200, { data: [{ name: 'reach', values: [{ value: 5 }] }] })))
    expect(await instagram.metrics!(channel, creds, post)).toEqual({
      status: 'ok', metrics: { views: null, reach: 5, likes: null, comments: null, saved: null, shares: null, totalInteractions: null },
    })
  })

  it('canal conectado sem a permissão de métricas: needs_scope sem chamar a Graph', async () => {
    const f = vi.fn()
    vi.stubGlobal('fetch', f)
    expect(await instagram.metrics!({ ...channel, meta: { scopes: ['instagram_basic'] } }, creds, post)).toEqual({ status: 'needs_scope' })
    expect(f).not.toHaveBeenCalled()
  })

  it('canal antigo (sem meta.scopes): a Graph recusa por permissão e vira needs_scope', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => graphError(10, '(#10) Application does not have permission for this action')))
    expect(await instagram.metrics!({ ...channel, meta: { pageId: '55' } }, creds, post)).toEqual({ status: 'needs_scope' })
  })

  it('post apagado na rede: unavailable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => graphError(100, "Unsupported get request. Object with ID '17900001' does not exist", 33)))
    expect(await instagram.metrics!(channel, creds, post)).toEqual({ status: 'unavailable' })
  })

  it('limite de chamadas: erro sem retentativa local (o laço tenta na volta seguinte)', async () => {
    const f = vi.fn(async () => graphError(4, '(#4) Application request limit reached'))
    vi.stubGlobal('fetch', f)
    await expect(instagram.metrics!(channel, creds, post)).rejects.toBeInstanceOf(ProviderError)
    expect(f).toHaveBeenCalledTimes(1)
  })

  it('token recusado: reauth (não vira needs_scope)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => res(401, { error: { message: 'Error validating access token', code: 190 } })))
    await expect(instagram.metrics!(channel, creds, post)).rejects.toMatchObject({ kind: 'reauth' })
  })

  it('story fica fora das métricas', () => {
    expect(instagram.measurable!({ settings: { post_type: 'story' } })).toBe(false)
    expect(instagram.measurable!({ settings: {} })).toBe(true)
  })

  it('IG_INSIGHTS_ENABLED desligada (padrão): o OAuth não pede o escopo e as métricas ficam paradas', () => {
    process.env.FACEBOOK_APP_ID = 'app'
    const scope = () => new URL(instagram.authUrl!({ state: 's', redirectUri: 'https://api.test/cb' }).url).searchParams.get('scope')!.split(',')
    for (const value of [undefined, '', '0', 'false']) {
      vi.stubEnv('IG_INSIGHTS_ENABLED', value)
      expect(scope()).not.toContain('instagram_manage_insights')
      expect(scope()).toContain('instagram_content_publish')
      expect(instagram.metricsEnabled!()).toBe(false)
    }
    for (const value of ['1', 'true']) {
      vi.stubEnv('IG_INSIGHTS_ENABLED', value)
      expect(scope()).toContain('instagram_manage_insights')
      expect(instagram.metricsEnabled!()).toBe(true)
    }
    vi.unstubAllEnvs()
  })

  it('OAuth pede o escopo de métricas, mas conectar sem ele continua valendo', async () => {
    vi.stubEnv('IG_INSIGHTS_ENABLED', 'true')
    process.env.FACEBOOK_APP_ID = 'app'
    process.env.FACEBOOK_APP_SECRET = 'segredo'
    expect(new URL(instagram.authUrl!({ state: 's', redirectUri: 'https://api.test/cb' }).url).searchParams.get('scope')).toContain('instagram_manage_insights')
    const graph = (granted: string[]) => vi.fn(async (url: string) => {
      if (url.includes('/oauth/access_token')) return res(200, { access_token: 'user-tok' })
      if (url.includes('/me/permissions')) return res(200, { data: granted.map((permission) => ({ permission, status: 'granted' })) })
      if (url.includes('/me/accounts')) return res(200, { data: [{ id: '55', name: 'Loja', access_token: 'page-tok', instagram_business_account: { id: '1789' } }] })
      if (url.includes('/me/businesses')) return res(200, { data: [] })
      if (url.includes('/1789?')) return res(200, { id: '1789', username: 'loja', name: 'Loja' })
      return res(404, 'inesperado')
    })
    const publishOnly = ['instagram_basic', 'pages_show_list', 'pages_read_engagement', 'business_management', 'instagram_content_publish']
    vi.stubGlobal('fetch', graph(publishOnly))
    const [acc] = await instagram.connect!({ code: 'c', redirectUri: 'https://api.test/cb' })
    expect(acc!.meta).toEqual({ pageId: '55', scopes: publishOnly })
    vi.stubGlobal('fetch', graph([...publishOnly, 'instagram_manage_insights']))
    expect((await instagram.connect!({ code: 'c', redirectUri: 'https://api.test/cb' }))[0]!.meta!.scopes).toContain('instagram_manage_insights')
    // sem a de publicar continua recusando
    vi.stubGlobal('fetch', graph(publishOnly.filter((s) => s !== 'instagram_content_publish')))
    await expect(instagram.connect!({ code: 'c', redirectUri: 'https://api.test/cb' })).rejects.toMatchObject({ kind: 'fatal' })
    vi.unstubAllEnvs()
  })
})

describe('utilitários', () => {
  it('fixText escapa a sintaxe do LinkedIn mas mantém menção de empresa', () => {
    expect(fixText('oi (teste) #tag')).toBe('oi \\(teste\\) \\#tag')
    expect(fixText('fala @[Nox](urn:li:organization:123) *top*')).toBe('fala @[Nox](urn:li:organization:123) \\*top\\*')
  })
  it('postIdFromRaw lê o int64 do TikTok sem arredondar', () => {
    expect(postIdFromRaw('{"data":{"publicaly_available_post_id":[7300123456789012345],"status":"PUBLISH_COMPLETE"}}')).toBe('7300123456789012345')
  })
  it('assinatura de webhook no formato do Nox', () => {
    const sig = signWebhook('segredo', '1700000000', '{"a":1}')
    expect(signaturesMatch(sig, sig)).toBe(true)
    expect(signaturesMatch(sig, signWebhook('outro', '1700000000', '{"a":1}'))).toBe(false)
  })
  it('secretBox ida e volta', () => {
    expect(open(seal('token'))).toBe('token')
  })
  it('backoff dobra até 6h', () => {
    expect([1, 2, 3].map(backoffSeconds)).toEqual([30, 60, 120])
    expect(backoffSeconds(30)).toBe(6 * 3600)
  })
  it('ProviderError guarda o tipo', () => {
    expect(new ProviderError('reauth', 'x').kind).toBe('reauth')
  })
})
