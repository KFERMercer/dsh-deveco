/**
 * 设置表单注册与命名空间解析。
 *
 * 宿主按 Loader 条目的 id 取设置命名空间，并把插件的 Config 渲染成表单。
 * `configure({ auto: false })` 关掉自动页面；表单变化后从 `describe()` 读回新值。
 *
 * @module dsh-deveco/settings
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SettingsNamespace } from '@deepseek-ai/dsh-settings'

/** 表单变化后把新配置交给插件。 */
export interface SettingsHooks<T> {
  setSource?(current: () => T): void
  onChange(): void
}

interface FiberEntry {
  fiber?: { entry?: { id?: unknown; options?: { id?: unknown } } }
}

interface SettingsEvents {
  on(event: 'settings/document-updated', listener: (updated: unknown) => void): () => void
}

/** 设置命名空间取 Loader 条目 id；拿不到时用 `fallback`。 */
export function settingsNamespace(ctx: Context, fallback: SettingsNamespace): SettingsNamespace {
  const entry = (ctx as unknown as FiberEntry).fiber?.entry
  const id = entry?.options?.id ?? entry?.id
  return typeof id === 'string' && id !== '' ? id as SettingsNamespace : fallback
}

/** 注册设置表单，并在设置文档变化后刷新插件持有的配置。 */
export function installSettingsForm<T>(
  ctx: Context,
  fallback: SettingsNamespace,
  hooks: SettingsHooks<T>,
): void {
  const namespace = settingsNamespace(ctx, fallback)
  ctx.inject(['settings'], sctx => {
    const settings = sctx.get('settings')
    if (settings === undefined) return
    sctx.effect(() => settings.configure({ auto: false }, ctx.fiber))
    const refresh = (): void => {
      const descriptor = settings.describe().find(entry => String(entry.ns) === namespace)
      if (descriptor?.value !== undefined) hooks.setSource?.(() => descriptor.value as T)
      hooks.onChange()
    }
    sctx.effect(() => (sctx as unknown as SettingsEvents).on('settings/document-updated', updated => {
      if (String(updated) === namespace) refresh()
    }))
  })
}
