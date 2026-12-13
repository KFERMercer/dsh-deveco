import { describe, expect, it } from 'vitest'
import {
  discoverModels,
  fetchModelConfig,
  parseDeclaredThinking,
  parseModelConfig,
  parseTokenCount,
  toModelInfo,
} from '../src/discovery.ts'
import { filterEnabledModels, HIDDEN_MODELS, mergeModelLists } from '../src/catalog.ts'
import type { DevecoAccountStore } from '../src/auth.ts'

describe('parseTokenCount', () => {
  it('keeps plain numbers as tokens', () => {
    expect(parseTokenCount(170_000)).toBe(170_000)
    expect(parseTokenCount('170000')).toBe(170_000)
    expect(parseTokenCount('32768')).toBe(32_768)
  })

  it('expands K and M suffixes instead of truncating them', () => {
    // 回归：以前 parseInt('1024K') 会得到 1024，模型于是成了「上下文 1024 token」。
    expect(parseTokenCount('1024K')).toBe(1_048_576)
    expect(parseTokenCount('198k')).toBe(202_752)
    expect(parseTokenCount('32K')).toBe(32_768)
    expect(parseTokenCount('1M')).toBe(1_048_576)
    expect(parseTokenCount('1.5M')).toBe(1_572_864)
  })

  it('tolerates separators and surrounding spaces', () => {
    expect(parseTokenCount(' 1_048_576 ')).toBe(1_048_576)
    expect(parseTokenCount('170,000')).toBe(170_000)
  })

  it('rejects junk', () => {
    expect(parseTokenCount(0)).toBeUndefined()
    expect(parseTokenCount(-5)).toBeUndefined()
    expect(parseTokenCount('')).toBeUndefined()
    expect(parseTokenCount('abc')).toBeUndefined()
    expect(parseTokenCount(undefined)).toBeUndefined()
  })
})

describe('parseDeclaredThinking', () => {
  it('parses the JSON-text declaration', () => {
    expect(parseDeclaredThinking('{"level":["low","high","max"],"default":"high"}'))
      .toEqual({ levels: ['low', 'high', 'max'], default: 'high', declared: true })
  })

  it('accepts the legacy plain-array form, deduped and lowercased', () => {
    expect(parseDeclaredThinking(['Low', 'low', ' Max ']))
      .toEqual({ levels: ['low', 'max'], declared: true })
  })

  it('splits a declared none into offLevel instead of a selectable level', () => {
    expect(parseDeclaredThinking({ level: ['none', 'low'], default: 'none' }))
      .toEqual({ levels: ['low'], offLevel: 'none', declared: true })
  })

  it('drops a default that is not among the declared levels', () => {
    expect(parseDeclaredThinking({ level: ['low', 'high'], default: 'max' }))
      .toEqual({ levels: ['low', 'high'], declared: true })
  })

  it('returns undefined for missing or unusable declarations', () => {
    expect(parseDeclaredThinking(undefined)).toBeUndefined()
    expect(parseDeclaredThinking('')).toBeUndefined()
    expect(parseDeclaredThinking('not json')).toBeUndefined()
    expect(parseDeclaredThinking([])).toBeUndefined()
    expect(parseDeclaredThinking({ level: ['none'] })).toBeUndefined()
    expect(parseDeclaredThinking(42)).toBeUndefined()
  })
})

const GROUP = {
  protocol: 'openai',
  group_name: 'GLM',
  task_default_model_map: {
    small_model: 'GLM-5.1',
    ui_verification: 'Qwen3_5_397B_A17B_w8a8_single',
    blacklist: 'Qwen3_5_397B_A17B_w8a8_single',
  },
  model_configs: [
    {
      model_id: 'GLM-5.3',
      thinking_mode: 'on',
      input_modalities: ['text'],
      context_window: 170000,
      output: '32000',
      tool_call_mode: 'tool_calls',
      reasoning_effort: '{"level":["low","high","max"],"default":"high"}',
    },
    {
      model_id: 'GLM-5.1',
      thinking_mode: 'on',
      input_modalities: ['text'],
      context_window: 170000,
      output: 32000,
      tool_call_mode: 'tool_calls',
    },
    { model_id: 'Qwen3_5_397B_A17B_w8a8_single', input_modalities: ['text', 'image'] },
  ],
}

describe('toModelInfo', () => {
  it('maps a full entry', () => {
    expect(toModelInfo(GROUP.model_configs[0])).toEqual({
      id: 'GLM-5.3-DevEco',
      wireId: 'GLM-5.3',
      name: 'GLM-5.3-DevEco',
      contextWindow: 170_000,
      contextWindowKnown: true,
      maxTokens: 32_000,
      supportsImages: false,
      reasoning: true,
      toolCall: true,
      thinking: { levels: ['low', 'high', 'max'], default: 'high', declared: true },
    })
  })

  it('accepts a numeric output field', () => {
    expect(toModelInfo(GROUP.model_configs[1])?.maxTokens).toBe(32_000)
  })

  it('expands a K-suffixed window (upstream sends both forms)', () => {
    const info = toModelInfo({ model_id: 'glm-5.2', context_window: '198K', output: '32K' })
    expect(info?.contextWindow).toBe(202_752)
    expect(info?.maxTokens).toBe(32_768)
    expect(info?.contextWindowKnown).toBe(true)
  })

  it('expands a bare small integer that can only mean K units', () => {
    // 实测上游有 `context_window: 1024` / `198` 这种不带后缀的写法：
    // 1024 token 的对话模型不存在，真实值是 1024K / 198K。
    const info = toModelInfo({ model_id: 'deepseek-v4.1-flash-1017', context_window: 1024, output: 32 })
    expect(info?.contextWindow).toBe(1_048_576)
    expect(info?.maxTokens).toBe(32_768)
  })

  it('leaves a plausible token count untouched', () => {
    const info = toModelInfo({ model_id: 'GLM-5.1', context_window: 170_000, output: 32_000 })
    expect(info?.contextWindow).toBe(170_000)
    expect(info?.maxTokens).toBe(32_000)
  })

  it('detects image input', () => {
    expect(toModelInfo(GROUP.model_configs[2])?.supportsImages).toBe(true)
  })

  it('falls back to the fixed tiers with Default preselected when the model declares none', () => {
    const expected = { levels: ['low', 'medium', 'high', 'max'], default: 'default', offLevel: 'none' }
    expect(toModelInfo({ model_id: 'glm-5.2' })?.thinking).toEqual(expected)
    expect(toModelInfo({ model_id: 'glm-5.2', input_modalities: [] })?.thinking).toEqual(expected)
    expect(toModelInfo({ model_id: 'some-new-model' })?.reasoning).toBe(true)
    // 有声明（含纯数组旧形状）时用声明。
    expect(toModelInfo({ model_id: 'x', reasoning_effort: ['low', 'max'] })?.thinking)
      .toEqual({ levels: ['low', 'max'], declared: true })
    // 解析不出的声明按无声明处理（同样回退固定档位、默认选 Default）。
    expect(toModelInfo({ model_id: 'x', reasoning_effort: 'not json' })?.thinking).toEqual(expected)
  })

  it('rejects an entry without a model id', () => {
    expect(toModelInfo({})).toBeUndefined()
  })
})

describe('parseModelConfig', () => {
  it('parses the upstream body and applies the blacklist', () => {
    const parsed = parseModelConfig({ code: 200, body: { inner_models: [GROUP] } })
    expect(parsed.models.map(model => model.wireId)).toEqual(['GLM-5.3', 'GLM-5.1'])
    expect(parsed.smallModel).toBe('GLM-5.1')
    expect(parsed.blacklist).toContain('Qwen3_5_397B_A17B_w8a8_single')
  })

  it('survives a malformed body', () => {
    expect(parseModelConfig({}).models).toEqual([])
    expect(parseModelConfig(null).models).toEqual([])
  })
})

describe('fetchModelConfig', () => {
  it('rejects an empty catalog so callers can keep the previous one', async () => {
    const original = globalThis.fetch
    globalThis.fetch = (async () => new Response(JSON.stringify({ code: 200, body: { inner_models: [] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch
    try {
      await expect(fetchModelConfig('token')).rejects.toThrow('no usable model')
    } finally {
      globalThis.fetch = original
    }
  })

  it('surfaces a non-200 code', async () => {
    const original = globalThis.fetch
    globalThis.fetch = (async () => new Response(JSON.stringify({ code: 401 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch
    try {
      await expect(fetchModelConfig('token')).rejects.toThrow('code 401')
    } finally {
      globalThis.fetch = original
    }
  })

  it('requests the CLI catalog variant by default', async () => {
    const original = globalThis.fetch
    const urls: string[] = []
    globalThis.fetch = (async (input: unknown) => {
      urls.push(String(input))
      return new Response(JSON.stringify({
        code: 200,
        body: { inner_models: [{ model_configs: [{ model_id: 'GLM-5.3' }] }] },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch
    try {
      await fetchModelConfig('token')
      expect(new URL(urls[0] ?? '').searchParams.get('pluginVersion')).toMatch(/^CLI\./)
    } finally {
      globalThis.fetch = original
    }
  })
})

describe('discoverModels', () => {
  const original = globalThis.fetch

  function fakeStore(): DevecoAccountStore {
    return {
      dispatchIds: async () => ['u-1'],
      resolve: async () => ({ accessToken: 'access' }),
    } as unknown as DevecoAccountStore
  }

  function jsonResponse(body: unknown): Response {
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }

  const cliBody = {
    code: 200,
    body: {
      inner_models: [{
        group_name: 'mep',
        model_configs: [
          { model_id: 'DeepSeek-V4.1-Flash-1017', context_window: 1048576, output: 131072 },
          { model_id: 'GLM-5.3', context_window: 170000, output: 32000 },
        ],
      }],
    },
  }
  const massBody = {
    code: 200,
    body: {
      inner_models: [{
        group_name: 'mass',
        model_configs: [
          { model_id: 'deepseek-v4.1-flash-1017', context_window: 1024 },
          { model_id: 'glm-5.2', context_window: 198 },
        ],
      }],
    },
  }

  function stubByVariant(cli: () => Response): void {
    globalThis.fetch = (async (input: unknown) => {
      const pluginVersion = new URL(String(input)).searchParams.get('pluginVersion') ?? ''
      return pluginVersion.startsWith('CLI.') ? cli() : jsonResponse(massBody)
    }) as typeof fetch
  }

  it('unions the CLI and mass catalogs, deduping the shared DeepSeek model', async () => {
    stubByVariant(() => jsonResponse(cliBody))
    try {
      const outcome = await discoverModels(fakeStore())
      expect(outcome.anySucceeded).toBe(true)
      expect(outcome.models.map(model => model.wireId)).toEqual([
        'DeepSeek-V4.1-Flash-1017',
        'glm-5.2',
        'GLM-5.3',
      ])
      expect(outcome.models.find(model => model.wireId === 'GLM-5.3')?.id).toBe('GLM-5.3-DevEco')
      expect(outcome.accounts[0]).toMatchObject({ id: 'u-1', models: 3, errors: [] })
    } finally {
      globalThis.fetch = original
    }
  })

  it('keeps the surviving catalog when one variant fails', async () => {
    stubByVariant(() => jsonResponse({ code: 500, body: {} }))
    try {
      const outcome = await discoverModels(fakeStore())
      expect(outcome.anySucceeded).toBe(true)
      expect(outcome.models.map(model => model.wireId)).toEqual([
        'deepseek-v4.1-flash-1017',
        'glm-5.2',
      ])
      expect(outcome.accounts[0]?.models).toBe(2)
      expect(outcome.accounts[0]?.errors).toHaveLength(1)
      expect(outcome.accounts[0]?.errors[0]).toContain('code 500')
    } finally {
      globalThis.fetch = original
    }
  })
})

describe('catalog helpers', () => {
  const glm51 = {
    id: 'GLM-5.1-DevEco',
    wireId: 'GLM-5.1',
    name: 'GLM-5.1-DevEco',
    contextWindow: 0,
    maxTokens: 0,
    supportsImages: false,
  }
  const glm53 = {
    id: 'GLM-5.3-DevEco',
    wireId: 'GLM-5.3',
    name: 'GLM-5.3-DevEco',
    contextWindow: 170_000,
    maxTokens: 32_000,
    supportsImages: false,
  }

  it('merges duplicates keeping the richer record', () => {
    const merged = mergeModelLists([[glm51], [glm53]])
    expect(merged.map(model => model.wireId)).toEqual(['GLM-5.1', 'GLM-5.3'])
  })

  it('prefers declared tiers over an undeclared record when merging same-id duplicates', () => {
    const declared = {
      ...glm53,
      thinking: { levels: ['low', 'high', 'max'], default: 'high', declared: true } as const,
    }
    const fixed = {
      ...glm53,
      wireId: 'glm-5.3',
      thinking: { levels: ['low', 'medium', 'high', 'max'], default: 'default', offLevel: 'none' } as const,
    }
    for (const sets of [[[declared], [fixed]], [[fixed], [declared]]] as const) {
      const merged = mergeModelLists(sets.map(set => [...set]))
      expect(merged).toHaveLength(1)
      expect(merged[0]?.thinking).toEqual({ levels: ['low', 'high', 'max'], default: 'high', declared: true })
    }
  })

  it('treats an empty allowlist as "everything"', () => {
    expect(filterEnabledModels([glm51, glm53], undefined)).toHaveLength(2)
    expect(filterEnabledModels([glm51, glm53], [])).toHaveLength(2)
  })

  it('keeps everything when the allowlist matches nothing', () => {
    expect(filterEnabledModels([glm51, glm53], ['gone'])).toHaveLength(2)
  })

  it('narrows to the selected ids (case-insensitive)', () => {
    expect(filterEnabledModels([glm51, glm53], ['glm-5.3-deveco']).map(model => model.wireId)).toEqual(['GLM-5.3'])
  })

  it('exposes no unusable hidden model', () => {
    // deepseek-v4-flash 实测已被上游判 403 Invalid model，不能再摆进选择器。
    expect(HIDDEN_MODELS).toEqual([])
  })
})
