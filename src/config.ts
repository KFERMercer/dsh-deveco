/**
 * DevEco（华为 CodeGenie MaaS）的协议常量。
 *
 * 这一份是「上游事实」的唯一出处：主机名、路径、OAuth 参数、必需请求头、渠道上限。
 * 业务代码只引用这里，不自己拼字符串 —— 上游换路径时只要改这一个文件。
 *
 * 数据来源与实测记录见 `docs/PROTOCOL.md`。
 *
 * @module dsh-deveco/config
 */

import { createHash } from 'node:crypto'

/** 上游站点根。仅中国站可用（登录回调的 `siteId` 必须是 `1`）。 */
export const DEVECO_BASE_URL = 'https://cn.devecostudio.huawei.com'

/** OpenAI 兼容的模型 API 前缀（流式）。 */
export const DEVECO_API_BASE = `${DEVECO_BASE_URL}/sse/codeGenie/maas/v2`

/** 动态模型目录。 */
export const DEVECO_MODEL_CONFIG_URL = `${DEVECO_BASE_URL}/codeGenie/modelConfig`

/** credit 余额查询（deveco-code 2026-12 起；未部署时回退下面的用量窗口）。 */
export const DEVECO_CREDIT_QUERY_URL = `${DEVECO_BASE_URL}/codeGenie/credit/query`

/** legacy token 用量窗口（小时/周/月），credit 未启用/未部署时的回退。 */
export const DEVECO_QUERY_USAGE_QUOTA_URL = `${DEVECO_BASE_URL}/sse/codeGenie/queryUsageQuota`

/** credit 用尽时官方客户端打开的权益页。 */
export const DEVECO_CREDIT_BENEFITS_URL = 'https://developer.huawei.com/consumer/cn/personalcenter/myAiBenefits/overview'

/** 释放服务端排队槽位。 */
export const DEVECO_EXIT_QUEUE_URL = `${DEVECO_BASE_URL}/sse/codeGenie/exitSessionQueue`

/** 登录页（浏览器打开）。 */
export const DEVECO_AUTH_URL = `${DEVECO_BASE_URL}/console/DevEcoIDE/apply`

/** tempToken → jwtToken。 */
export const DEVECO_TEMP_TOKEN_URL = `${DEVECO_BASE_URL}/authrouter/auth/api/temptoken/check`

/** jwtToken 校验 / 续期 / 换 accessToken（同一个接口，靠 `refresh` 头区分）。 */
export const DEVECO_JWT_TOKEN_URL = `${DEVECO_BASE_URL}/authrouter/auth/api/jwToken/check`

/** 登录成功后浏览器回跳的落地页。 */
export const DEVECO_SUCCESS_URL = `${DEVECO_BASE_URL}/console/DevEcoCode/loginSuccess`

/** 登录失败/取消后浏览器回跳的落地页。 */
export const DEVECO_FAILED_URL = `${DEVECO_BASE_URL}/console/DevEcoCode/loginFailed`

/** 登录页要求的 appId（写死在上游前端里）。 */
export const DEVECO_APP_ID = '1008'

/** 登录页要求 `siteId === '1'`（中国站）。 */
export const DEVECO_CHINA_SITE_ID = '1'

/** 回调服务端口候选。DevEco 只在 127.0.0.1 上等这几个口。 */
export const DEVECO_CALLBACK_PORTS = [10101, 34567, 34568, 34569, 34570] as const

/** 回调路径。 */
export const DEVECO_CALLBACK_PATH = '/callback'

/** 等用户点完登录的总预算。 */
export const LOGIN_TIMEOUT_MS = 600_000

/** 登录/token 这类控制面请求的超时。 */
export const CONTROL_TIMEOUT_MS = 20_000

/** accessToken 的固定有效期：上游不给 TTL，实测 30 分钟。 */
export const ACCESS_TOKEN_TTL_MS = 30 * 60 * 1000

/**
 * 使用账号前，剩余寿命低于这个值就先刷新（默认 10 分钟）。
 *
 * 语义是「**请求前主动续期**」，不是「过期后补救」：每次从账号池取号发请求前都会看一次
 * `accessTokenExpiresAt`，只要剩余不足 10 分钟就先换新令牌，然后才发聊天请求。
 * 这样就不会出现「请求打到上游才发现过期 → 401 → 手动刷新」的路径。
 */
export const DEFAULT_REFRESH_SKEW_MINUTES = 10

/** 当前生效的提前量（毫秒）。可用 `DEVECO_REFRESH_SKEW_MINUTES` 覆盖。 */
export function refreshSkewMs(): number {
  return refreshSkewOverrideMs() ?? DEFAULT_REFRESH_SKEW_MINUTES * 60_000
}

/**
 * 只在用户**显式设置** `DEVECO_REFRESH_SKEW_MINUTES` 时返回该值（毫秒）。
 *
 * 自适应学习默认按「学到的 TTL / 3」决定提前量；显式设置则视为运维的强制覆盖，
 * 优先级高于学习结果（这也是唯一的逃生口）。
 */
export function refreshSkewOverrideMs(): number | undefined {
  const raw = process.env.DEVECO_REFRESH_SKEW_MINUTES
  if (raw === undefined || raw.trim() === '') return undefined
  const minutes = Number(raw)
  if (!Number.isFinite(minutes) || minutes < 0) return undefined
  return minutes * 60_000
}

/** 兼容旧引用：默认提前量（毫秒）。运行时请用 `refreshSkewMs()`，它读环境变量。 */
export const REFRESH_SKEW_MS = DEFAULT_REFRESH_SKEW_MINUTES * 60_000

/** 续期失败后的冷却，避免每个请求都去打上游。 */
export const REFRESH_COOLDOWN_MS = 30_000

/**
 * 令牌**真的过期**、且有刷新正在进行时，请求最多等多久。
 *
 * 只在这种情况下等待：旧令牌还能用就绝不等待（那只会平白增加延迟）。上限取 10 秒，
 * 因为最坏路径是「401 恢复：5 秒等待 + 刷新」，不能让后续请求被拖到 DSH 侧超时。
 */
export const AUTH_WAIT_FOR_REFRESH_MS = 10_000

/** 控制面请求用的浏览器 UA（上游按 UA 判客户端）。 */
export const BROWSER_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/** 上游官方 CLI 的发布版本（npm 上 `@deveco/deveco-code` 的 latest）。 */
export const DEFAULT_UPSTREAM_VERSION = '0.3.1'

/**
 * 从环境变量解析上游客户端版本；未设置或空串时用默认发布版。
 *
 * 插件自己的版本（`DEVECO_VERSION`）不是上游客户端版本，发出去等于告诉服务端
 * 「这个客户端不存在」。官方 CLI 的 `User-Agent`、`x-deveco-client` 和目录的
 * `pluginVersion` 都用发布版号，所以默认取 npm 上 `@deveco/deveco-code` 的 latest；
 * `DEVECO_UPSTREAM_VERSION` 可覆盖成部署方实际安装的版本。
 */
export function resolveUpstreamVersion(raw: string | undefined): string {
  const value = raw?.trim()
  return value === undefined || value === '' ? DEFAULT_UPSTREAM_VERSION : value
}

/** 当前生效的上游客户端版本（部署时设定，进程启动时解析一次）。 */
export const DEVECO_UPSTREAM_VERSION: string = resolveUpstreamVersion(process.env.DEVECO_UPSTREAM_VERSION)

/** 聊天请求里的客户端标识：官方 CLI 的 `deveco-code@<上游版本>`。 */
export const DEVECO_CLIENT_TAG = `deveco-code@${DEVECO_UPSTREAM_VERSION}`

/** 聊天与释放排队槽位用的官方 CLI UA：`deveco/<上游版本>`（见 PROTOCOL 第 3 节）。 */
export const DEVECO_USER_AGENT = `deveco/${DEVECO_UPSTREAM_VERSION}`

export type ClientLanguage = 'cn' | 'en'

/**
 * 把客户端语言归一化到网关的两种取值：`zh*` 与 `cn` → `cn`，其余（含缺省）→ `en`。
 * 官方客户端的契约即如此（deveco-code `client-language.ts`、wenyinos v1.5.3）。
 */
export function normalizeClientLanguage(value: string | undefined): ClientLanguage {
  const tag = value?.toLowerCase().trim()
  if (!tag) return 'en'
  return tag === 'cn' || tag.startsWith('zh') ? 'cn' : 'en'
}

/**
 * 当前生效的网关语言：显式传入的客户端语言优先，其次环境变量 `DEVECO_LANG`，缺省 `en`。
 * DSH 的 pi-ai 链路不发语言头，所以这条主要靠环境变量给中文账号开 `cn`。
 */
export function devecoLanguage(value?: string): ClientLanguage {
  return normalizeClientLanguage(value ?? process.env.DEVECO_LANG)
}

/**
 * 网关项目 id：官方 CLI 发 40 位十六进制。代理不知道客户端的工作区 id，
 * 就用进程工作目录的 SHA1 派生稳定值；`DEVECO_PROJECT_ID` 可覆盖。
 */
export function defaultProjectId(seed: string = process.cwd()): string {
  const configured = process.env.DEVECO_PROJECT_ID?.trim()
  if (configured) return configured
  return createHash('sha1').update(seed).digest('hex')
}

/**
 * agent 名的头安全编码：先解码再编码，保证已编码的值不会被双重编码。
 * 自定义 agent 名可能含非 ASCII，网关按此约定解码（deveco-code `request.ts`）。
 */
export function encodeAgentName(value: string): string {
  try {
    return encodeURIComponent(decodeURIComponent(value))
  } catch {
    return encodeURIComponent(value)
  }
}

/**
 * 目录请求的 `pluginVersion`（`CLI.<上游版本>`）：官方客户端用的形式。
 *
 * 上游按这个参数的**格式**分叉下发目录：`CLI.*` 给一份目录，`deveco-code@*` 给另一份，
 * 两份的模型集合不重合，哪份都不完整——目录发现要把两路都拉回来取并集。
 * 格式之外的版本号本身不影响下发内容。
 */
export const DEVECO_CATALOG_PLUGIN_VERSION = `CLI.${DEVECO_UPSTREAM_VERSION}`

/** 目录发现要拉的两路 `pluginVersion` 取值。 */
export const DEVECO_CATALOG_VARIANTS: readonly string[] = [
  DEVECO_CATALOG_PLUGIN_VERSION,
  DEVECO_CLIENT_TAG,
]

/**
 * 没有声明 output 时的默认输出上限。
 *
 * 这是**输出**（max_tokens）的上限，和上下文窗口无关 —— 1M 上下文的模型也照样只能
 * 一次输出这么多。各模型声明的上限不同（GLM-5.3 是 32K，DeepSeek-V4.1-Flash-1017
 * 是 131072），声明值优先（见 `modelOutputCap`）；只有上游没给 output 时才落到这里。
 *
 * 为什么需要默认值：pi-ai 在请求没带 `max_tokens` 时，直接拿模型描述里的
 * `maxTokens` 当上限（见 `openai-completions.js` 的 `ceiling`）。如果这里给了一个
 * 保守的小值（以前是 8192），长回答会在 8K 处被截断，而推理内容与正文**共享**这个
 * 额度 —— 表现就是「推理到一半提示输出 token 上限」。反过来给声明了 131K 的模型
 * 套一个统一的 32K，同样会在 32K 处截断 —— 所以上限必须按模型声明取，不能一刀切。
 */
export const DEVECO_OUTPUT_CEILING = 32_000

/**
 * 只在用户**显式设置** `DEVECO_MAX_OUTPUT_TOKENS` 时返回该值；未设置、非法或非正数
 * 都视为未设置。显式值是运维的强制上限：只能把有效上限调低，不能突破模型声明值
 * （设得比渠道实际允许的更大，上游会直接 400）。
 */
export function outputCeilingOverride(): number | undefined {
  const raw = process.env.DEVECO_MAX_OUTPUT_TOKENS
  if (raw === undefined || raw.trim() === '') return undefined
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined
}

/**
 * 某条模型实际生效的输出上限：模型声明值（`declared`，来自目录的 output）优先，
 * 没有声明时用 `DEVECO_OUTPUT_CEILING`；用户显式设置 `DEVECO_MAX_OUTPUT_TOKENS`
 * 时再与上面取小（强制调低的逃生口）。
 */
export function modelOutputCap(declared?: number): number {
  const declaredCap = declared !== undefined && Number.isFinite(declared) && declared > 0
    ? Math.floor(declared)
    : undefined
  const base = declaredCap ?? DEVECO_OUTPUT_CEILING
  const override = outputCeilingOverride()
  return override === undefined ? base : Math.min(base, override)
}

/** 没有声明 output 的模型生效的输出上限（`modelOutputCap(undefined)`）。 */
export function outputCeiling(): number {
  return modelOutputCap(undefined)
}

/**
 * 隐藏模型：不在模型目录里，但确实能调。
 *
 * 2026-11-20 起为空：`deepseek-v4-flash` 在内层通道已经返回 `403 Invalid model`，
 * 留在选择器里只会让人选到一个必然失败的模型。上游恢复后把 id 加回这里即可。
 */
export const HIDDEN_MODEL_IDS: readonly string[] = []

/**
 * 对外模型 id ↔ 上游 wire id。
 *
 * 上游注册名是 `GLM-5.1` / `GLM-5.3`；对外加 `-DevEco` 后缀是为了和智谱公版区分，
 * 避免用户在模型下拉里选错。裸 id 仍然作为兼容别名接受。
 */
export const DEVECO_EXPOSED_MODEL_IDS: Record<string, string> = {
  'GLM-5.1': 'GLM-5.1-DevEco',
  'GLM-5.3': 'GLM-5.3-DevEco',
}

/** 对外暴露的 id（`GLM-5.1` → `GLM-5.1-DevEco`）。幂等。 */
export function exposedModelId(id: string): string {
  return DEVECO_EXPOSED_MODEL_IDS[id] ?? id
}

/** 还原成上游 wire id（`GLM-5.1-DevEco` → `GLM-5.1`）。幂等。 */
export function upstreamModelId(id: string): string {
  const trimmed = id.trim()
  for (const [upstream, exposed] of Object.entries(DEVECO_EXPOSED_MODEL_IDS)) {
    if (exposed.toLowerCase() === trimmed.toLowerCase()) return upstream
  }
  return trimmed
}

/** 队列/并发默认值。上游同时只允许 1 个生成，超出的排队。 */
export const DEFAULT_MAX_CONCURRENCY = 1
export const DEFAULT_MAX_QUEUE = 3
export const DEFAULT_QUEUE_COOLDOWN_MS = 1_000

/** 等上游开流时的空闲超时：沉默这么久才判死。不能用总时长超时。 */
export const DEFAULT_UPSTREAM_IDLE_TIMEOUT_MS = 120_000

/**
 * 聊天请求的最小间隔，单位毫秒。
 *
 * 两次聊天请求的开始时刻至少隔这么久。只管聊天请求，含 401 和网络重试。
 * 等名额时排队等，不拒绝请求。
 * 释放排队槽位不节流，它要及时发出。模型目录、令牌续期、令牌校验和登录换令牌
 * 也不节流。它们本身调用次数少。
 *
 * 用环境变量 `DEVECO_UPSTREAM_MIN_INTERVAL_MS` 覆盖，设为 `0` 关闭。
 */
export const DEFAULT_UPSTREAM_MIN_INTERVAL_MS = 1_000

/** 当前生效的聊天请求最小间隔（毫秒）。 */
export function upstreamMinIntervalMs(): number {
  return envNumber('DEVECO_UPSTREAM_MIN_INTERVAL_MS', DEFAULT_UPSTREAM_MIN_INTERVAL_MS)
}

/** exitSessionQueue 的等待上限：放槽位失败不该把队列卡住。 */
export const EXIT_QUEUE_GRACE_MS = 3_000
export const EXIT_QUEUE_TIMEOUT_MS = 5_000

/** 环境变量读取（空串视作未设置）。 */
export function envNumber(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : fallback
}

/** 环境变量里的列表（逗号分隔，去空）。 */
export function envList(name: string): string[] | undefined {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return undefined
  const items = raw.split(',').map(item => item.trim()).filter(item => item !== '')
  return items.length === 0 ? undefined : items
}
