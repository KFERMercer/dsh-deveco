/**
 * 额度：上游查询（credit 余额 / 用量窗口）+ 本地兜底记账。
 *
 * 上游有两个额度接口（deveco-code 2026-12 起，见 `docs/PROTOCOL.md` 第 6 节）：
 * `POST /codeGenie/credit/query` 返回 credit 余额；credit 未部署（404/501 或网关
 * 401+124002）或未启用（409 CreditDisabled）时，回退 `POST /sse/codeGenie/queryUsageQuota`
 * 的小时/周/月用量窗口。两边都拿不到时才用本地台账兜底：按重置整点（默认每日 08:00，
 * 实测）划分的本机用量窗口，以及聊天被拒时记下的「额度用尽」标记 —— 本地数字永远是
 * 本机口径，不得冒充上游余额。
 *
 * @module dsh-deveco/quota
 */

import { createHash, randomUUID } from 'node:crypto'
import {
  CONTROL_TIMEOUT_MS,
  DEVECO_CREDIT_QUERY_URL,
  DEVECO_QUERY_USAGE_QUOTA_URL,
  devecoLanguage,
  envNumber,
} from './config.ts'

/**
 * 额度每天在这个整点（本地时间）重置。
 *
 * 不是自然日零点：多个实测记录都指向 08:00。允许用 `DEVECO_QUOTA_RESET_HOUR` 覆盖，
 * 因为这是上游行为，随时可能调整。
 */
export const DEFAULT_QUOTA_RESET_HOUR = 8

/** 当前配置的重置整点（0–23）。 */
export function quotaResetHour(): number {
  const hour = envNumber('DEVECO_QUOTA_RESET_HOUR', DEFAULT_QUOTA_RESET_HOUR)
  return hour >= 0 && hour <= 23 ? Math.floor(hour) : DEFAULT_QUOTA_RESET_HOUR
}

/** 一个额度窗口。 */
export interface QuotaWindow {
  /** 窗口键（窗口开始那天，`YYYY-MM-DD`）。 */
  key: string
  /** 窗口开始时刻（epoch ms）。 */
  start: number
  /** 下一次重置时刻（epoch ms）。 */
  end: number
  /** 展示用：`11-15 08:00 → 11-16 08:00`。 */
  label: string
}

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

/**
 * 算出 `now` 落在哪个额度窗口里。
 *
 * 边界处理：今天还没到重置时刻（例如 07:59）时，当前窗口是「昨天 08:00 开始」的那个，
 * 而不是「今天 08:00」—— 否则每天开盘前都会把窗口算到未来去。
 */
export function quotaWindow(now: number = Date.now(), resetHour: number = quotaResetHour()): QuotaWindow {
  const date = new Date(now)
  const start = new Date(date.getFullYear(), date.getMonth(), date.getDate(), resetHour, 0, 0, 0)
  if (start.getTime() > now) start.setDate(start.getDate() - 1)
  const end = new Date(start.getTime())
  end.setDate(end.getDate() + 1)
  const key = `${start.getFullYear()}-${pad(start.getMonth() + 1)}-${pad(start.getDate())}`
  const label = `${pad(start.getMonth() + 1)}-${pad(start.getDate())} ${pad(resetHour)}:00 → `
    + `${pad(end.getMonth() + 1)}-${pad(end.getDate())} ${pad(resetHour)}:00`
  return { key, start: start.getTime(), end: end.getTime(), label }
}

/** 当前额度窗口的键（用量台账按它分桶）。 */
export function quotaWindowKey(now: number = Date.now()): string {
  return quotaWindow(now).key
}

/** 距离重置还剩多久，`13小时47分` 这种写法。 */
export function formatQuotaRemaining(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '即将重置'
  const totalMinutes = Math.floor(ms / 60_000)
  const days = Math.floor(totalMinutes / (60 * 24))
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60)
  const minutes = totalMinutes % 60
  if (days > 0) return hours > 0 ? `${days} 天 ${hours} 小时` : `${days} 天`
  if (hours > 0) return minutes > 0 ? `${hours} 小时 ${minutes} 分` : `${hours} 小时`
  if (minutes > 0) return `${minutes} 分`
  return '不到 1 分钟'
}

// ---- 上游额度查询 ----------------------------------------------------------

/** credit 查询的超时（上游官方客户端的取值）。 */
export const CREDIT_QUERY_TIMEOUT_MS = 8_000

/** credit 已结算结果的缓存时长；按 accessToken 隔离，并发同 token 单飞。 */
export const CREDITS_CACHE_TTL_MS = 30_000

/** credit 查询的结算状态，与上游 UI 契约一致。 */
export type CreditsStatus = 'ok' | 'disabled' | 'unauthenticated' | 'unavailable' | 'not_deployed'

/** credit 余额。金额原始为字符串数字，precision 为小数位数（契约固定 2）。 */
export interface Credits {
  status: CreditsStatus
  /** 云端给出的原因文案（非 ok 状态下原样保留）。 */
  message?: string
  balance?: number
  used?: number
  total?: number
  precision?: number
  updatedAt?: string
}

/** legacy 用量窗口（queryUsageQuota 的一行）。 */
export interface UpstreamQuotaWindow {
  enabled?: boolean
  periodHours?: number
  nextResetTime?: string
  total?: number
  used?: number
  remaining?: number
}

/** legacy 三窗。 */
export interface QuotaWindows {
  hourly?: UpstreamQuotaWindow
  weekly?: UpstreamQuotaWindow
  monthly?: UpstreamQuotaWindow
}

/** 一次按账号查询到的上游额度事实。`windows` 只在 credit 回退时存在。 */
export interface AccountQuota {
  credits: Credits
  windows?: QuotaWindows
  fetchedAt: number
}

/**
 * 聊天路径 credit 错误的预置语义：由 `error.type` 决定，文案仅有缺省值时使用。
 * `CreditServiceUnavailable` 是唯一可重试的；其余三种必须停号。
 */
export const CREDIT_ERROR_PRESETS: Record<string, { message: string; retryable: boolean }> = {
  CreditInsufficient: { message: 'Credits exhausted', retryable: false },
  CreditAccountNotFound: { message: 'AI credits are unavailable', retryable: false },
  CreditAccountUnavailable: { message: 'AI credits are unavailable', retryable: false },
  CreditServiceUnavailable: { message: 'AI credit service is unavailable', retryable: true },
}

/** 按 error.type 取预置；未知 type 为 undefined。 */
export function creditErrorPreset(type: string | undefined): { message: string; retryable: boolean } | undefined {
  return type === undefined ? undefined : CREDIT_ERROR_PRESETS[type]
}

/**
 * 这条失败是不是 credit 用尽（type 或上游契约标记）。
 * 注意：纯中文「积分已耗尽」而无标记时上游契约判定为不匹配，这里保持一致 ——
 * 无标记的中文文案可能是别的系统的错误回显。
 */
export function isCreditExhaustedSignal(message: string, errorType?: string): boolean {
  if (errorType === 'CreditInsufficient') return true
  return /insufficient[_ ]?credit|credits?[_ ]?exhausted|creditinsufficient/i.test(message)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function creditAmount(value: unknown, allowNegative = false): number | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined
  if (typeof value === 'string' && value.trim() === '') return undefined
  const amount = Number(value)
  return Number.isFinite(amount) && (allowNegative || amount >= 0) ? amount : undefined
}

interface CreditBody {
  code?: unknown
  message?: unknown
  errorCode?: unknown
  data?: {
    availableCredit?: unknown
    totalUsedCredit?: unknown
    totalGrantedCredit?: unknown
    asOf?: unknown
    asof?: unknown
  } | null
}

function creditBody(body: unknown): CreditBody | undefined {
  return isRecord(body) ? body : undefined
}

function unavailableWith(message: unknown): Credits {
  return typeof message === 'string' && message.trim() !== ''
    ? { status: 'unavailable', message }
    : { status: 'unavailable' }
}

/** 非正常结算：网关鉴权失败、准入失败与业务状态。顺序与上游契约一致。 */
function settleCredits(statusCode: number, parsed: CreditBody | undefined): Credits | undefined {
  const errorCode = parsed?.errorCode
  if (parsed?.code === 401 || errorCode === 4016 || errorCode === 5002) return { status: 'unauthenticated' }
  // 准入失败（余额不足/未开通/黑名单）结算为 0 余额，而不是错误行。
  if (statusCode === 403 || parsed?.code === 403) return { status: 'ok', balance: 0, precision: 2 }
  if (statusCode !== 200) return unavailableWith(parsed?.message)
  // CreditDisabled：权益开关关闭，HTTP 仍是 200；不是错误，调用方回退用量窗口。
  if (parsed?.code === 409) return { status: 'disabled' }
  if (parsed?.code !== 200 || parsed?.message !== 'success') return unavailableWith(parsed?.message)
  return undefined
}

/** 把 credit/query 的响应结算成 Credits。纯函数。 */
export function parseCredits(statusCode: number, body: unknown): Credits {
  if (statusCode === 404 || statusCode === 501) return { status: 'not_deployed' }
  const parsed = creditBody(body)
  // 路由未部署形态之一：网关边缘以 401 + code 124002 拒绝，而不是路由到服务。
  if (statusCode === 401 && parsed?.code === 124002) return { status: 'not_deployed' }
  const settled = settleCredits(statusCode, parsed)
  if (settled !== undefined) return settled
  const balance = creditAmount(parsed?.data?.availableCredit, true)
  if (balance === undefined) return { status: 'unavailable' }
  const used = creditAmount(parsed?.data?.totalUsedCredit)
  const total = creditAmount(parsed?.data?.totalGrantedCredit)
  const asOf = typeof parsed?.data?.asOf === 'string' ? parsed.data.asOf : parsed?.data?.asof
  return {
    status: 'ok',
    balance,
    ...used === undefined ? {} : { used },
    ...total === undefined ? {} : { total },
    precision: 2,
    ...typeof asOf === 'string' ? { updatedAt: asOf } : {},
  }
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function simplifyWindow(raw: unknown): UpstreamQuotaWindow | undefined {
  if (!isRecord(raw)) return undefined
  const usage = isRecord(raw.usage) ? Object.values(raw.usage)[0] : undefined
  const first = isRecord(usage) ? usage : undefined
  const periodHours = finiteNumber(raw.periodHours)
  const total = finiteNumber(first?.total)
  const used = finiteNumber(first?.used)
  const remaining = finiteNumber(first?.remaining)
  return {
    ...typeof raw.enabled === 'boolean' ? { enabled: raw.enabled } : {},
    ...periodHours === undefined ? {} : { periodHours },
    ...typeof raw.nextResetTime === 'string' ? { nextResetTime: raw.nextResetTime } : {},
    ...total === undefined ? {} : { total },
    ...used === undefined ? {} : { used },
    ...remaining === undefined ? {} : { remaining },
  }
}

/** 解析 queryUsageQuota 响应体。纯函数；拿不到窗口时为空对象。 */
export function parseQuotaWindows(body: unknown): QuotaWindows {
  if (!isRecord(body) || !isRecord(body.data)) return {}
  const hourly = simplifyWindow(body.data.userHourly)
  const weekly = simplifyWindow(body.data.userWeekly)
  const monthly = simplifyWindow(body.data.userMonthly)
  return {
    ...hourly === undefined ? {} : { hourly },
    ...weekly === undefined ? {} : { weekly },
    ...monthly === undefined ? {} : { monthly },
  }
}

async function readJsonOrUndefined(response: Response): Promise<unknown> {
  try {
    return JSON.parse(await response.text()) as unknown
  } catch {
    return undefined
  }
}

const creditsCache = new Map<string, { value: Credits; at: number }>()
const creditsInFlight = new Map<string, Promise<Credits>>()

/** 清空 credit 缓存（测试用）。 */
export function resetCreditsCache(): void {
  creditsCache.clear()
  creditsInFlight.clear()
}

function tokenCacheKey(accessToken: string): string {
  return createHash('sha256').update(accessToken).digest('hex')
}

async function requestCredits(accessToken: string, signal?: AbortSignal): Promise<Credits> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), CREDIT_QUERY_TIMEOUT_MS)
  timer.unref?.()
  const onAbort = (): void => controller.abort()
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const response = await fetch(DEVECO_CREDIT_QUERY_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json;charset=UTF-8',
        lang: devecoLanguage(),
      },
      signal: controller.signal,
    })
    // 未部署路由通常回非 JSON 错误页：先按状态分类，不要让解析失败冒充 unavailable 的成因。
    if (response.status === 404 || response.status === 501) return { status: 'not_deployed' }
    return parseCredits(response.status, await readJsonOrUndefined(response))
  } catch {
    return { status: 'unavailable' }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

/**
 * 查单个账号的 credit 余额。已结算结果（ok/not_deployed/disabled）缓存 30s 并按
 * token 单飞；unauthenticated/unavailable 不缓存，下一次查询必须重试。
 */
export async function fetchCredits(
  accessToken: string,
  options: { signal?: AbortSignal; now?: () => number } = {},
): Promise<Credits> {
  const now = options.now ?? Date.now
  const key = tokenCacheKey(accessToken)
  const cached = creditsCache.get(key)
  if (cached !== undefined && now() - cached.at < CREDITS_CACHE_TTL_MS) return cached.value
  const pending = creditsInFlight.get(key)
  if (pending !== undefined) return pending
  let promise: Promise<Credits>
  promise = requestCredits(accessToken, options.signal)
    .then(value => {
      if (value.status === 'ok' || value.status === 'not_deployed' || value.status === 'disabled') {
        creditsCache.set(key, { value, at: now() })
      }
      return value
    })
    .finally(() => {
      if (creditsInFlight.get(key) === promise) creditsInFlight.delete(key)
    })
  creditsInFlight.set(key, promise)
  return promise
}

/** 查 legacy 用量窗口。任何失败都收敛为空窗口（调用方还有 credits 状态可看）。 */
export async function fetchQuotaWindows(
  accessToken: string,
  options: { signal?: AbortSignal } = {},
): Promise<QuotaWindows> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), CONTROL_TIMEOUT_MS)
  timer.unref?.()
  const onAbort = (): void => controller.abort()
  options.signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const response = await fetch(DEVECO_QUERY_USAGE_QUOTA_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        'Chat-Id': randomUUID().replace(/-/g, ''),
        lang: devecoLanguage(),
      },
      body: '{}',
      signal: controller.signal,
    })
    return parseQuotaWindows(await readJsonOrUndefined(response))
  } catch {
    return {}
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
  }
}

/**
 * 按账号查上游额度，走官方回退链：credit 活着（ok/不可用/未登录）时只返回 credit；
 * 只有 disabled/not_deployed 才发 legacy 窗口请求 —— 窗口是兜底，不是第二数据源。
 */
export async function fetchAccountQuota(
  accessToken: string,
  options: { signal?: AbortSignal } = {},
): Promise<AccountQuota> {
  const credits = await fetchCredits(accessToken, options).catch((): Credits => ({ status: 'unavailable' }))
  if (credits.status !== 'disabled' && credits.status !== 'not_deployed') {
    return { credits, fetchedAt: Date.now() }
  }
  const windows = await fetchQuotaWindows(accessToken, options).catch((): QuotaWindows => ({}))
  return { credits, windows, fetchedAt: Date.now() }
}

/** 单个账号在本窗口内的额度状态。 */
export interface QuotaAccountState {
  id: string
  /** 属于哪个窗口；窗口一换旧状态作废。 */
  window: string
  /** 上游在本窗口内明确说过「额度用尽」。 */
  exhausted: boolean
  /** 最近一次判定的时刻。 */
  at: number
  /** 上游给的原文（诊断用，可能为空）。 */
  message?: string
  /** 上游承诺的重置时刻（epoch ms），从原文解析；解析不到就是 undefined。 */
  resetAt?: number
}

/** 给卡片用的额度快照。 */
export interface QuotaSnapshot {
  window: QuotaWindow
  /** 距离重置还剩多少毫秒。 */
  resetInMs: number
  /** 距离重置还剩多久（已格式化）。 */
  resetIn: string
  /** 本窗口内被上游挡过的账号 id。 */
  exhausted: string[]
  /**
   * 上游承诺的**最早**恢复时刻（epoch ms）。
   *
   * 拿得到时界面就说「额度已用尽，XX 重置」，而不是让用户盯着 08:00 的窗口去猜。
   */
  exhaustedUntil?: number
  /** 各账号的状态（只包含被记录过的）。 */
  accounts: Record<string, QuotaAccountState>
  /**
   * 是否已有账号拿到上游额度事实（credit/windows 已查询并结算）。
   * 写进数据里是为了让界面不必猜，也不必硬编码一句会被改掉的文案。
   */
  hasUpstreamEndpoint: boolean
  /** 逐账号的上游查询结果；只有实际查询过的账号才有条目。 */
  upstream: Record<string, AccountQuota>
}

/**
 * 判断一次上游失败是不是「本周期免费额度用尽」。
 *
 * 实测原文（2026-11-15，403）：
 * `You have used up your free quota for the current cycle (used 100027684 tokens).
 *  Your quota will automatically reset at 2026-11-16 00:00:00.`
 *
 * 与「过载」区分：上游服务过载会回 `ModelServiceError` / `Built-in model service is
 * currently overloaded` / `Full inference timed out` —— 那是**别人**把机器占满了，
 * 不是你的额度没了，不该记成额度用尽，也不该就此停下。
 *
 * credit 错误由 `error.type` 决定：`CreditServiceUnavailable` 永远不算用尽；
 * 其余三种 preset 类型都算。文案侧认上游契约标记（`insufficient_credit` /
 * `credits exhausted` 等），无标记的纯中文文案不认。
 */
export function looksLikeQuotaExhausted(status: number, message: string, errorType?: string): boolean {
  if (errorType === 'CreditServiceUnavailable') return false
  if (errorType !== undefined && CREDIT_ERROR_PRESETS[errorType] !== undefined) return true
  const text = message.toLowerCase()
  if (/overloaded|full inference timed out|service is currently overloaded/.test(text)) return false
  if (isCreditExhaustedSignal(message, errorType)) return true
  if (/creditinsufficient|creditaccountnotfound|creditaccountunavailable/.test(text)) return true
  // 「used up your free quota」「quota will automatically reset」是实测的额度用尽措辞。
  if (/used up\b.*\bquota/.test(text)) return true
  if (/\bquota\b.*\breset/.test(text)) return true
  if (/freeusagelimiterror|free usage|insufficient_quota|usage_not_included|quota exceeded/.test(text)) return true
  if (/额度|配额/.test(message)) return true
  if (status === 403 && /userratelimit|rate limit|too many requests|rate increased too quickly/.test(text)) return true
  if (status === 429) return true
  return false
}

/**
 * 从「额度用尽」的原文里取出**重置时间**（epoch ms）。拿不到就返回 undefined。
 *
 * 实测格式：`Your quota will automatically reset at 2026-11-16 00:00:00.`
 * 时区按本地时间理解（上游用的是北京时间）。
 */
export function parseQuotaResetAt(message: string, now = Date.now()): number | undefined {
  const match = /reset\s+at\s+(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/i.exec(message)
  if (match === null) return undefined
  const [, year, month, day, hour, minute, second] = match
  const at = new Date(
    Number(year), Number(month) - 1, Number(day),
    Number(hour), Number(minute), Number(second),
  ).getTime()
  if (!Number.isFinite(at)) return undefined
  // 明显离谱的值（解析错年）就当没有。
  if (at < now - 30 * 24 * 60 * 60 * 1000 || at > now + 400 * 24 * 60 * 60 * 1000) return undefined
  return at
}

/**
 * 记录「谁的额度用尽了」。
 *
 * 只活在内存里：窗口一换所有状态作废，重启后重新学习。刻意不落盘 —— 一个过期状态被
 * 当成事实显示在卡片上，比「暂时不知道」更糟。
 */
export class DevecoQuotaTracker {
  private readonly states = new Map<string, QuotaAccountState>()
  private readonly upstream = new Map<string, AccountQuota>()
  private readonly now: () => number

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? (() => Date.now())
  }

  /**
   * 上游判了这个账号本窗口的额度用尽。
   * `resetAt` 缺省时从文案里解析（legacy 免费额度文案带重置时刻）。
   */
  noteExhausted(id: string, message: string, resetAt?: number): void {
    const window = quotaWindowKey(this.now())
    const resolved = resetAt ?? parseQuotaResetAt(message, this.now())
    this.states.set(id, {
      id,
      window,
      exhausted: true,
      at: this.now(),
      ...message === '' ? {} : { message: message.length > 300 ? `${message.slice(0, 300)}…` : message },
      ...resolved === undefined ? {} : { resetAt: resolved },
    })
  }

  /** 记下一次上游额度查询结果，供快照展示真实余额/窗口。 */
  noteUpstreamQuota(id: string, quota: AccountQuota): void {
    this.upstream.set(id, quota)
  }

  /** 一次成功 = 这个号本窗口没被卡住（同时把过期的「用尽」清掉）。 */
  noteOk(id: string): void {
    const window = quotaWindowKey(this.now())
    const current = this.states.get(id)
    if (current === undefined) return
    if (current.window !== window || current.exhausted) this.states.delete(id)
  }

  /** 某账号本窗口的状态（跨窗口的旧记录视为没有）。 */
  state(id: string): QuotaAccountState | undefined {
    const window = quotaWindowKey(this.now())
    const current = this.states.get(id)
    if (current === undefined) return undefined
    if (current.window !== window) {
      this.states.delete(id)
      return undefined
    }
    return current
  }

  /** 快照（`ids` 用于计算「有哪些号被挡过」，顺序稳定）。 */
  snapshot(ids: readonly string[], now: number = this.now()): QuotaSnapshot {
    const window = quotaWindow(now)
    const accounts: Record<string, QuotaAccountState> = {}
    const exhausted: string[] = []
    for (const id of ids) {
      const state = this.state(id)
      if (state === undefined) continue
      accounts[id] = state
      if (state.exhausted) exhausted.push(id)
    }
    // 上游承诺的恢复时刻：取被挡账号里最早的那个，界面直接告诉用户何时再试。
    const untils = exhausted
      .map(id => accounts[id]?.resetAt)
      .filter((value): value is number => typeof value === 'number' && value > now)
    const upstream: Record<string, AccountQuota> = {}
    for (const id of ids) {
      const quota = this.upstream.get(id)
      if (quota !== undefined) upstream[id] = quota
    }
    return {
      window,
      resetInMs: Math.max(0, window.end - now),
      resetIn: formatQuotaRemaining(window.end - now),
      exhausted,
      ...untils.length === 0 ? {} : { exhaustedUntil: Math.min(...untils) },
      accounts,
      hasUpstreamEndpoint: Object.keys(upstream).length > 0,
      upstream,
    }
  }
}

/** 一次手动「刷新额度」的结果（查询上游额度接口）。 */
export interface QuotaRefreshResult {
  /** 至少一个账号探测通过。 */
  ok: boolean
  /** 探测了几个账号。 */
  probed: number
  /** `models` 为兼容旧响应形状保留；新刷新流程不再拉模型目录，恒为 0。 */
  accounts: { id: string; ok: boolean; models: number; message?: string; exhausted: boolean }[]
  snapshot: QuotaSnapshot
  /** 一句话结论，卡片直接显示。 */
  message: string
}
