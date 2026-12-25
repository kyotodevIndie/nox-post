import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Laços do worker com relógio falso e as tarefas simuladas: uma volta por vez em cada laço, e erro vai para o log.
const m = vi.hoisted(() => ({
  publishDue: vi.fn(), checkProcessing: vi.fn(), failStuck: vi.fn(), deliverDue: vi.fn(), refreshExpiring: vi.fn(), collectMetrics: vi.fn(),
}))
vi.mock('../../src/services/publisher', () => ({ publishDue: m.publishDue, checkProcessing: m.checkProcessing, failStuck: m.failStuck }))
vi.mock('../../src/services/outbox', () => ({ deliverDue: m.deliverDue }))
vi.mock('../../src/services/channels', () => ({ refreshExpiring: m.refreshExpiring }))
vi.mock('../../src/services/metrics', () => ({ collectMetrics: m.collectMetrics, METRICS_EVERY_MS: 60 * 60_000 }))

import { startWorkers } from '../../src/services/worker'

const pool = {} as any
let timers: ReturnType<typeof startWorkers> = []
const log = { warn: vi.fn() }

beforeEach(() => {
  vi.useFakeTimers()
  Object.values(m).forEach((f) => f.mockReset().mockResolvedValue(0))
  log.warn.mockReset()
})
afterEach(() => {
  timers.forEach(clearInterval)
  timers = []
  vi.useRealTimers()
})

describe('worker: laços', () => {
  it('cada tarefa roda no seu ritmo: publicar, checar e webhooks a cada 5 s; tokens e presos a cada 5 min', async () => {
    timers = startWorkers(pool, log)
    expect(timers).toHaveLength(6)
    await vi.advanceTimersByTimeAsync(4_999)
    expect(m.publishDue).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(m.publishDue).toHaveBeenCalledTimes(1)
    expect(m.checkProcessing).toHaveBeenCalledTimes(1)
    expect(m.deliverDue).toHaveBeenCalledTimes(1)
    expect(m.refreshExpiring).not.toHaveBeenCalled()
    expect(m.failStuck).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 5_000)
    expect(m.refreshExpiring).toHaveBeenCalledTimes(1)
    expect(m.failStuck).toHaveBeenCalledTimes(1)
    expect(m.collectMetrics).not.toHaveBeenCalled()
  })

  it('enquanto uma volta não termina, a próxima do mesmo laço não começa; ao terminar, a seguinte roda', async () => {
    let finish!: () => void
    m.publishDue.mockImplementation(() => new Promise<number>((r) => { finish = () => r(1) }))
    timers = startWorkers(pool, log)
    await vi.advanceTimersByTimeAsync(5_000)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(m.publishDue).toHaveBeenCalledTimes(1)
    // um laço lento não segura os outros
    expect(m.deliverDue.mock.calls.length).toBeGreaterThanOrEqual(5)
    finish()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(m.publishDue).toHaveBeenCalledTimes(2)
  })

  it('erro numa volta vai para o log com o nome do laço, e a volta seguinte roda', async () => {
    const boom = new Error('banco fora do ar')
    m.deliverDue.mockRejectedValueOnce(boom)
    timers = startWorkers(pool, log)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(log.warn).toHaveBeenCalledTimes(1)
    expect(log.warn.mock.calls[0][0]).toEqual({ err: boom })
    expect(log.warn.mock.calls[0][1]).toContain('webhooks')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(m.deliverDue).toHaveBeenCalledTimes(2)
    expect(log.warn).toHaveBeenCalledTimes(1)
  })

  it('um laço que falha não derruba os outros', async () => {
    m.publishDue.mockRejectedValue(new Error('x'))
    timers = startWorkers(pool, log)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(m.checkProcessing).toHaveBeenCalledTimes(2)
    expect(m.deliverDue).toHaveBeenCalledTimes(2)
  })
})
