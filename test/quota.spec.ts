import { afterEach, describe, expect, it } from 'vitest'
import {
  CREDITS_CACHE_TTL_MS,
  DEFAULT_QUOTA_RESET_HOUR,
  DevecoQuotaTracker,
  fetchAccountQuota,
  fetchCredits,
  formatQuotaRemaining,
  looksLikeQuotaExhausted,
  parseCredits,
  parseQuotaResetAt,
  parseQuotaWindows,
  quotaWindow,
  quotaWindowKey,
  resetCreditsCache,
} from '../src/quota.ts'

const HOUR = 60 * 60 * 1000

afterEach(() => {
  delete process.env.DEVECO_QUOTA_RESET_HOUR
  resetCreditsCache()
})

/** 本地时间的时间戳（不受测试机时区影响，构造用本地时间分量）。 */
function local(year: number, month: number, day: number, hour: number, minute = 0): number {
  return new Date(year, month - 1, day, hour, minute, 0, 0).getTime()
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

/** 打桩 globalThis.fetch；调用方必须在 finally 里 restore()。 */
function stubFetch(handler: (url: string, init: RequestInit | undefined) => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit | undefined }[] = []
  const original = globalThis.fetch
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : (input as Request).url
    calls.push({ url, init })
    return handler(url, init)
  }) as typeof fetch
  return {
    calls,
    restore: () => {
      globalThis.fetch = original
    },
  }
}

const creditOkBody = {
  code: 200,
  message: 'success',
  data: { availableCredit: '12.30', totalUsedCredit: '5.66', totalGrantedCredit: '18.00', asOf: '2026-12-02T00:00:00Z' },
}

describe('quotaWindow', () => {
  it('starts at the configured hour, not at midnight', () => {
    const now = local(2026, 11, 15, 13, 30)
    const window = quotaWindow(now, 8)
    expect(new Date(window.start).getHours()).toBe(8)
    expect(window.key).toBe('2026-11-15')
    expect(window.end - window.start).toBe(24 * HOUR)
    expect(now).toBeGreaterThanOrEqual(window.start)
    expect(now).toBeLessThan(window.end)
  })

  it('keeps yesterday\'s window before the reset hour', () => {
    const now = local(2026, 11, 15, 7, 59)
    const window = quotaWindow(now, 8)
    expect(window.key).toBe('2026-11-14')
    expect(new Date(window.start).getDate()).toBe(14)
    expect(window.end).toBe(local(2026, 11, 15, 8))
  })

  it('opens the new window exactly at the reset hour', () => {
    const now = local(2026, 11, 15, 8, 0)
    const window = quotaWindow(now, 8)
    expect(window.key).toBe('2026-11-15')
    expect(window.start).toBe(now)
    expect(window.end).toBe(local(2026, 11, 16, 8))
  })

  it('handles a month boundary', () => {
    const now = local(2026, 12, 1, 2, 0)
    const window = quotaWindow(now, 8)
    expect(window.key).toBe('2026-11-30')
    expect(window.end).toBe(local(2026, 12, 1, 8))
  })

  it('renders a human window label', () => {
    expect(quotaWindow(local(2026, 11, 15, 9), 8).label).toBe('11-15 08:00 → 11-16 08:00')
  })

  it('defaults to the documented reset hour and honours the env override', () => {
    const now = local(2026, 11, 15, 3, 0)
    expect(DEFAULT_QUOTA_RESET_HOUR).toBe(8)
    // 默认 8 点：凌晨 3 点还属于昨天那个窗口。
    expect(quotaWindow(now).key).toBe('2026-11-14')
    // 覆盖成 0 点：凌晨 3 点属于今天。
    process.env.DEVECO_QUOTA_RESET_HOUR = '0'
    expect(quotaWindow(now).key).toBe('2026-11-15')
  })

  it('ignores a bogus reset hour', () => {
    process.env.DEVECO_QUOTA_RESET_HOUR = '99'
    expect(quotaWindow(local(2026, 11, 15, 13)).key).toBe('2026-11-15')
  })

  it('exposes a window key helper', () => {
    expect(quotaWindowKey(local(2026, 11, 15, 13))).toBe('2026-11-15')
  })
})

describe('formatQuotaRemaining', () => {
  it('says how long until the reset', () => {
    expect(formatQuotaRemaining(13 * HOUR + 47 * 60_000)).toBe('13 小时 47 分')
    expect(formatQuotaRemaining(2 * HOUR)).toBe('2 小时')
    expect(formatQuotaRemaining(25 * HOUR)).toBe('1 天 1 小时')
    expect(formatQuotaRemaining(30 * 60_000)).toBe('30 分')
    expect(formatQuotaRemaining(0)).toBe('即将重置')
    expect(formatQuotaRemaining(-5)).toBe('即将重置')
  })
})

describe('looksLikeQuotaExhausted', () => {
  it('recognises the upstream free-quota wording seen in the wild', () => {
    const message = 'You have used up your free quota for the current cycle (used 100027684 tokens). '
      + 'Your quota will automatically reset at 2026-11-16 00:00:00. '
      + 'For a higher quota, please complete real-name verification.'
    expect(looksLikeQuotaExhausted(403, message)).toBe(true)
  })

  it('recognises the upstream quota signals', () => {
    expect(looksLikeQuotaExhausted(429, 'slow down')).toBe(true)
    expect(looksLikeQuotaExhausted(403, '{"error":{"type":"UserRateLimit"}}')).toBe(true)
    expect(looksLikeQuotaExhausted(403, 'FreeUsageLimitError: free usage exceeded')).toBe(true)
    expect(looksLikeQuotaExhausted(400, 'insufficient_quota')).toBe(true)
    expect(looksLikeQuotaExhausted(400, '今日免费额度已用尽')).toBe(true)
  })

  it('never mistakes an overload for an exhausted quota', () => {
    expect(looksLikeQuotaExhausted(403, 'ModelServiceError: Built-in model service is currently overloaded')).toBe(false)
    expect(looksLikeQuotaExhausted(403, 'Full inference timed out')).toBe(false)
  })

  it('ignores unrelated failures', () => {
    expect(looksLikeQuotaExhausted(401, 'unauthorized')).toBe(false)
    expect(looksLikeQuotaExhausted(500, 'internal error')).toBe(false)
    expect(looksLikeQuotaExhausted(400, 'the request param is invalid')).toBe(false)
  })

  it('recognises credit exhaustion by type and by contract marker', () => {
    expect(looksLikeQuotaExhausted(402, 'anything', 'CreditInsufficient')).toBe(true)
    expect(looksLikeQuotaExhausted(403, 'anything', 'CreditAccountNotFound')).toBe(true)
    expect(looksLikeQuotaExhausted(403, '积分已耗尽，请充值后继续使用 (insufficient_credit)')).toBe(true)
    expect(looksLikeQuotaExhausted(403, 'Credits_Exhausted: balance too low')).toBe(true)
  })

  it('never treats a credit service outage as exhausted', () => {
    expect(looksLikeQuotaExhausted(503, 'credits exhausted', 'CreditServiceUnavailable')).toBe(false)
  })

  it('does not match an unmarked Chinese-only credit message', () => {
    // 上游契约：文案必须带标记，纯中文句子可能是别的系统的错误回显。
    expect(looksLikeQuotaExhausted(403, '积分已耗尽，请充值后继续使用')).toBe(false)
  })
})

describe('parseQuotaResetAt', () => {
  const MESSAGE = 'You have used up your free quota for the current cycle (used 100027684 tokens). '
    + 'Your quota will automatically reset at 2026-11-16 00:00:00. '
    + 'For a higher quota, please complete real-name verification.'

  it('reads the reset instant out of the upstream message', () => {
    const now = new Date(2026, 10, 15, 22, 55, 0).getTime()
    const at = parseQuotaResetAt(MESSAGE, now)
    expect(at).toBeDefined()
    const parsed = new Date(at as number)
    expect(parsed.getFullYear()).toBe(2026)
    expect(parsed.getMonth()).toBe(10)   // 11 月
    expect(parsed.getDate()).toBe(16)
    expect(parsed.getHours()).toBe(0)
  })

  it('returns undefined when the message carries no reset time', () => {
    expect(parseQuotaResetAt('quota exceeded', Date.now())).toBeUndefined()
  })

  it('rejects an absurd date', () => {
    const now = Date.now()
    expect(parseQuotaResetAt('reset at 1999-01-01 00:00:00', now)).toBeUndefined()
  })

  it('feeds the tracker so the snapshot can promise a recovery time', () => {
    const now = new Date(2026, 10, 15, 12, 0, 0).getTime()
    const tracker = new DevecoQuotaTracker({ now: () => now })
    tracker.noteExhausted('a', MESSAGE)
    const snapshot = tracker.snapshot(['a'])
    expect(snapshot.exhausted).toEqual(['a'])
    expect(snapshot.exhaustedUntil).toBeDefined()
    expect(snapshot.accounts.a?.resetAt).toBe(snapshot.exhaustedUntil)
  })
})

describe('DevecoQuotaTracker', () => {
  it('remembers an exhausted account within the window', () => {
    let now = local(2026, 11, 15, 10)
    const tracker = new DevecoQuotaTracker({ now: () => now })
    tracker.noteExhausted('a', 'FreeUsageLimitError')
    expect(tracker.state('a')?.exhausted).toBe(true)
    const snapshot = tracker.snapshot(['a', 'b'])
    expect(snapshot.exhausted).toEqual(['a'])
    expect(snapshot.accounts.a?.message).toContain('FreeUsageLimitError')
    expect(snapshot.hasUpstreamEndpoint).toBe(false)
  })

  it('clears the mark after a success', () => {
    const now = local(2026, 11, 15, 10)
    const tracker = new DevecoQuotaTracker({ now: () => now })
    tracker.noteExhausted('a', 'quota exceeded')
    tracker.noteOk('a')
    expect(tracker.state('a')).toBeUndefined()
    expect(tracker.snapshot(['a']).exhausted).toEqual([])
  })

  it('forgets everything once the window rolls over', () => {
    let now = local(2026, 11, 15, 23)
    const tracker = new DevecoQuotaTracker({ now: () => now })
    tracker.noteExhausted('a', 'quota exceeded')
    expect(tracker.snapshot(['a']).exhausted).toEqual(['a'])
    // 跨过 08:00 重置点。
    now = local(2026, 11, 16, 8, 1)
    expect(tracker.state('a')).toBeUndefined()
    expect(tracker.snapshot(['a']).exhausted).toEqual([])
  })

  it('reports the remaining time to the reset', () => {
    const now = local(2026, 11, 15, 20)
    const tracker = new DevecoQuotaTracker({ now: () => now })
    const snapshot = tracker.snapshot([])
    expect(snapshot.resetInMs).toBe(12 * HOUR)
    expect(snapshot.resetIn).toBe('12 小时')
    expect(snapshot.window.label).toBe('11-15 08:00 → 11-16 08:00')
  })

  it('truncates a very long upstream message', () => {
    const tracker = new DevecoQuotaTracker({ now: () => local(2026, 11, 15, 10) })
    tracker.noteExhausted('a', 'x'.repeat(1000))
    expect((tracker.state('a')?.message ?? '').length).toBeLessThanOrEqual(301)
  })

  it('keeps upstream quota facts in the snapshot, filtered by account', () => {
    const now = local(2026, 11, 15, 10)
    const tracker = new DevecoQuotaTracker({ now: () => now })
    tracker.noteUpstreamQuota('a', {
      credits: { status: 'ok', balance: 12.3, used: 5.66, total: 18, precision: 2 },
      fetchedAt: now,
    })
    const snapshot = tracker.snapshot(['a'])
    expect(snapshot.hasUpstreamEndpoint).toBe(true)
    expect(snapshot.upstream.a?.credits.balance).toBe(12.3)
    expect(tracker.snapshot(['b']).upstream).toEqual({})
    expect(tracker.snapshot(['b']).hasUpstreamEndpoint).toBe(false)
  })

  it('accepts an explicit reset instant for window exhaustion', () => {
    const now = local(2026, 11, 15, 10)
    const resetAt = now + HOUR
    const tracker = new DevecoQuotaTracker({ now: () => now })
    tracker.noteExhausted('a', 'upstream quota window exhausted (remaining 0)', resetAt)
    expect(tracker.snapshot(['a']).exhaustedUntil).toBe(resetAt)
  })
})

describe('parseCredits', () => {
  it('reads a live balance with string amounts', () => {
    expect(parseCredits(200, creditOkBody)).toEqual({
      status: 'ok',
      balance: 12.3,
      used: 5.66,
      total: 18,
      precision: 2,
      updatedAt: '2026-12-02T00:00:00Z',
    })
  })

  it('accepts numeric amounts, a negative balance, and the legacy asof key', () => {
    expect(parseCredits(200, {
      code: 200,
      message: 'success',
      data: { availableCredit: -1.5, totalUsedCredit: -3, totalGrantedCredit: 10, asof: 't' },
    })).toEqual({ status: 'ok', balance: -1.5, total: 10, precision: 2, updatedAt: 't' })
  })

  it('settles unbuilt-route shapes as not_deployed', () => {
    expect(parseCredits(404, undefined)).toEqual({ status: 'not_deployed' })
    expect(parseCredits(501, '<html>')).toEqual({ status: 'not_deployed' })
    expect(parseCredits(401, { code: 124002 })).toEqual({ status: 'not_deployed' })
  })

  it('settles gateway auth failures as unauthenticated', () => {
    expect(parseCredits(200, { code: 401, message: 'nope' }).status).toBe('unauthenticated')
    expect(parseCredits(401, { errorCode: 4016 }).status).toBe('unauthenticated')
    expect(parseCredits(200, { errorCode: 5002 }).status).toBe('unauthenticated')
  })

  it('settles admission failures as a zero balance, not an error', () => {
    expect(parseCredits(403, undefined)).toEqual({ status: 'ok', balance: 0, precision: 2 })
  })

  it('settles CreditDisabled and other business failures', () => {
    expect(parseCredits(200, { code: 409, message: 'disabled' }).status).toBe('disabled')
    expect(parseCredits(500, { message: 'upstream broke' })).toEqual({ status: 'unavailable', message: 'upstream broke' })
    expect(parseCredits(200, { code: 500, message: 'busy' })).toEqual({ status: 'unavailable', message: 'busy' })
    expect(parseCredits(200, { code: 200, message: 'success', data: {} }).status).toBe('unavailable')
    expect(parseCredits(200, { code: 200, message: 'success', data: { availableCredit: '  ' } }).status).toBe('unavailable')
  })
})

describe('parseQuotaWindows', () => {
  it('reads the first usage entry of each window', () => {
    expect(parseQuotaWindows({
      data: {
        userHourly: {
          enabled: true,
          periodHours: 1,
          nextResetTime: '2026-12-14T00:00:00Z',
          usage: { first: { total: 100, used: 40, remaining: 60 }, second: { total: 9, used: 9, remaining: 0 } },
        },
        userWeekly: { enabled: false, usage: {} },
      },
    })).toEqual({
      hourly: { enabled: true, periodHours: 1, nextResetTime: '2026-12-14T00:00:00Z', total: 100, used: 40, remaining: 60 },
      weekly: { enabled: false },
    })
  })

  it('returns no windows for missing bodies', () => {
    expect(parseQuotaWindows(undefined)).toEqual({})
    expect(parseQuotaWindows({})).toEqual({})
    expect(parseQuotaWindows({ data: null })).toEqual({})
  })
})

describe('fetchCredits cache', () => {
  it('caches settled results per token for the TTL, then refetches', async () => {
    let now = 1_000_000
    const stub = stubFetch(() => jsonResponse(200, creditOkBody))
    try {
      expect((await fetchCredits('tok-a', { now: () => now })).status).toBe('ok')
      expect((await fetchCredits('tok-a', { now: () => now })).status).toBe('ok')
      expect(stub.calls).toHaveLength(1)
      now += CREDITS_CACHE_TTL_MS + 1
      await fetchCredits('tok-a', { now: () => now })
      expect(stub.calls).toHaveLength(2)
      await fetchCredits('tok-b', { now: () => now })
      expect(stub.calls).toHaveLength(3)
    } finally {
      stub.restore()
    }
  })

  it('does not cache unavailable results', async () => {
    const stub = stubFetch(() => jsonResponse(500, { message: 'x' }))
    try {
      expect((await fetchCredits('tok-a')).status).toBe('unavailable')
      expect((await fetchCredits('tok-a')).status).toBe('unavailable')
      expect(stub.calls).toHaveLength(2)
    } finally {
      stub.restore()
    }
  })
})

describe('fetchAccountQuota fallback chain', () => {
  it('does not fire the windows request while credits are live', async () => {
    const stub = stubFetch(() => jsonResponse(200, creditOkBody))
    try {
      const quota = await fetchAccountQuota('tok-a')
      expect(quota.credits).toMatchObject({ status: 'ok', balance: 12.3 })
      expect(quota.windows).toBeUndefined()
      expect(stub.calls.map(call => call.url)).toHaveLength(1)
      expect(stub.calls[0]?.url).toContain('/codeGenie/credit/query')
      expect(stub.calls[0]?.init?.method).toBe('POST')
      expect((stub.calls[0]?.init?.headers as Record<string, string>)['Authorization']).toBe('Bearer tok-a')
    } finally {
      stub.restore()
    }
  })

  it('falls back to usage windows when credits are disabled', async () => {
    const stub = stubFetch(url => url.includes('/credit/query')
      ? jsonResponse(200, { code: 409, message: 'CreditDisabled' })
      : jsonResponse(200, { data: { userHourly: { enabled: true, usage: { m: { total: 10, used: 3, remaining: 7 } } } } }))
    try {
      const quota = await fetchAccountQuota('tok-a')
      expect(quota.credits.status).toBe('disabled')
      expect(quota.windows?.hourly?.remaining).toBe(7)
      expect(stub.calls.map(call => call.url).join(' ')).toContain('/sse/codeGenie/queryUsageQuota')
      expect(stub.calls).toHaveLength(2)
    } finally {
      stub.restore()
    }
  })

  it('falls back to usage windows when the credit route is not deployed', async () => {
    const stub = stubFetch(url => url.includes('/credit/query')
      ? new Response('<html>not found</html>', { status: 404 })
      : jsonResponse(200, { data: { userWeekly: { enabled: true, usage: { m: { total: 5, used: 1, remaining: 4 } } } } }))
    try {
      const quota = await fetchAccountQuota('tok-a')
      expect(quota.credits.status).toBe('not_deployed')
      expect(quota.windows?.weekly?.remaining).toBe(4)
    } finally {
      stub.restore()
    }
  })

  it('does not fire the windows request when the credit query itself fails', async () => {
    const stub = stubFetch(() => {
      throw new Error('ECONNRESET')
    })
    try {
      const quota = await fetchAccountQuota('tok-a')
      expect(quota.credits.status).toBe('unavailable')
      expect(quota.windows).toBeUndefined()
      expect(stub.calls).toHaveLength(1)
    } finally {
      stub.restore()
    }
  })
})
