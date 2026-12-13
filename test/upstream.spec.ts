import { describe, expect, it } from 'vitest'
import {
  buildChatHeaders,
  chatUrl,
  classifyUpstreamError,
  contextLimitHint,
  conversationKey,
  errorTypeFromText,
  exitSessionQueue,
  firstFrameError,
  firstFrameErrorInfo,
  identityFromHeaders,
  normalizeAffinityId,
  readErrorText,
  resetChatIdCache,
  streamAuthError,
  usageFromJson,
  usageFromSseLine,
} from '../src/upstream.ts'

describe('normalizeAffinityId', () => {
  it('strips hyphens from a UUID', () => {
    const id = normalizeAffinityId('123e4567-e89b-12d3-a456-426614174000')
    expect(id).toBe('123e4567e89b12d3a456426614174000')
    expect(id).toHaveLength(32)
  })

  it('keeps a short id untouched', () => {
    expect(normalizeAffinityId('abc')).toBe('abc')
  })

  it('hashes an over-long id into 32 hex chars', () => {
    const id = normalizeAffinityId('x'.repeat(80))
    expect(id).toHaveLength(32)
    expect(id).toMatch(/^[0-9a-f]{32}$/)
    // 稳定：同样的输入永远同样的输出（否则每轮都会新开上游会话）。
    expect(normalizeAffinityId('x'.repeat(80))).toBe(id)
  })

  it('returns an empty string for blank input', () => {
    expect(normalizeAffinityId('   ')).toBe('')
  })
})

describe('conversationKey', () => {
  it('keys on the first user message, not messages[0]', () => {
    const a = conversationKey({
      messages: [
        { role: 'system', content: 'today is Monday' },
        { role: 'user', content: 'hello' },
      ],
    })
    const b = conversationKey({
      messages: [
        { role: 'system', content: 'today is Tuesday' },
        { role: 'user', content: 'hello' },
      ],
    })
    expect(a).toBe(b)
    expect(a).toHaveLength(32)
  })

  it('changes when the first user message changes', () => {
    expect(conversationKey({ messages: [{ role: 'user', content: 'a' }] }))
      .not.toBe(conversationKey({ messages: [{ role: 'user', content: 'b' }] }))
  })

  it('survives a body without messages', () => {
    expect(conversationKey({})).toHaveLength(32)
  })
})

describe('identityFromHeaders', () => {
  it('honours an explicit session header', () => {
    resetChatIdCache()
    const identity = identityFromHeaders({ 'x-deveco-session': 'sess-1' }, { messages: [] })
    expect(identity.sessionId).toBe('sess-1')
    expect(identity.chatId).toHaveLength(32)
    expect(identity.taskId).toHaveLength(32)
  })

  it('keeps the chat id stable per session and refreshes the task id per call', () => {
    resetChatIdCache()
    const first = identityFromHeaders({ 'x-session-id': 'same' }, { messages: [] })
    const second = identityFromHeaders({ 'x-session-id': 'same' }, { messages: [] })
    expect(second.chatId).toBe(first.chatId)
    expect(second.taskId).not.toBe(first.taskId)
  })

  it('prefers x-deveco-session over x-session-id', () => {
    resetChatIdCache()
    const identity = identityFromHeaders({ 'x-deveco-session': 'a', 'x-session-id': 'b' }, { messages: [] })
    expect(identity.sessionId).toBe('a')
  })
})

describe('buildChatHeaders', () => {
  const identity = { sessionId: 's', chatId: 'c', taskId: 't' }

  it('sends every header the upstream requires', () => {
    const headers = buildChatHeaders('token', identity)
    expect(headers.Authorization).toBe('Bearer token')
    expect(headers.lang).toBe('en')
    expect(headers['Session-Id']).toBe('s')
    expect(headers['Chat-Id']).toBe('c')
    expect(headers['x-deveco-session']).toBe('s')
    expect(headers['x-deveco-task']).toBe('t')
    expect(headers['x-deveco-client']).toMatch(/^deveco-code@/)
    expect(headers['X-DevEco-Improvement-Enabled']).toBe('false')
    expect(headers['accept-language']).toBe('zh-CN')
  })

  it('passes through optional affinity headers', () => {
    const headers = buildChatHeaders('token', identity, {
      project: 'proj',
      parentSession: '123e4567-e89b-12d3-a456-426614174000',
    })
    expect(headers['x-deveco-project']).toBe('proj')
    expect(headers['x-deveco-parent-session']).toBe('123e4567e89b12d3a456426614174000')
  })
})

describe('chatUrl', () => {
  it('uses a different path for non-streaming', () => {
    expect(chatUrl(true)).toContain('/sse/codeGenie/maas/v2/chat/completions')
    expect(chatUrl(false)).toContain('/sse/codeGenie/maas/v2/no-stream/chat/completions')
  })
})

describe('classifyUpstreamError', () => {
  it('treats 401 as "sign in again"', () => {
    const error = classifyUpstreamError(401, 'unauthorized')
    expect(error.needsLogin).toBe(true)
    expect(error.retryable).toBe(false)
  })

  it('retries 429 and 5xx on another account', () => {
    expect(classifyUpstreamError(429, 'slow down').retryable).toBe(true)
    expect(classifyUpstreamError(503, 'busy').retryable).toBe(true)
  })

  it('adds the requested model channel limit hint to a length error', () => {
    const error = classifyUpstreamError(
      400,
      'the prompt length 1044994 must less than the maximum input length 1044480',
      undefined,
      { id: 'GLM-5.3-DevEco', contextWindow: 170_000, outputCap: 32_000 },
    )
    expect(error.kind).toBe('context')
    expect(error.message).toContain('170,000')
    expect(error.message).toContain('GLM-5.3-DevEco')
    expect(error.message).toContain('32,000')
    expect(error.retryable).toBe(false)
  })

  it('names a large-context model with its own limits, not the GLM numbers', () => {
    const error = classifyUpstreamError(
      413,
      'request entity too large',
      undefined,
      { id: 'DeepSeek-V4.1-Flash-1017', contextWindow: 1_048_576, outputCap: 131_072 },
    )
    expect(error.message).toContain('1,048,576')
    expect(error.message).toContain('131,072')
    expect(error.message).not.toContain('170,000')
  })

  it('does not invent limit numbers when the model limit is unknown', () => {
    const error = classifyUpstreamError(400, 'the prompt length 999 must less than the maximum input length 100')
    expect(error.kind).toBe('context')
    expect(error.message).toContain('reduce the prompt and retry')
    expect(error.message).not.toContain('170,000')
    expect(contextLimitHint({ id: 'some-model' })).toContain('some-model')
    expect(contextLimitHint()).not.toMatch(/\d{3,}/)
  })

  it('classifies a 403 free-quota exhaustion as non-retryable quota, not overload', () => {
    // 实测原文（2026-11-15）。
    const message = 'You have used up your free quota for the current cycle (used 100027684 tokens). '
      + 'Your quota will automatically reset at 2026-11-16 00:00:00. '
      + 'For a higher quota, please complete real-name verification.'
    const error = classifyUpstreamError(403, message)
    expect(error.kind).toBe('quota')
    expect(error.retryable).toBe(false)
    expect(error.needsLogin).toBe(false)
  })

  it('still treats a genuine 403 overload as retryable', () => {
    const error = classifyUpstreamError(403, 'ModelServiceError: Built-in model service is currently overloaded')
    expect(error.kind).toBe('overloaded')
    expect(error.retryable).toBe(true)
  })

  it('treats a 403 session complaint as retryable without forcing a re-login', () => {
    const error = classifyUpstreamError(403, 'New session request rate exceeded')
    expect(error.needsLogin).toBe(false)
    expect(error.retryable).toBe(true)
  })

  it('classifies credit errors by type, ahead of the status code', () => {
    const insufficient = classifyUpstreamError(402, '', 'CreditInsufficient')
    expect(insufficient.kind).toBe('quota')
    expect(insufficient.retryable).toBe(false)
    expect(insufficient.needsLogin).toBe(false)
    expect(insufficient.message).toBe('Credits exhausted')

    const unavailable = classifyUpstreamError(403, 'AI credits are unavailable', 'CreditAccountUnavailable')
    expect(unavailable.kind).toBe('quota')
    expect(unavailable.retryable).toBe(false)

    const service = classifyUpstreamError(503, 'AI credit service is unavailable', 'CreditServiceUnavailable')
    expect(service.kind).toBe('overloaded')
    expect(service.retryable).toBe(true)

    // type 优先于状态码：401 也不能把 credit 服务故障判成重新登录。
    expect(classifyUpstreamError(401, 'x', 'CreditServiceUnavailable').needsLogin).toBe(false)
  })
})

describe('errorTypeFromText', () => {
  it('reads error.type out of a JSON body', () => {
    expect(errorTypeFromText('{"error":{"type":"CreditInsufficient","message":"x"}}')).toBe('CreditInsufficient')
    expect(errorTypeFromText('{"error":{"message":"x"}}')).toBeUndefined()
    expect(errorTypeFromText('plain failure')).toBeUndefined()
  })
})

describe('readErrorText', () => {
  it('unwraps an OpenAI error envelope', async () => {
    const response = new Response(JSON.stringify({ error: { message: 'boom' } }), { status: 400 })
    expect(await readErrorText(response)).toBe('boom')
  })

  it('falls back to the raw text', async () => {
    const response = new Response('plain failure', { status: 500 })
    expect(await readErrorText(response)).toBe('plain failure')
  })
})

describe('usage extraction', () => {
  it('reads usage from a JSON body', () => {
    expect(usageFromJson({ usage: { prompt_tokens: 10, completion_tokens: 4 } }))
      .toEqual({ inputTokens: 10, outputTokens: 4 })
  })

  it('reads usage from an SSE line', () => {
    const line = 'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":3}}'
    expect(usageFromSseLine(line)).toEqual({ inputTokens: 12, outputTokens: 3 })
  })

  it('ignores lines without usage', () => {
    expect(usageFromSseLine('data: {"choices":[{"delta":{"content":"hi"}}]}')).toBeUndefined()
    expect(usageFromSseLine('data: [DONE]')).toBeUndefined()
  })
})

describe('firstFrameError', () => {
  it('finds an error frame', () => {
    expect(firstFrameError('data: {"error":{"message":"model overloaded"}}')).toBe('model overloaded')
  })

  it('returns undefined for normal frames', () => {
    expect(firstFrameError('data: {"choices":[{"delta":{"content":"hi"}}]}')).toBeUndefined()
  })
})

describe('firstFrameErrorInfo', () => {
  it('carries the error type alongside the message', () => {
    expect(firstFrameErrorInfo('data: {"error":{"type":"CreditInsufficient","message":"余额不足 (insufficient_credit)"}}'))
      .toEqual({ message: '余额不足 (insufficient_credit)', type: 'CreditInsufficient' })
  })

  it('falls back to the preset message for a type-only credit frame', () => {
    expect(firstFrameErrorInfo('data: {"error":{"type":"CreditInsufficient"}}'))
      .toEqual({ message: 'Credits exhausted', type: 'CreditInsufficient' })
    expect(firstFrameError('data: {"error":{"type":"CreditAccountNotFound"}}')).toBe('AI credits are unavailable')
  })
})

describe('streamAuthError', () => {
  it('recognises an auth error frame sent after the stream opened', () => {
    expect(streamAuthError('data: {"error":{"message":"invalid accessToken"}}')).toBe('invalid accessToken')
    expect(streamAuthError('data: {"errorCode":4016,"errorMsg":"invalid accessToken."}')).toBe('invalid accessToken.')
    expect(streamAuthError('data: {"message":"unauthorized"}')).toBe('unauthorized')
  })

  it('ignores ordinary content frames', () => {
    expect(streamAuthError('data: {"choices":[{"delta":{"content":"hello"}}]}')).toBeUndefined()
    expect(streamAuthError('data: [DONE]')).toBeUndefined()
    expect(streamAuthError('event: ping')).toBeUndefined()
  })

  it('ignores unrelated error frames', () => {
    expect(streamAuthError('data: {"error":{"message":"model overloaded"}}')).toBeUndefined()
  })
})

describe('exitSessionQueue', () => {
  it('posts once and never throws when the upstream fails', async () => {
    const calls: string[] = []
    const original = globalThis.fetch
    globalThis.fetch = (async (input: string | URL | Request) => {
      calls.push(String(input))
      throw new Error('offline')
    }) as typeof fetch
    try {
      await expect(exitSessionQueue('token', { sessionId: 's', chatId: 'c', taskId: 't' }, 'GLM-5.1'))
        .resolves.toBeUndefined()
      expect(calls.length).toBeGreaterThan(0)
      expect(calls[0]).toContain('exitSessionQueue?modelId=GLM-5.1')
    } finally {
      globalThis.fetch = original
    }
  })
})
