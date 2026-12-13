/**
 * 上游对话转发：请求头、路径、排队槽位释放、错误归类、用量抽取。
 *
 * 这一层只做「怎么跟 DevEco 说话」，不含账号选择策略（那是 `shim.ts` 的事），
 * 也不碰凭证存储（那是 `auth.ts` 的事）。
 *
 * 三条最容易踩的上游怪癖（`docs/PROTOCOL.md` 第 4 节）：
 *
 * - **非流式是另一条路径**（`/no-stream/chat/completions`），不是 body 里的 `stream:false`；
 * - `Session-Id` 必须 ≤ 32 字符，超了上游直接 400；
 * - 服务端按 (`Session-Id`, `Chat-Id`) 维护轮次状态，每轮结束要 `POST exitSessionQueue`
 *   把槽位放掉，否则会一直漏。
 *
 * @module dsh-deveco/upstream
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  DEVECO_API_BASE,
  DEVECO_CLIENT_TAG,
  DEVECO_EXIT_QUEUE_URL,
  DEVECO_USER_AGENT,
  EXIT_QUEUE_GRACE_MS,
  EXIT_QUEUE_TIMEOUT_MS,
  defaultProjectId,
  devecoLanguage,
  encodeAgentName,
} from './config.ts'
import { creditErrorPreset } from './quota.ts'

/** 上游 API 的 origin 与前缀。 */
const API_ORIGIN = new URL(DEVECO_API_BASE).origin
const API_PREFIX = new URL(DEVECO_API_BASE).pathname.replace(/\/$/, '')

/** 32 位十六进制（去连字符 UUID）。 */
export function newId32(): string {
  return randomUUID().replace(/-/g, '')
}

const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/

/**
 * 把客户端给的会话标识压成「≤32 字符、稳定」的形态。
 *
 * 上游要求 `Session-Id` ≤ 32 字符（超了回 `SSE request header Session-Id is too long`），
 * 而客户端发来的可能是 36 位 UUID（去掉连字符正好 32），也可能是长字符串（稳定哈希）。
 */
export function normalizeAffinityId(value: string): string {
  const trimmed = value.trim()
  if (trimmed === '') return ''
  if (UUID_PATTERN.test(trimmed)) return trimmed.replace(/-/g, '').toLowerCase()
  if (trimmed.length <= 32) return trimmed
  return createHash('sha256').update(trimmed).digest('hex').slice(0, 32)
}

/**
 * 官方 session id 形如 `ses_<base62>`（总长 28）。客户端已给这种形态就原样用；
 * 否则用其哈希派生，后缀取 24 位十六进制，保证 ≤32 且同一会话键稳定不变。
 */
export function upstreamSessionId(value: string): string {
  if (value.startsWith('ses_') && value.length <= 32) return value
  return `ses_${createHash('sha256').update(value).digest('hex').slice(0, 24)}`
}

/** 官方 task id 形如 `msg_<base62>`；随机 13 字节的十六进制正好填满同样长度。 */
export function newUpstreamTaskId(): string {
  return `msg_${randomBytes(13).toString('hex')}`
}

/**
 * 推导会话键。
 *
 * 用**首条 user 消息**做键，而不是 `messages[0]`：后者通常是 system prompt，里面有
 * 日期、工作目录这类每次都变的内容 —— 用它做键等于每轮都新开一个上游会话，很快就
 * 会撞到上游的「新会话频率」限制。
 */
export function conversationKey(body: Record<string, unknown>): string {
  const messages = Array.isArray(body.messages) ? body.messages : []
  const firstUser = messages.find(message => isObject(message) && message.role === 'user')
  const seed = firstUser ?? messages[0] ?? ''
  return createHash('sha256').update(JSON.stringify(seed)).digest('hex').slice(0, 32)
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 一次请求要带的三组标识。 */
export interface RequestIdentity {
  /** 会话键（`Session-Id` / `x-deveco-session`）。 */
  sessionId: string
  /** 对话 id（`Chat-Id`），同一会话内稳定。 */
  chatId: string
  /** 本轮任务 id（`x-deveco-task`），推理与 `exitSessionQueue` 必须一致。 */
  taskId: string
}

/** `Chat-Id` 的缓存上限：按会话键缓存，避免无限增长。 */
const CHAT_ID_CACHE_LIMIT = 500
const chatIdCache = new Map<string, string>()

/** 取（或铸造）一个会话的 `Chat-Id`。 */
export function chatIdFor(sessionId: string): string {
  const cached = chatIdCache.get(sessionId)
  if (cached !== undefined) return cached
  if (chatIdCache.size >= CHAT_ID_CACHE_LIMIT) {
    const oldest = chatIdCache.keys().next().value
    if (oldest !== undefined) chatIdCache.delete(oldest)
  }
  const chatId = newId32()
  chatIdCache.set(sessionId, chatId)
  return chatId
}

/** 清空 `Chat-Id` 缓存（测试/登出用）。 */
export function resetChatIdCache(): void {
  chatIdCache.clear()
}

/** 从入站请求头里取客户端指定的会话/任务标识。 */
export function identityFromHeaders(
  headers: Record<string, string | string[] | undefined>,
  body: Record<string, unknown>,
): RequestIdentity {
  const pick = (name: string): string | undefined => {
    const raw = headers[name]
    const value = Array.isArray(raw) ? raw[0] : raw
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
  }
  const explicit = pick('x-deveco-session') ?? pick('x-session-affinity') ?? pick('x-session-id')
  const sessionId = explicit !== undefined
    ? upstreamSessionId(normalizeAffinityId(explicit))
    : upstreamSessionId(conversationKey(body))
  const taskHeader = pick('x-deveco-task')
  return {
    sessionId,
    chatId: chatIdFor(sessionId),
    taskId: taskHeader !== undefined ? normalizeAffinityId(taskHeader) : newUpstreamTaskId(),
  }
}

/** 聊天请求头。 */
export function buildChatHeaders(
  accessToken: string,
  identity: RequestIdentity,
  extra: { project?: string; parentSession?: string; agent?: string; language?: string } = {},
): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
    lang: devecoLanguage(extra.language),
    'Chat-Id': identity.chatId,
    'Session-Id': identity.sessionId,
    'x-deveco-session': identity.sessionId,
    'x-deveco-task': identity.taskId,
    'x-deveco-client': DEVECO_CLIENT_TAG,
    'x-deveco-project': extra.project !== undefined && extra.project !== '' ? extra.project : defaultProjectId(),
    'x-deveco-agent': encodeAgentName(extra.agent ?? 'build'),
    'User-Agent': DEVECO_USER_AGENT,
    'X-DevEco-Improvement-Enabled': process.env.DEVECO_TOOL_IMPROVEMENT === '1' ? 'true' : 'false',
  }
  if (extra.parentSession !== undefined && extra.parentSession !== '') {
    headers['x-deveco-parent-session'] = normalizeAffinityId(extra.parentSession)
  }
  return headers
}

/** 上游聊天地址（流式/非流式是两条路径）。 */
export function chatUrl(stream: boolean): string {
  const path = stream ? `${API_PREFIX}/chat/completions` : `${API_PREFIX}/no-stream/chat/completions`
  return `${API_ORIGIN}${path}`
}

/**
 * 放掉服务端的排队槽位。
 *
 * 必须在 `finally` 里调：上游按 (`Session-Id`, `Chat-Id`) 占槽，漏一次就是漏一个名额。
 * 整体有 `EXIT_QUEUE_GRACE_MS` 上限 —— 释放失败不能把本地队列卡住。
 */
export async function exitSessionQueue(
  accessToken: string,
  identity: RequestIdentity,
  model: string,
): Promise<void> {
  const attempt = async (retriesLeft: number): Promise<void> => {
    const url = `${DEVECO_EXIT_QUEUE_URL}?modelId=${encodeURIComponent(model)}`
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Session-Id': identity.sessionId,
          'Chat-Id': identity.chatId,
          'x-deveco-session': identity.sessionId,
          'x-deveco-task': identity.taskId,
          'User-Agent': DEVECO_USER_AGENT,
          Authorization: `Bearer ${accessToken}`,
        },
        signal: AbortSignal.timeout(EXIT_QUEUE_TIMEOUT_MS),
      })
      if (response.ok) return
      if (retriesLeft <= 0) return
    } catch {
      if (retriesLeft <= 0) return
    }
    await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, 400)
      timer.unref?.()
    })
    await attempt(retriesLeft - 1)
  }
  await new Promise<void>(resolve => {
    const timer = setTimeout(resolve, EXIT_QUEUE_GRACE_MS)
    timer.unref?.()
    void attempt(1).then(() => {
      clearTimeout(timer)
      resolve()
    }, () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

/** 上游错误的归类。 */
export type UpstreamErrorKind = 'auth' | 'rate-limit' | 'overloaded' | 'quota' | 'context' | 'model' | 'server' | 'network' | 'realname'

/** 把一次失败的响应翻译成可操作的错误。 */
export interface UpstreamError {
  kind: UpstreamErrorKind
  status: number
  message: string
  /** 换一个账号重试是否有意义。 */
  retryable: boolean
  /** 需要重新登录。 */
  needsLogin: boolean
}

/** 一次请求的模型上限事实（给上下文超限提示用，数值只能来自目录声明）。 */
export interface ModelContextLimit {
  /** 对外 id，如 `GLM-5.3-DevEco`。 */
  id: string
  /** 上游声明的上下文窗口；未知就不写数字，不猜。 */
  contextWindow?: number
  /** 生效的输出上限（`modelOutputCap` 算好的值）；未知就不写。 */
  outputCap?: number
}

/**
 * 上下文超限提示：按被请求模型说它自己的渠道上限。
 *
 * 数值必须来自目录声明（用户界面看到的是渠道事实，不是公版规格）；拿不到声明
 * 时只说「超过渠道上限」，不编数字。
 */
export function contextLimitHint(limit?: ModelContextLimit): string {
  if (limit?.contextWindow !== undefined && Number.isFinite(limit.contextWindow) && limit.contextWindow > 0) {
    const context = Math.floor(limit.contextWindow).toLocaleString('en-US')
    const output = limit.outputCap !== undefined && Number.isFinite(limit.outputCap) && limit.outputCap > 0
      ? ` and a ${Math.floor(limit.outputCap).toLocaleString('en-US')}-token output cap`
      : ''
    return `DevEco rejected the prompt as too long. This channel allows ${context} context tokens `
      + `for ${limit.id}${output}; reduce the prompt and retry.`
  }
  const label = limit?.id ?? 'this model'
  return `DevEco rejected the prompt as too long. The prompt exceeds the channel's context limit `
    + `for ${label}; reduce the prompt and retry.`
}

/** 从错误响应体文本里抠出可读的错误消息（纯函数）。 */
export function errorMessageFromText(text: string, status: number): string {
  if (text === '') return `HTTP ${status}`
  try {
    const parsed = JSON.parse(text) as unknown
    if (isObject(parsed)) {
      const error = parsed.error
      if (typeof error === 'string') return error
      if (isObject(error) && typeof error.message === 'string') return error.message
      if (typeof parsed.message === 'string') return parsed.message
      if (typeof parsed.msg === 'string') return parsed.msg
    }
  } catch {
    // 不是 JSON：直接用原文。
  }
  return text.length > 600 ? `${text.slice(0, 600)}…` : text
}

/**
 * 从错误响应体里取 `error.type`。credit 错误的归类只认 type，
 * 文案对不上时就靠它（见 quota.ts 的 CREDIT_ERROR_PRESETS）。
 */
export function errorTypeFromText(text: string): string | undefined {
  try {
    const parsed = JSON.parse(text) as unknown
    if (!isObject(parsed)) return undefined
    const error = parsed.error
    if (isObject(error) && typeof error.type === 'string' && error.type !== '') return error.type
  } catch {
    // 不是 JSON 就没有 type。
  }
  return undefined
}

/** 从响应体里抠出可读的错误文本。 */
export async function readErrorText(response: Response): Promise<string> {
  try {
    return errorMessageFromText(await response.text(), response.status)
  } catch {
    return `HTTP ${response.status}`
  }
}

/**
 * 归类一次上游失败。`errorType` 有值时 credit 类错误优先于状态码归类（type 决定重试语义）；
 * `modelLimit` 给上下文超限提示提供这条模型自己的渠道上限（见 `contextLimitHint`）。
 * `errorType === 'OverLimitRequestBody'` 是结构化的溢出信号，先于状态码判定；
 * `errorCode` 命中已知 gateway code 时不按回显文案判溢出（见 `isContextOverflowPayload`）。
 */
export function classifyUpstreamError(
  status: number,
  message: string,
  errorType?: string,
  modelLimit?: ModelContextLimit,
  errorCode?: string,
): UpstreamError {
  const credit = creditErrorPreset(errorType)
  if (credit !== undefined) {
    const text = message === '' ? credit.message : message
    return credit.retryable
      ? { kind: 'overloaded', status, message: text, retryable: true, needsLogin: false }
      : { kind: 'quota', status, message: text, retryable: false, needsLogin: false }
  }
  if (errorType === 'OverLimitRequestBody') {
    return contextOverflowError(status, message, modelLimit)
  }
  const text = message.toLowerCase()
  if (status === 401) {
    return { kind: 'auth', status, message, retryable: false, needsLogin: true }
  }
  if (status === 403) {
    // 403 有三类，必须分开：
    //  1. 本周期免费额度用尽（实测：`used up your free quota ... reset at ...`）——
    //     换号没用（同一个账号），重试也没用，属于**不可重试**，且要让界面显示成额度问题；
    //  2. 会话频率/权限被拒 —— 换号/重试有用；
    //  3. 模型服务过载（`Built-in model service is currently overloaded`）—— 换号可能有用。
    if (looksLikeQuotaMessage(text)) {
      return { kind: 'quota', status, message, retryable: false, needsLogin: false }
    }
    if (text.includes('session') || text.includes('forbidden') || text.includes('permission')) {
      return { kind: 'auth', status, message, retryable: true, needsLogin: false }
    }
    return { kind: 'overloaded', status, message, retryable: true, needsLogin: false }
  }
  if (status === 429) {
    return { kind: 'rate-limit', status, message, retryable: true, needsLogin: false }
  }
  const overflowExempt = errorCode !== undefined && KNOWN_OVERFLOW_EXEMPT_CODES.has(errorCode)
  if (status === 413 || (status === 400 && !overflowExempt && looksLikeLengthError(text))) {
    return contextOverflowError(status, message, modelLimit)
  }
  if (status === 400 && (text.includes('model') || text.includes('param'))) {
    return { kind: 'model', status, message, retryable: false, needsLogin: false }
  }
  if (status >= 500) {
    return { kind: 'server', status, message, retryable: true, needsLogin: false }
  }
  return { kind: 'server', status, message, retryable: status >= 500, needsLogin: false }
}

/** 这条 403 是不是「免费额度用尽」（措辞见 quota.ts 的注释）。 */
function looksLikeQuotaMessage(text: string): boolean {
  if (/overloaded|full inference timed out/.test(text)) return false
  return /used up\b.*\bquota/.test(text)
    || /\bquota\b.*\breset/.test(text)
    || /insufficient_quota|usage_not_included|quota exceeded|freeusagelimiterror/.test(text)
}

function looksLikeLengthError(text: string): boolean {
  return text.includes('too long')
    || text.includes('prompt length')
    || text.includes('maximum input length')
    || text.includes('context length')
    || text.includes('context_length_exceeded')
    || text.includes('exceeds the context window')
    || text.includes('当前对话达到上下文容量上限')
    || text.includes('reached its limit')
    || text.includes('request entity too large')
    || text.includes('overlimit')
    || text.includes('too many tokens')
}

/** 从错误响应体里取 `error.code`（溢出判定里已知 code 优先于回显文案，见 `isContextOverflowPayload`）。 */
export function errorCodeFromText(text: string): string | undefined {
  try {
    const parsed = JSON.parse(text) as unknown
    if (!isObject(parsed)) return undefined
    const error = parsed.error
    if (isObject(error) && typeof error.code === 'string' && error.code !== '') return error.code
    if (typeof parsed.code === 'string' && parsed.code !== '') return parsed.code
  } catch {
    // 不是 JSON 就没有 code。
  }
  return undefined
}

/**
 * 上下文溢出在上游的固定形状（实测，见 `docs/PROTOCOL.md` 第 7 节）：
 * 流式是 HTTP 200 + SSE error 帧（`error.type=OverLimitRequestBody`、`code="400"`），
 * 非流式是 HTTP 400 同形错误体。文案是本地化的整句，OpenAI 客户端（pi-ai）只认
 * `context_length_exceeded` code 和几句英文短语，不改写就永远不会触发自动压缩。
 *
 * 判定顺序和官方一致：`type` 是最强信号；已知 gateway code 次之（错误体回显
 * 溢出文案时不劫持归类）；最后才查本地化文案。
 */
const KNOWN_OVERFLOW_EXEMPT_CODES = new Set([
  'context_length_exceeded',
  'insufficient_quota',
  'insufficient_credit',
  'CreditExhausted',
  'usage_not_included',
  'invalid_prompt',
  'server_is_overloaded',
  'server_error',
])

const OVERFLOW_TEXT_PATTERNS = [
  /当前对话达到上下文容量上限/,
  /this conversation has reached its limit[.\s]*try again later or start a new chat/i,
  /maximum context length is \d+ tokens/i,
  /prompt is too long/i,
  /input is too long for requested model/i,
  /exceeds the context window/i,
  /context[_ ]length[_ ]exceeded/i,
  /request entity too large/i,
]

/** pi-ai 等 OpenAI 客户端能识别为溢出的英文短语；原文没有时补一句（见 `overflowMessage`）。 */
const CLIENT_OVERFLOW_PHRASES = [
  /maximum context length is \d+ tokens/i,
  /prompt is too long/i,
  /exceeds the context window/i,
  /context[_ ]length[_ ]exceeded/i,
  /request entity too large/i,
]

/** 溢出错误归类：不换号（同一 prompt 对每个账号都超限），文案补 pi-ai 识别短语并附本模型上限提示。 */
function contextOverflowError(status: number, message: string, modelLimit?: ModelContextLimit): UpstreamError {
  const base = message.trim() === '' ? 'Input exceeds the context window of this model.' : message
  const withPhrase = CLIENT_OVERFLOW_PHRASES.some(pattern => pattern.test(base))
    ? base
    : `${base}\n\nInput exceeds the context window of this model.`
  return {
    kind: 'context',
    status,
    message: `${withPhrase}\n${contextLimitHint(modelLimit)}`,
    retryable: false,
    needsLogin: false,
  }
}

function overflowErrorNode(payload: Record<string, unknown>): Record<string, unknown> {
  const nested = payload.error
  return isObject(nested) ? nested : payload
}

function overflowTextParts(payload: Record<string, unknown>): string[] {
  const error = overflowErrorNode(payload)
  const param = isObject(error.param) ? error.param : undefined
  const parts = [error.message, param?.originalMessage, payload.message]
  return parts.filter((part): part is string => typeof part === 'string' && part !== '')
}

function overflowMessage(payload: Record<string, unknown>): string {
  const text = overflowTextParts(payload).join('\n\n')
  if (CLIENT_OVERFLOW_PHRASES.some(pattern => pattern.test(text))) return text
  return text === ''
    ? 'Input exceeds the context window of this model.'
    : `${text}\n\nInput exceeds the context window of this model.`
}

/** 这个载荷是不是上游的上下文溢出错误（结构化 type，或本地化上限文案）。 */
export function isContextOverflowPayload(payload: unknown): boolean {
  if (typeof payload === 'string') {
    return OVERFLOW_TEXT_PATTERNS.some(pattern => pattern.test(payload))
  }
  if (!isObject(payload)) return false
  const error = overflowErrorNode(payload)
  if (error.type === 'OverLimitRequestBody') return true
  const code = error.code
  if (typeof code === 'string' && KNOWN_OVERFLOW_EXEMPT_CODES.has(code)) return false
  const text = overflowTextParts(payload).join('\n')
  return OVERFLOW_TEXT_PATTERNS.some(pattern => pattern.test(text))
}

/**
 * 把溢出载荷改写成标准错误形状（保留原文），不是溢出时返回 null。
 * 流式载荷的外层 `type: "error"` 信封保留，非流式只有 `{error}` 时沿用该形状。
 */
export function normalizeContextOverflowPayload(payload: unknown): Record<string, unknown> | null {
  if (!isContextOverflowPayload(payload)) return null
  if (typeof payload === 'string') {
    return {
      type: 'error',
      error: {
        type: 'invalid_request_error',
        code: 'context_length_exceeded',
        message: overflowMessage({ error: { message: payload } }),
      },
    }
  }
  if (!isObject(payload)) return null
  const rewritten: Record<string, unknown> = {
    ...overflowErrorNode(payload),
    type: 'invalid_request_error',
    code: 'context_length_exceeded',
    message: overflowMessage(payload),
  }
  return isObject(payload.error) ? { ...payload, error: rewritten } : { type: 'error', error: rewritten }
}

/** 改写一行 SSE `data:`；不是溢出帧或不是 data 行时原样返回（含结尾的 `\r`）。 */
export function rewriteContextOverflowSseLine(line: string): string {
  const carriageReturn = line.endsWith('\r') ? '\r' : ''
  const body = carriageReturn === '' ? line : line.slice(0, -1)
  const match = /^(\s*data:\s*)(.*)$/.exec(body)
  if (match === null || match[2] === '') return line
  let parsed: unknown
  try {
    parsed = JSON.parse(match[2]) as unknown
  } catch {
    return line
  }
  const normalized = normalizeContextOverflowPayload(parsed)
  if (normalized === null) return line
  return `${match[1] ?? ''}${JSON.stringify(normalized)}${carriageReturn}`
}

/** 改写一整个非流式错误体；不是溢出时返回 null。 */
export function rewriteContextOverflowBody(text: string): string | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch {
    return null
  }
  const normalized = normalizeContextOverflowPayload(parsed)
  return normalized === null ? null : JSON.stringify(normalized)
}

/** 溢出载荷的用户可见文案（原文 + 必要时的识别短语）；不是溢出时返回 null。 */
export function contextOverflowMessage(payload: unknown): string | null {
  if (!isContextOverflowPayload(payload)) return null
  if (typeof payload === 'string') return payload
  if (!isObject(payload)) return null
  return overflowMessage(payload)
}

/** 非流式响应文本的溢出文案；纯文本的本地化上限句同样认。 */
export function contextOverflowMessageFromBody(text: string): string | null {
  try {
    return contextOverflowMessage(JSON.parse(text) as unknown)
  } catch {
    return OVERFLOW_TEXT_PATTERNS.some(pattern => pattern.test(text)) ? text : null
  }
}

/** 本轮请求的用量。 */
export interface ChatUsage {
  inputTokens?: number
  outputTokens?: number
}

/**
 * 流式响应里**中途**出现的鉴权错误。
 *
 * 上游偶尔会在已经开流之后用一帧 `data: {"error":…}` 报「invalid accessToken」，
 * 然后直接断开。这类帧不是正文，若原样透传，宿主会把它当内容或直接以「密钥无效」中止。
 * 这里把它识别出来，交给 shim 记录/处理。
 */
export function streamAuthError(line: string): string | undefined {
  const trimmed = line.trim()
  if (!trimmed.startsWith('data:')) return undefined
  const payload = trimmed.slice(5).trim()
  if (payload === '' || payload === '[DONE]') return undefined
  if (!/error|invalid|unauthor|forbidden|401/i.test(payload)) return undefined
  try {
    const parsed = JSON.parse(payload) as unknown
    if (!isObject(parsed)) return undefined
    const candidates: unknown[] = []
    const error = parsed.error
    if (typeof error === 'string') candidates.push(error)
    if (isObject(error)) {
      candidates.push(error.message, error.code, error.type)
    }
    candidates.push(parsed.message, parsed.code, parsed.errorCode, parsed.errorMsg)
    for (const candidate of candidates) {
      if (typeof candidate !== 'string' || candidate === '') continue
      if (/invalid accessToken|unauthor|forbidden|invalid[ _-]?token|token.*(expired|invalid)|4016/i.test(candidate)) {
        return candidate
      }
    }
  } catch {
    return undefined
  }
  return undefined
}

/** 从一次非流式响应体里取用量。 */
export function usageFromJson(body: unknown): ChatUsage {
  if (!isObject(body)) return {}
  const usage = body.usage
  if (!isObject(usage)) return {}
  const input = numberOrUndefined(usage.prompt_tokens ?? usage.input_tokens)
  const output = numberOrUndefined(usage.completion_tokens ?? usage.output_tokens)
  return {
    ...input === undefined ? {} : { inputTokens: input },
    ...output === undefined ? {} : { outputTokens: output },
  }
}

/**
 * 从一行 SSE `data:` 里取用量。
 *
 * 流式响应通常在最后一个块带 `usage`，也可能压根不带 —— 拿不到就不记，绝不猜。
 */
export function usageFromSseLine(line: string): ChatUsage | undefined {
  const trimmed = line.trim()
  if (!trimmed.startsWith('data:')) return undefined
  const payload = trimmed.slice(5).trim()
  if (payload === '' || payload === '[DONE]') return undefined
  if (!payload.includes('usage')) return undefined
  try {
    const parsed = JSON.parse(payload) as unknown
    const usage = usageFromJson(parsed)
    return usage.inputTokens === undefined && usage.outputTokens === undefined ? undefined : usage
  } catch {
    return undefined
  }
}

function numberOrUndefined(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.floor(value)
  return undefined
}

/**
 * 流式响应里第一帧的错误。
 *
 * 上游有时以 **200 + SSE** 的形式报错：第一帧是 `data: {"error":{...}}`。如果原样透传给
 * pi-ai，它会把这段当正文渲染出来，用户看到一堆 JSON 而不是错误提示。
 */
export function firstFrameError(text: string): string | undefined {
  return firstFrameErrorInfo(text)?.message
}

/** 同上，但同时带出 error.type 与 error.code（credit 与溢出错误的归类只认结构化字段）。 */
export function firstFrameErrorInfo(
  text: string,
): { message: string; type?: string; code?: string } | undefined {
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('data:')) continue
    const payload = trimmed.slice(5).trim()
    if (payload === '' || payload === '[DONE]') continue
    try {
      const parsed = JSON.parse(payload) as unknown
      if (!isObject(parsed)) continue
      const error = parsed.error
      const type = isObject(error) && typeof error.type === 'string' && error.type !== '' ? error.type : undefined
      const code = isObject(error) && typeof error.code === 'string' && error.code !== '' ? error.code : undefined
      const fields = {
        ...type === undefined ? {} : { type },
        ...code === undefined ? {} : { code },
      }
      if (isObject(error) && typeof error.message === 'string' && error.message !== '') {
        return { message: error.message, ...fields }
      }
      if (typeof error === 'string' && error !== '') return { message: error }
      // 只有 type 没有 message 时，用预置文案（credit 错误在网关侧允许只给 type）。
      if (type === 'OverLimitRequestBody') {
        return { message: 'Input exceeds the context window of this model.', ...fields }
      }
      const preset = creditErrorPreset(type)
      if (preset !== undefined) return { message: preset.message, ...fields }
    } catch {
      // 不是 JSON 的帧不是错误帧。
    }
  }
  return undefined
}
