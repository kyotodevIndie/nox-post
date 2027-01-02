/** Erro de domínio com status HTTP e código estável (vai para a resposta). */
export class AppError extends Error {
  constructor(public status: number, public code: string, message?: string, public details?: Record<string, unknown>) {
    super(message ?? code)
  }
}

/**
 * Erro vindo de uma rede social. `kind` decide o que o worker faz:
 * - reauth: token inválido/revogado. Tenta renovar uma vez; se não der, o canal vira needs_reauth.
 * - fatal: a rede recusou o conteúdo ou a chamada. O post falha com a mensagem.
 * - transient: a rede não respondeu direito (429/5xx depois das retentativas). O post falha, mas pode ser reenviado.
 * - uncertain: o envio final de publicação ficou sem resposta (timeout, conexão caída). A rede pode ter publicado; o post falha
 *   com aviso e ninguém reenvia sozinho.
 */
export class ProviderError extends Error {
  constructor(public kind: 'reauth' | 'fatal' | 'transient' | 'uncertain', message: string, public detail?: string) {
    super(message)
  }
}

/**
 * Mensagens em português para os erros que o próprio Fastify gera (corpo que não é JSON, corpo grande, tipo de conteúdo,
 * limite de pedidos, rota que não existe). Sem isso, o cliente do tenant recebe o texto em inglês do framework.
 */
const FRAMEWORK_MESSAGES: Record<number, string> = {
  400: 'Pedido inválido.',
  401: 'Entre de novo.',
  403: 'Sem permissão.',
  404: 'Endereço não encontrado.',
  405: 'Método não permitido.',
  408: 'O pedido demorou demais.',
  413: 'Conteúdo grande demais.',
  415: 'Tipo de conteúdo não aceito.',
  422: 'Não foi possível processar o pedido.',
  429: 'Muitas tentativas. Tente de novo em instantes.',
}
export const frameworkMessage = (status: number) => FRAMEWORK_MESSAGES[status] ?? FRAMEWORK_MESSAGES[400]!
