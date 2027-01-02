// Contrato dos providers. Inspirado na interface SocialProvider do Postiz (generateAuthUrl / authenticate /
// refreshToken / post / checkPostStatus / finalizePost), simplificado: o OAuth já devolve as contas
// (páginas, perfis, canais) e o `check` avança o post (inclui o que o Postiz chama de finalizePost).

export type Network =
  | 'facebook' | 'instagram' | 'linkedin' | 'linkedin-page' | 'youtube' | 'tiktok'
  | 'x' | 'threads' | 'pinterest' | 'reddit' | 'gmb' | 'dribbble' | 'tumblr' | 'slack' | 'discord' | 'telegram'
  | 'mastodon' | 'bluesky' | 'lemmy' | 'farcaster' | 'nostr' | 'vk' | 'kick' | 'twitch'
  | 'devto' | 'medium' | 'hashnode' | 'wordpress'

export interface MediaItem {
  url: string
  type: 'image' | 'video'
  thumbnail?: string
  alt?: string
}

/** Credenciais guardadas cifradas por canal. Cada provider sabe o que põe aqui. */
export interface Credentials {
  accessToken: string
  refreshToken?: string
  [k: string]: unknown
}

export interface ConnectedAccount {
  externalId: string
  name: string
  username?: string
  picture?: string
  credentials: Credentials
  /** Vencimento do access token; null = não vence ou não tem como renovar. */
  expiresAt: Date | null
  meta?: Record<string, unknown>
}

export interface ChannelCtx {
  externalId: string
  name: string
  username: string | null
  meta: Record<string, any>
}

export interface PostInput {
  text: string
  media: MediaItem[]
  settings: Record<string, any>
}

/** O que a conta do TikTok permite agora (creator_info): a tela de publicar mostra só isso. */
export interface TiktokCreator {
  nickname: string
  username: string | null
  avatarUrl: string | null
  /** Ex.: PUBLIC_TO_EVERYONE, MUTUAL_FOLLOW_FRIENDS, FOLLOWER_OF_CREATOR, SELF_ONLY. App sem auditoria: só SELF_ONLY. */
  privacyLevelOptions: string[]
  commentDisabled: boolean
  duetDisabled: boolean
  stitchDisabled: boolean
  maxVideoPostDurationSec: number | null
}

export type PublishOutcome =
  | { status: 'published'; remoteId: string; remoteUrl: string | null }
  | { status: 'processing'; pendingData: unknown }

/** Números de um post publicado. null = a rede não devolveu esse número para este tipo de post. */
export interface PostMetrics {
  views: number | null
  reach: number | null
  likes: number | null
  comments: number | null
  saved: number | null
  shares: number | null
  totalInteractions: number | null
}

/**
 * Resultado da leitura de métricas:
 * - ok: números lidos;
 * - unavailable: o post não existe mais na rede (apagado); não adianta tentar de novo. Com `onlyThisWindow`, só este
 *   retrato ficou sem números (ex.: cota esgotada) e os próximos seguem agendados;
 * - needs_scope: o canal foi conectado sem a permissão de métricas; reconectar resolve.
 * Falha passageira (limite de chamadas, rede fora do ar) é ProviderError: o worker tenta de novo depois.
 */
export type MetricsOutcome =
  | { status: 'ok'; metrics: PostMetrics }
  | { status: 'unavailable'; onlyThisWindow?: boolean }
  | { status: 'needs_scope' }

export interface Provider {
  network: Network
  label: string
  /** Variáveis de ambiente obrigatórias; sem elas a rede fica desligada. */
  requiredEnv: string[]
  /** Substitui a checagem de `requiredEnv` quando há mais de um conjunto de variáveis que serve. */
  configured?(env: NodeJS.ProcessEnv): boolean
  /** Conexão por OAuth (authUrl + connect). `query` traz o resto dos parâmetros do callback (ex.: device_id do VK). */
  authUrl?(p: { state: string; redirectUri: string }): { url: string; codeVerifier?: string }
  connect?(p: { code: string; codeVerifier?: string; redirectUri: string; query?: Record<string, string> }): Promise<ConnectedAccount[]>
  /**
   * Conexão por credenciais (token de API, instância, senha de app, webhook), para redes sem OAuth ou com OAuth por
   * instância. `credentialFields` lista os campos aceitos em POST /v1/channels/connect `credentials`.
   */
  credentialFields?: string[]
  connectWith?(input: Record<string, string>): Promise<ConnectedAccount[]>
  /** Renova o access token. Sem implementação = o canal precisa ser reconectado quando vencer. */
  refresh?(creds: Credentials, channel: ChannelCtx): Promise<{ credentials: Credentials; expiresAt: Date | null }>
  /**
   * Opcional: revoga na rede a autorização dada ao app (ao desconectar o canal). Uma tentativa só; falha lança, e quem
   * chama apaga o token mesmo assim.
   */
  revoke?(creds: Credentials): Promise<void>
  /** Valida o post antes de aceitar (mensagem de erro em português) ou null se estiver ok. */
  validate(post: PostInput): string | null
  publish(channel: ChannelCtx, creds: Credentials, post: PostInput): Promise<PublishOutcome>
  /** Só TikTok: o creator_info da conta (GET /v1/channels/:id/tiktok-creator). */
  creatorInfo?(channel: ChannelCtx, creds: Credentials): Promise<TiktokCreator>
  /** Obrigatório se `publish` pode devolver processing. Uma checagem só, sem laço: quem repete é o worker. */
  check?(channel: ChannelCtx, creds: Credentials, pendingData: any): Promise<PublishOutcome>
  /**
   * Opcional, só leitura: confere na rede se um envio que ficou sem resposta (`uncertain`) chegou a publicar. Olha os posts
   * recentes do canal e devolve o que tem o mesmo conteúdo e foi criado a partir de `since`; null se não achou. O worker
   * só usa o resultado para dar o post como publicado (nunca reenvia sozinho).
   */
  findPublished?(channel: ChannelCtx, creds: Credentials, post: PostInput, since: Date): Promise<{ remoteId: string; remoteUrl: string | null } | null>
  /**
   * Opcional: métricas de um post publicado (`remoteId` = id do post na rede). Só redes que implementam ganham os
   * retratos de 1, 7 e 30 dias. `settings` é o do post (ex.: story fica de fora).
   */
  metrics?(channel: ChannelCtx, creds: Credentials, post: { remoteId: string; settings: Record<string, any> }): Promise<MetricsOutcome>
  /** Opcional: o post ganha retratos de métricas? (ex.: o Instagram não mede story). Sem isso, todo post publicado ganha. */
  measurable?(post: { settings: Record<string, any> }): boolean
  /** Opcional: a leitura de métricas está ligada neste ambiente? Desligada, nada é agendado nem lido. Sem isso, ligada. */
  metricsEnabled?(): boolean
}
