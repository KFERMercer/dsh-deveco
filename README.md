# dsh-deveco

把华为 DevEco Code（CodeGenie MaaS）接入 DeepSeek Harness 的插件。

登录华为账号后，可以在 DSH 的对话窗口里使用 DevEco 的模型。插件支持多账号轮转、动态模型目录、每日签到和本机用量账本。

模型列表由上游 `codeGenie/modelConfig` 动态下发。登录后以实际返回为准。

> 本项目与华为、DeepSeek 无隶属关系。上游接口或额度变化可能导致插件失效。

## 功能

| 功能 | 说明 |
|---|---|
| 华为账号登录 | 浏览器授权和本机回环回调（`127.0.0.1:10101`、`34567` 至 `34570`）。不需要命令行工具，也不需要 API Key。 |
| 多账号管理 | 每个账号独立保存凭证和续期。卡片支持暂停、置顶、改备注、刷新凭证和删除。请求失败时自动换号重试。 |
| 动态模型目录 | 启动时和每小时从上游拉取一次，按账号取并集。可勾选只暴露部分模型。 |
| 思考强度 | 所有模型统一提供 Default、Low、Medium、High、Max 和 Off。Default 使用服务器默认值。 |
| 每日签到 | 每天对每个账号做一次体检，检查凭证和模型目录，记录结果与连续天数。 |
| 额度查询 | 逐账号查上游 credit 余额。未部署或未启用时回退小时、周、月用量窗口。显示额度用尽的账号。本地用量窗口只作兜底。 |
| 本机用量账本 | 记录请求数和 token 用量，按天、账号和模型聚合。 |
| 请求体适配 | 按上游六条规则重写请求：角色枚举、`tool_choice` 枚举、输出上限、思考档位、思考索要和视觉改路由。 |
| 并发与排队 | 上游每个账号只允许一个生成。插件自身 1 个并发、最多 3 个排队，超出返回 429。 |

## 安装

插件是 DSH bundle。从源码安装前先构建。完整步骤见 [INSTALL.md](INSTALL.md)。

- 本地目录（推荐）：克隆后执行 `pnpm install && pnpm build`，再把仓库目录的绝对路径填进插件页。
- npm：发布包已包含构建产物，可直接填 `dsh-deveco`。

```bash
git clone https://github.com/KFERMercer/dsh-deveco.git
cd dsh-deveco
pnpm install
pnpm build
```

装好后重启 DSH，在设置 → 插件 → DSH DevEco Connect 里登录。

<details>
<summary>开发者：一条命令装进本机 profile</summary>

```bash
pnpm build && pnpm deploy -- <profileDir>
```

`<profileDir>` 传正在运行的那个 DSH profile 的目录。脚本不替你猜，参数不能省。

`pnpm deploy` 把构建产物复制到你传入的 profile 目录。依赖写成 `file:./vendor/dsh-deveco`：

```
<profile>/vendor/dsh-deveco/          产物副本（构建产物、清单和文档）
<profile>/node_modules/dsh-deveco/    同一份副本
<profile>/package.json                "dsh-deveco": "file:./vendor/dsh-deveco"
```

脚本可重复执行，只覆盖有变化的文件。
</details>

## 使用

1. 登录：点“登录华为账号”，卡片显示华为登录链接。在浏览器打开链接，完成授权后回到卡片。只支持中国大陆站点（`siteId=1`）和中国大陆账号。
2. 选模型：在对话窗口底部的模型选择器里选择 DevEco 下的模型。带 `-DevEco` 后缀的是华为部署版，和智谱公版同名不同源。
3. 多账号：重复登录即可。卡片支持改备注、置顶（优先使用）和暂停（不参与轮转）。账号凭证失效时会标成“需重新登录”，不影响其它账号。
4. 签到：点“立即签到”。所有账号逐个体检，失败原因会留在卡片上。

## 思考强度

模型选择器旁的档位分两种来源：

- Default：不发送 `reasoning_effort`，使用服务器默认值。
- 上游声明了档位的模型（如 GLM-5.3、DeepSeek-V4.1-Flash-1017）：直接使用声明的档位（Low、High、Max），默认档取声明的 `default`。声明里没有 `none`，这类模型没有 Off。
- 没声明档位的模型：使用固定档位 Low、Medium、High、Max 与 Off，默认选 Default（不发送 `reasoning_effort`，走服务器默认值），以便逐个切换测试。

## 额度

DevEco 有额度查询接口。插件逐账号查询。优先查 credit 余额
（`POST codeGenie/credit/query`）。credit 未部署或未启用时，查用量窗口
（`POST sse/codeGenie/queryUsageQuota`）。窗口返回小时、周、月的剩余量
和下次重置时间。卡片显示：

- 上游额度：每个账号的 credit 余额、已用和总额。credit 不可用时，改为各窗口的剩余量。这一行在点“刷新额度”后出现。
- 额度用尽标记：上游拒绝时（`403 UserRateLimit`、`FreeUsageLimitError`、credit 的 `CreditInsufficient` 或限流 429）标记对应账号。下一次查询有余额，或请求成功时，清除标记。服务过载（`ModelServiceError`、`Full inference timed out`）不算额度用尽。
- 本窗口本机用量：经本插件发出的 token 数。它不包含其他设备或 IDE 的用量，不等于账号总额度。
- 本地窗口与倒计时（兜底）：上游数字暂时拿不到时，按本地重置整点（默认每日 08:00）划分窗口。

“刷新额度”向每个账号发一次查询，结果写回状态。查询不会产生额度。

## 配置项

| 键 | 默认 | 说明 |
|---|---|---|
| `enabledModels` | `[]` | 模型选择器里允许出现的模型 id。空表示全部。 |
| `showSidebarPanel` | `false` | 侧边栏图标列里的入口。图标列是共用资源，默认不占。 |
| `showSettingsEntry` | `true` | 设置左侧导航里的入口。 |
| `autoCheckin` | `false` | 每天自动签到。启动 30 秒后一次，之后每 6 小时检查，一天只签一次。 |
| `maxConcurrent` | `1` | 同时打到上游的生成数。上游每个账号只放 1 个。 |
| `maxQueue` | `3` | 本地排队上限，超出返回 429。 |

环境变量：

- `DEVECO_VISION_MODEL`：视觉模型 id。
- `DEVECO_TOOL_IMPROVEMENT=1`：上报开关。
- `DEVECO_LANG`：发给上游的语言（`cn` 或 `en`）。聊天、credit 查询和用量窗口共用。DSH 链路不带语言头，默认 `en`。
- `DEVECO_PROJECT_ID`：发给上游的项目 id。缺省取进程工作目录的 SHA1（40 位十六进制）；入站的 `x-deveco-project` 头优先于它。
- `DEVECO_MAX_CONCURRENCY`、`DEVECO_MAX_QUEUE`、`DEVECO_QUEUE_COOLDOWN_MS`：并发与排队参数。
- `UPSTREAM_IDLE_TIMEOUT_MS`：上游空闲超时。
- `DEVECO_UPSTREAM_MIN_INTERVAL_MS`：聊天请求的最小间隔，单位毫秒。默认 `1000`，两次聊天至少隔 1 秒。设为 `0` 关闭。只管聊天请求，含失败重试。等名额时排队等，不拒绝请求。释放排队槽位不受影响，它要及时发出。模型目录、令牌续期、令牌校验和登录换令牌也不受影响。
- `DEVECO_MAX_OUTPUT_TOKENS`：把单次输出上限强制调低。未设置时按各模型的渠道声明上限发送（无声明的模型默认 32,000）。设置后只能调低，不能超过模型声明值。
- `DEVECO_REFRESH_SKEW_MINUTES`：令牌提前续期阈值，默认 10 分钟。
- `DEVECO_QUOTA_RESET_HOUR`：本地账本的窗口重置小时，默认 `8`。只影响兜底窗口。上游窗口以接口返回的 `nextResetTime` 为准。
- `DSH_HOME`：插件数据目录，默认 `~/.dsh`。

### 令牌续期策略

`accessToken` 默认有效期为 30 分钟。插件在每次取号发请求前检查剩余寿命。

- 剩余 10 分钟以上：直接使用。
- 剩余不足 10 分钟（包括没有到期时间和已过期）：先静默刷新，再发请求。
- 刷新被上游明确拒绝（JWT 过期或 401）：等 5 秒，刷新令牌，重试同一个账号，最多 5 次。仍失败时标记该账号需要重新登录，并停止本次推理。
- 刷新因网络抖动失败：冷却 30 秒，不标记账号失效。现有令牌未过期时继续使用。

插件区分两类失败。上游明确拒绝（HTTP 401/403，或响应体中的 errorCode 4016、invalid accessToken）才算需要重新登录。超时、连接重置和 5xx 视为暂时失败，冷却后重试。

401 后等 5 秒再刷新，因为令牌服务有短暂传播延迟。`accessToken` 只有 30 分钟，长回合中途过期很常见，续期后可以继续。

### accessToken 寿命估计

上游不返回 `accessToken` 有效期（token 不透明，响应中没有 `expiresIn`），插件根据实际 401 行为估计寿命。

- 上界样本：令牌签发后 N 分钟被上游 401 拒绝，真实寿命约为 N 分钟。累计 2 个样本后取中位数，覆盖默认值。
- 下界样本：令牌活得比当前估值久，且上游正常接受，则抬高估值。
- 没有样本时使用默认 30 分钟。

提前量取估计寿命的三分之一，限制在 2 分钟至 10 分钟。每个账号 5 分钟内最多主动刷新 1 次。401 恢复、剩余不足 60 秒、估计寿命短于闸门时自动放行。可用 `DEVECO_REFRESH_SKEW_MINUTES` 强制指定提前量。

同一账号的刷新单飞。有请求在跑时，后台巡检会挂起刷新，请求结束后补刷。现有令牌未过期时请求直接使用，只有真的过期才最多等 10 秒（`AUTH_WAIT_FOR_REFRESH_MS`）。

估计结果写入账号文档（`ttlSamplesMs`、`workingAgeMs`），卡片账号行和体检的 `auth-ttl` 会显示，例如“令牌寿命约 22 分钟（learned，3 个样本）”。

后台每 5 分钟巡检一遍，提前续期快过期的账号。正在被请求使用的账号会跳过。

## 数据落在哪

| 文件 | 内容 | 权限 |
|---|---|---|
| `~/.dsh/.deveco-accounts.json` | 多账号凭证（含 `jwtToken`） | `0600` |
| `~/.dsh/.deveco-checkin.json` | 签到台账（按天和账号） | 默认 |
| `~/.dsh/.deveco-usage.json` | 本机用量账本 | 默认 |
| `~/.dsh/.deveco-refresh.log` | 续期、登录和签到失败的原因（1 MB 截断） | `0600` |
| `~/.config/deveco/country.region.xml` | 国家或区域标记（与 DevEco Studio 共用格式） | `0644` |

凭证以明文保存在 `0600` 权限的文件里。不要把 `.deveco-accounts.json` 提交到任何仓库。

## 排障

- 卡片一直显示“读取中”：宿主 WebServer 没启动，或 `/api/deveco/status` 被拦截。卡片只接受带 DSH 登录态的请求；匿名请求仍要求 `Host` 和 `Origin` 都是回环地址。远程访问时先确认已登录 DSH。
- 登录链接打开后卡片一直等待：回调端口被占用。查看 `~/.dsh/.deveco-refresh.log`，其中会记录 `login failed (...)`。也可以使用“粘贴 jwtToken”。
- 模型目录为空：上游没有返回模型，或还没登录。点“刷新模型”查看账号级错误。
- 对话报 401 或提示“API 密钥无效”：先看卡片“体检”的 `recent-failures`。它会列出最近 5 次失败的时间、类型、状态码和消息。常见原因有网络抖动（`network`，插件会原地重试 2 次）、额度用尽（`403 UserRateLimit`）和令牌被拒（连续 5 次才判定需要重新登录）。
- 对话报 `context`：请求超过渠道上限。插件会把输出上限钳到该模型的渠道声明值（如 GLM-5.3 为 32,000 tokens，DeepSeek-V4.1-Flash-1017 为 131,072 tokens），上下文需要靠会话压缩。报错提示会写明被请求模型的声明上限。
- 回答中途提示“已达到输出 token 上限”：这是单次输出上限（`max_tokens`），不是上下文窗口。推理内容和正文共享这个额度，长推理会在中途达到上限。插件按该模型的渠道声明上限发送请求，可用 `DEVECO_MAX_OUTPUT_TOKENS` 调低，不能超过模型声明值。不够用时可以分段发送“继续”。体检的 `output-ceiling` 会显示最近一次请求的 `max_tokens`。
- 模型选择器里没有 DevEco：卡片底部的“体检”会指出未通过的检查项。`provider` 为 false 时，通常是构建产物没更新（重新执行 `pnpm build`），或者 DSH 没重启。

## 原理

```
DSH / pi-ai ──OpenAI──▶ 本机回环 shim ──DevEco 协议──▶ cn.devecostudio.huawei.com
                              │
                              ├─ 选号（账号池）→ 解析凭证（必要时静默续期）
                              ├─ 请求体适配（normalize.ts）
                              ├─ 注入 Session-Id、Chat-Id、x-deveco-task 等请求头
                              ├─ 流式和非流式走两条路径
                              └─ 结束后 POST exitSessionQueue 释放服务端排队槽位
```

上游接口细节（端点、必需请求头、六条请求体规则和错误语义）见 [`docs/PROTOCOL.md`](docs/PROTOCOL.md)。修改转发逻辑前先读这份文档。

## 开发

```bash
pnpm typecheck   # 宿主侧和浏览器侧两套 tsconfig
pnpm test        # vitest，纯函数为主，不访问真实上游
pnpm build       # tsdown 和 wrap-client，CSS module 会生成 .d.ts
```

约定见 [`AGENTS.md`](AGENTS.md)。

## 免责声明

本插件与华为、DeepSeek 均无隶属关系，供个人学习与自用。使用它可能违反上游服务条款。账号风险、额度变化和接口失效由使用者自行承担。请勿用于商业分发或转售。
