# Changelog

## Unreleased

- **DSH 兼容范围放宽到 0.3.0 ~ 0.5.0**：新增 `engines.dsh`（`>=0.3.0-rc.1 <0.6.0`）
  作为兼容性判据，`@deepseek-ai/dsh-*` peer 范围同步放宽，覆盖 0.4.x 与 0.5.x。
  原先的上界 `<0.4.0-0` 会拒绝 0.4.0-alpha.1，插件在 0.4 上被判为不兼容。
- **开发依赖对齐 DSH 0.4.0-alpha.1**：宿主侧 `@deepseek-ai/dsh-*` devDeps 升到
  `0.4.0-alpha.1`；`@deepseek-ai/cordis` 与 `@deepseek-ai/schemastery` 对齐到宿主实际
  版本（`~4.2.2-alpha.3` / `~3.20.2-alpha.3`）；`@earendil-works/pi-ai` 升到 `^1.11.0`。
- **客户端注入换包**：`@deepseek-ai/dsh-client-ui-settings-plugins` 在 0.4 已不存在，
  `settings.section` 槽位改由 `@deepseek-ai/dsh-client-ui-settings` 提供，inject、
  类型引用与打包外部化列表一并替换。

## 0.1.6

- **修复贴图失败**：resolved profile 写入 0.3.x 必填的图片预算字段
  `requestImageBudgetCount`（14）、`maxRequestImages` 和 `imageOffloadCountQuantum`，
  每图上限用 `maxImageBytes`。缺 `requestImageBudgetCount` 时，每图预算算出 `NaN`，
  贴图报 `Image request maxImageBytes must be a positive integer.`
  （`INVALID_ATTACHMENT_REF`）。
- **开发依赖 0.3.x**：宿主侧 `@deepseek-ai/dsh-*` devDeps 用 `0.3.0-rc.1`，
  `@earendil-works/pi-ai` 用 `^1.9.0`，与运行中的宿主一致。

## 0.1.5

- **DSH 0.3.x 兼容**：`@deepseek-ai/dsh-*` peer 依赖范围改为 `>=0.3.0-rc.1 <0.4.0-0`，
  在 0.3.0-rc.1 上无需版本豁免即可加载。

## 0.1.4

- **模型目录完全由上游驱动**：启动与每小时从 `codeGenie/modelConfig` 逐号拉取，并把两种
  `pluginVersion` 变体返回的目录取并集。目录里没有的模型不会出现在选择器里。
- **思考档位改用上游声明**：声明了档位和默认值的模型按声明提供（GLM-5.3 与
  DeepSeek-V4.1-Flash 都是 `Low / High / Max`），没声明的模型继续用本地固定档位与 Default。
- **请求头对齐官方 CLI**：`User-Agent` 为 `deveco/<版本>`，`Session-Id` 用 `ses_` 前缀，
  `x-deveco-task` 用 `msg_` 前缀，并带上 `x-deveco-project` 与 `x-deveco-agent`。
- **额度直接查上游**：新增 credit 余额查询（`codeGenie/credit/query`），未部署或未启用时
  回退 `queryUsageQuota` 的小时/周/月窗口；卡片按账号显示上游余额，「刷新额度」不再
  探测模型目录。
- **上下文溢出可自动压缩**：上游的 `OverLimitRequestBody` 改写成 `context_length_exceeded`
  （流式逐行改写，非流式改写错误体），客户端据此压缩而不是直接报错。
- **输出上限按模型**：`max_tokens` 取模型声明的输出上限，不再让所有模型共用同一个值。
- **聊天请求节流**：全局任意两次聊天请求至少间隔 1 秒，减少撞上游限流。
- **实名门禁**：分发前复验存档里「未实名」的账号；确认未实名或查不到时跳过该账号并
  给出对应提示，不再让请求白跑一次上游。
- **界面调整**：登录卡片直接显示华为登录链接；去掉写死的模型副标题；移除对话输入框
  下方的 DevEco 状态行与 `showDock` 配置项（**不兼容**）。
- **部署脚本**：链接检测只比路径最后一层，`~/.dsh` 本身是符号链接时不再误判成 junction。

## 0.1.3

- **思考强度按模型给**：DeepSeek V4.1 Flash 显示 `Low / High / Max`，GLM-5.2 显示
  `High / Max` —— 上游会折叠同义档（DeepSeek `minimal→low`、`medium/high/xhigh→high`、
  `ultra/max→max`；GLM-5.2 `low/medium→high`、`xhigh→max`），只列有区别的档位。
- **默认 High**（两个模型都是），DSH 选择器会预选它，而不是依赖上游默认值。
- **新增 Off**：发 `reasoning_effort: none`，实测 `reasoning_tokens` 归零。只对实测接受
  该值的模型显示 Off。
- **修掉假档位**：`reasoning=true` 但没有档位表的模型（如只声明 `thinking_mode: on` 的
  GLM-5.1）不再被 pi-ai 当作「支持 Off/Minimal/Low/Medium/High」而在选择器里显示一堆
  它根本不能用的档位。
- **移除失效的隐藏模型**：`deepseek-v4-flash` 在内层通道已回 `403 Invalid model`，
  不再出现在模型选择器里。

## 0.1.2

- **思考强度**：上游内层模型只声明 `thinking_mode: "configurable"`（不声明档位），以前被当成非思考模型，
  DSH 的模型选择器里没有思考档位。现在 `configurable` 也算思考模型，并为 `glm-5.2`、
  `deepseek-v4.1-flash-1017` 与隐藏模型 `deepseek-v4-flash` 补上实测可用的档位
  （`minimal|low|medium|high|xhigh|max`）。上游自己声明档位的模型（GLM-5.3 的 `low|high|max`）仍以声明为准。
  不提供 Off：未选择档位时不发 `reasoning_effort`，保持上游默认。

## 0.1.1

- **安装**：构建产物 `lib/` 随仓库提交。GitHub（`github:KFERMercer/dsh-deveco`）与本地目录安装均无需再自行构建；
  修复了此前从 GitHub 安装后宿主加载 `lib/index.mjs` 失败、插件页没有「账号管理」卡片的问题。

## 0.1.0

首个版本：把 DevEco Code（CodeGenie MaaS）接入 DeepSeek Harness。

- **华为账号登录**：浏览器授权 + 本机回环回调；也支持直接粘贴 `jwtToken`。
  只支持中国站（`siteId=1`）与中国大陆账号。
- **多账号管理**：账号文档（`~/.dsh/.deveco-accounts.json`，`0600`）、单账号单飞续期、
  暂停/置顶/备注/删除、失败自动换号重试。
- **动态模型目录**：`codeGenie/modelConfig`，启动与每小时各拉一次，按账号取并集；
  支持勾选只暴露部分模型；`GLM-5.1-DevEco` / `GLM-5.3-DevEco` 对外命名。
- **每日签到**：DevEco 没有积分/领取接口，因此签到是每天一次的真实体检
  （逐号拉模型目录、留档、算连续天数、凭证被拒直接标记需重新登录）。
- **额度窗口**：上游没有额度查询接口，因此不显示「剩余额度」；改为按上游重置时刻
  （默认每日 08:00，`DEVECO_QUOTA_RESET_HOUR` 可覆盖）划分窗口，显示重置倒计时、
  本窗口本机用量，并在上游真的拒绝（`403 UserRateLimit` / `FreeUsageLimitError` / 429）
  时把账号标成「额度用尽」，窗口一换自动作废。「刷新额度」按钮重新探测账号可用性，
  不会让额度变多，卡片上写明了这一点。服务过载不计入额度用尽。
- **本机用量账本**：请求数 / 输入输出 token，按额度窗口、账号、模型聚合。
- **请求体适配**：角色枚举、`tool_choice` 枚举、输出上限钳制、思考档位吸附、
  显式索要思考内容、纯文本模型的视觉改路由。
- **并发与排队**：上游每账号 1 并发；本地 1 在飞 + 最多 3 排队 + 入场冷却，超出 429。
- **界面**：设置卡片（账号 / 模型 / 签到 / 显示四个页签）、对话底部状态行、
  可选的侧边栏入口与设置导航入口；中英文文案。
