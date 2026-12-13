# 安装

这个插件是一个 DSH bundle：一个 npm 包和一份 `cordis.patch.yml`。DSH 插件管理器把它装进 profile。装好后重启 DSH，在“设置 → 插件”里可以看到它。

## 方式一：按本地目录安装（推荐）

```bash
git clone https://github.com/KFERMercer/dsh-deveco.git
cd dsh-deveco
pnpm install && pnpm build
```

然后在 DSH 里安装这个目录：

- 在 DSH 界面打开侧边栏的“插件”页。点“添加插件”，填入这个目录的绝对路径。例如 `E:\codes\project_about\codecli2apis\dsh-deveco`。插件管理器接受绝对路径、npm 包名和压缩包。绝对路径会把依赖记成 `link:<该目录>`。之后改代码只需执行 `pnpm build`，再重启 DSH。
- 面向 agent：调用 `plugin_manager` 的 `install_bundle`，`target` 传同一个绝对路径。

装好后重启 DSH。没有开启热更新（HMR）时，运行中的组合不会自动更新。

## 方式二：从 npm 安装（发布之后）

```bash
npm publish          # 由包维护者执行一次
```

在插件页搜索 `dsh-deveco`，或直接填 `dsh-deveco`（可带版本，例如 `dsh-deveco@0.1.0`）。npm 包包含构建产物，可以直接安装。发布前确认：

```bash
pnpm build
npm pack --dry-run   # 检查包里确实有宿主与客户端构建产物
```

## 本机开发：一条命令装进 profile

`pnpm deploy` 把构建产物复制到你传入的 profile 目录。依赖写成 `file:./vendor/dsh-deveco`。重启 DSH 后生效。

`<profileDir>` 传正在运行的那个 DSH profile 的目录。参数不能省。

```bash
pnpm install && pnpm build && pnpm deploy -- <profileDir>
```

```
<profile>/vendor/dsh-deveco/          产物副本（构建产物、清单和文档）
<profile>/node_modules/dsh-deveco/    同一份副本，宿主立刻可解析
<profile>/package.json                "dsh-deveco": "file:./vendor/dsh-deveco"
```

两种安装方式的依赖写法不同：

| 依赖 | 插件文件位置 | 风险 |
|---|---|---|
| `link:<checkout>`（插件页按目录安装） | 仓库里 | 仓库被 `git clean` 或误删，或跟着 junction 递归删除，下次启动会报 `cannot resolve profile bundle`。 |
| `file:./vendor/dsh-deveco`（`pnpm deploy`） | profile 内 | 仓库改动不影响插件。升级时重新执行 `pnpm build && pnpm deploy -- <profileDir>`。 |
| `0.1.0` 之类版本号 | profile 内 | 包未发布到 npm 时，插件页的 pnpm 操作会报 `ERR_PNPM_FETCH_404` 并回滚。 |

两种方式可以互换。先用插件页安装（`link:`），再执行一次 `pnpm deploy -- <profileDir>`，依赖就会改成 `file:`。

## 装完怎么验证

1. 插件页出现 `DSH DevEco Connect`，状态为启用，没有报错。
2. 设置 → 插件 → DSH DevEco Connect 能打开卡片，包含四个页签：账号、模型、额度 · 签到、显示。
3. 卡片底部点“体检”，`provider` 一项应通过。它表示 `deveco` provider 已注册到宿主模型层。失败时检查构建产物是否已更新，或 DSH 是否重启。
4. 登录华为账号后，对话窗口底部的模型选择器应出现 `DevEco` 分组。模型以实际目录为准。

命令行也可以查看状态。把端口换成你的 GUI 端口：

```bash
curl http://127.0.0.1:58852/api/deveco/status
```

## 升级

- 方式一（link 安装）：`git pull` 后执行 `pnpm build`，再重启 DSH。
- 方式二（npm）：在插件页的版本列表里点“更新”。

## 卸载

在插件页点“移除”。这会清除 `package.json` 依赖和 `dsh.profile.bundles` 里的条目。凭证和台账不会删除，位置见 README 的“数据落在哪”一节。

## 常见问题

| 现象 | 原因 |
|---|---|
| 插件页显示“未运行 / 无法加载” | 构建产物不存在或没构建完。执行 `pnpm build`。 |
| 插件页能打开，但没有“账号管理”卡片 | 安装包没有构建产物，或 DSH 没重启。先执行 `pnpm build`，再按目录重新安装。 |
| 装完没反应 | 没重启 DSH。没有开启热更新（HMR）时，组合包只在启动时读取。 |
| 添加时提示 `already-installed` | 包已在 profile 依赖里。先移除，再添加。 |
| 添加时提示 `not-a-bundle` | 安装对象不是 bundle，缺少 `dsh.bundle.patch`。 |
| 登录后模型选择器没有 DevEco | 卡片“体检”的 `provider` 项会显示注册状态。 |
