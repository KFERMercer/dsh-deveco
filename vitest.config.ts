import { readFileSync } from 'node:fs'
import { defineConfig } from 'vitest/config'

/** Mirror the build-time define from tsdown.config.ts so tests see the same version. */
const PACKAGE_VERSION = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf8'),
).version as string

export default defineConfig({
  define: {
    __DSH_DEVECO_VERSION__: JSON.stringify(PACKAGE_VERSION),
  },
  test: {
    // Both suffixes: this repo already had *.test.ts before *.spec.ts became
    // the convention, and a narrow glob would silently stop running it.
    include: ['test/**/*.{test,spec}.ts'],
    environment: 'node',
    // 聊天节流间隔设为 0：既有测试不走真实等待。
    // 节流逻辑在 throttle.spec.ts 和 shim.spec.ts 里单独测。
    env: {
      DEVECO_UPSTREAM_MIN_INTERVAL_MS: '0',
    },
  },
})
