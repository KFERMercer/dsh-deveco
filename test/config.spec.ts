import { describe, expect, it } from 'vitest'
import {
  DEFAULT_UPSTREAM_VERSION,
  DEVECO_CATALOG_PLUGIN_VERSION,
  DEVECO_CATALOG_VARIANTS,
  DEVECO_CLIENT_TAG,
  DEVECO_UPSTREAM_VERSION,
  DEVECO_USER_AGENT,
  resolveUpstreamVersion,
} from '../src/config.ts'

describe('resolveUpstreamVersion', () => {
  it('falls back to the published CLI version when unset or blank', () => {
    expect(resolveUpstreamVersion(undefined)).toBe(DEFAULT_UPSTREAM_VERSION)
    expect(resolveUpstreamVersion('')).toBe(DEFAULT_UPSTREAM_VERSION)
    expect(resolveUpstreamVersion('   ')).toBe(DEFAULT_UPSTREAM_VERSION)
  })

  it('uses an explicit override verbatim', () => {
    expect(resolveUpstreamVersion('9.9.9')).toBe('9.9.9')
    expect(resolveUpstreamVersion(' 1.2.3-beta.1 ')).toBe('1.2.3-beta.1')
  })
})

describe('client identity', () => {
  it('tags every client identifier with the upstream version', () => {
    expect(DEVECO_UPSTREAM_VERSION).toBe(resolveUpstreamVersion(process.env.DEVECO_UPSTREAM_VERSION))
    expect(DEVECO_CLIENT_TAG).toBe(`deveco-code@${DEVECO_UPSTREAM_VERSION}`)
    expect(DEVECO_USER_AGENT).toBe(`deveco/${DEVECO_UPSTREAM_VERSION}`)
    expect(DEVECO_CATALOG_PLUGIN_VERSION).toBe(`CLI.${DEVECO_UPSTREAM_VERSION}`)
  })

  it('queries the catalog with both client shapes', () => {
    expect(DEVECO_CATALOG_VARIANTS).toEqual([
      `CLI.${DEVECO_UPSTREAM_VERSION}`,
      `deveco-code@${DEVECO_UPSTREAM_VERSION}`,
    ])
  })
})