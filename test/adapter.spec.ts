import { describe, expect, it } from 'vitest'
import { resolveImageRequestBudget } from '@deepseek-ai/dsh-llm-pi-ai/src/image-policy.ts'
import {
  addDefaultEffort,
  DEVECO_IMAGE_BUDGETS,
  piModelFor,
  stripDefaultEffort,
  thinkingFields,
} from '../src/adapter.ts'
import { DEVECO_OUTPUT_CEILING, modelOutputCap } from '../src/config.ts'
import type { DevecoModelInfo } from '../src/catalog.ts'

/**
 * 这里的重点是 `maxTokens` —— 它是**单次输出**上限，pi-ai 在请求没带 max_tokens 时直接
 * 拿它当天花板。以前兜底 8192，导致 1M 上下文的模型也在 8K 处被截断。
 */
function info(overrides: Partial<DevecoModelInfo> = {}): DevecoModelInfo {
  return {
    id: 'deepseek-v4.1-flash-1017',
    wireId: 'deepseek-v4.1-flash-1017',
    name: 'deepseek-v4.1-flash-1017',
    contextWindow: 1_048_576,
    contextWindowKnown: true,
    maxTokens: 0,
    supportsImages: true,
    ...overrides,
  }
}

describe('piModelFor', () => {
  it('advertises the channel output ceiling when upstream gives no output', () => {
    const model = piModelFor(info({ maxTokens: 0 }), 'http://127.0.0.1:1/v1')
    // 关键回归：不能退回到 8192。
    expect(model.maxTokens).toBe(DEVECO_OUTPUT_CEILING)
  })

  it('keeps a declared output cap that is within the ceiling', () => {
    const model = piModelFor(info({ maxTokens: 32_000 }), 'http://127.0.0.1:1/v1')
    expect(model.maxTokens).toBe(32_000)
  })

  it('keeps a declared output cap above the default ceiling (per-model cap)', () => {
    // DeepSeek 声明 131072：统一钳到 32K 会让长推理/长回答在半路被截断。
    const model = piModelFor(info({ maxTokens: 131_072 }), 'http://127.0.0.1:1/v1')
    expect(model.maxTokens).toBe(131_072)
  })

  it('lets an explicit env cap only lower the per-model cap, never raise it', () => {
    const previous = process.env.DEVECO_MAX_OUTPUT_TOKENS
    process.env.DEVECO_MAX_OUTPUT_TOKENS = '16000'
    try {
      expect(piModelFor(info({ maxTokens: 131_072 }), 'http://x/v1').maxTokens).toBe(16_000)
      expect(piModelFor(info({ maxTokens: 8_000 }), 'http://x/v1').maxTokens).toBe(8_000)
      expect(piModelFor(info({ maxTokens: 0 }), 'http://x/v1').maxTokens).toBe(16_000)
      expect(modelOutputCap(131_072)).toBe(16_000)
    } finally {
      if (previous === undefined) delete process.env.DEVECO_MAX_OUTPUT_TOKENS
      else process.env.DEVECO_MAX_OUTPUT_TOKENS = previous
    }
  })

  it('treats a zero or invalid env cap as unset', () => {
    const previous = process.env.DEVECO_MAX_OUTPUT_TOKENS
    try {
      process.env.DEVECO_MAX_OUTPUT_TOKENS = '0'
      expect(modelOutputCap(131_072)).toBe(131_072)
      expect(modelOutputCap(undefined)).toBe(DEVECO_OUTPUT_CEILING)
      process.env.DEVECO_MAX_OUTPUT_TOKENS = 'abc'
      expect(modelOutputCap(undefined)).toBe(DEVECO_OUTPUT_CEILING)
    } finally {
      if (previous === undefined) delete process.env.DEVECO_MAX_OUTPUT_TOKENS
      else process.env.DEVECO_MAX_OUTPUT_TOKENS = previous
    }
  })

  it('keeps the context window independent of the output cap', () => {
    const model = piModelFor(info(), 'http://127.0.0.1:1/v1')
    expect(model.contextWindow).toBe(1_048_576)
    expect(model.maxTokens).toBe(DEVECO_OUTPUT_CEILING)
    expect(model.maxTokens).toBeLessThan(model.contextWindow)
  })

  it('falls back to a sane context when upstream gives none', () => {
    const model = piModelFor(info({ contextWindow: 0, contextWindowKnown: false }), 'http://127.0.0.1:1/v1')
    expect(model.contextWindow).toBe(32_768)
  })

  it('declares image input only when the model supports it', () => {
    expect(piModelFor(info({ supportsImages: true }), 'http://x/v1').input).toEqual(['text', 'image'])
    expect(piModelFor(info({ supportsImages: false }), 'http://x/v1').input).toEqual(['text'])
  })

  it('marks reasoning models and maps undeclared levels to null', () => {
    const model = piModelFor(info({ reasoning: true, thinking: { levels: ['low', 'high', 'max'], default: 'high' } }), 'http://x/v1')
    expect(model.reasoning).toBe(true)
    expect(model.thinkingLevelMap).toMatchObject({ low: 'low', high: 'high', max: 'max', off: null, minimal: null })
  })

  it('offers every switchable tier for the configurable inner models, but never Off', () => {
    const model = piModelFor(info({
      reasoning: true,
      thinking: { levels: ['low', 'high', 'max'] },
    }), 'http://x/v1')
    expect(model.reasoning).toBe(true)
    expect(model.thinkingLevelMap).toMatchObject({
      off: null,
      minimal: null,
      low: 'low',
      medium: null,
      high: 'high',
      xhigh: null,
      max: 'max',
    })
  })

  it('exposes Off only when the model accepts a wire value that disables thinking', () => {
    const model = piModelFor(info({
      reasoning: true,
      thinking: { levels: ['low', 'high', 'max'], offLevel: 'none' },
    }), 'http://x/v1')
    expect(model.thinkingLevelMap?.off).toBe('none')
  })

  it('keeps every fixed tier selectable for a model on the fixed fallback (default preselected elsewhere)', () => {
    const model = piModelFor(info({
      reasoning: true,
      thinking: { levels: ['low', 'medium', 'high', 'max'], default: 'default', offLevel: 'none' },
    }), 'http://x/v1')
    expect(model.thinkingLevelMap).toMatchObject({
      off: 'none', low: 'low', medium: 'medium', high: 'high', max: 'max',
    })
  })

  it('offers no Off when the declared tiers carry no disabling value', () => {
    const model = piModelFor(info({
      reasoning: true,
      thinking: { levels: ['low', 'high', 'max'], default: 'high', declared: true },
    }), 'http://x/v1')
    expect(model.thinkingLevelMap?.off).toBeNull()
    expect(model.thinkingLevelMap?.medium).toBeNull()
    expect(model.thinkingLevelMap?.high).toBe('high')
  })

  it('does not invent a tier ladder for a thinking model that declares no tiers', () => {
    // 回归：`info.reasoning=true` 但没有任何档位（例如只声明 thinking_mode:on 的 GLM-5.1），
    // pi-ai 会把「未声明」当支持，界面于是显示它根本不能用的 Off/Minimal/Low/Medium/High。
    const model = piModelFor(info({ reasoning: true }), 'http://x/v1')
    expect(model.reasoning).toBe(false)
    expect(model.thinkingLevelMap).toBeUndefined()
  })
})

describe('thinkingFields', () => {
  it('offers no reasoning when no real level is declared', () => {
    expect(thinkingFields(undefined).reasoning).toBe(false)
    expect(thinkingFields([]).reasoning).toBe(false)
  })

  it('pins every undeclared level to null', () => {
    const fields = thinkingFields(['high'])
    expect(fields.reasoning).toBe(true)
    expect(fields.thinkingLevelMap?.off).toBeNull()
    expect(fields.thinkingLevelMap?.high).toBe('high')
  })

  it('maps off to the disabling wire value when the model supports it', () => {
    expect(thinkingFields(['high', 'max'], 'none').thinkingLevelMap?.off).toBe('none')
    expect(thinkingFields(['high', 'max']).thinkingLevelMap?.off).toBeNull()
  })
})

describe('addDefaultEffort', () => {
  it('prepends a Default effort and keeps the existing default', () => {
    const resolved = {
      provider: 'deveco',
      id: 'm',
      name: 'M',
      inputModalities: ['text'],
      reasoning: {
        efforts: [
          { id: 'off', name: 'Off' },
          { id: 'low', name: 'Low' },
        ],
        defaultEffort: 'low',
      },
    } as never
    const next = addDefaultEffort(resolved)
    expect(next.reasoning?.efforts.map(effort => String(effort.id))).toEqual(['default', 'off', 'low'])
    expect(next.reasoning?.efforts[0]?.name).toBe('Default')
    expect(next.reasoning?.defaultEffort).toBe('low')
  })

  it('leaves a non-reasoning model untouched', () => {
    const resolved = { provider: 'deveco', id: 'm', name: 'M', inputModalities: ['text'] } as never
    expect(addDefaultEffort(resolved)).toBe(resolved)
  })
})

describe('stripDefaultEffort', () => {
  it('drops the effort only for the Default tier', () => {
    const withDefault = { provider: 'deveco', model: 'm', messages: [], reasoningEffort: 'default' } as never
    const withHigh = { provider: 'deveco', model: 'm', messages: [], reasoningEffort: 'high' } as never
    expect(stripDefaultEffort(withDefault).reasoningEffort).toBeUndefined()
    expect(stripDefaultEffort(withHigh).reasoningEffort).toBe('high')
  })
})

/** 手工拼的 profile 走宿主真实公式：缺字段会得到 `NaN`，附件层直接拒绝。 */
describe('DEVECO_IMAGE_BUDGETS', () => {
  it('resolves a positive 1 MiB per-image cap with the real host formula', () => {
    const budget = resolveImageRequestBudget({ inputLimits: undefined }, DEVECO_IMAGE_BUDGETS)
    expect(Number.isSafeInteger(budget.maxImageBytes)).toBe(true)
    expect(budget.maxImageBytes).toBe(1_048_576)
  })

  it('declares the per-image cap under the resolved field name', () => {
    expect(DEVECO_IMAGE_BUDGETS.maxImageBytes).toBe(1_048_576)
  })

  it('keeps the equal share at or above the explicit cap', () => {
    // 除数取 20 时份额只有 768 KiB，低于显式上限。
    const allocated = Math.floor(
      DEVECO_IMAGE_BUDGETS.maxRequestImageBytes / DEVECO_IMAGE_BUDGETS.requestImageBudgetCount / 4,
    ) * 3
    expect(allocated).toBeGreaterThanOrEqual(DEVECO_IMAGE_BUDGETS.maxImageBytes)
  })

  it('keeps the image count bounds positive and ordered', () => {
    expect(DEVECO_IMAGE_BUDGETS.maxRequestImages).toBeGreaterThan(0)
    expect(DEVECO_IMAGE_BUDGETS.imageOffloadCountQuantum).toBeGreaterThan(0)
    expect(DEVECO_IMAGE_BUDGETS.imageOffloadCountQuantum).toBeLessThanOrEqual(DEVECO_IMAGE_BUDGETS.maxRequestImages)
  })
})
