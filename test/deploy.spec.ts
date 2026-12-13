import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isLinkLike, unlinkIfLinked } from '../scripts/deploy.mjs'

describe('deploy link detection', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'dsh-deveco-deploy-'))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('does not mistake a real directory under a symlinked parent for a link', () => {
    // 回归：~/.dsh -> /dsh 这类父目录符号链接会让整路径 realpath 比对误判真实目录，
    // 进而对目录做 rm 触发 EISDIR，部署直接失败。
    const real = join(root, 'real')
    mkdirSync(join(real, 'pkg'), { recursive: true })
    writeFileSync(join(real, 'pkg', 'keep.txt'), 'x')
    const parentLink = join(root, 'linkparent')
    symlinkSync(real, parentLink, 'dir')
    const throughLink = join(parentLink, 'pkg')
    expect(isLinkLike(throughLink)).toBe(false)
    expect(unlinkIfLinked(throughLink)).toBe(false)
    expect(existsSync(join(real, 'pkg', 'keep.txt'))).toBe(true)
  })

  it('removes only the symlink itself, never its target', () => {
    const target = join(root, 'target')
    mkdirSync(join(target, 'lib'), { recursive: true })
    writeFileSync(join(target, 'lib', 'index.mjs'), 'x')
    const link = join(root, 'pkg-link')
    symlinkSync(target, link, 'dir')
    expect(isLinkLike(link)).toBe(true)
    expect(unlinkIfLinked(link)).toBe(true)
    expect(existsSync(link)).toBe(false)
    expect(existsSync(join(target, 'lib', 'index.mjs'))).toBe(true)
  })
})
