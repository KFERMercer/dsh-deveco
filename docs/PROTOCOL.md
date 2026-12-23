# DevEco 协议笔记

这份文档记录插件依赖的上游事实，以及每个事实的出处。

事实来自两个可用实现：[deveco-code](https://github.com/WenYin-Community/deveco-code-linux) 的 `packages/opencode` 插件（持续同步官方 `develop` 的公开镜像），和 [opencode-deveco](https://github.com/wenyinos/opencode-deveco)。
最近一轮回移（backport）日期：2026-12-13（UTC），对应本地提交 `14ef27d..bd2963c`。
文档还和这两个仓库记录的线上响应做过交叉核对。

`src/config.ts` 是字面值的唯一出处。改路径或请求头时只改那里。
这份文档只解释原因：为什么是这个值，依据是哪次实测。

---

## 1. 端点

| 用途 | 方法 | 地址 |
|---|---|---|
| 登录页（浏览器打开） | GET | `https://cn.devecostudio.huawei.com/console/DevEcoIDE/apply?port=<port>&appid=1008&code=<32hex>` |
| `tempToken` 换 `jwtToken` | GET | `https://cn.devecostudio.huawei.com/authrouter/auth/api/temptoken/check?tempToken=…&site=CN&version=1.0.0&appid=1008` |
| 校验 `jwtToken`、续期、签发 `accessToken` | GET | `https://cn.devecostudio.huawei.com/authrouter/auth/api/jwToken/check`（请求头 `refresh`、`jwtToken`） |
| 模型目录 | GET | `https://cn.devecostudio.huawei.com/codeGenie/modelConfig?localVersion=0&pluginVersion=CLI.<version>` |
| credit 余额 | POST | `https://cn.devecostudio.huawei.com/codeGenie/credit/query`（无请求体） |
| 用量窗口（legacy 回退） | POST | `https://cn.devecostudio.huawei.com/sse/codeGenie/queryUsageQuota`（body `"{}"`） |
| 聊天（流式） | POST | `https://cn.devecostudio.huawei.com/sse/codeGenie/maas/v2/chat/completions` |
| 聊天（非流式） | POST | `https://cn.devecostudio.huawei.com/sse/codeGenie/maas/v2/no-stream/chat/completions` |
| 释放服务端排队槽位 | POST | `https://cn.devecostudio.huawei.com/sse/codeGenie/exitSessionQueue?modelId=<id>` |
| 登录成功和失败的落地页 | GET | `…/console/DevEcoCode/loginSuccess`、`…/loginFailed` |

只支持中国站。回调必须带 `siteId=1`。`nationalCode` 不是 `CN` 时，上游直接拒绝。

## 2. 登录

登录没有走 OAuth 2.0 的标准流程。没有 PKCE，没有 `client_secret`，没有 `response_type`。

浏览器打开登录页时，地址里带一个随机生成的 32 位十六进制 `code`。
登录页跳回 `http://127.0.0.1:<port>/callback?code=…&tempToken=…&siteId=1`。

回调服务接受两种请求：GET 查询参数，或表单编码的 POST 请求体。
服务只能绑定本机回环地址。服务还要核对回调返回的 `code`，它必须等于生成时用的值。

`temptoken/check` 返回纯文本。内容是原始 JWT。
`jwToken/check` 是同一个 GET 接口，校验和续期都走它。区别只在 `refresh` 头：
校验时是 `"false"`，续期时是 `"true"`。接口返回 JSON：

```jsonc
{ "status": true,
  "userInfo": { "accessToken": "…", "refreshToken": "…", "nationalCode": "CN", "realName": true } }
```

`accessToken` 有效期是 30 分钟。上游不返回有效期，这个数是实测值。
两个参考实现用的也是 30 分钟。`ACCESS_TOKEN_TTL_MS` 照这个值写。

身份信息只在 JWT 载荷里：`userId`、`userName`、`exp`、`iat`。
可选字段是 `nationalCode` 和 `isRealName`。
协议里没有昵称、头像、手机号、邮箱和套餐字段。

## 3. 聊天请求头

| 请求头 | 值 |
|---|---|
| `Authorization` | `Bearer <accessToken>` |
| `Content-Type` | `application/json` |
| `lang` | `cn` 或 `en`。`zh*` 与 `cn` 都归一化成 `cn`，其余缺省 `en` |
| `Chat-Id` | 32 位十六进制，每个会话稳定不变 |
| `Session-Id` | `ses_` 前缀共 28 个字符，由会话键哈希派生；客户端已给 `ses_` 形态时原样透传 |
| `x-deveco-session` | 和 `Session-Id` 相同 |
| `x-deveco-task` | 每轮新生成 `msg_` 前缀 id，必须和同轮的 `exitSessionQueue` 调用一致；客户端给了就透传 |
| `x-deveco-client` | `deveco-code@<上游版本>` |
| `x-deveco-project` | 40 位十六进制。入站头优先；其次环境变量 `DEVECO_PROJECT_ID`；都没有时取工作目录的 SHA1 |
| `x-deveco-agent` | 请求类型。缺省 `build`；客户端值只做一次百分号编码（先解码再编码，不双重编码） |
| `x-deveco-parent-session` | 透传，可选 |
| `User-Agent` | `deveco/<上游版本>`，和官方 CLI 一致；`accept-language` 不发 |
| `X-DevEco-Improvement-Enabled` | 仅当用户同意加入改进计划时发 `"true"` |

会话键取第一个用户消息的哈希，不取 `messages[0]`。

`messages[0]` 通常是系统提示，里面带日期和路径。
用它生成会话键时，每轮都会新建一个上游会话。
上游会因此返回 `403 New session request rate exceeded`。

`Session-Id` 超过 32 个字符会被直接拒绝。报错原文是
`SSE request header Session-Id is too long`。

会话标识的形态对齐官方 CLI（wenyinos v1.5.2 对官方 CLI 做 TLS 抓包核对得出）：
`Session-Id` 用 `ses_` 前缀、`x-deveco-task` 用 `msg_` 前缀，旧的 32 位十六进制
形态网关当前也接受。客户端给的标识先过一遍规范化：UUID 去掉连字符，
超长字符串取 `sha256()` 截断（会话键取 24 位十六进制填在 `ses_` 后面），
结果稳定可复现。`lang` 由客户端语言头归一化；DSH 的 pi-ai 链路不带语言头，
缺省用环境变量 `DEVECO_LANG`，再缺省就是 `en`。

服务端按 `(Session-Id, Chat-Id)` 保存排队状态。每轮结束都要调 `exitSessionQueue`。
成功、报错、中止都要调。释放调用有 3 秒硬上限，它卡住时不能拖住本地队列。
这个调用同样带官方形态的 `User-Agent`，session 与 task 头必须和本轮推理一致。

`x-deveco-client` 和 `User-Agent` 里的版本号是**上游官方 CLI 的发布版号**，
不是插件自己的版本。官方 CLI 在构建时注入 `DEVECO_VERSION`（发布脚本取
npm 上 `@deveco/deveco-code` 的 latest），发出去的就是那个号。
插件用 `DEVECO_UPSTREAM_VERSION` 对齐它，默认值是当前 latest。

## 4. 请求体规则

下面六条不守住，就会收到 400 或 403。

1. `developer` 角色不在上游的枚举里。改写成 `system`。
2. 上游忽略 `max_completion_tokens`。改成 `max_tokens`。
   数值按被请求模型在渠道声明的输出上限钳住，逐模型不同。
   如 GLM-5.3 为 32,000，DeepSeek-V4.1-Flash-1017 为 131,072。
   上游没声明的模型按 32,000 钳。
3. `tool_choice` 只接受 `"auto"`、`"none"`、`"required"` 三个字符串。
   传对象形式会让整个请求失败。
   要强制调用某个工具时发 `"required"`，并收窄 `tools` 数组，只留那个工具。
   工具不在声明列表里时，退回 `"auto"`。
4. `reasoning_effort` 只能发模型声明过的档位，或渠道接受的档位。

   GLM-5.3 声明的是 `low|high|max`，默认 `high`。
   插件先把用户选的档位吸附到最近的声明档位。吸附不到就丢弃这个字段。

   没有声明档位的模型走另一套规则。标准档位值原样发出。
   `none` 和 `off` 改成 `thinking: { type: "disabled" }`。

   `mass` 组的两个模型不声明档位表：
   `deepseek-v4.1-flash-1017` 和 `glm-5.2`。
   两者的 `thinking_mode` 都是 `"configurable"`，但没有 `reasoning_effort` 字段。

   2026-11-20 实测过线上接受的值。报错原文会把枚举原样打出来：

   | 模型 | 接受的 `reasoning_effort` | 有区别的档位 |
   |---|---|---|
   | `deepseek-v4.1-flash-1017` | `none, minimal, low, medium, high, xhigh, ultra, max` | `low, high, max` |
   | `glm-5.2` | `none, minimal, low, medium, high, xhigh, max`（没有 `ultra`，发了报 400） | `high, max` |

   两个模型都会折叠多余的值。DeepSeek 的折叠是：
   `minimal→low`，`medium/high/xhigh→high`，`ultra/max→max`。
   GLM-5.2 的折叠是：`low/medium→high`，`xhigh→max`。

   `reasoning_effort: "none"` 能真关闭思考。实测返回的 `reasoning_tokens` 是 0。
   不接受 `none` 的模型不能发这个值。发之前先确认模型声明。
   两个模型的默认档位都是 `high`。

5. 思考内容要显式索要：`chat_template_kwargs.enable_thinking: true`。

   不索要时，GLM 会把思考写进 `content`。
   正文里还会留一个孤立的 `</think>`。
   两个 `mass` 模型也接受这个参数，实测确认过。
   `"none"` 的优先级更高，能压过这个参数。关思考时 `reasoning_tokens` 仍是 0。

6. 纯文本模型收到图片会报 403。

   本轮有图片时改路由到视觉模型，并删掉 `tools` 和 `tool_choice`。
   视觉模型只会把工具调用当文本输出，不发结构化调用。
   只有历史记录里有图片时，原地把图片换成 `[图片]`，保持当前模型。

`deepseek-v4-flash` 曾能绕过目录直接调用。
2026-11-20 起它返回 `403 Invalid model`。插件已不再暴露这个模型。

### 上下文窗口和输出上限是两回事

`context_window` 是最多能输入多少 token。`output` 是单次回复最多输出多少 token。
窗口有 1M 的模型，输出也只有几万 token。这个上限照样生效。

关键在 pi-ai 的取数规则。它按这个顺序取输出上限：

`params.max_tokens ?? params.max_completion_tokens ?? model.maxTokens`

代码在 `openai-completions.js` 里。推理内容和正文共用这个额度。
兜底值给小了，长回复会在推理途中被截断。
用户会反复看到达到上限的提示，点继续也绕不过去。

所以模型描述里的 `maxTokens` 要写该模型声明的渠道上限，不要猜一个小数字兜底。
给所有模型套同一个上限也不行：DeepSeek 声明 131,072，套 32,000 一样会截断。
上游没给 `output` 时才写 `DEVECO_OUTPUT_CEILING`，也就是 32,000。
用户可用 `DEVECO_MAX_OUTPUT_TOKENS` 显式调低上限；它只能调低，不能超过模型的声明值。
上游还可能把 `output` 写成 `"32K"`。用之前先展开单位后缀。

## 5. 模型目录

同一个账号能拿到两份目录。差别只在请求参数 `pluginVersion` 的格式。
`CLI.<version>` 给一份，`deveco-code@<version>` 给另一份。版本号写什么不影响结果。
插件两路都发上游版本号（`DEVECO_UPSTREAM_VERSION`），和聊天请求头保持一致。
下面两份都是 2026-12-13 用同一账号实测的，只留目录解析用到的字段。

`pluginVersion=CLI.<version>` 返回 `body.version` 为 19 的目录。
里面只有一个 `mep` 组，`outer_models` 是空数组：

```jsonc
{ "code": 200,
  "body": { "version": 19, "inner_models": [{
    "group_name": "mep", "protocol": "openai",
    "task_default_model_map": {
      "small_model": "DeepSeek-V4.1-Flash-1017",
      "ui_verification": "Qwen3_5_397B_A17B_w8a8_single",
      "blacklist": "Qwen3_5_397B_A17B_w8a8_single" },
    "model_configs": [
      { "model_id": "DeepSeek-V4.1-Flash-1017", "thinking_mode": "on",
        "input_modalities": ["text", "image", "video"],
        "context_window": 1048576, "output": 131072,
        "reasoning_effort": "{\"level\":[\"low\",\"high\",\"max\"],\"default\":\"high\"}",
        "tool_call_mode": "tool_calls" },
      { "model_id": "GLM-5.3", "thinking_mode": "on",
        "input_modalities": ["text"],
        "context_window": 170000, "output": 32000,
        "reasoning_effort": "{\"level\":[\"low\",\"high\",\"max\"],\"default\":\"high\"}",
        "tool_call_mode": "tool_calls" },
      { "model_id": "Qwen3_5_397B_A17B_w8a8_single", "thinking_mode": "configurable",
        "input_modalities": ["text", "image"],
        "context_window": 32768, "output": 8192, "tool_call_mode": "none" }
    ] }] } }
```

`pluginVersion=deveco-code@<version>` 返回 `body.version` 为 41 的目录。
它带 `mass` 组和 6 组 `outer_models`。`mass` 组只有两个模型：

```jsonc
{ "code": 200,
  "body": { "version": 41, "inner_models": [{
    "group_name": "mass", "protocol": "inner",
    "task_default_model_map": {
      "harmony_os_act": "glm-5.2",
      "code_complete": "deepseek-v4.1-flash-1017",
      "inline_chat": "deepseek-v4.1-flash-1017",
      "page_generate": "deepseek-v4.1-flash-1017",
      "harmony_os_chat": "deepseek-v4.1-flash-1017",
      "smart_profiler": "deepseek-v4.1-flash-1017" },
    "model_configs": [
      { "model_id": "deepseek-v4.1-flash-1017", "thinking_mode": "configurable",
        "input_modalities": ["text"], "context_window": 1024,
        "tool_call_mode": "tool_calls" },
      { "model_id": "glm-5.2", "thinking_mode": "configurable",
        "input_modalities": ["text"], "context_window": 198,
        "tool_call_mode": "tool_calls" }
    ] }] } }
```

不带 `pluginVersion` 时，上游返回 HTTP 400。两份目录不重合，单用哪份都不全。
目录发现逐账号把两份都拉一次，再取并集。
其中一份失败时，错误只记进该账号的 `errors`，不影响另一份和其他账号。

`thinking_mode` 有三个值。`on` 是始终思考，`off` 是从不思考。
`configurable` 是默认开思考，可以用 `reasoning_effort` 调档位。
`configurable` 仍然是思考模型。`mass` 组的两个模型只发这个值。
它们不发 `reasoning_effort` 字段，但线上仍然接受这个参数。

`output` 可能是字符串，也可能是数字。
旧响应里 `reasoning_effort` 可能是纯数组，按 JSON 文本解析失败时再按数组认。
`task_default_model_map.blacklist` 用逗号分隔。名单里的模型要从目录里剔除。

响应体里还有 `body.outer_models`。每组是一个外部厂商：自己的 `url` 和 `protocol`。
实测有 6 组：Alibaba Cloud、DeepSeek、Z.ai、Anthropic、Gemini、OpenAI。
插件现在只服务 `inner_models`，`outer_models` 不解析。

对外 ID 是这样来的：`GLM-5.3` 显示为 `GLM-5.3-DevEco`。
加后缀是为了和智谱公版区分。发请求时仍用裸 ID，也就是 `GLM-5.3`。
`GLM-5.1` 的同名映射保留着。它现在不在任何一份目录里，老会话仍认这个名字。
其他模型不改名，原样透传。

## 6. 额度查询与签到

没有签到、积分或领取接口。没有接口能领出额度。协议里唯一的 sign 是 TMS
服务上的法律协议签名 `as.user.sign`。所以插件里的签到只做每日体检：
逐账号拉一次模型目录，证明凭证还活着。结果记进台账，算连续天数。
不要把签到改成“领取奖励”按钮。

额度查询有两个接口，定义在 deveco-code 的
`packages/opencode/src/stats/stats.ts`。

### credit 余额

```
POST /codeGenie/credit/query
Authorization: Bearer <accessToken>，lang: cn|en，Content-Type: application/json;charset=UTF-8，无请求体

200 → { "code": 200, "message": "success",
        "data": { "availableCredit": "12.30", "totalUsedCredit": "5.66",
                  "totalGrantedCredit": "18.00", "asOf": "…", "accountType": "INDIVIDUAL" } }
```

金额是字符串数字，展示精度 2。结算状态（与官方 `parseCredits` 一致）：

| 情形 | 状态 | 含义 |
|---|---|---|
| HTTP 404/501，或 `401` + `code: 124002` | `not_deployed` | 路由未部署形态；回退用量窗口 |
| `code: 409`（HTTP 为 200） | `disabled` | CreditDisabled，权益开关关；回退用量窗口 |
| HTTP 403（准入失败） | `ok`，余额 0 | 准入失败时结算为余额 0 |
| `code: 401` 或 `errorCode: 4016/5002` | `unauthenticated` | 需要重新登录 |
| 其他非 200 / `code≠200` / 无余额字段 | `unavailable` | 暂不可用，文案保留云端 `message` |

已结算结果（ok/not_deployed/disabled）缓存 30 秒。缓存按 token 区分。
同一 token 的并发查询只发一次。unauthenticated 和 unavailable 不缓存。
下一次查询必须重新发送。

### 用量窗口（legacy 回退）

```
POST /sse/codeGenie/queryUsageQuota，body "{}"
Authorization: Bearer <accessToken>，Chat-Id: 32 位十六进制，lang: cn|en

→ { "data": { "userHourly": {…}, "userWeekly": {…}, "userMonthly": {…} } }
每窗：{ enabled, periodHours, nextResetTime, usage: { <一键>: { total, used, remaining } } }
```

回退顺序以官方 `fetchQuota` 为准。credit 返回 ok、unavailable 或
unauthenticated 时，只用 credit 结果，不发窗口请求。只有 disabled 或
not_deployed 时才发窗口请求。窗口只作兜底。界面不同时显示两套数字。

### 聊天路径的 credit 错误

由 `error.type` 决定重试语义（deveco-code `provider/error.ts`），文案可缺省：

| type | 语义 |
|---|---|
| `CreditInsufficient` | credits exhausted，不重试，停号 |
| `CreditAccountNotFound` / `CreditAccountUnavailable` | AI credits unavailable，不重试，停号 |
| `CreditServiceUnavailable` | AI credit service unavailable，可重试 |

文案侧的契约标记是 `insufficient_credit`、`CreditExhausted` 和
`credits exhausted`。大小写和分隔符不敏感。纯中文文案（如“积分已耗尽”）
没有标记时，官方判为不匹配。无标记文案可能是其他系统的错误回显。
不能据此判定额度用尽。

### 本地处理

- 插件逐账号查询。credit 有余额时清除“额度用尽”标记。余额为 0 时标记用尽。
  窗口 `remaining` 为 0 时也标记，并用窗口的 `nextResetTime` 作恢复时刻。
- 两个接口都拿不到数字时，回退本地账本。本地窗口按重置整点划分，
  默认每日 08:00（用户 2026-10 实测，可用 `DEVECO_QUOTA_RESET_HOUR` 配置）。
  本地数字只记本机经手量。上游改了重置时刻时，
  以接口返回的窗口为准。
- `403 ModelServiceError` 和 `Full inference timed out` 表示服务端过载。
  账号额度没有用尽。不要把它们标记为额度用尽。
- 线上可达性尚未实测。官方代码预期，部分环境中网关会以
  `401 + code 124002` 拒绝 credit 请求（`not_deployed`），请求到不了服务。
  CN 网关是否已部署该路由，需要用真实账号验证。验证前，界面只呈现
  接口返回的状态。

## 7. 错误处理约定

这些语义不要改动。改任何一条之前先确认上游行为没变。

- `401`：先不要判凭证死亡。重试策略走完才算数：
  等 5 秒，刷新令牌，同一账号重试，最多 5 次。
  等待有用。新令牌在令牌服务里传播有延迟，马上重试常常还拿到旧状态。
  5 次都失败后，标记该账号需要重新登录，并停掉这次请求。
- `403 ModelServiceError` 或过载：换一个账号重试。
- `429`：队列或限流问题。换一个账号重试。
- `400`（或 `413`）且报错文本命中长度类模式（`too long`、`prompt length`、
  `maximum input length`、`context length`、`exceeds the context window`、
  `当前对话达到上下文容量上限`、`too many tokens` 等，清单见 `looksLikeLengthError`）：
  这是上下文超限。回复加上渠道上限提示，不要猜数值。
  提示报被请求模型自己的声明上限（如 DeepSeek 的 1M 上下文、131,072 输出）。
  拿不到该模型的声明值时只说超过渠道上限，不写数字。
  结构化溢出（`OverLimitRequestBody`）按下条改写，不走这一条的纯文本判定。
- 上下文超限在上游有固定形状，插件必须改写后上交：
  流式是 HTTP 200 + SSE error 帧（`error.type` 为 `OverLimitRequestBody`、`code` 为 `"400"`），
  非流式是 HTTP 400 同形错误体。文案是本地化的整句：
  `当前对话达到上下文容量上限，请稍后重试或创建新对话。`
  （英文版为 `This conversation has reached its limit. Try again later or start a new chat.`）。
  网关还可能在 `error.param.originalMessage` 里附英文细节（实际 token 数）。
  改写为 `type=invalid_request_error`、`code=context_length_exceeded`，文案保留原文；
  原文没有客户端可识别的英文短语时补一句 `Input exceeds the context window of this model.`
  （pi-ai 按文案判定溢出并触发自动压缩，只给中文或 `OverLimitRequestBody` 都认不出来）。
  归类为 `context` 后不换号：同一 prompt 对每个账号都超限，换号只会白试一圈。
  已知 gateway code（`insufficient_quota`、`invalid_prompt`、`server_is_overloaded` 等）优先于文案：
  错误体回显溢出文案不等于溢出，按它自己的 code 归类。
- `200` 响应也可能以带 `{"error":…}` 的 SSE 帧开头。
  先看第一帧。发现错误就当错误上报，不要让渲染层把 JSON 直接打出来。
  溢出帧不在第一帧时逐行改写后继续流（半行跨块到达要等拼完整再判），不能原样透传。
- 实名门禁只在推理分发前拦：账号存档明确未实名（`jwToken/check` 的 `realName` 为
  `false`）且复验仍未过时跳过，不拿上游不透明失败空转；可分发账号全被拦时回
  `400 invalid_request_error` 明确提示。复验查不到时按未确认同样跳过（有其他账号
  时静默跳过，全员如此时提示查网络）。存档未学到实名状态不拦。目录拉取与签到
  探测不经此门禁。
