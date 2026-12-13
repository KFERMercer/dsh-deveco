/**
 * 动态模型发现：`GET /codeGenie/modelConfig`。
 *
 * 上游按**账号**下发模型目录，所以多账号要逐号拉一次再取并集 —— 一个号失败不影响
 * 其它号；同一账号还要拉两路 `pluginVersion` 变体（见 `config.ts`）。
 * 结果是「真实可用模型」的唯一来源：目录空就是空，不拿静态名单糊上去。
 *
 * 响应结构（实测，见 `docs/PROTOCOL.md`）：
 *
 * ```jsonc
 * { "code": 200,
 *   "body": { "inner_models": [ { "group_name": "GLM",
 *     "task_default_model_map": { "small_model": "GLM-5.1", "blacklist": "Qwen3_5_..." },
 *     "model_configs": [ { "model_id": "GLM-5.3", "thinking_mode": "on",
 *       "input_modalities": ["text"], "context_window": 170000, "output": "32000",
 *       "tool_call_mode": "tool_calls",
 *       "reasoning_effort": "{\"level\":[\"low\",\"high\",\"max\"],\"default\":\"high\"}" } ] } ] } }
 * ```
 *
 * @module dsh-deveco/discovery
 */

import {
  CONTROL_TIMEOUT_MS,
  DEVECO_CATALOG_PLUGIN_VERSION,
  DEVECO_CATALOG_VARIANTS,
  DEVECO_MODEL_CONFIG_URL,
  exposedModelId,
  HIDDEN_MODEL_IDS,
} from './config.ts'
import {
  FIXED_THINKING,
  HIDDEN_MODELS,
  mergeModelLists,
  THINKING_OFF_LEVEL,
  type DevecoModelInfo,
  type DevecoCatalog,
  type DevecoModelThinking,
} from './catalog.ts'
import type { DevecoAccountStore } from './auth.ts'

/** 一个 `model_configs[]` 条目。 */
export interface ModelConfigEntry {
  model_id?: unknown
  input_modalities?: unknown
  context_window?: unknown
  output?: unknown
  tool_call_mode?: unknown
  reasoning_effort?: unknown
}

/** 一个 `inner_models[]` 分组。 */
export interface ModelConfigGroup {
  protocol?: unknown
  group_name?: unknown
  task_default_model_map?: unknown
  model_configs?: unknown
}

/** `modelConfig` 响应体。 */
export interface ModelConfigResponse {
  code?: unknown
  body?: { inner_models?: unknown }
}

/** 一次目录抓取的结果。 */
export interface ModelConfigFetch {
  models: readonly DevecoModelInfo[]
  /** 上游推荐的默认模型（`task_default_model_map.small_model`）。 */
  smallModel?: string
  /** 上游要求从目录里剔除的模型 id。 */
  blacklist: readonly string[]
}

const ALLOWED_MODALITIES = new Set(['text', 'audio', 'image', 'video', 'pdf'])

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.trim() !== '').map(item => item.trim())
}

/**
 * 解析上游的窗口 / 输出上限，**带 K/M 单位**。
 *
 * 实测上游两种写法都会出现：
 *  - 纯数字：`context_window: 170000`（就是 tokens）；
 *  - 带单位字符串：`context_window: "1024K"`、`output: "32K"`。
 *
 * 以前只用 `parseInt`，`"1024K"` 会被截成 **1024**、`"198K"` 截成 **198** —— 于是模型在
 * DSH 里成了「上下文 198 token」的废模型（选择器里基本不可用），而且从数据上完全看不出
 * 是解析错，只会以为上游给了个怪值。
 */
export function parseTokenCount(value: unknown): number | undefined {
  let amount: number | undefined
  let multiplier = 1
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    amount = value
  } else if (typeof value === 'string') {
    const match = /^\s*([\d][\d_,.]*)\s*([kKmM])?/.exec(value)
    if (match === null) return undefined
    const parsed = Number.parseFloat((match[1] ?? '').replace(/[_,]/g, ''))
    if (!Number.isFinite(parsed) || parsed <= 0) return undefined
    amount = parsed
    const suffix = (match[2] ?? '').toLowerCase()
    if (suffix === 'k') multiplier = 1024
    else if (suffix === 'm') multiplier = 1024 * 1024
  }
  if (amount === undefined) return undefined
  return Math.max(1, Math.floor(amount * multiplier))
}

function typedObject(value: unknown): object | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined
}

/**
 * 明显是「千 token 单位」的窗口值下限。
 *
 * 上游有两种写法（见 `parseTokenCount`）：带 `K` 后缀的会被换算，**但实测也遇到过不带后缀
 * 的小整数**（`context_window: 1024`、`198`），那显然不是 1024 个 token —— 真实值应是
 * 1024K / 198K。没有后缀就无法从字面区分，所以用「小于 4096」当判据：没有任何在用的对话
 * 模型会声明这么小的窗口，而换算后正好落在合理区间（1M / 198K）。
 */
const SUSPICIOUS_SMALL_WINDOW = 4_096
/** 输出上限的同类判据（`output: 32` 显然指 32K）。 */
const SUSPICIOUS_SMALL_OUTPUT = 512

/** 把「看起来是 K 单位」的值还原成 tokens。 */
export function expandSuspiciousCount(value: number | undefined, floor: number): number | undefined {
  if (value === undefined) return undefined
  return value < floor ? value * 1024 : value
}

/**
 * 解析上游声明的思考档位（`model_configs[].reasoning_effort`）。
 *
 * 两种形状都认：JSON 文本 `{"level":["low","high","max"],"default":"high"}` 与旧的纯数组。
 * 解析不出可用档位就返回 undefined，由调用方走本地固定档位（默认选 Default，其余档位不变）。声明带 `none` 时把它拆成
 * offLevel（可选档位不收录）；声明里没有 `none` 就不给 Off，避免发一个未声明的关闭值。
 * 声明里的 default 不在档位表中时丢弃，不猜。
 */
export function parseDeclaredThinking(value: unknown): DevecoModelThinking | undefined {
  let candidate: unknown = value
  if (typeof candidate === 'string') {
    const trimmed = candidate.trim()
    if (trimmed === '') return undefined
    try {
      candidate = JSON.parse(trimmed) as unknown
    } catch {
      return undefined
    }
  }
  let rawLevels: unknown
  let rawDefault: unknown
  if (Array.isArray(candidate)) {
    rawLevels = candidate
  } else if (typedObject(candidate) !== undefined) {
    const obj = candidate as { level?: unknown; levels?: unknown; default?: unknown }
    rawLevels = obj.level ?? obj.levels
    rawDefault = obj.default
  } else {
    return undefined
  }
  const declared = [...new Set(stringList(rawLevels).map(level => level.toLowerCase()))]
  const offLevel = declared.includes('none') ? THINKING_OFF_LEVEL : undefined
  const levels = declared.filter(level => level !== 'none' && level !== 'off')
  if (levels.length === 0) return undefined
  const defaultLevel = typeof rawDefault === 'string' ? rawDefault.trim().toLowerCase() : undefined
  return {
    levels,
    ...defaultLevel !== undefined && levels.includes(defaultLevel) ? { default: defaultLevel } : {},
    ...offLevel !== undefined ? { offLevel } : {},
    declared: true,
  }
}

/** 一条 `model_configs` 条目 → 目录项；无法识别时 undefined。 */
export function toModelInfo(entry: ModelConfigEntry): DevecoModelInfo | undefined {
  const wireId = typeof entry.model_id === 'string' ? entry.model_id.trim() : ''
  if (wireId === '') return undefined
  const windows = expandSuspiciousCount(parseTokenCount(entry.context_window), SUSPICIOUS_SMALL_WINDOW)
  const maxTokens = expandSuspiciousCount(parseTokenCount(entry.output), SUSPICIOUS_SMALL_OUTPUT)
  const modalities = stringList(entry.input_modalities).filter(item => ALLOWED_MODALITIES.has(item))
  const declaredThinking = parseDeclaredThinking(entry.reasoning_effort)
  const info: DevecoModelInfo = {
    id: exposedModelId(wireId),
    wireId,
    name: exposedModelId(wireId),
    contextWindow: windows ?? 0,
    maxTokens: maxTokens ?? 0,
    supportsImages: modalities.includes('image'),
    // 档位：有声明用声明；没声明用本地固定档位，默认选 Default（不发 reasoning_effort），
    // 其余固定档位不动、保留供用户切换测试。
    reasoning: true,
    thinking: declaredThinking ?? { ...FIXED_THINKING, levels: [...FIXED_THINKING.levels] },
  }
  if (windows !== undefined) info.contextWindowKnown = true
  if (entry.tool_call_mode === 'tool_calls') info.toolCall = true
  return info
}

/** 解析整个 `modelConfig` 响应。 */
export function parseModelConfig(raw: unknown): ModelConfigFetch {
  const response = typedObject(raw) as ModelConfigResponse | undefined
  const inner = (typedObject(response?.body) as { inner_models?: unknown } | undefined)?.inner_models
  const groups = Array.isArray(inner) ? inner : []
  const models: DevecoModelInfo[] = []
  const blacklist: string[] = []
  let smallModel: string | undefined
  for (const rawGroup of groups) {
    const group = typedObject(rawGroup) as ModelConfigGroup | undefined
    if (group === undefined) continue
    const taskMap = typedObject(group.task_default_model_map) as { small_model?: unknown; blacklist?: unknown } | undefined
    if (smallModel === undefined && typeof taskMap?.small_model === 'string' && taskMap.small_model !== '') {
      smallModel = taskMap.small_model
    }
    if (typeof taskMap?.blacklist === 'string') {
      for (const id of taskMap.blacklist.split(',').map(item => item.trim()).filter(item => item !== '')) {
        blacklist.push(id)
      }
    }
    const entries = group.model_configs
    if (!Array.isArray(entries)) continue
    for (const rawEntry of entries) {
      const entry = typedObject(rawEntry) as ModelConfigEntry | undefined
      if (entry === undefined) continue
      const info = toModelInfo(entry)
      if (info !== undefined) models.push(info)
    }
  }
  const blocked = new Set(blacklist.map(id => id.toLowerCase()))
  const allowed = models.filter(model => !blocked.has(model.wireId.toLowerCase()))
  return {
    models: allowed,
    ...smallModel === undefined ? {} : { smallModel },
    blacklist,
  }
}

/** 单次 modelConfig 的预算。实测上游偶尔要 10s 以上才回，8s 太紧（会误判成网络故障）。 */
export const MODEL_CONFIG_TIMEOUT_MS = 20_000

/** 失败重试次数（网络抖动/超时；鉴权失败不重试）。 */
const MODEL_CONFIG_RETRIES = 1

/**
 * 拉一个账号的模型目录。
 *
 * 上游这个接口很不稳定：同一时刻会回 200 空列表、`errorCode: 4016`、或者十几秒才响应。
 * 一旦失败，宿主的模型选择器就可能是空的 —— 所以这里带一次重试，并把超时放宽到 20s。
 */
export async function fetchModelConfig(
  accessToken: string,
  signal?: AbortSignal,
  pluginVersion: string = DEVECO_CATALOG_PLUGIN_VERSION,
): Promise<ModelConfigFetch> {
  let lastError: unknown
  for (let attempt = 0; attempt <= MODEL_CONFIG_RETRIES; attempt += 1) {
    try {
      return await fetchModelConfigOnce(accessToken, pluginVersion, signal)
    } catch (error: unknown) {
      lastError = error
      const message = error instanceof Error ? error.message : String(error)
      // 鉴权问题重试没有意义；网络/超时/空目录才值得再来一次。
      if (/401|403|4016|invalid accessToken/i.test(message)) break
      if (signal?.aborted === true) break
      if (attempt < MODEL_CONFIG_RETRIES) {
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 800)
          timer.unref?.()
        })
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

async function fetchModelConfigOnce(
  accessToken: string,
  pluginVersion: string,
  signal?: AbortSignal,
): Promise<ModelConfigFetch> {
  const url = `${DEVECO_MODEL_CONFIG_URL}?localVersion=0&pluginVersion=${encodeURIComponent(pluginVersion)}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), MODEL_CONFIG_TIMEOUT_MS)
  timer.unref?.()
  signal?.addEventListener('abort', () => controller.abort(), { once: true })
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      signal: controller.signal,
    })
    if (!response.ok) {
      throw new Error(`modelConfig returned HTTP ${response.status}`)
    }
    const body = await response.json() as unknown
    // 上游的失败体液里带 `errorCode`（例如 4016 invalid accessToken），HTTP 却是 200。
    const errorCode = (typedObject(body) as { errorCode?: unknown } | undefined)?.errorCode
    if (typeof errorCode === 'number' && errorCode !== 0) {
      const errorMsg = (typedObject(body) as { errorMsg?: unknown } | undefined)?.errorMsg
      throw new Error(`modelConfig returned errorCode ${errorCode}${typeof errorMsg === 'string' ? `: ${errorMsg}` : ''}`)
    }
    const code = (typedObject(body) as { code?: unknown } | undefined)?.code
    if (code !== undefined && code !== 200) {
      throw new Error(`modelConfig returned code ${String(code)}`)
    }
    const parsed = parseModelConfig(body)
    if (parsed.models.length === 0) throw new Error('modelConfig listed no usable model')
    return parsed
  } finally {
    clearTimeout(timer)
  }
}

/** 一次跨账号发现的完整结果。 */
export interface DiscoveryOutcome {
  models: readonly DevecoModelInfo[]
  /** 至少一个账号能给出目录。 */
  anySucceeded: boolean
  accounts: { id: string; models: number; errors: string[] }[]
}

/**
 * 逐号发现并合并。
 *
 * 上游按 `pluginVersion` 的格式下发两份不重合的目录（见 `config.ts` 的
 * `DEVECO_CATALOG_VARIANTS`），所以逐号要把两路都拉一次再取并集；其中一路失败
 * 只记进该账号的 `errors`，不影响另一路和其它账号。
 *
 * 隐藏模型（`deepseek-v4-flash`）不在上游目录里，单独补在最后 —— 它的窗口和普通模型
 * 完全不同（1M），也不该被合并规则跟别的模型混在一起。
 */
export async function discoverModels(
  store: DevecoAccountStore,
  signal?: AbortSignal,
): Promise<DiscoveryOutcome> {
  const ids = await store.dispatchIds()
  const perAccount: { id: string; models: number; errors: string[] }[] = []
  const sets: DevecoModelInfo[][] = []
  for (const id of ids) {
    try {
      const resolved = await store.resolve(id)
      if (resolved === undefined) {
        perAccount.push({ id, models: 0, errors: ['no usable credential'] })
        continue
      }
      const ownSets: DevecoModelInfo[][] = []
      const errors: string[] = []
      for (const pluginVersion of DEVECO_CATALOG_VARIANTS) {
        try {
          const fetched = await fetchModelConfig(resolved.accessToken, signal, pluginVersion)
          ownSets.push([...fetched.models])
        } catch (error: unknown) {
          errors.push(error instanceof Error ? error.message : String(error))
          if (signal?.aborted === true) break
        }
      }
      sets.push(...ownSets)
      perAccount.push({ id, models: mergeModelLists(ownSets).length, errors })
    } catch (error: unknown) {
      perAccount.push({ id, models: 0, errors: [error instanceof Error ? error.message : String(error)] })
    }
  }
  const merged = mergeModelLists(sets)
  const withHidden = [...merged, ...HIDDEN_MODELS.filter(model =>
    !merged.some(entry => entry.wireId.toLowerCase() === model.wireId.toLowerCase()))]
  return {
    models: withHidden,
    anySucceeded: sets.some(set => set.length > 0),
    accounts: perAccount,
  }
}

/** 拉一次目录并写进 `catalog`；失败时保留旧目录（上游抖动不该清空模型选择器）。 */
export async function refreshCatalog(
  store: DevecoAccountStore,
  catalog: DevecoCatalog,
  signal?: AbortSignal,
): Promise<DiscoveryOutcome> {
  const outcome = await discoverModels(store, signal)
  if (outcome.anySucceeded && outcome.models.length > 0) catalog.set(outcome.models)
  return outcome
}

/** 供诊断用：这次目录里哪些是隐藏模型。 */
export function hiddenModelIds(): readonly string[] {
  return HIDDEN_MODEL_IDS
}

/** 单号快速探活：能不能列出模型（签到用它证明「这个号今天真的能用」）。 */
export async function probeAccount(
  accessToken: string,
  signal?: AbortSignal,
): Promise<{ ok: boolean; models: number; message?: string }> {
  try {
    const fetched = await fetchModelConfig(accessToken, signal)
    return { ok: true, models: fetched.models.length }
  } catch (error: unknown) {
    return { ok: false, models: 0, message: error instanceof Error ? error.message : String(error) }
  }
}

/** 控制面超时（导出给签到用，避免每处各写一个数字）。 */
export const DISCOVERY_CONTROL_TIMEOUT_MS = CONTROL_TIMEOUT_MS
