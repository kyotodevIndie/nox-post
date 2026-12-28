import { describe, expect, it } from 'vitest'
import { frameworkMessage } from '../../src/lib/errors'

const STATUS = [400, 401, 403, 404, 405, 408, 413, 415, 422, 429]

// Mapa de mensagens do Fastify em português (S187, S5): fala com a pessoa, começa com maiúscula e termina com ponto.
describe('mapa de mensagens dos erros do Fastify', () => {
  it('textos exatos', () => {
    expect(frameworkMessage(400)).toBe('Pedido inválido.')
    expect(frameworkMessage(401)).toBe('Entre de novo.')
    expect(frameworkMessage(403)).toBe('Sem permissão.')
    expect(frameworkMessage(404)).toBe('Endereço não encontrado.')
    expect(frameworkMessage(413)).toBe('Conteúdo grande demais.')
    expect(frameworkMessage(429)).toBe('Muitas tentativas. Tente de novo em instantes.')
  })
  it('status sem texto próprio cai no 400', () => {
    expect(frameworkMessage(418)).toBe('Pedido inválido.')
  })
  it('todas as mensagens: maiúscula no começo, ponto no fim, sem inglês e sem ";"', () => {
    for (const s of STATUS) {
      const m = frameworkMessage(s)
      expect(m, `status ${s}`).toMatch(/^\p{Lu}/u)
      expect(m, `status ${s}`).toMatch(/\.$/)
      expect(m, `status ${s}`).not.toContain(';')
      expect(m, `status ${s}`).not.toMatch(/\b(request|forbidden|unauthorized|not found|too large|rate limit|invalid|error)\b/i)
    }
  })
  it('cada status tem texto próprio, menos o 400 que é o padrão', () => {
    const textos = STATUS.map(frameworkMessage)
    expect(new Set(textos).size).toBe(STATUS.length)
  })
})
