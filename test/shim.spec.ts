import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { contextForModel, createDevecoShim } from '../src/shim.ts'
import { DevecoAccountStore, type DevecoCredential } from '../src/auth.ts'
import { DevecoAccountPool } from '../src/account-pool.ts'
import { DevecoCatalog } from '../src/catalog.ts'
import { DevecoUsageTracker } from '../src/usage.ts'
import { DevecoQuotaTracker } from '../src/quota.ts'

/**
 * shim 的集成测试：真的起一个回环服务，用打桩的 fetch 假装上游。
 *
 * 重点覆盖「推理中途/续请求时上游 401」这条路径：必须**先续期再重试同一个账号**，
 * 而不是直接把账号判死让用户看到「密钥无效」。
 */

const realFetch = globalThis.fetch
const dirs: string[] = []

afterEach(() => {
  globalThis.fetch = realFetch
  process.env.DEVECO_UPSTREAM_MIN_INTERVAL_MS = '0'
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeJwt(payload: Record<string, unknown>): string {
  const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${encode({ alg: 'RS256' })}.${encode(payload)}.signature`
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-deveco-shim-'))
  dirs.push(dir)
  return dir
}

interface Harness {
  baseUrl: string
  token: string
  store: DevecoAccountStore
  pool: DevecoAccountPool
  /** shim 句柄，便于断言 stats（滚动失败记录等）。 */
  shim: ReturnType<typeof createDevecoShim>
  close: () => Promise<void>
}

async function buildShim(credential: DevecoCredential | DevecoCredential[], options: { onAccountIdle?: (id: string) => void } = {}): Promise<Harness> {
  const dir = tempDir()
  const store = new DevecoAccountStore(join(dir, 'accounts.json'))
  for (const entry of Array.isArray(credential) ? credential : [credential]) await store.upsert(entry)
  const ids = await store.ids()
  const pool = new DevecoAccountPool(ids)
  const catalog = new DevecoCatalog()
  catalog.set([{
    id: 'GLM-5.1-DevEco',
    wireId: 'GLM-5.1',
    name: 'GLM-5.1-DevEco',
    contextWindow: 170_000,
    contextWindowKnown: true,
    maxTokens: 32_000,
    supportsImages: false,
    reasoning: true,
  }])
  const shim = createDevecoShim({
    store,
    pool,
    catalog,
    usage: new DevecoUsageTracker({ path: join(dir, 'usage.json') }),
    quota: new DevecoQuotaTracker(),
    ...options.onAccountIdle === undefined ? {} : { onAccountIdle: options.onAccountIdle },
  })
  await shim.ready
  return { baseUrl: shim.baseUrl(), token: shim.token(), store, pool, shim, close: () => shim.close() }
}

function credential(overrides: Partial<DevecoCredential> = {}): DevecoCredential {
  return {
    jwtToken: makeJwt({ userId: 'u-1', exp: Math.floor(Date.now() / 1000) + 86_400 }),
    accessToken: 'stale-token',
    accessTokenExpiresAt: Date.now() + 20 * 60 * 1000,
    ...overrides,
  }
}

/** 打到 shim 自己（回环）的请求要放行给真实 fetch，只拦截发往上游的那些。 */
function isLoopback(url: string): boolean {
  return url.startsWith('http://127.0.0.1:')
}

async function chat(harness: Harness, body: Record<string, unknown>): Promise<{ status: number; text: string }> {
  const response = await realFetch(`${harness.baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${harness.token}` },
    body: JSON.stringify(body),
  })
  return { status: response.status, text: await response.text() }
}

const SSE_BODY = 'data: {"choices":[{"delta":{"content":"hello"}}]}\n\ndata: [DONE]\n\n'

describe('shim 401 handling', () => {
  process.env.DEVECO_AUTH_RETRY_DELAY_MS = '5'   // 测试里不必真的等 5 秒

  it('refreshes once and retries the same account instead of killing it', async () => {
    const harness = await buildShim(credential())
    const calls: string[] = []
    let chatAttempts = 0
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input)
      if (isLoopback(url)) return realFetch(input as never)
      calls.push(url)
      if (url.includes('/jwToken/check')) {
        return new Response(JSON.stringify({
          status: true,
          userInfo: { accessToken: 'fresh-token', refreshToken: 'r2', nationalCode: 'CN', realName: true },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/chat/completions')) {
        chatAttempts += 1
        if (chatAttempts === 1) {
          return new Response(JSON.stringify({ error: { message: 'invalid accessToken' } }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response(SSE_BODY, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      throw new Error(`unexpected upstream call: ${url}`)
    }) as typeof fetch

    try {
      const result = await chat(harness, {
        model: 'GLM-5.1-DevEco',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
      })
      expect(result.status).toBe(200)
      expect(result.text).toContain('hello')
      expect(chatAttempts).toBe(2)                       // 401 后用新令牌重试了一次
      expect(calls.some(url => url.includes('/jwToken/check'))).toBe(true)
      expect((await harness.store.credential('u-1'))?.accessToken).toBe('fresh-token')
      // 账号没有被判死。
      expect((await harness.store.list())[0]?.usable).toBe(true)
      expect(harness.pool.get('u-1')?.disabled).toBe(false)
    } finally {
      await harness.close()
    }
  })

  it('gives up after five 401 retries and stops the request', async () => {
    const harness = await buildShim(credential())
    let chatAttempts = 0
    let refreshes = 0
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input)
      if (isLoopback(url)) return realFetch(input as never)
      if (url.includes('/jwToken/check')) {
        refreshes += 1
        // 每次都能刷出新令牌，但上游就是不认 —— 模拟真失效。
        return new Response(JSON.stringify({
          status: true,
          userInfo: { accessToken: `fresh-${refreshes}`, refreshToken: 'r', nationalCode: 'CN', realName: true },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/chat/completions')) {
        chatAttempts += 1
        return new Response(JSON.stringify({ error: { message: 'invalid accessToken' } }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        })
      }
      throw new Error(`unexpected upstream call: ${url}`)
    }) as typeof fetch

    try {
      const result = await chat(harness, {
        model: 'GLM-5.1-DevEco',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
      })
      // 1 次首发 + 5 次重试；每次都先刷新令牌。
      expect(chatAttempts).toBe(6)
      expect(refreshes).toBe(5)
      expect(result.status).toBe(401)
      expect(result.text).toMatch(/rejected the token 5 times|sign in again/i)
      // 5 次都失败 → 这个号确实要重新登录。
      expect((await harness.store.list())[0]?.usable).toBe(false)
    } finally {
      await harness.close()
    }
  })

  it('reports the account as idle when the last in-flight request ends (deferred-refresh hook)', async () => {
    const idle: string[] = []
    const harness = await buildShim(credential(), { onAccountIdle: id => idle.push(id) })
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input)
      if (isLoopback(url)) return realFetch(input as never)
      // 每轮结束的 exitSessionQueue 要成功返回，否则它会重试约 400ms，把槽位释放拖后。
      if (url.includes('/exitSessionQueue')) {
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/chat/completions')) {
        return new Response(SSE_BODY, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      throw new Error(`unexpected upstream call: ${url}`)
    }) as typeof fetch

    try {
      const result = await chat(harness, {
        model: 'GLM-5.1-DevEco',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
      })
      expect(result.status).toBe(200)
      // 槽位释放发生在响应写完之后的 finally 里，等一个宏任务再断言。
      await new Promise<void>(resolve => setTimeout(resolve, 20))
      // 请求结束、槽位归零 → 外层据此立刻补刷挂起的续期。
      expect(idle).toEqual(['u-1'])
      expect(harness.pool.get('u-1')?.activeConcurrent).toBe(0)
    } finally {
      await harness.close()
    }
  })

  it('surfaces the real upstream error instead of masking it as "no usable account"', async () => {
    // 只有 1 个账号：第一次尝试失败后会被排除，第二次 pick 就空。
    // 以前这个分支会用一句 401「no usable DevEco account」把真实错误盖掉 ——
    // DSH 于是一直显示「API 密钥无效」，而真正的原因是网络/上游错误。
    const harness = await buildShim(credential())
    process.env.DEVECO_AUTH_RETRY_DELAY_MS = '1'
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input)
      if (isLoopback(url)) return realFetch(input as never)
      if (url.includes('/exitSessionQueue')) return new Response('{}', { status: 200 })
      if (url.includes('/jwToken/check')) return new Response('{}', { status: 200 })
      if (url.includes('/chat/completions')) {
        // 上游 500：可重试，但换号没用（只有这一个号）。
        return new Response(JSON.stringify({ error: { message: 'upstream exploded' } }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        })
      }
      throw new Error(`unexpected upstream call: ${url}`)
    }) as typeof fetch

    try {
      const result = await chat(harness, {
        model: 'GLM-5.1-DevEco',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
      })
      expect(result.status).toBe(500)
      // 关键：必须能看到真实原因，而不是「no usable DevEco account」。
      expect(result.text).toContain('upstream exploded')
      expect(result.text).not.toContain('no usable DevEco account')
      // 失败也进了滚动记录，后续可用 /doctor 回看。
      expect(harness.shim.stats().recentFailures?.[0]?.message).toContain('upstream exploded')
    } finally {
      await harness.close()
    }
  })

  it('retries a connection failure in place before giving up (single account)', async () => {
    const harness = await buildShim(credential())
    let attempts = 0
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input)
      if (isLoopback(url)) return realFetch(input as never)
      if (url.includes('/exitSessionQueue')) return new Response('{}', { status: 200 })
      if (url.includes('/chat/completions')) {
        attempts += 1
        if (attempts === 1) throw new Error('ECONNRESET')
        return new Response(SSE_BODY, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      throw new Error(`unexpected upstream call: ${url}`)
    }) as typeof fetch

    try {
      const result = await chat(harness, {
        model: 'GLM-5.1-DevEco',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
      })
      // 一次连接抖动不该让整轮失败。
      expect(result.status).toBe(200)
      expect(result.text).toContain('hello')
      expect(attempts).toBe(2)
    } finally {
      await harness.close()
    }
  })

  it('reports a 403 free-quota exhaustion as a quota error with its reset time (no retry)', async () => {
    const harness = await buildShim(credential())
    let attempts = 0
    const QUOTA = 'You have used up your free quota for the current cycle (used 100027684 tokens). '
      + 'Your quota will automatically reset at 2099-01-01 00:00:00. '
      + 'For a higher quota, please complete real-name verification.'
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input)
      if (isLoopback(url)) return realFetch(input as never)
      if (url.includes('/exitSessionQueue')) return new Response('{}', { status: 200 })
      if (url.includes('/chat/completions')) {
        attempts += 1
        return new Response(JSON.stringify({ error: { message: QUOTA } }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        })
      }
      throw new Error(`unexpected upstream call: ${url}`)
    }) as typeof fetch

    try {
      const result = await chat(harness, {
        model: 'GLM-5.1-DevEco',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
      })
      // 额度用尽不是「密钥无效」：状态码应保留 403，且只请求一次（换号/重试都没意义）。
      expect(result.status).toBe(403)
      expect(attempts).toBe(1)
      expect(result.text).toContain('free quota')
      expect(result.text).toContain('2099')
      expect(result.text).not.toMatch(/sign in again/i)
      // 账号被标成额度用尽，体检的 quota 项才会 FAIL。
      expect(harness.shim.stats().recentFailures?.[0]?.kind).toBe('quota')
    } finally {
      await harness.close()
    }
  })

  it('records a TTL sample when upstream 401s a token it issued 20 minutes ago', async () => {
    // 令牌签发于 20 分钟前 → 这次 401 就是一个「20 分钟寿命」的上界样本。
    const harness = await buildShim(credential({
      accessToken: 'aging-token',
      accessTokenIssuedAt: Date.now() - 20 * 60_000,
      // 本地认为还剩 25 分钟（> 提前量），所以这次请求不会先刷新 —— 401 的样本年龄才是真的 20 分钟。
      accessTokenExpiresAt: Date.now() + 25 * 60_000,
    }))
    let chatAttempts = 0
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input)
      if (isLoopback(url)) return realFetch(input as never)
      if (url.includes('/jwToken/check')) {
        return new Response(JSON.stringify({
          status: true,
          userInfo: { accessToken: 'fresh-token', refreshToken: 'r', nationalCode: 'CN', realName: true },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/chat/completions')) {
        chatAttempts += 1
        if (chatAttempts === 1) {
          return new Response(JSON.stringify({ error: { message: 'invalid accessToken' } }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response(SSE_BODY, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      throw new Error(`unexpected upstream call: ${url}`)
    }) as typeof fetch

    try {
      const result = await chat(harness, {
        model: 'GLM-5.1-DevEco',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
      })
      expect(result.status).toBe(200)
      const summary = (await harness.store.list())[0]
      expect(summary?.ttlSamples).toBe(1)
      // 一个样本还不够覆盖默认值，但记录本身必须落地。
      expect(summary?.ttlSource).toBe('default')
    } finally {
      await harness.close()
    }
  })

  it('marks the account only when the refresh is also rejected', async () => {
    const harness = await buildShim(credential())
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input)
      if (isLoopback(url)) return realFetch(input as never)
      if (url.includes('/jwToken/check')) {
        // 续期也被拒：这才是真的需要重新登录。
        return new Response(JSON.stringify({ status: false, errorCode: 4016, errorMsg: 'invalid accessToken.' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/chat/completions')) {
        return new Response(JSON.stringify({ error: { message: 'invalid accessToken' } }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        })
      }
      throw new Error(`unexpected upstream call: ${url}`)
    }) as typeof fetch

    try {
      const result = await chat(harness, {
        model: 'GLM-5.1-DevEco',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
      })
      expect(result.status).toBeGreaterThanOrEqual(400)
      expect(result.text).toMatch(/sign in|invalid|auth/i)
      expect((await harness.store.list())[0]?.usable).toBe(false)
    } finally {
      await harness.close()
    }
  })

  it('throttles chat requests to the configured minimum interval', async () => {
    process.env.DEVECO_UPSTREAM_MIN_INTERVAL_MS = '200'
    const harness = await buildShim(credential())
    const chatAt: number[] = []
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input)
      if (isLoopback(url)) return realFetch(input as never)
      if (url.includes('/exitSessionQueue')) {
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/chat/completions')) {
        chatAt.push(Date.now())
        return new Response(SSE_BODY, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      throw new Error(`unexpected upstream call: ${url}`)
    }) as typeof fetch

    try {
      const body = { model: 'GLM-5.1-DevEco', messages: [{ role: 'user', content: 'hi' }], stream: true }
      expect((await chat(harness, body)).status).toBe(200)
      expect((await chat(harness, body)).status).toBe(200)
      expect(chatAt).toHaveLength(2)
      expect((chatAt[1] ?? 0) - (chatAt[0] ?? 0)).toBeGreaterThanOrEqual(180)
    } finally {
      await harness.close()
    }
  })
})

describe('contextForModel outputCap', () => {
  function catalogWithDeepSeek(): DevecoCatalog {
    const catalog = new DevecoCatalog()
    catalog.set([{
      id: 'DeepSeek-V4.1-Flash-1017',
      wireId: 'DeepSeek-V4.1-Flash-1017',
      name: 'DeepSeek-V4.1-Flash-1017',
      contextWindow: 1_048_576,
      contextWindowKnown: true,
      maxTokens: 131_072,
      supportsImages: true,
      reasoning: true,
    }])
    return catalog
  }

  it('uses the catalog declared output as the clamp cap', () => {
    const { ctx } = contextForModel(catalogWithDeepSeek(), 'DeepSeek-V4.1-Flash-1017')
    expect(ctx.outputCap).toBe(131_072)
  })

  it('falls back to the default ceiling for an unknown model', () => {
    const { ctx } = contextForModel(catalogWithDeepSeek(), 'no-such-model')
    expect(ctx.outputCap).toBe(32_000)
  })
})

describe('shim context overflow', () => {
  const OVERFLOW = {
    type: 'error',
    error: {
      type: 'OverLimitRequestBody',
      code: '400',
      message: '当前对话达到上下文容量上限，请稍后重试或创建新对话。',
    },
  }

  it('rewrites a first-frame streaming overflow into a context error instead of rotating accounts', async () => {
    const harness = await buildShim(credential())
    let attempts = 0
    let exitCalls = 0
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input)
      if (isLoopback(url)) return realFetch(input as never)
      if (url.includes('/exitSessionQueue')) {
        exitCalls += 1
        return new Response('{}', { status: 200 })
      }
      if (url.includes('/chat/completions')) {
        attempts += 1
        return new Response(`event: error\ndata: ${JSON.stringify(OVERFLOW)}\n\n`, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      }
      throw new Error(`unexpected upstream call: ${url}`)
    }) as typeof fetch

    try {
      const result = await chat(harness, {
        model: 'GLM-5.1-DevEco',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
      })
      expect(result.status).toBe(400)
      expect(result.text).toContain('context_length_exceeded')
      expect(result.text).toContain('当前对话达到上下文容量上限')
      expect(result.text).toContain('Input exceeds the context window of this model.')
      expect(result.text).toContain('170,000')
      expect(result.text).not.toContain('OverLimitRequestBody')
      // 同一 prompt 对每个账号都超限：不换号。
      expect(attempts).toBe(1)
      await new Promise<void>(resolve => setTimeout(resolve, 20))
      expect(exitCalls).toBe(1)
    } finally {
      await harness.close()
    }
  })

  it('rewrites a mid-stream overflow frame split across chunks, keeping earlier content', async () => {
    const harness = await buildShim(credential())
    const encoder = new TextEncoder()
    const overflowLine = `data: ${JSON.stringify(OVERFLOW)}`
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input)
      if (isLoopback(url)) return realFetch(input as never)
      if (url.includes('/exitSessionQueue')) return new Response('{}', { status: 200 })
      if (url.includes('/chat/completions')) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n'))
            // 溢出帧被切在两块之间：半行必须等下一块拼完整再改写，不能按块透传。
            controller.enqueue(encoder.encode(overflowLine.slice(0, 30)))
            controller.enqueue(encoder.encode(`${overflowLine.slice(30)}\n\ndata: [DONE]\n\n`))
            controller.close()
          },
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      throw new Error(`unexpected upstream call: ${url}`)
    }) as typeof fetch

    try {
      const result = await chat(harness, {
        model: 'GLM-5.1-DevEco',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
      })
      expect(result.status).toBe(200)
      expect(result.text).toContain('hello')
      expect(result.text).toContain('"code":"context_length_exceeded"')
      expect(result.text).toContain('"type":"invalid_request_error"')
      expect(result.text).not.toContain('OverLimitRequestBody')
      await new Promise<void>(resolve => setTimeout(resolve, 20))
      expect(harness.shim.stats().lastError).toContain('stream-overflow')
    } finally {
      await harness.close()
    }
  })

  it('rewrites a non-streaming 400 overflow body as a context error without rotating accounts', async () => {
    const harness = await buildShim(credential())
    let attempts = 0
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input)
      if (isLoopback(url)) return realFetch(input as never)
      if (url.includes('/exitSessionQueue')) return new Response('{}', { status: 200 })
      if (url.includes('/chat/completions')) {
        attempts += 1
        return new Response(JSON.stringify({ error: OVERFLOW.error }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        })
      }
      throw new Error(`unexpected upstream call: ${url}`)
    }) as typeof fetch

    try {
      const result = await chat(harness, {
        model: 'GLM-5.1-DevEco',
        messages: [{ role: 'user', content: 'hi' }],
        stream: false,
      })
      expect(result.status).toBe(400)
      expect(result.text).toContain('context_length_exceeded')
      expect(result.text).toContain('当前对话达到上下文容量上限')
      expect(result.text).toContain('Input exceeds the context window of this model.')
      expect(result.text).toContain('170,000')
      expect(result.text).not.toContain('OverLimitRequestBody')
      expect(attempts).toBe(1)
      expect(harness.shim.stats().recentFailures?.[0]?.kind).toBe('context')
    } finally {
      await harness.close()
    }
  })
})

describe('shim real-name gate', () => {
  function gateCredential(userId: string, accessToken: string, isRealName: boolean): DevecoCredential {
    return credential({
      jwtToken: makeJwt({ userId, exp: Math.floor(Date.now() / 1000) + 86_400, isRealName }),
      isRealName,
      accessToken,
    })
  }

  /** 打桩复验与聊天上游；verdict 为 'throw' 时复验走网络失败。 */
  function stubGate(verdict: boolean | 'throw'): { chatAuth: string[]; checks: () => number } {
    const chatAuth: string[] = []
    let checks = 0
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (isLoopback(url)) return realFetch(input as never)
      if (url.includes('/jwToken/check')) {
        checks += 1
        if (verdict === 'throw') throw new Error('offline')
        return new Response(JSON.stringify({
          status: true,
          userInfo: { realName: verdict },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/chat/completions')) {
        const headers = (init?.headers ?? {}) as Record<string, string>
        chatAuth.push(headers.Authorization ?? '')
        return new Response(SSE_BODY, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      if (url.includes('/exitSessionQueue')) return new Response('{}', { status: 200 })
      throw new Error(`unexpected upstream call: ${url}`)
    }) as typeof fetch
    return { chatAuth, checks: () => checks }
  }

  const body = { model: 'GLM-5.1-DevEco', messages: [{ role: 'user', content: 'hi' }], stream: true }

  it('skips a stored-unverified account when a verified one can serve', async () => {
    const harness = await buildShim([
      gateCredential('u-unverified', 'unverified-token', false),
      gateCredential('u-verified', 'verified-token', true),
    ])
    const stub = stubGate(false)
    try {
      const result = await chat(harness, body)
      expect(result.status).toBe(200)
      expect(result.text).toContain('hello')
      expect(stub.chatAuth).toEqual(['Bearer verified-token'])
      expect(stub.checks()).toBeGreaterThanOrEqual(1)
    } finally {
      await harness.close()
    }
  })

  it('refuses with a real-name message instead of calling upstream when every account is unverified', async () => {
    const harness = await buildShim(gateCredential('u-unverified', 'unverified-token', false))
    const stub = stubGate(false)
    try {
      const result = await chat(harness, body)
      expect(result.status).toBe(400)
      expect(result.text).toContain('invalid_request_error')
      expect(result.text).toContain('Complete HUAWEI real-name authentication')
      expect(stub.chatAuth).toEqual([])
    } finally {
      await harness.close()
    }
  })

  it('reports that the status could not be verified when rechecks only fail', async () => {
    const harness = await buildShim(gateCredential('u-unverified', 'unverified-token', false))
    const stub = stubGate('throw')
    try {
      const result = await chat(harness, body)
      expect(result.status).toBe(400)
      expect(result.text).toContain('Unable to verify HUAWEI real-name status')
      expect(stub.chatAuth).toEqual([])
    } finally {
      await harness.close()
    }
  })

  it('lets an account whose real-name status was never learned proceed without a recheck', async () => {
    const harness = await buildShim(credential())
    const stub = stubGate(false)
    try {
      const result = await chat(harness, body)
      expect(result.status).toBe(200)
      expect(result.text).toContain('hello')
      expect(stub.chatAuth).toEqual(['Bearer stale-token'])
      expect(stub.checks()).toBe(0)
    } finally {
      await harness.close()
    }
  })
})
