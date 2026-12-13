#!/usr/bin/env node
/**
 * dsh-deveco 部署脚本（安全版，无 BOM）。
 *
 * 替代危险的 PowerShell 5.1 Set-Content/Out-File 文本写入：那些会带 UTF-8 BOM，
 * 导致 DSH 宿主 readProfileManifest 裸 JSON.parse 抛 DesktopHostFatalError 而连环崩溃。
 * 本脚本全部走 fs（二进制复制 / writeFileSync 无 BOM），写完用 BOM 校验兜底。
 *
 * 同步语义：**原地覆盖**，不删目录重建。
 *   - tsdown 的产物带内容哈希（catalog-<hash>.mjs），改名后的块靠"删旧"处理，而不是清空目录；
 *   - dsh-hmr 只监听 chokidar 的 `change` 事件（不处理 add/unlink），
 *     `rm -rf lib` 再拷回只会产生 unlink+add，热重载不会触发；
 *     原地覆盖才会让已加载模块的 mtime 变化，从而被 hmr 捕获。
 *
 * manifest 只在内容真的变化时才写：profile 的 package.json 被 dsh-hmr 的配置监听盯着，
 * 无谓的写入会触发一次整 profile 重新组合。
 *
 * 用法：node scripts/deploy.mjs <profileDir> [--quiet]
 *   profileDir 必填。传正在运行的那个 DSH profile 的目录。
 *
 * 也可以作为模块使用：`import { deploy } from './deploy.mjs'`（scripts/dev.mjs 就靠它）。
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  copyFileSync,
  readdirSync,
  statSync,
  rmSync,
  lstatSync,
  realpathSync,
  rmdirSync,
} from 'node:fs'
import { join, dirname, resolve, basename } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** 包内需要进 profile 的顶层文件（lib/ 之外）。 */
export const PACKAGE_ROOT_FILES = [
  'cordis.patch.yml',
  'package.json',
  'README.md',
  'README.en.md',
  'CHANGELOG.md',
  'INSTALL.md',
  'LICENSE',
]

/**
 * 摘掉一个链接（符号链接/junction），**不触碰它的目标**。
 *
 * 为什么不写 `rmSync(path, { recursive: true })`：Windows 上递归删除会跟进 reparse point，
 * 把目标目录里的内容一起删掉 —— 之前一次 checkout 被清空很可能就是这么来的。
 * @param {string} path
 */
export function unlinkIfLinked(path) {
  if (!isLinkLike(path)) return false
  try {
    rmdirSync(path)
  } catch {
    // 少数情况下 rmdir 不认，退回到「删链接本身」的实现。
    rmSync(path, { recursive: false, force: true })
  }
  return true
}

/** 仓库根目录（本文件在 scripts/ 下）。 */
export const SOURCE_DIR = dirname(dirname(fileURLToPath(import.meta.url)))

/** profile 目录必须由调用方传入。脚本不替调用方猜是哪个 profile。 */
export function resolveProfileDir(profileDir) {
  if (typeof profileDir === 'string' && profileDir.trim() !== '') return profileDir
  throw new Error('缺少 profile 目录：请把正在运行的 DSH profile 目录作为参数传入')
}

/**
 * 校验文件前 3 字节不是 UTF-8 BOM；命中即抛错中止部署。
 * @param {string} path
 */
export function assertNoBom(path) {
  const b = readFileSync(path)
  if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) {
    throw new Error(`BOM detected in ${path} — 部署中止，请检查源文件`)
  }
}

/**
 * 路径是否存在且是符号链接/junction（Windows 的 `link:` 安装就是 junction）。
 * @param {string} path
 * @returns {boolean}
 */
export function isLinkLike(path) {
  try {
    if (!existsSync(path)) return false
    const stat = lstatSync(path)
    if (stat.isSymbolicLink()) return true
    // Windows junction 在 lstat 里也是目录，用 realpath 比对才能发现。
    // 只比最后一层：父目录本身是符号链接（如 ~/.dsh -> /dsh）时整路径比对会误判。
    const resolved = resolve(path)
    return realpathSync.native(resolved) !== join(realpathSync.native(dirname(resolved)), basename(resolved))
  } catch {
    return false
  }
}

/** 两个文件内容是否逐字节相同（大小不同直接判否）。 */
function sameBytes(a, b) {
  const sa = statSync(a).size
  if (sa !== statSync(b).size) return false
  return readFileSync(a).equals(readFileSync(b))
}

/**
 * 把 src 树同步进 dst：内容不同的**原地覆盖**，源里没有的删掉。
 * 内容相同的文件不动（保持 mtime，避免无意义的热重载）。
 * @param {string} src
 * @param {string} dst
 * @param {{added:number,updated:number,unchanged:number,pruned:number}} stats
 */
function syncTree(src, dst, stats) {
  if (!existsSync(dst)) mkdirSync(dst, { recursive: true })
  const names = new Set(readdirSync(src))
  for (const name of names) {
    const s = join(src, name)
    const d = join(dst, name)
    if (statSync(s).isDirectory()) {
      syncTree(s, d, stats)
      continue
    }
    if (existsSync(d) && statSync(d).isFile() && sameBytes(s, d)) {
      stats.unchanged++
      continue
    }
    const existed = existsSync(d)
    copyFileSync(s, d) // 原地覆盖 => chokidar 的 change 事件
    if (existed) stats.updated++
    else stats.added++
  }
  for (const name of readdirSync(dst)) {
    if (names.has(name)) continue
    rmSync(join(dst, name), { recursive: true, force: true })
    stats.pruned++
  }
}

/** 需要改动 manifest 时先留一份备份，回滚直接还原即可。 */
function backup(path) {
  const stamp = Date.now()
  const dst = `${path}.bak-codearts-${stamp}`
  copyFileSync(path, dst)
  return dst
}

/**
 * 就地改一个 JSON manifest，只有语义真的变了才落盘（无 BOM）。
 * @param {string} path
 * @param {(json: any) => void} mutate
 * @returns {{changed: boolean, backup?: string}}
 */
function patchManifest(path, mutate, optional = false) {
  if (!existsSync(path)) {
    // 新版 pnpm 不再维护 .package-map.json，宿主也不读它；缺了就是没这一步。
    if (optional) return { changed: false, missing: true }
    throw new Error(`manifest 不存在: ${path}`)
  }
  assertNoBom(path)
  const original = readFileSync(path, 'utf8')
  const before = JSON.parse(original)
  const json = JSON.parse(original)
  mutate(json)
  // 语义比较：格式差异（缩进/键序）不算变化，免得白写一次触发 profile 重载。
  if (JSON.stringify(before) === JSON.stringify(json)) return { changed: false }
  const backupPath = backup(path)
  writeFileSync(path, JSON.stringify(json, null, 2) + '\n', 'utf8') // writeFileSync 默认无 BOM
  assertNoBom(path)
  return { changed: true, backup: backupPath }
}

/**
 * 把构建产物部署进 profile。
 * @param {{profileDir?: string, quiet?: boolean, log?: (line: string) => void}} [options]
 * @returns {{profileDir: string, packageDir: string, version: string, files: object, manifests: object}}
 */
export function deploy(options = {}) {
  const profileDir = resolveProfileDir(options.profileDir)
  const quiet = options.quiet === true
  const log = options.log ?? ((line) => { if (!quiet) console.log(line) })

  const src = SOURCE_DIR
  const pkg = JSON.parse(readFileSync(join(src, 'package.json'), 'utf8'))
  const pkgName = pkg.name ?? 'dsh-deveco'
  const pkgVersion = pkg.version ?? '0.1.0'

  const srcLib = join(src, 'lib')
  if (!existsSync(srcLib)) {
    throw new Error(`找不到构建产物 ${srcLib} —— 先跑 pnpm run build`)
  }
  log(`→ profile: ${profileDir}`)
  log(`→ 源目录: ${src}`)

  // 1) 包本体：装进 profile 自己的 vendor/，再镜像到 node_modules/
  //
  // 为什么是「profile 内副本 + file: 依赖」，而不是 link 也不是版本号：
  //   - **link** 把插件文件留在 checkout 里。checkout 一旦被清理（`git clean`、误删、
  //     或者顺着 junction 递归删除），下次启动就是
  //     `cannot resolve profile bundle "dsh-deveco"` —— 实测踩过一次；
  //   - **版本号**（`"0.1.0"`）在包还没发布到 npm 时会让 pnpm 去 registry 找，
  //     结果是 `ERR_PNPM_FETCH_404`，插件页安装直接回滚；
  //   - `file:./vendor/<pkg>` 两者都避开：文件在 profile 内自足，pnpm 解析不需要 registry。
  const vendorDir = join(profileDir, 'vendor', pkgName)
  const packageDir = join(profileDir, 'node_modules', pkgName)
  const files = { added: 0, updated: 0, unchanged: 0, pruned: 0 }
  for (const dir of [vendorDir, packageDir]) {
    if (unlinkIfLinked(dir)) log(`· 摘掉链接 ${dir}（只删链接，目标未动）`)
    syncTree(srcLib, join(dir, 'lib'), files)
    for (const name of PACKAGE_ROOT_FILES) {
      const s = join(src, name)
      if (!existsSync(s)) continue
      const d = join(dir, name)
      if (existsSync(d) && sameBytes(s, d)) {
        files.unchanged++
        continue
      }
      const existed = existsSync(d)
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
      copyFileSync(s, d)
      if (existed) files.updated++
      else files.added++
    }
  }
  log(
    `✓ 包本体已同步: ${vendorDir} 与 node_modules 副本` +
      ` (新增 ${files.added} / 覆盖 ${files.updated} / 未变 ${files.unchanged} / 清理 ${files.pruned})`,
  )
  if (!existsSync(join(packageDir, 'lib', 'client', 'index.js'))) {
    log('⚠ 缺少 lib/client/index.js —— 客户端卡片不会加载（build 后需要 wrap-client）')
  }

  // 2) profile/package.json 的 dependencies + bundles（缺 bundles 则插件不会被激活）
  //
  // 依赖写成 `file:./vendor/<pkg>`：本地部署的包不在 registry 里，任何版本号/范围都只会
  // 换来一次 404；`file:` 让 pnpm 直接从 profile 内的副本解析。已经由插件管理器写成
  // `link:` 的旧声明也会被这一条纠正（link 指向 checkout，checkout 没了插件就没了）。
  const spec = `file:./vendor/${pkgName}`
  const manifests = {}
  manifests.profilePackage = patchManifest(join(profileDir, 'package.json'), (json) => {
    json.dependencies = json.dependencies ?? {}
    json.dependencies[pkgName] = spec
    const bundles = json.dsh?.profile?.bundles
    if (Array.isArray(bundles) && !bundles.includes(pkgName)) bundles.push(pkgName)
  })
  const pinned = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8')).dependencies?.[pkgName]
  log(`· profile 依赖: ${String(pinned)}（包版本 ${pkgVersion}；发布到 npm 后再由插件管理器改成版本号）`)
  log(
    manifests.profilePackage.changed
      ? '✓ profile/package.json dependencies + bundles'
      : '· profile/package.json 无需改动',
  )

  // 3) .package-map.json
  manifests.packageMap = patchManifest(join(profileDir, 'node_modules', '.package-map.json'), (json) => {
    json[pkgName] = json[pkgName] ?? { url: `./${pkgName}`, dependencies: { [pkgName]: pkgName } }
    json['.'] = json['.'] ?? { dependencies: {} }
    json['.'].dependencies = json['.'].dependencies ?? {}
    json['.'].dependencies[pkgName] = pkgName
  }, true)
  log(
    manifests.packageMap.missing === true
      ? '· .package-map.json 不存在（新版 pnpm 不再写），跳过'
      : manifests.packageMap.changed
        ? '✓ .package-map.json'
        : '· .package-map.json 无需改动',
  )

  // 4) .modules.yaml 交给 pnpm 自己维护：`file:` 依赖由 pnpm 记账，手工往
  //    hoistedLocations 里塞 pkg@version 反而会和真实的解析结果打架。

  const changedFiles = files.added + files.updated + files.pruned
  log(changedFiles === 0 ? '\n· 产物无变化，manifest 全部无 BOM。' : '\n🎉 部署完成，全部 manifest 无 BOM。')
  if (changedFiles > 0) {
    log(
      '  提示：profile 已启用 dsh-hmr 的模块监听时，宿主插件会被热重载；\n' +
        '        客户端产物变化由 dsh-client-hmr 自动送进浏览器，无需刷新页面。',
    )
  }
  return { profileDir, packageDir, version: pkgVersion, files, manifests }
}

/** CLI 入口。 */
function main(argv) {
  const quiet = argv.includes('--quiet')
  const profileDir = argv.find((arg) => !arg.startsWith('--'))
  try {
    deploy({ profileDir: resolveProfileDir(profileDir), quiet })
    if (!quiet) console.log('重启 DSH 即可（若未启用 hmr 模块监听）。')
  } catch (error) {
    console.error(`部署失败: ${error.message}`)
    process.exitCode = 1
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main(process.argv.slice(2))
