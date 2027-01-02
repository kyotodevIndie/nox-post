// Instagram Profissional ligado a uma Página do Facebook: foto, carrossel (2 a 10), Reels e Stories.
// Adaptado de instagram.provider.ts do Postiz (gitroomhq/postiz-app, AGPL-3.0): containers de mídia,
// checagem de status_code, container de carrossel e media_publish (postPending / checkPostStatus / finalizePost).
import { ProviderError } from '../lib/errors'
import { pjson } from './http'
import { isVideo } from './media'
import { GRAPH, INSTAGRAM_RULES, classifyWith, metaAuthUrl, metaLongLivedToken, metaPages } from './meta'
import type { ChannelCtx, Credentials, MetricsOutcome, PostMetrics, Provider, PublishOutcome } from './types'

const SCOPES = ['instagram_basic', 'pages_show_list', 'pages_read_engagement', 'business_management', 'instagram_content_publish']
/** Pedido na tela do OAuth, mas não exigido: sem ele o canal publica e só as métricas respondem needs_scope. */
export const INSIGHTS_SCOPE = 'instagram_manage_insights'
/**
 * Chave das métricas (IG_INSIGHTS_ENABLED, desligada por padrão): o escopo depende de aprovação no app da Meta.
 * Desligada, o OAuth não o pede e nenhum retrato é agendado nem lido.
 */
export const insightsEnabled = () => ['1', 'true'].includes(process.env.IG_INSIGHTS_ENABLED ?? '')
const classify = classifyWith(INSTAGRAM_RULES)

// Métricas do post (Instagram Media Insights). impressions e plays saíram da API em 2025; views tomou o lugar.
const METRICS = ['views', 'reach', 'likes', 'comments', 'saved', 'shares', 'total_interactions'] as const
const METRIC_KEY: Record<(typeof METRICS)[number], keyof PostMetrics> = {
  views: 'views', reach: 'reach', likes: 'likes', comments: 'comments', saved: 'saved', shares: 'shares', total_interactions: 'totalInteractions',
}

/** Lê a resposta do /insights: cada métrica vem em values[0].value ou em total_value.value. */
export function parseInsights(r: any): PostMetrics {
  const out: PostMetrics = { views: null, reach: null, likes: null, comments: null, saved: null, shares: null, totalInteractions: null }
  for (const d of r?.data ?? []) {
    const key = METRIC_KEY[d?.name as (typeof METRICS)[number]]
    if (!key) continue
    const v = d.total_value?.value ?? d.values?.[0]?.value
    out[key] = typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null
  }
  return out
}

/**
 * Erro da Graph que tem resposta definitiva para as métricas:
 * - (#10) ou (#200): falta a permissão de métricas → needs_scope;
 * - (#100) com subcódigo 33 ou "does not exist"/"not support": o post sumiu ou não é medido → unavailable.
 * O resto (token, limite de chamadas, rede fora) volta null e o erro segue para o worker tentar de novo.
 */
export function insightsVerdict(e: unknown): 'needs_scope' | 'unavailable' | null {
  if (!(e instanceof ProviderError) || !e.detail) return null
  let err: any
  try { err = JSON.parse(e.detail)?.error } catch { return null }
  if (!err) return null
  if (err.code === 10 || err.code === 200) return 'needs_scope'
  if (err.code === 100 && (err.error_subcode === 33 || /does not exist|not support/i.test(String(err.message ?? '')))) return 'unavailable'
  return null
}

interface Pending {
  postType: 'single' | 'carousel' | 'stories'
  containers: string[]
  message: string
  carouselId?: string
  published?: string[]
}

async function containerStatus(id: string, token: string): Promise<string> {
  const r = await pjson(`${GRAPH}/${id}?fields=status_code,status&access_token=${token}`, { classify, label: 'instagram: status da mídia' })
  if (r.status_code === 'ERROR' || r.status_code === 'EXPIRED') {
    const known = classify(String(r.status ?? ''), 200)
    throw new ProviderError('fatal', `instagram: ${known?.message ?? r.status ?? 'o Instagram não conseguiu processar a mídia'}`, JSON.stringify(r))
  }
  return r.status_code
}

async function permalink(mediaId: string, token: string, channel: ChannelCtx): Promise<string> {
  try {
    const r = await pjson(`${GRAPH}/${mediaId}?fields=permalink&access_token=${token}`, { label: 'instagram: link' })
    return r.permalink
  } catch {
    return `https://www.instagram.com/${channel.username ?? ''}`
  }
}

async function mediaPublish(channel: ChannelCtx, token: string, creationId: string): Promise<string> {
  const r = await pjson(`${GRAPH}/${channel.externalId}/media_publish?creation_id=${creationId}&access_token=${token}`, {
    method: 'POST', classify, label: 'instagram: publicar', publish: true,
  })
  return r.id
}

export const instagram: Provider = {
  network: 'instagram',
  label: 'Instagram (via Página do Facebook)',
  requiredEnv: ['FACEBOOK_APP_ID', 'FACEBOOK_APP_SECRET'],

  authUrl: ({ state, redirectUri }) => metaAuthUrl({ state, redirectUri, scopes: insightsEnabled() ? [...SCOPES, INSIGHTS_SCOPE] : SCOPES }),

  async connect({ code, redirectUri }) {
    // só as de publicar são exigidas; a de métricas é opcional (fica registrada em meta.scopes)
    const { token: userToken, granted } = await metaLongLivedToken({ code, redirectUri, scopes: SCOPES, label: 'instagram' })
    const pages = (await metaPages(userToken, 'id,name,access_token,instagram_business_account')).filter((p) => p.instagram_business_account)
    if (!pages.length) throw new ProviderError('fatal', 'instagram: nenhuma conta Profissional ligada a uma página autorizada foi encontrada')
    const out = []
    for (const p of pages) {
      const ig = await pjson(`${GRAPH}/${p.instagram_business_account.id}?fields=id,username,name,profile_picture_url&access_token=${p.access_token}`, {
        label: 'instagram: dados da conta',
      })
      out.push({
        externalId: String(ig.id), name: ig.name || ig.username, username: ig.username, picture: ig.profile_picture_url,
        credentials: { accessToken: p.access_token }, expiresAt: null, meta: { pageId: String(p.id), scopes: granted },
      })
    }
    return out
  },

  validate(post) {
    const story = post.settings.post_type === 'story'
    if (!post.media.length) return 'Instagram: precisa de pelo menos uma imagem ou vídeo'
    if (!story && post.media.length > 10) return 'Instagram: carrossel aceita no máximo 10 mídias'
    if (post.text.length > 2200) return 'Instagram: legenda passa de 2.200 caracteres'
    return null
  },

  async publish(_channel, creds, post) {
    const story = post.settings.post_type === 'story'
    const carousel = post.media.length > 1 && !story
    const containers: string[] = []
    for (const m of post.media) {
      const q = new URLSearchParams({ access_token: creds.accessToken })
      if (isVideo(m)) {
        q.set('video_url', m.url)
        q.set('media_type', story ? 'STORIES' : carousel ? 'VIDEO' : 'REELS')
        if (m.thumbnail && !story && !carousel) q.set('cover_url', m.thumbnail)
      } else {
        q.set('image_url', m.url)
        if (story) q.set('media_type', 'STORIES')
        if (m.alt && !story) q.set('alt_text', m.alt)
      }
      if (carousel) q.set('is_carousel_item', 'true')
      if (post.media.length === 1 && !story) q.set('caption', post.text)
      const r = await pjson(`${GRAPH}/${_channel.externalId}/media?${q}`, { method: 'POST', classify, label: 'instagram: criar mídia' })
      containers.push(r.id)
    }
    const pendingData: Pending = { postType: story ? 'stories' : carousel ? 'carousel' : 'single', containers, message: post.text }
    return { status: 'processing', pendingData }
  },

  async check(channel: ChannelCtx, creds: Credentials, p: Pending): Promise<PublishOutcome> {
    const token = creds.accessToken
    if (p.carouselId) {
      const st = await containerStatus(p.carouselId, token)
      if (st === 'IN_PROGRESS') return { status: 'processing', pendingData: p }
      const mediaId = await mediaPublish(channel, token, p.carouselId)
      return { status: 'published', remoteId: mediaId, remoteUrl: await permalink(mediaId, token, channel) }
    }

    for (const id of p.containers) {
      if (p.published?.includes(id)) continue
      if ((await containerStatus(id, token)) === 'IN_PROGRESS') return { status: 'processing', pendingData: p }
    }

    if (p.postType === 'carousel') {
      const q = new URLSearchParams({ media_type: 'CAROUSEL', children: p.containers.join(','), caption: p.message, access_token: token })
      const r = await pjson(`${GRAPH}/${channel.externalId}/media?${q}`, { method: 'POST', classify, label: 'instagram: criar carrossel' })
      return { status: 'processing', pendingData: { ...p, carouselId: r.id } }
    }

    if (p.postType === 'stories') {
      // Cada mídia vira um story. Guarda as já publicadas para uma nova checagem não repetir.
      const published = [...(p.published ?? [])]
      let last = ''
      for (const id of p.containers) {
        if (published.includes(id)) continue
        try {
          last = await mediaPublish(channel, token, id)
        } catch (e) {
          if (!published.length || !(e instanceof ProviderError)) throw e
          // Falha no meio: os stories já publicados não podem sair de novo. Erro passageiro: guarda o progresso e a próxima checagem
          // continua só dos que faltam. Outro erro: o post falha, mas diz quantos já saíram (o reenvio do tenant precisa saber).
          if (e.kind === 'transient') return { status: 'processing', pendingData: { ...p, published } }
          throw new ProviderError(e.kind, `${e.message} (${published.length} de ${p.containers.length} stories já foram publicados; não reenvie os que já saíram)`, e.detail)
        }
        published.push(id)
      }
      return { status: 'published', remoteId: last || p.containers.at(-1)!, remoteUrl: `https://www.instagram.com/stories/${channel.username ?? ''}` }
    }

    const mediaId = await mediaPublish(channel, token, p.containers[0])
    return { status: 'published', remoteId: mediaId, remoteUrl: await permalink(mediaId, token, channel) }
  },

  // Envio sem resposta (media_publish): olha as últimas mídias da conta e procura a mesma legenda criada depois do início do envio.
  // Story não aparece nessa lista, então não dá para conferir: fica como falha com o aviso.
  async findPublished(channel, creds, post, since) {
    if (!post.text || post.settings.post_type === 'story') return null
    const r = await pjson(`${GRAPH}/${channel.externalId}/media?fields=id,caption,timestamp,permalink&limit=5&access_token=${creds.accessToken}`, { classify, label: 'instagram: conferir posts', retries: 1 })
    const hit = (r.data ?? []).find((m: any) => m.caption === post.text && Date.parse(m.timestamp) >= since.getTime())
    return hit ? { remoteId: hit.id, remoteUrl: hit.permalink ?? null } : null
  },

  metricsEnabled: insightsEnabled,

  // story some em 24 h: fica fora das métricas
  measurable: (post) => post.settings?.post_type !== 'story',

  async metrics(channel: ChannelCtx, creds: Credentials, post): Promise<MetricsOutcome> {
    // canal conectado depois da mudança sabe o que foi concedido; o de antes (sem meta.scopes) descobre pela resposta
    const scopes = channel.meta?.scopes
    if (Array.isArray(scopes) && !scopes.includes(INSIGHTS_SCOPE)) return { status: 'needs_scope' }
    const q = new URLSearchParams({ metric: METRICS.join(','), access_token: creds.accessToken })
    try {
      // sem retentativa aqui: quem tenta de novo é o laço de métricas, na volta seguinte
      const r = await pjson(`${GRAPH}/${encodeURIComponent(post.remoteId)}/insights?${q}`, { label: 'instagram: métricas', retries: 0 })
      return { status: 'ok', metrics: parseInsights(r) }
    } catch (e) {
      const verdict = insightsVerdict(e)
      if (verdict) return { status: verdict }
      throw e
    }
  },
}
