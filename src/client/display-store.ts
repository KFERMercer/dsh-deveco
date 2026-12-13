/**
 * 显示开关的共享快照。
 *
 * 同一张卡片会同时挂在三个地方（设置页、侧边栏整页、bundle 详情页），它们必须看到同一份
 * 开关状态；各自 `fetch` 会让刚点开的开关在另一处又弹回去。
 *
 * @module dsh-deveco/client/display-store
 */

import type { DevecoDisplayFlags } from '../web-status.ts'

export const DEFAULT_DISPLAY_FLAGS: DevecoDisplayFlags = {
  sidebar: false,
  settingsEntry: true,
  autoClaim: false,
}

export interface DisplaySnapshot {
  display: DevecoDisplayFlags
  writable: boolean
  loaded: boolean
}

let snapshot: DisplaySnapshot = { display: DEFAULT_DISPLAY_FLAGS, writable: false, loaded: false }
const listeners = new Set<() => void>()

export function displaySnapshot(): DisplaySnapshot {
  return snapshot
}

export function publishDisplay(patch: { display?: Partial<DevecoDisplayFlags>; writable?: boolean }): void {
  snapshot = {
    display: { ...snapshot.display, ...patch.display ?? {} },
    writable: patch.writable ?? snapshot.writable,
    loaded: true,
  }
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch {
      // 单个订阅者出错不能连累其它卡片。
    }
  }
}

export function subscribeDisplay(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
