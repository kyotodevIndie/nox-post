import { describe, expect, it } from 'vitest'
import { check, chars, type Rules } from '../../src/providers/rules'
import type { PostInput } from '../../src/providers/types'

const post = (over: Partial<PostInput> = {}): PostInput => ({ text: 'oi', media: [], settings: {}, ...over })
const img = (n = 1) => Array.from({ length: n }, (_, i) => ({ url: `https://cdn.test/${i}.jpg`, type: 'image' as const }))
const video = { url: 'https://cdn.test/v.mp4', type: 'video' as const }

describe('check: uma regra por vez, com a mensagem em português', () => {
  it('post que cumpre tudo passa', () => {
    const r: Rules = { text: true, maxText: 10, media: 'images', maxMedia: 2, settings: ['title'] }
    expect(check('Rede', r, post({ text: 'ok', media: img(2), settings: { title: 'x' } }))).toBeNull()
  })

  it('texto obrigatório: vazio e só espaços falham', () => {
    expect(check('Rede', { text: true }, post({ text: '' }))).toBe('Rede: o texto é obrigatório')
    expect(check('Rede', { text: true }, post({ text: '   \n ' }))).toBe('Rede: o texto é obrigatório')
    expect(check('Rede', {}, post({ text: '' }))).toBeNull()
  })

  it('limite de caracteres conta cada emoji como um só', () => {
    expect(chars('😀😀😀')).toBe(3)
    expect(check('Rede', { maxText: 3 }, post({ text: '😀😀😀' }))).toBeNull()
    expect(check('Rede', { maxText: 3 }, post({ text: '😀😀😀😀' }))).toBe('Rede: o texto passa de 3 caracteres')
    expect(check('Rede', { maxText: 2200 }, post({ text: 'a'.repeat(2201) }))).toBe('Rede: o texto passa de 2.200 caracteres')
  })

  it('sem mídia: só texto', () => {
    expect(check('Rede', { media: 'none' }, post({ media: img() }))).toBe('Rede: não aceita mídia, só texto')
    expect(check('Rede', { media: 'none' }, post())).toBeNull()
  })

  it('só imagens: vídeo por tipo ou pela extensão do endereço falha', () => {
    expect(check('Rede', { media: 'images' }, post({ media: [video] }))).toBe('Rede: vídeo não é suportado, só imagens')
    expect(check('Rede', { media: 'images' }, post({ media: [{ url: 'https://cdn.test/clip.MOV?x=1', type: 'image' }] }))).toBe('Rede: vídeo não é suportado, só imagens')
    expect(check('Rede', { media: 'images' }, post({ media: img(3) }))).toBeNull()
  })

  it('mídia obrigatória: sem nenhuma falha, com uma passa (imagem ou vídeo)', () => {
    expect(check('Rede', { media: 'required' }, post())).toBe('Rede: precisa de pelo menos uma imagem ou vídeo')
    expect(check('Rede', { media: 'required' }, post({ media: img() }))).toBeNull()
    expect(check('Rede', { media: 'required' }, post({ media: [video] }))).toBeNull()
  })

  it('máximo de mídias: no limite passa, acima falha', () => {
    expect(check('Rede', { maxMedia: 4 }, post({ media: img(4) }))).toBeNull()
    expect(check('Rede', { maxMedia: 4 }, post({ media: img(5) }))).toBe('Rede: no máximo 4 mídia(s) por post')
    expect(check('Rede', { maxMedia: 0 }, post({ media: img() }))).toBe('Rede: no máximo 0 mídia(s) por post')
  })

  it('campo de settings obrigatório: ausente e vazio falham, preenchido (inclusive 0 e false) passa', () => {
    const r: Rules = { settings: ['title'] }
    expect(check('Rede', r, post())).toBe('Rede: settings.title é obrigatório')
    expect(check('Rede', r, post({ settings: { title: '' } }))).toBe('Rede: settings.title é obrigatório')
    expect(check('Rede', r, post({ settings: { title: 'x' } }))).toBeNull()
    expect(check('Rede', { settings: ['n', 'f'] }, post({ settings: { n: 0, f: false } }))).toBeNull()
  })

  it('devolve a primeira regra que falha, na ordem do código', () => {
    const r: Rules = { text: true, maxText: 1, media: 'required' }
    expect(check('Rede', r, post({ text: '' }))).toBe('Rede: o texto é obrigatório')
    expect(check('Rede', r, post({ text: 'ab' }))).toBe('Rede: o texto passa de 1 caracteres')
  })
})
