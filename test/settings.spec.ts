import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { SettingsNamespace } from '@deepseek-ai/dsh-settings'
import { installSettingsForm, settingsNamespace } from '../src/settings.ts'

const FALLBACK = 'deveco' as SettingsNamespace

function fakeContext(entryId?: string) {
  const configured: unknown[] = []
  const listeners: ((updated: unknown) => void)[] = []
  const descriptors: { ns: string; value?: unknown }[] = []
  const settings = {
    configure(presentation: unknown) {
      configured.push(presentation)
      return () => {}
    },
    describe() {
      return descriptors
    },
  }
  const sub = {
    get: () => settings,
    effect(factory: () => (() => void) | void) {
      factory()
    },
    on(_event: string, listener: (updated: unknown) => void) {
      listeners.push(listener)
      return () => {}
    },
  }
  const ctx = {
    fiber: entryId === undefined ? {} : { entry: { options: { id: entryId } } },
    inject(names: readonly string[], callback: (child: unknown) => void) {
      if (names.includes('settings')) callback(sub)
    },
  }
  return { ctx: ctx as unknown as Context, configured, listeners, descriptors }
}

describe('settingsNamespace', () => {
  it('uses the Loader entry id', () => {
    expect(settingsNamespace(fakeContext('llm-deveco').ctx, FALLBACK)).toBe('llm-deveco')
  })

  it('falls back when the entry id is missing or empty', () => {
    expect(settingsNamespace(fakeContext().ctx, FALLBACK)).toBe(FALLBACK)
    expect(settingsNamespace(fakeContext('').ctx, FALLBACK)).toBe(FALLBACK)
  })
})

describe('installSettingsForm', () => {
  it('turns off the automatic settings page', () => {
    const { ctx, configured } = fakeContext('llm-deveco')
    installSettingsForm(ctx, FALLBACK, { onChange() {} })
    expect(configured).toEqual([{ auto: false }])
  })

  it('refreshes the source when the matching document changes', () => {
    const { ctx, listeners, descriptors } = fakeContext('llm-deveco')
    const sources: (() => unknown)[] = []
    let changes = 0
    installSettingsForm<{ maxQueue: number }>(ctx, FALLBACK, {
      setSource(source) {
        sources.push(source)
      },
      onChange() {
        changes += 1
      },
    })
    descriptors.push({ ns: 'llm-deveco', value: { maxQueue: 5 } })
    listeners[0]?.('llm-deveco')
    expect(sources.at(-1)?.()).toEqual({ maxQueue: 5 })

    const before = changes
    listeners[0]?.('other')
    expect(changes).toBe(before)
  })

  it('does nothing without a settings service', () => {
    const ctx = { inject() {} } as unknown as Context
    expect(() => installSettingsForm(ctx, FALLBACK, { onChange() {} })).not.toThrow()
  })
})
