import { describe, expect, it } from 'vitest'
import { frameworkMessage } from '../../src/lib/errors'

// Mapa de mensagens do Fastify em português (S187): 401 e 403 falam com a pessoa, não com o programador.
describe('mapa de mensagens dos erros do Fastify', () => {
  it('401 e 403', () => {
    expect(frameworkMessage(401)).toBe('Entre de novo.')
    expect(frameworkMessage(403)).toBe('Sem permissão.')
  })
  it('status sem texto próprio cai em "requisição inválida" e nenhum texto sai em inglês', () => {
    expect(frameworkMessage(418)).toBe('requisição inválida')
    for (const s of [400, 401, 403, 404, 405, 408, 413, 415, 422, 429]) expect(frameworkMessage(s)).not.toMatch(/\b(request|forbidden|unauthorized|not found|too large|rate limit|invalid)\b/i)
  })
})
