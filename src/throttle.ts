/**
 * 聊天请求节流器。
 *
 * 任意两次聊天请求的开始时刻，间隔不小于配置值。
 * 所有聊天请求共用一个实例，全局只有一个间隔标准。
 * 只管聊天请求。释放排队槽位不经过这里，它要及时发出。
 * 模型目录、令牌续期和登录换令牌也不经过这里。它们本身调用次数少。
 *
 * 请求等名额时收到 abort，会立刻出队。它不占名额。
 * 排在它后面的请求照常等下一个名额，不用多等一个间隔。
 *
 * @module dsh-deveco/throttle
 */

import { upstreamMinIntervalMs } from './config.ts'

interface Waiter {
  resolve: () => void
  reject: (reason: unknown) => void
  /** 出队时要摘掉的 abort 监听。放行和 abort 出队都要摘。 */
  cleanup?: () => void
}

/** 等名额的请求收到 abort 时抛出的错误。优先用 signal 自带的 reason，也就是标准 AbortError。 */
function abortReason(signal?: AbortSignal): unknown {
  if (signal?.reason !== undefined) return signal.reason
  return new DOMException('The operation was aborted', 'AbortError')
}

/**
 * 最小间隔节流器。
 *
 * 间隔可以是固定值，也可以是函数。间隔为函数时，每次放行判断都重新读一次。
 * 默认读法走环境变量。测试里可以把它设为 0。
 * 间隔为 0 时直接放行，不排队。
 */
export class UpstreamThrottle {
  private readonly minIntervalMs: number | (() => number)
  private readonly waiters: Waiter[] = []
  /** 上一次放行的时刻（epoch ms）；0 = 从未放行过，第一位立刻放行。 */
  private lastGrantedAt = 0
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(options: { minIntervalMs?: number | (() => number) } = {}) {
    this.minIntervalMs = options.minIntervalMs ?? upstreamMinIntervalMs
  }

  private intervalMs(): number {
    const value = typeof this.minIntervalMs === 'function' ? this.minIntervalMs() : this.minIntervalMs
    return Number.isFinite(value) && value > 0 ? value : 0
  }

  /** 还在排队等待的请求数（诊断/测试用）。 */
  pending(): number {
    return this.waiters.length
  }

  /**
   * 等一个聊天名额。
   *
   * @param signal 收到 abort 时立刻 reject，不占名额。错误是 signal 自带的 reason。
   */
  acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted === true) return Promise.reject(abortReason(signal))
    if (this.intervalMs() === 0 && this.waiters.length === 0) {
      this.lastGrantedAt = Date.now()
      return Promise.resolve()
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject }
      if (signal !== undefined) {
        const onAbort = (): void => {
          const index = this.waiters.indexOf(waiter)
          if (index !== -1) this.waiters.splice(index, 1)
          waiter.cleanup?.()
          reject(abortReason(signal))
        }
        waiter.cleanup = () => signal.removeEventListener('abort', onAbort)
        signal.addEventListener('abort', onAbort, { once: true })
      }
      this.waiters.push(waiter)
      this.pump()
    })
  }

  /** 按 FIFO 放行。下一个名额还没到时，排一个定时器，到点再放行下一位。 */
  private pump(): void {
    if (this.timer !== undefined) return
    for (;;) {
      const waiter = this.waiters[0]
      if (waiter === undefined) return
      const interval = this.intervalMs()
      const now = Date.now()
      const earliest = this.lastGrantedAt + interval
      if (interval > 0 && now < earliest) {
        this.timer = setTimeout(() => {
          this.timer = undefined
          this.pump()
        }, earliest - now)
        this.timer.unref?.()
        return
      }
      this.waiters.shift()
      waiter.cleanup?.()
      this.lastGrantedAt = now
      waiter.resolve()
    }
  }
}

/** 全局唯一的节流器，所有聊天请求共用。 */
export const upstreamThrottle = new UpstreamThrottle()

/** 等一个全局共用的聊天名额。调用点只有 shim 里的聊天 fetch。 */
export function throttleUpstream(signal?: AbortSignal): Promise<void> {
  return upstreamThrottle.acquire(signal)
}
