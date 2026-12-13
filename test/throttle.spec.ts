import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_UPSTREAM_MIN_INTERVAL_MS, upstreamMinIntervalMs } from '../src/config.ts'
import { UpstreamThrottle } from '../src/throttle.ts'

describe('upstreamMinIntervalMs', () => {
  const original = process.env.DEVECO_UPSTREAM_MIN_INTERVAL_MS

  afterEach(() => {
    if (original === undefined) delete process.env.DEVECO_UPSTREAM_MIN_INTERVAL_MS
    else process.env.DEVECO_UPSTREAM_MIN_INTERVAL_MS = original
  })

  it('defaults to 1000ms when the env var is unset', () => {
    delete process.env.DEVECO_UPSTREAM_MIN_INTERVAL_MS
    expect(DEFAULT_UPSTREAM_MIN_INTERVAL_MS).toBe(1_000)
    expect(upstreamMinIntervalMs()).toBe(1_000)
  })

  it('reads the env override, including 0 to disable', () => {
    process.env.DEVECO_UPSTREAM_MIN_INTERVAL_MS = '250'
    expect(upstreamMinIntervalMs()).toBe(250)
    process.env.DEVECO_UPSTREAM_MIN_INTERVAL_MS = '0'
    expect(upstreamMinIntervalMs()).toBe(0)
  })

  it('falls back to the default on garbage values', () => {
    process.env.DEVECO_UPSTREAM_MIN_INTERVAL_MS = 'abc'
    expect(upstreamMinIntervalMs()).toBe(1_000)
    process.env.DEVECO_UPSTREAM_MIN_INTERVAL_MS = '-5'
    expect(upstreamMinIntervalMs()).toBe(1_000)
  })
})

describe('UpstreamThrottle', () => {
  it('lets the first request through immediately', async () => {
    const throttle = new UpstreamThrottle({ minIntervalMs: 60 })
    const started = Date.now()
    await throttle.acquire()
    expect(Date.now() - started).toBeLessThan(60)
  })

  it('spaces sequential grants by at least the interval', async () => {
    const throttle = new UpstreamThrottle({ minIntervalMs: 50 })
    await throttle.acquire()
    const started = Date.now()
    await throttle.acquire()
    expect(Date.now() - started).toBeGreaterThanOrEqual(45)
  })

  it('grants concurrent waiters FIFO, one interval apart', async () => {
    const throttle = new UpstreamThrottle({ minIntervalMs: 50 })
    await throttle.acquire()
    const order: number[] = []
    const grantedAt: number[] = []
    await Promise.all([0, 1, 2].map(index => throttle.acquire().then(() => {
      order.push(index)
      grantedAt.push(Date.now())
    })))
    expect(order).toEqual([0, 1, 2])
    for (let index = 1; index < grantedAt.length; index += 1) {
      expect((grantedAt[index] ?? 0) - (grantedAt[index - 1] ?? 0)).toBeGreaterThanOrEqual(45)
    }
  })

  it('passes everything through immediately when the interval is 0', async () => {
    const throttle = new UpstreamThrottle({ minIntervalMs: 0 })
    const started = Date.now()
    await Promise.all([throttle.acquire(), throttle.acquire(), throttle.acquire()])
    expect(Date.now() - started).toBeLessThan(50)
    expect(throttle.pending()).toBe(0)
  })

  it('rejects an already-aborted signal without consuming a slot', async () => {
    const throttle = new UpstreamThrottle({ minIntervalMs: 50 })
    const controller = new AbortController()
    controller.abort()
    await expect(throttle.acquire(controller.signal)).rejects.toThrow(/aborted/i)
    // 已 abort 的请求没有占名额。这次拿到的是第一个名额，立刻放行。
    const started = Date.now()
    await throttle.acquire()
    expect(Date.now() - started).toBeLessThan(50)
  })

  it('drops an aborted waiter from the queue so the next one is not delayed twice', async () => {
    const throttle = new UpstreamThrottle({ minIntervalMs: 60 })
    await throttle.acquire()
    const controller = new AbortController()
    const abortedGrant = throttle.acquire(controller.signal)
    const nextGrantAt: number[] = []
    const next = throttle.acquire().then(() => {
      nextGrantAt.push(Date.now())
    })
    expect(throttle.pending()).toBe(2)
    const started = Date.now()
    controller.abort()
    await expect(abortedGrant).rejects.toThrow(/aborted/i)
    expect(throttle.pending()).toBe(1)
    await next
    // 只等一个间隔，约 60ms。已 abort 的请求没有占名额，后面的请求不用多等一个间隔。
    expect((nextGrantAt[0] ?? 0) - started).toBeLessThan(115)
    expect(throttle.pending()).toBe(0)
  })
})
