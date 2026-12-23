# dsh-deveco 开发约定

给在本仓库改代码的 agent 和开发者看。用户文档见 `README.md`。
上游协议事实见 `docs/PROTOCOL.md`。

## 常用命令

```bash
pnpm typecheck   # 两套 tsconfig 都要跑：宿主侧和浏览器侧
pnpm test
pnpm build
pnpm deploy -- <profileDir>   # profileDir 必填
node scripts/smoke-apply.mjs   # 离线验证路由、provider 注册和门禁
```

`pnpm deploy` 把 `lib/` 复制到 `<profileDir>/vendor/dsh-deveco/`。
`package.json` 里写 `"dsh-deveco": "file:./vendor/dsh-deveco"`。
脚本同步一份到 `node_modules/`，只覆盖有变化的文件。
不要改用 `link:`，也不要用版本号。`link:` 依赖 checkout 路径，路径没了会解析失败。
版本号没有发布到 npm，插件页安装时会报 404 并回滚。

**不要在 Windows 上用 `Remove-Item -Recurse` 删 junction 或符号链接。**
它会跟进目标并删除内容。脚本用 `rmdirSync` 只删链接本身。

**改了宿主侧代码要重启 DSH。** 宿主模块不会热载。
客户端产物走 `dsh-client-hmr` 自动更新，不用重启。
重启后行为没变，先确认重新跑过 `pnpm build`。

没有全局 `pnpm` 时，用宿主运行时带的 `pnpm.mjs`（在 `~/.dsh/dsh-runtimes/` 下找）。

## 代码结构

```
src/config.ts                 上游端点、请求头和上限，字面量只放这里
src/auth.ts, ttl.ts           凭证、多账号、续期和有效期学习
src/login.ts                  浏览器授权，回环回调只绑 127.0.0.1
src/catalog.ts, discovery.ts  模型目录的拉取、合并、过滤和兜底
src/account-pool.ts, queue.ts, throttle.ts  选号、并发闸门和请求节流
src/normalize.ts              请求体六条硬规则，纯函数
src/upstream.ts               请求头、路径、错误归类和用量抽取
src/shim.ts                   回环 HTTP 服务：选号、重试、透传和记账
src/adapter.ts, index.ts      pi-ai provider 和组装入口
src/usage.ts, quota.ts, checkin.ts  用量账本、额度窗口和签到体检
src/web-status.ts, loopback.ts      状态路由和回环检查（shim 共用）
src/settings.ts, version.ts  设置表单注册、命名空间解析和构建版本号
src/client/*                  浏览器侧卡片和侧边栏页
```

## 约定

- 纯 ESM。相对导入带 `.ts` 后缀，如 `from './config.ts'`。打包用 tsdown。
- 客户端只能 import 类型（`import type`）。纯常量自己复制一份，不要运行时 import 宿主模块。运行时 import `web-status.ts` 会把 `node:http` 和 `pi-ai` 带进浏览器包。
- resolved profile 由 `adapter.ts` 手工拼，不走宿主 `resolveProfiles()`。必填字段要写全（图片预算在 `DEVECO_IMAGE_BUDGETS`），类型直接标 `ResolvedPiAiProviderProfile`，不要用 `as unknown as`。缺 `requestImageBudgetCount` 会算出 `NaN`，贴图报 `INVALID_ATTACHMENT_REF`。devDeps 里宿主侧的 `@deepseek-ai/dsh-*` 用 `0.4.0-alpha.1`，与 `engines.dsh` 的下界 `0.3.0-rc.1` 保持一致的可运行范围（peer 范围 `>=0.3.0-rc.1 <0.6.0`）。
- 每个 `(kind, path)` 只能注册一次。同一路径的不同方法共用一个 handler。重复注册会抛 duplicate route，后面的注册会被跳过。
- 状态路由接受宿主已认证的 `peer`；匿名请求仍要过回环检查：`hostIsLoopback` 和 `originIsLoopback`。shim 全部走回环检查。写操作还要检查 `content-type: application/json`。
- 状态文档里只放账号名、时间戳和状态。令牌不进浏览器。
- 新增 CSS 类名后，先跑 `pnpm build` 生成 `.module.css.d.ts`，再跑 typecheck。
- `maxTokens` 是单次输出上限，不是上下文窗口。请求没带 `max_tokens` 时，pi-ai 直接拿它当上限。推理和正文共用这个额度，给小了会在推理中途截断。上限按模型声明取（`modelOutputCap`：目录声明优先，没声明才用 `DEVECO_OUTPUT_CEILING` 32K），不要给所有模型套同一个上限；`DEVECO_MAX_OUTPUT_TOKENS` 显式设置时只能调低。
- 思考档位：上游声明了档位的模型用声明（`discovery.ts` 的 `parseDeclaredThinking` 解析 `reasoning_effort` 的 level/default，吸附到声明档；声明无 `none` 时不提供 Off）。没声明的模型用本地固定档位（`FIXED_THINKING`：low/medium/high/max + Off，档位保留供切换测试），但默认选 Default（不发送 `reasoning_effort`，走服务器默认）。`none` 不能被 `snapEffort` 吸成 `low`。`normalizeReasoningEffort` 对 off 和 none 单独处理。
- 签到是每日体检。上游没有领积分的接口，见 `docs/PROTOCOL.md` 第 6 节。
- 额度走上游查询。优先查 credit 余额（`codeGenie/credit/query`）。未部署或未启用时，查 `queryUsageQuota` 窗口。回退顺序见 `docs/PROTOCOL.md` 第 6 节，不得调换。两个接口都拿不到数字时只显示本地用量，不显示编造的剩余额度。
- 续期要单飞并带代际。`refreshToken` 只能用一次，并发刷新会让账号进入 stale。
- 续期时机在取号发请求前。`accessToken()` 每次检查剩余寿命，低于 `DEVECO_REFRESH_SKEW_MINUTES`（默认 10 分钟）就先刷新再返回。不要改成过期后补救。网络失败只冷却 30 秒，不标 stale。只有上游明确拒绝（JWT 过期或 401）才算需要重新登录。
- `accessToken` 的有效期靠 `src/ttl.ts` 学。上界样本是签发后被 401 的时间，下界样本是活得更久仍被接受的时间。提前量取 TTL/3，夹在 2 到 10 分钟。主动刷新有 5 分钟闸门（`shouldRefresh`）。401 恢复、剩余不到 60 秒、TTL 短于闸门时必须放行。闸门只能写在 `accessToken()` 里，不能写进 `refresh()`，否则 401 重试拿不到新令牌。
- 有在飞请求的账号不换令牌。后台巡检先记待办，`shim` 的 `onAccountIdle` 在槽位归零时补刷。请求路径有旧令牌就用旧的，真过期才最多等 10 秒（`AUTH_WAIT_FOR_REFRESH_MS`）。旧令牌仍有效时不要加等待。
- 401 时等 5 秒，刷新后再重试，最多 5 次（`shim.ts` 的 `AUTH_RETRY_*`）。长回合中途令牌过期很常见，不要改成立刻判死。测试里用 `DEVECO_AUTH_RETRY_DELAY_MS` 把等待压到几毫秒。
- 上下文溢出认 `error.type=OverLimitRequestBody` 与本地化上限文案（判定顺序：type → 已知 gateway code → 文案），流式逐行改写、非流式改写错误体成 `context_length_exceeded`；文案必须带 pi-ai 能识别的英文短语（原文没有时补 `Input exceeds the context window...`），归类 `context` 不换号。细节见 `docs/PROTOCOL.md` 第 7 节。
- 聊天请求头对齐官方 CLI 形态（`docs/PROTOCOL.md` 第 3 节）：UA 为 `deveco/<version>`，`Session-Id` 用 `ses_` 前缀、`x-deveco-task` 用 `msg_` 前缀，`x-deveco-project` 常发（入站头 > `DEVECO_PROJECT_ID` > 工作目录 SHA1），`x-deveco-agent` 缺省 `build` 且只编码一次。常量都在 `config.ts`，helper 有 `devecoLanguage` / `defaultProjectId` / `encodeAgentName`（+ `upstream.ts` 的 `upstreamSessionId` / `newUpstreamTaskId`）。控制面（登录、续期）还用浏览器 UA，不在此列。
- 失败时不覆盖真实错误。`shim.ts` 只有在没有账号被试过时才报 `no usable DevEco account`。其他情况保留第一次的错误。
- 连接层失败先原地重试（`NETWORK_RETRY_MAX`）。只有一个账号时换号等于失败。
- 失败记进 `stats.recentFailures` 滚动列表（`/doctor` 的 `recent-failures`）。只留最后一次，几分钟前的故障就查不到了。
- 每轮结束要在 `finally` 里调 `exitSessionQueue`。漏了会一直占服务端排队名额。

## 测试

- 只测纯函数和本地状态机。
- 需要打网络时给 `globalThis.fetch` 打桩，并在 `finally` 里还原。
- 每个 spec 用 `mkdtempSync` 建自己的临时目录，`afterEach` 里删除，不碰真实用户数据。

## 发布

用户没说推 GitHub 或发版时，只做到 typecheck、test、build、deploy。
不要自行 `git push`、打 tag、建 Release 或 `npm publish`。
