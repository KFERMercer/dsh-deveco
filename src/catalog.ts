/**
 * DevEco 模型目录。
 *
 * **目录只放上游给的东西。** 唯一来源是动态发现（`discovery.ts` → `codeGenie/modelConfig`）：
 * 启动时、每小时、以及卡片上「刷新模型」各拉一次，取所有成功账号的并集。
 * 上游没返回的模型就是没有，未登录时目录为空 —— 不拿一份历史名单冒充「可用模型」。
 * 上下文窗口、输出上限与视觉能力取上游字段；思考档位有声明用声明，无声明用本地固定档位（默认选 Default）。
 *
 * @module dsh-deveco/catalog
 */

import { exposedModelId, HIDDEN_MODEL_IDS, upstreamModelId } from './config.ts'

/** 上游声明的思考强度。 */
export interface DevecoModelThinking {
  /** 可选档位（上游 `reasoning_effort` 的原值，如 `['low','high','max']`）。 */
  levels: readonly string[]
  /** 默认档位。DSH 会把它当作该模型的默认选择。 */
  default?: string
  /**
   * 「关闭思考」在线上对应的 `reasoning_effort` 值（实测为 `none`）。
   *
   * 只有上游确实接受这个值的模型才设置；设置后选择器里才会出现 Off。不设置时 Off
   * 不会出现（pi-ai 会把 `off` 钉成 `null`），避免给不支持关闭思考的模型发一个会 400 的值。
   */
  offLevel?: string
  /** true = levels/default 来自上游 `reasoning_effort` 声明；缺省 = 无声明，levels 为本地固定档位。 */
  declared?: boolean
}

/** 「关闭思考」在上游线上的取值。 */
export const THINKING_OFF_LEVEL = 'none'

/** 本地统一档位（无声明模型用）。 */
export const FIXED_THINKING_LEVELS = ['low', 'medium', 'high', 'max'] as const

/**
 * 无声明模型用的固定档位表。
 *
 * default 是 'default'（与 adapter 的 DEFAULT_REASONING_EFFORT 对齐）：默认不选任何
 * 线级档位、不发送 reasoning_effort，走服务器默认；low/medium/high/max + Off 全部保留
 * 在选择器里，不动这几个档位本身，供用户逐个切换测试上游的实际接受情况。
 */
export const FIXED_THINKING: DevecoModelThinking = {
  levels: [...FIXED_THINKING_LEVELS],
  default: 'default',
  offLevel: THINKING_OFF_LEVEL,
}

/** 一个暴露给 DSH 的模型。 */
export interface DevecoModelInfo {
  /** 对外 id（`GLM-5.1-DevEco`；没有改名的模型与 `wireId` 相同）。 */
  id: string
  /** 上游 wire id（`GLM-5.1`）—— 请求里必须发这个。 */
  wireId: string
  /** 展示名。 */
  name: string
  contextWindow: number
  /** `contextWindow` 是上游真的给的，还是兜底值。卡片只在真值时印规格。 */
  contextWindowKnown?: boolean
  maxTokens: number
  supportsImages: boolean
  /** 是不是思考模型（上游 `thinking_mode` 为 `on` 或 `configurable`）。 */
  reasoning?: boolean
  /** 支持工具调用（上游 `tool_call_mode === 'tool_calls'`）。 */
  toolCall?: boolean
  /** 上游声明的思考档位。空/缺省 = 不显示推理档位选择器。 */
  thinking?: DevecoModelThinking
  /** 不在上游目录里、但确实能调的隐藏模型。 */
  hidden?: boolean
}

/**
 * 隐藏模型：上游目录里没有，但确实能调。
 *
 * 目前为空：`deepseek-v4-flash` 曾经能用，但 2026-11-20 实测内层通道已经回
 * `403 Invalid model` —— 再摆进选择器只会让人选到一个必然失败的模型。
 */
export const HIDDEN_MODELS: readonly DevecoModelInfo[] = HIDDEN_MODEL_IDS.map(id => ({
  id,
  wireId: id,
  name: `${id}（隐藏）`,
  contextWindow: 1_044_480,
  contextWindowKnown: true,
  maxTokens: 32_000,
  supportsImages: false,
  hidden: true,
}))

/** 可变目录，由 shim 的 `/v1/models` 与适配器共享。 */
export class DevecoCatalog {
  /** 空目录起步：没发现过就是没有模型。 */
  private models: readonly DevecoModelInfo[] = []

  current(): readonly DevecoModelInfo[] {
    return this.models
  }

  set(models: readonly DevecoModelInfo[]): void {
    this.models = [...models]
  }

  /** 按对外 id 或上游 id 找一条（大小写不敏感）。 */
  find(id: string): DevecoModelInfo | undefined {
    const key = id.trim().toLowerCase()
    const wire = upstreamModelId(id).toLowerCase()
    return this.models.find(model => model.id.toLowerCase() === key || model.wireId.toLowerCase() === wire)
  }
}

/** 把目录收窄到用户勾选的子集（空/缺省 = 全给）。 */
export function filterEnabledModels(
  models: readonly DevecoModelInfo[],
  enabled: readonly string[] | undefined,
): readonly DevecoModelInfo[] {
  if (enabled === undefined || enabled.length === 0) return models
  const allow = new Set(enabled.map(id => id.trim().toLowerCase()))
  const kept = models.filter(model =>
    allow.has(model.id.toLowerCase()) || allow.has(model.wireId.toLowerCase()))
  // 勾选项全都对不上（比如目录刚刷新过）时不要变成空列表：那会让模型选择器直接消失。
  return kept.length === 0 ? models : kept
}

/**
 * 合并多路来源（多账号）的模型清单。
 *
 * 规则：
 *  - 按上游 id 去重（上游注册名大小写敏感，但同一模型书写可能不一致）；
 *  - 参数更全的一条优先（有真窗口 > 兜底窗口，支持图片 > 不支持）；
 *  - 输出按对外 id 排序，保证刷新前后顺序稳定。
 */
export function mergeModelLists(sets: readonly (readonly DevecoModelInfo[])[]): readonly DevecoModelInfo[] {
  const merged = new Map<string, DevecoModelInfo>()
  for (const set of sets) {
    for (const model of set) {
      const wireId = model.wireId.trim()
      if (wireId === '') continue
      const key = wireId.toLowerCase()
      const normalized: DevecoModelInfo = { ...model, wireId, id: model.id.trim() || exposedModelId(wireId) }
      const current = merged.get(key)
      merged.set(key, current === undefined ? normalized : richerModel(current, normalized))
    }
  }
  return [...merged.values()].sort((a, b) => (a.id.toLowerCase() < b.id.toLowerCase() ? -1 : 1))
}

function richerModel(current: DevecoModelInfo, next: DevecoModelInfo): DevecoModelInfo {
  const keep = richerThan(next, current) ? next : current
  const drop = keep === next ? current : next
  const thinking = pickThinking(keep.thinking, drop.thinking)
  const merged: DevecoModelInfo = {
    ...keep,
    contextWindow: keep.contextWindowKnown === true || drop.contextWindowKnown !== true
      ? keep.contextWindow
      : drop.contextWindow,
    maxTokens: keep.maxTokens > 0 ? keep.maxTokens : drop.maxTokens,
    supportsImages: keep.supportsImages || drop.supportsImages,
    ...drop.reasoning === true || keep.reasoning === true ? { reasoning: true } : {},
    ...drop.toolCall === true || keep.toolCall === true ? { toolCall: true } : {},
    ...thinking === undefined ? {} : { thinking },
  }
  if (keep.contextWindowKnown !== true) delete merged.contextWindowKnown
  return merged
}

/** 同一模型在两份目录里一份带声明、一份不带时，声明档位优先于无声明记录。 */
function pickThinking(
  a: DevecoModelThinking | undefined,
  b: DevecoModelThinking | undefined,
): DevecoModelThinking | undefined {
  if (a?.declared === true) return a
  if (b?.declared === true) return b
  return a ?? b
}

function richerThan(a: DevecoModelInfo, b: DevecoModelInfo): boolean {
  const aKnown = a.contextWindowKnown === true
  const bKnown = b.contextWindowKnown === true
  if (aKnown !== bKnown) return aKnown
  if ((a.contextWindow > 0) !== (b.contextWindow > 0)) return a.contextWindow > 0
  if ((a.maxTokens > 0) !== (b.maxTokens > 0)) return a.maxTokens > 0
  return a.supportsImages && !b.supportsImages
}
