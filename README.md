# WorkBuddy Connect（个人 fork）

> **关于本仓库**：这是 [luoxh8/workbuddy-connect](https://github.com/luoxh8/workbuddy-connect)
> 的个人 fork，上游代码按 MIT 协议保留原作者署名（见 `LICENSE` / `NOTICE.md`）。
> 本 fork 在补充「WorkBuddy 5.12.x 版本化安装导致 `signed-out` 误报」排错说明的基础上，
> 陆续加入了 account pool、虚拟设备指纹、global 支持、模型显示别名（`模型名 · x倍率`）
> 等改动，并从上游 `dsh-workbuddy-connect` 同步了错误分类、积分读取、CN 网关覆盖等修复；
> 功能细节与版本历史见 `CHANGELOG.md`。

[![npm](https://img.shields.io/npm/v/workbuddy-connect.svg)](https://www.npmjs.com/package/workbuddy-connect)
[![license](https://img.shields.io/npm/l/workbuddy-connect.svg)](LICENSE)
[![node](https://img.shields.io/node/v/workbuddy-connect.svg)](package.json)

把 **WorkBuddy 国内版 / 国际版**里**你自己账号**的模型，变成一个本机 **OpenAI Responses 接口** ——
免费模型（`hy3`、`step-5-preview` 等）也在内。两个区域可以任选一个，也可以同时使用。

**只有一种协议：OpenAI Responses。** 选它是因为它同时被两个目标客户端接受：
ZCode 的 `api.type = "openai-responses"`，Codex CLI 的 `wire_api = "responses"`（新版只认这个）。
换成 Chat Completions 会少接一个客户端，多留一种协议则要多养一套编解码。

| 用途 | 路径（以 `cn` 为例） | 认证头 |
|---|---|---|
| 对话 | `POST /cn/v1/responses` | `Authorization: Bearer <key>` |
| 模型目录 | `GET /cn/v1/models` | `Authorization: Bearer <key>` |
| 剩余积分 | `GET /cn/v1/credits` | `Authorization: Bearer <key>` |

`x-api-key: <key>` 也接受，方便只发这个头的客户端。

> **协议演进（一句话）**：1.3 加过 Anthropic Messages + Responses 三协议，2.0 砍到只剩
> Chat Completions，2.2 定为只剩 Responses —— 因为 Codex CLI 二进制里写着
> `` `wire_api = "chat"` is no longer supported ``，而 Responses 两家客户端都认。要三协议或
> 要 Chat Completions 的，用对应的 tag（`v1.4.0` / `v2.1.0`）。

支持**直接接入**的客户端（不用手写配置）：

- **ZCode** —— `install`，注册为 `openai-responses` provider
- **ChatGPT 桌面版 / Codex CLI** —— `install-codex`，见对应章节
- **OpenCode** —— `install-opencode`，写入 `~/.config/opencode/opencode.json`

```text
ZCode / Codex / OpenCode / 任意 Responses 客户端 → 本机 WorkBuddy Bridge (127.0.0.1:10108) → 你自己的 WorkBuddy 账号
                                        ├─ WorkBuddy CN/模型名称
                                        └─ WorkBuddy Global/模型名称
```

**消耗的是你自己 WorkBuddy 账号的积分。** 免费模型（倍率 `x0.00`，例如 `hy3`、`step-5-preview`）
按 WorkBuddy 当期政策执行；具体模型、倍率、活动和权限以 WorkBuddy 当时的数据为准。
本项目不提供账号、不附带积分。

## 为什么需要桥接

WorkBuddy 桌面端把模型藏在它自己的登录态后面，客户端拿不到可直接调用的 API。
所以本项目的做法是：

1. 一个只跑在 `127.0.0.1` 的本地桥接进程，用你自己 WorkBuddy 桌面端的登录态去访问
   WorkBuddy 的模型接口，对外提供 **OpenAI Responses**（外加 `/v1/models` 与 `/v1/credits`）；
2. 一个可选的安装命令，把桥接注册成 **ZCode 的自定义 provider**（每个区域一条）：
   默认写 `%USERPROFILE%\.zcode\v2\provider_config.json`；
   改过数据目录则写 `<数据目录>\.zcode\v2\provider_config.json`）。其它客户端不需要这一步，
   直接填地址和 key。

桥自身零 npm 运行依赖，只需要 Node.js 跑 TypeScript。

## 前置条件

- **Windows 10/11** 或 **macOS**（Windows 用计划任务一键安装；macOS 用 `scripts/macos/` 的 launchd 脚本，见下）。
- 已安装并登录 **WorkBuddy 国内版或国际版**（要两边模型就分别登录两边）。
- 桥接直接跑 TypeScript，需要 **Node.js 22.18 或更新版本**：
  - PATH 里有 `node` 就直接用；
  - Windows 上脚本会自动改用 **WorkBuddy 自带的 Node 运行时**
    （`%USERPROFILE%\.workbuddy\binaries\node\versions\*`）；macOS 上同样会探测
    `~/.workbuddy/binaries/node/versions/*/bin/node`、`/opt/homebrew/bin/node` 等；
  - 也可以用 `WORKBUDDY_NODE_PATH` 或 `-NodePath` 显式指定。
- ZCode 已安装。桥接注册后需要**重启 ZCode** 才会看到新的 provider。

## 方法一：ZCode 插件（推荐）

1. 在 ZCode 里打开 **插件市场 → 添加 → 添加插件市场**，填入本仓库地址：
   `https://github.com/zhanglinsen/zcode-connect-workbuddy`
2. 在 **个人 → workbuddy-connect → workbuddy-connect → 安装**。
3. 新开一个会话，发送：

   ```text
   用 workbuddy-connect 把本机已登录的 WorkBuddy 接入 ZCode
   ```

   也可以直接用命令 `/workbuddy-connect`。

插件自带的技能会检查 Node 版本与登录状态、启动桥接、列出模型（标出免费模型）、
注册 provider，然后告诉你重启 ZCode。

## 方法二：双击安装

1. 把仓库克隆或下载到一个准备长期保留的目录。
2. 双击 `Install.cmd`。它会注册 Windows 计划任务（登录后隐藏启动、意外退出自动恢复），
   然后自动识别当前已登录的区域并注册模型。
3. 重启 ZCode，在模型选择器里找 `WorkBuddy CN` / `WorkBuddy Global`（两个区域全装时各一条）。

```powershell
# 只接国内 / 只接国际 / 同时接两边
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\Install.ps1 -Region cn
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\Install.ps1 -Region global
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\Install.ps1 -Region both

# 只注册免费模型（倍率 x0.00）
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\Install.ps1 -Region cn -FreeOnly

# 换端口 / 不设置登录后自启
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\Install.ps1 -Port 10109 -NoAutoStart
```

**安装后请保留项目目录的位置**：Windows 计划任务指向它，移动或删除前先卸载。

### macOS 安装

macOS 上用 `scripts/macos/` 下的两个脚本（launchd LaunchAgent，登录自启 + 退出自恢复）：

```bash
# 1) 先确认登录状态与解密可用（只读）
node src/cli.ts accounts

# 2) 安装 launchd 服务并注册 provider（默认自动检测已登录区域）
bash scripts/macos/install-macos.sh --region auto

# 可选参数
bash scripts/macos/install-macos.sh --region cn --free-only
bash scripts/macos/install-macos.sh --port 10108 --no-register

# 卸载（移除 LaunchAgent 与 provider；不动 WorkBuddy 登录文件）
bash scripts/macos/uninstall-macos.sh --region both
```

脚本会生成 `~/Library/LaunchAgents/com.workbuddy-connect.bridge.plist`，日志写到
`~/.workbuddy-connect/bridge.{out,err}.log`，并把这些环境变量写进 plist（launchd 不读 shell 配置）：

| 变量 | 作用 |
|---|---|
| `WORKBUDDY_ELECTRON_PATH` | 指定 WorkBuddy 的 Electron 可执行文件（解密需要；未设时自动探测 App bundle）|
| `WORKBUDDY_CN_AUTH_FILE` / `WORKBUDDY_GLOBAL_AUTH_FILE` | 直接指定登录文件（默认先探 `~/.workbuddy/auth/`）|
| `WORKBUDDY_NODE_PATH` | 指定 Node（≥ 22.18）|

**macOS 上解密需要 WorkBuddy 的 Electron 可执行文件**：默认自动探测 `/Applications/WorkBuddy.app`
与 `/Applications/WorkBuddy AI.app`（读取 `Info.plist` 的 `CFBundleIdentifier` 确认身份后取
`CFBundleExecutable`，该二进制名是 `Electron` 而不是 `WorkBuddy`）。若 App 装在别处或探测失败，
手动指定：

```bash
export WORKBUDDY_ELECTRON_PATH="/Applications/WorkBuddy.app/Contents/MacOS/Electron"
```

## 方法三：npm

```bash
npm i -g workbuddy-connect              # 或临时用：npx workbuddy-connect status
workbuddy-connect status                # 桥接与各区域状态
workbuddy-connect install --region cn   # 注册/刷新 provider
workbuddy-connect serve                 # 前台跑桥接（默认 127.0.0.1:10108）
```

包内自带 .ts 类型擦除的 loader，装进 `node_modules` 也能跑（Node ≥ 22.18）；
`npm i` 不触发任何生命周期脚本，注册 provider 必须显式跑 `workbuddy-connect install`。

## 接入 ChatGPT 桌面版 / Codex CLI

Windows 上的 **ChatGPT 桌面版就是 Codex**（MSIX 包名 `OpenAI.Codex`，显示名 `ChatGPT`）：
它和 `codex` 命令行读**同一份** `~/.codex/config.toml`、同一个模型目录。所以一条命令同时接两边：

```powershell
node src/cli.ts install-codex --region cn
# 装成 npm 包后：workbuddy-connect install-codex --region cn
```

它做三件事，全部写在 `# >>> workbuddy-connect >>>` 标记块里，可逆：

1. 在 `config.toml` 追加 `[model_providers.workbuddy]`，
   `wire_api = "responses"`，`base_url = http://127.0.0.1:10108/cn/v1`；
2. 把 `model_provider` / `model_catalog_json` 指向本桥，`model` 默认落到**免费模型**；
3. 生成 `<config 同目录>/workbuddy-models.json`——把 `/v1/models` 的每个模型写成 Codex 能读的
   目录条目（上下文窗口、视觉输入、推理档位、优先级）。

然后**重启 ChatGPT 桌面版**（或开新的 `codex` 会话），模型选择器里就有这些模型了。

### 只加进列表、不改默认路由：`--keep-default`

Codex 的 `model_provider` 是**全局**设置，一个目录文件里混着多个 provider 的模型，但默认只走一个。
如果你已经有自己配好的 provider（比如直连 DeepSeek 官方）不想被替换：

```powershell
node src/cli.ts install-codex --region cn --keep-default
```

它照样写 `[model_providers.workbuddy]`，并把目录指向合并后的 `workbuddy-models.json`
（原有目录里的模型会一起并进来，一个不丢），但**不动 `model` 和 `model_provider`**——
Codex 继续走原来的路由，只是模型选择器里多了本桥的模型，想用的时候手选即可。

```powershell
node src/cli.ts install-codex --region cn --free-only   # 只放免费模型
node src/cli.ts install-codex --region both             # 国内 + 国际
node src/cli.ts remove-codex                            # 撤回，逐字节还原 config.toml
```
自定义位置：`--codex-config <path>`、`--codex-catalog <path>`；默认跟随 `$CODEX_HOME`。

**不覆盖你已有的模型目录**：Codex 只能读一个目录文件。如果 `config.toml` 里的
`model_catalog_json` 已指向别处（例如你另外配的 DeepSeek 代理），install 会把那个目录里的模型
**合并**进新目录，安装报告里会写明转移了几个。

`remove-codex` 会连 `model` / `model_provider` / `model_catalog_json` 一起还原成安装前的值
（块内 `# restore` 注释记录了原始根键），并删掉自己生成的目录文件。


## 接入 OpenCode

OpenCode 只要一个配置文件，所以没有"目录合并"这类麻烦：

```powershell
node src/cli.ts install-opencode --region cn
# 装成 npm 包后：workbuddy-connect install-opencode --region cn
```

它只动 `providers.workbuddy`（国际版是 `providers.workbuddy-global`）这一个键，MCP 服务器、
agent、插件、你设的默认 `model` 一律原样保留；默认写
`$XDG_CONFIG_HOME/opencode/opencode.json`，没设就是 `~/.config/opencode/opencode.json`
（只存在 `opencode.jsonc` 时改那个文件，注释和尾逗号会在重写时丢掉，终端会提示一次）。
自定义位置用 `--opencode-config <path>`。

写入的内容：

```jsonc
{
  "providers": {
    "workbuddy": {
      "name": "WorkBuddy CN",
      "package": "@opencode/ai/providers/openai-compatible/responses",  // 桥只讲 Responses
      "settings": { "baseURL": "http://127.0.0.1:10108/cn/v1", "apiKey": "<桥的本地密钥>" },
      "models": { "hy3": { "capabilities": { … }, "limit": { … } } }
    }
  }
}
```

- 桥的本地密钥自动从 `bridge.json` 取，不用手抄；**别把这份 config 提交或分享**。
- 模型名、上下文窗口、图像输入、推理档位都按 `/v1/models` 写；模型多起来后重跑一次
  `install-opencode` 就同步，`remove-opencode` 只删自己写的那条。
- OpenCode 会自动重载配置，不用重启；在 `/models` 里选 `workbuddy/<模型>` 即可，推理档位是
  `#low` / `#high` / `#max` 这类变体，例如 `workbuddy/glm-5.3#max`。
- 免费模型（`billing.free`，倍率 `x0.00`）想先试水：`install-opencode --region cn --free-only`。

验证（`hy3` 限额免费，不扣积分）：

```powershell
opencode run --model workbuddy/hy3 "Reply with exactly: bridge ok"
```

## 日常使用

```powershell
node src/cli.ts --help                           # 全部命令与参数
node src/cli.ts --version                        # 版本（取自 package.json）
node src/cli.ts accounts                          # 只读检查桌面登录状态
node src/cli.ts status                            # 桥接与各区域状态
node src/cli.ts models --region cn                # 模型目录（含免费标记，不消耗积分）
node src/cli.ts install --region cn               # 注册/刷新 provider（可重复运行）
node src/cli.ts install --region cn --free-only   # 只注册免费模型
node src/cli.ts remove --region cn                # 只移除本桥接注册的 provider
node src/cli.ts install-opencode --region cn      # 注册/刷新 OpenCode provider
node src/cli.ts remove-opencode --region cn       # 只移除本桥接写的 OpenCode provider
node src/cli.ts providers                         # 列出 ZCode 注册表里的全部 provider（只读）
node src/cli.ts prune                             # 删掉 1.4.x 遗留的 anthropic/responses 条目
```

`providers` 与 `prune` **不需要桥在跑**：它们只读写 ZCode 的 provider 配置。桥停着的时候正好是
最该检查遗留条目的时候，所以这两个命令不碰网络。

```jsonc
// node src/cli.ts providers 的输出（本机 2026-10-24 实测）
{ "provider": "workbuddy-cn-anthropic", "apiType": "anthropic-messages",
  "baseUrl": "http://127.0.0.1:10108/cn/v1", "retired": true }   // ← prune 会删这条
```

`prune` 只删「id 是 `workbuddy-<region>-anthropic|responses` + `api.type` 还是当初那个 +
baseUrl 是 loopback 的同区域路径」三条同时成立的条目。用户改过格式或指向别处的同 id provider
一律跳过并报 `not_owned`。

装成 npm 包之后换成 `workbuddy-connect <command>` 即可，参数完全一致。
`serve` 是前台运行；`status` 是默认命令，不给命令直接跑就是它。

`install` 给**每个区域各注册一条 provider**（`workbuddy-cn` / `workbuddy-global`）。
可以重复运行以同步可用模型、上下文窗口、图像输入和上游声明的推理档位；模型目录缓存最长 5 分钟。
它只增删自己那条 provider 和它名下的 model 规则，其他 provider、`providerOrder` 和你手写的规则都保持原样。
从 1.4.x 升级时，旧的 `workbuddy-<region>-anthropic` / `-responses` 两条会**自动清掉**（只在它们仍指向本桥时才删）。

### 模型选择器里的「模型名 · x倍率」

ZCode 对自定义 provider 不读取 `/v1/models`，模型选择器显示的就是 **modelId 原文**。
`install` 会把模型目录里的展示名（例如 `Deepseek-V4.1-Flash · x0.00`）当作 ZCode 的 modelId 注册，
并把「别名 → 真实模型 id」写进桥的状态目录 `~/.workbuddy-connect/model-aliases.json`；
桥收到 `/responses` 请求时先按当前区域查这张表，把展示名还原成真实 id 再查目录、调上游：

- 显示用别名，**上游业务永远只看到真实 id**（鉴权、计费、目录查询都按真实 id）。
- 别名是**安装时快照**：目录里的模型名或倍率变了，重跑 `install --region <cn|global>` 即可刷新。
- 旧会话/直接调 API 里存的真实 id 照常可用（未登记的 id 原样透传），别名永不出现在上游请求体里。
- 展示名里的 `/`、`$` 会被换成全角 `／`、`＄`，避免 ZCode 按 `provider/model$level` 拆分时截断。

真实调用（会消耗积分，建议先用免费模型）：

```powershell
node src/cli.ts smoke --region cn --model hy3
```

本地 API：

- `GET /healthz`、`GET /status`（`/status` 的 `protocol` 字段是 `openai-responses`）
- `GET /cn/v1/{models,credits}`、`POST /cn/v1/responses`
- `GET /global/v1/{models,credits}`、`POST /global/v1/responses`

所有接口都需要桥接自己的本地密钥（安装时自动生成）：主用 `Authorization: Bearer`，
也接受 `x-api-key`。不需要手工粘贴 WorkBuddy token。

## 登录、数据与权限

桥接**只读**以下文件（优先 Local AppData，找不到时查 Roaming）：

| 区域 | 相对 AppData 的登录文件 |
|---|---|
| 国内版 | `CodeBuddyExtension\Data\Public\auth\workbuddy-desktop.info` |
| 国际版 | `CodeBuddyExtension\Data\Public\auth\workbuddy-desktop-ai.info` |

WorkBuddy 5.6.2+ 把 token 存成 `{"$wbEncrypted":1,...}` 的 AES-GCM 信封。要解开它必须拿到
应用自己的 at-rest 密钥，桥接的做法是**以只读方式**调用一次 WorkBuddy 自带的 Electron 运行时
（`WorkBuddy.exe -e` 加 `ELECTRON_RUN_AS_NODE=1`）取密钥，只在内存里解密，不落盘、不打印。
旧版本存明文 token 时这条路径不会被触发。

### WorkBuddy 5.12.x 版本化安装：`accounts` 误报 `signed-out`

**症状**：桌面端明明已登录，但 `node src/cli.ts accounts` 两个区域都显示 `signed-out`，模型目录读不到。

**根因**：WorkBuddy 5.12.x 在 Windows 上改成版本化安装布局——根目录的 `WorkBuddy.exe`
（约 0.5 MB）只是一个 .NET 引导器（stub），真正的 Electron 本体（约 196 MB）在
`versions\<健康版本>\WorkBuddy-app.exe`。桥接默认探测到的是根目录那个 stub：它旁边没有
`resources\app.asar`，以 `ELECTRON_RUN_AS_NODE=1 -e` 运行时并不能给出 at-rest 密钥，
于是解密失败、被当成未登录。注册表 `DisplayIcon` 也仍指向 stub，所以自动发现会命中它。

**解法**：用环境变量 `WORKBUDDY_ELECTRON_PATH` 显式指向真本体。健康版本号写在安装根目录的
`activation.record` 第 4 行（也可从 `versions\*\.versioned-layout-complete.json` 读）：

```powershell
# 1) 找到健康版本号（activation.record 第 4 行）
(Get-Content "$env:LOCALAPPDATA\Programs\WorkBuddy\activation.record")[3]

# 2) 持久化环境变量（把 <版本> 换成上一步读到的版本号）
setx WORKBUDDY_ELECTRON_PATH "%LOCALAPPDATA%\Programs\WorkBuddy\versions\<版本>\WorkBuddy-app.exe"

# 3) 重开终端后复查
node "$BRIDGE\src\cli.ts" accounts
```

国际版把安装目录换成 `WorkBuddy AI`，版本化本体通常仍在
`versions\<版本>\WorkBuddyAI.exe`（以本机实际文件名为准）。设好变量后再跑安装/启动流程即可。
该变量只用于**本地只读派生密钥**，不会进入仓库、不会写进任何提交。

> **应用自动更新之后**：WorkBuddy 会自动升级出新版本目录（如 `5.13.1`）。本 fork v2.4.0+
> 会自动解析版本化安装找到最新真本体，所以设过 `WORKBUDDY_ELECTRON_PATH` 的机器在更新后
> 通常**无需任何操作**；若你清掉了该变量，自动解析同样能找到。变量指向一个已被更新删除的
> 旧版本也无妨——探测会在其后自动补上版本目录里的真本体。

- 桥接绑定 `127.0.0.1`，校验 Bearer、Host 和浏览器 Origin。
- 对话内容与 access token 只发给对应的 WorkBuddy 服务；refresh token 只用于刷新接口。
- 区域、账号和企业身份隔离；退出或切换桌面账号后不会复用旧账号缓存。
- 刷新缓存只写在桥接自己的状态目录（默认 `%USERPROFILE%\.workbuddy-connect`，
  老版本在 `%USERPROFILE%\.zcode\workbuddy-connect`，首次运行会自动迁移过去以保住密钥），
  不覆盖 ZCode 或 WorkBuddy 的登录文件。
- 运行目录含私密数据，**不要打包给别人或提交 Git**。本仓库、插件和发布包不含任何凭据。

### 桌面登录缺失时的只读回退：dsh 插件 vault

如果本机同时装了 dsh 的 `dsh-connect-workbuddy` 插件，它会在 `~/.dsh/workbuddy-vault/<region>/`
（或 `$DSH_HOME` 下）为每个账号维护一份凭据。WorkBuddy 桌面端注销（`~/.workbuddy/auth/`
下有 `*.logged-out` 标记）或迁移后桌面文件读不到时，桥会**只读**地从这份 vault 里挑一个
可用账号继续服务（优先 dsh 当前的 rotation 账号，其次积分多、到期晚的）：

- 桥**绝不刷新** dsh vault 里的凭据——刷新会轮换 refresh token、把 dsh 插件自己踢下线；
  过期或没有可用账号时桥就报未登录。
- `~/.workbuddy/auth/` 出现 `*.migrated` / `*.logged-out` 标记后，桥不再回落到旧的
  `AppData\...\CodeBuddyExtension\Data\Public\auth` 副本（那份文件在 5.13+ 迁移后是冻结的，
  回落它会让桥拿着已吊销的旧 token 误报 signed-in）。
- 桌面端重新登录后，桥仍优先用桌面登录（桌面锚定语义不变）。

## 账号池与自动签到（池默认开，自动签到默认关）

WorkBuddy 每次重新登录都会把当前认证文件另存一份备份，同时本机若装了 dsh
插件，它在 `~/.dsh/workbuddy-vault/<region>/` 维护着每个账号的凭据。账号池把
这两处来源按指纹去重，组成本区域的备用队列：

- **默认开启**：与 dsh 的实际多账号使用方式一致，遇到 429/6004 等账号级限流会自动换号。
  设 `WORKBUDDY_POOL=0` 可退回单账号行为（写进计划任务/launchd 的环境变量后重启桥）。
- **换号边界**：只有 chat 被账号级错误拒绝（限流 429、积分不足 402、凭据失效 401、
  服务器错误 502）才会换下一个账号；400 一类是请求本身的问题，换号解决不了，不换；
  上游开始回话之后不换；一轮最多换 6 次（覆盖全部已发现账号）。
- **dsh vault 凭据**：只读纳入，**绝不刷新**（刷新会轮换 refresh token 把 dsh 踢下线），
  过期即跳过；由 dsh 自己维护其 vault 的刷新。
- **优先级**：可用账号优先 → 积分 3 天内到期者优先（先花快过期的）→ 积分多者优先；
  被限流的账号冷却 30 分钟、积分耗尽冷却 1 天、凭据被上游拒绝冷却 6 小时。
- **巡检**：`node src/cli.ts pool --region cn` 只读列出本机账号（指纹前 8 位 + 积分 +
  签到状态）；加 `--claim` 才会替"今天还没签"的账号领签到奖励。
- **签到命令（CN + Global）**：
  - `node src/cli.ts checkin status` — 查看自动签到开关。
  - `node src/cli.ts checkin claim` — 立即给 CN + Global 两区全部已知账号（桌面登录 +
    只读 dsh vault）签到；`--region global` 可只签一个区。先查状态、已签不重复请求。
  - `node src/cli.ts checkin on` / `off` — 打开/关闭自动签到（写 `<stateDir>/checkin.json`，
    默认关；`WORKBUDDY_AUTO_CHECKIN=1` 也可开启并优先）。
- **自动签到**：打开 `checkin on`（或 `WORKBUDDY_AUTO_CHECKIN=1`）后，桥每 30 分钟扫一次
  CN + Global 全部已知账号，未签就领；这是对计费域的写操作，所以默认关闭。dsh vault
  凭据只读、过期跳过，绝不刷新（刷新会轮换 refresh token 踢掉 dsh）。
- 事实文件 `pool-<region>.json` 只记录探测结论与积分快照，**不含任何 token**；
  删掉它只会丢冷却计时，不会丢登录。

### 每日自动刷新（Windows 计划任务，可选）

模型目录与倍率每天可能变化（别名是 `install` 时快照），可以用插件自带的脚本注册一个
每天定时刷新的计划任务——不需要 ZCode 开着：

```powershell
# 注册/更新（默认每天 09:30，两区都刷；参数可改 -Hour / -Minute / -Region）
powershell -ExecutionPolicy Bypass -File "$BRIDGE/scripts/Install-DailyRefreshTask.ps1"

# 立即手动跑一次看看
powershell -ExecutionPolicy Bypass -File "$BRIDGE/scripts/Daily-Refresh.ps1"

# 卸载该定时任务（只删这个刷新任务，不影响桥本身的任务）
powershell -ExecutionPolicy Bypass -File "$BRIDGE/scripts/Install-DailyRefreshTask.ps1" -Uninstall
```

- **做什么**：检查桥健康（没在跑就拉起）→ 分别执行 `install --region cn` 与
  `install --region global` 同步模型目录与「名称 · x倍率」别名 → 若 `checkin on` 已开，
  顺带跑一次签到。两区互相隔离，一区上游报错不会覆盖该区原有配置。
- **补跑**：开启 `StartWhenAvailable`，电脑在设定时间休眠/关机会在下次可用时补跑；
  用文件锁防并发重入。
- **日志**：`<stateDir>/daily-refresh.log`（UTF-8 文本，不含 token），运行结果写在任务元数据
  `daily-refresh-task.json`。ZCode 在每次打开新会话/模型选择器时会读取已更新的
  `provider_config.json`（已打开的会话需重启 ZCode 或重开窗口才能看到新模型）。
- **上游代码变更观察（只读、不自动合并）**：同一任务每天顺带跑一次 `Watch-Upstream.ps1`，
  对 `dingminhua/dsh-connect-workbuddy` 的本地只读克隆做 `git fetch` + 差异分诊，
  只检查我们真正镜像的 `src/*.ts` 文件清单，把结果写到
  `<stateDir>/upstream-watch.json`（`newCommits` / `changedWatchedFiles` / `relevantCommits`，
  仅提交标题，不含 diff 或凭据）。发现变化时人工决定是否移植，绝不自动 checkout/合并/发版：
  把第三方仓库自动合进生产等于把供应链交给别人，且绝大多数提交属于 DSH 宿主 UI，不该触发升级。
  核对并移植完成后运行 `Watch-Upstream.ps1 -Acknowledge` 推进基线。
  若本机没有该克隆，报告 `clone-missing` 且不影响日常刷新。

## 设备指纹（虚拟派生档，可选，默认关）

官方设备身份只能由客户端的设备 SDK 签发；本桥不伪造它，而是提供**虚拟派生档**：
每个账号在本机派生出一对恒定的 `X-Machine-ID` / `X-Session-ID`（sha256 于
账号 uid + 本机随机盐 + 用途，取 36 位十六进制）。

- **开启**：`node src/cli.ts device on`（`device off` 关闭，`device status` 查看）。
  默认关——关闭时任何请求都不带设备头，与既往行为逐字节一致。
- **边界**：只出现在 chat 与 billing 两族请求上；refresh（"失败即掉登录"的一跳）
  与目录读取（元数据读）永远不带。
- **互斥红线**：本桥**从不发送**官方 `X-Device-Token`。派生值与真 token 同时出现在
  一条请求里等于自证不一致。
- **隔离性**：同一账号跨重启恒同值；不同账号互异（池里一个号一台"虚拟设备"）；
  两个装机的同一账号不同值（盐是本机随机的，互不可关联）。
- 盐与开关都在桥自己的状态目录（`device-salt.json` / `device.json`），
  删掉即回到"无设备头"状态，不影响登录。盐值从不打印、从不入库。

## 大请求体自动整形（图片去重 / 缩图 / 超限丢弃）

客户端（Codex、带视觉的会话等）每轮都会把整段对话连同里面的 base64 图片重新发一遍。
图片按 token 计很小，永远不会触发上下文压缩，但**字节数只涨不跌**，迟早撞上上游的请求体上限，
之后每一轮都 `413`，会话看起来就"假死"了。

桥在转发前只动图片这一件事，其余字段（文本、`tools`、采样参数……）一律原样转发：

| 层 | 做什么 | 触发条件 |
|---|---|---|
| 1. 去重 | 同一张图在历史里出现多次时，只保留**最新**那份，更旧的换成一行文字占位 | 请求里存在 `data:` 图片且内容重复 |
| 2. 张数上限 | 只保留最新 `WORKBUDDY_SHAPE_MAX_IMAGES` 张（默认 64），更旧的换占位 | 图片数超限 |
| 3. 缩图 | 单张超过 `WORKBUDDY_SHAPE_IMAGE_MAX` 的图用 ffmpeg 缩到长边 `DIM`、JPEG 质量 `Q` | 装了 ffmpeg |
| 4. 预算 | 仍超 `WORKBUDDY_SHAPE_MAX_BYTES`（默认 24 MiB）时，从**最旧**的图开始继续换占位 | 整形后仍超预算 |

没有图片的请求只做一次字节数比较，不会解析、不会重写。整形后仍超预算时不硬发，
直接返回 `413 request_too_large` 并说明当前字节数与可调的环境变量。

ffmpeg 优先取 `WORKBUDDY_SHAPE_FFMPEG`，否则用 PATH 上的 `ffmpeg`；两者都没有时
第 3 层自动跳过，去重与丢弃照常生效（请求不会因为缺 ffmpeg 而失败）。

观察整形效果（`status` 里就有，`shape.shrinker` 是 `ffmpeg` 还是 `none` 一眼可见）：

```powershell
node src/cli.ts status
#   "shape": { "requests": 3, "images": 12, "duplicated": 8, "shaped": 4,
#              "dropped": 0, "bytesIn": 53480841, "bytesOut": 8023755,
#              "shrinker": "ffmpeg", "maxBytes": 25165824, ... }
```

| 变量 | 默认 | 含义 |
|---|---|---|
| `WORKBUDDY_SHAPE_MAX_BYTES` | `25165824`（24 MiB） | 整形后的请求体预算 |
| `WORKBUDDY_SHAPE_MAX_IMAGES` | `64` | 保留最新的 N 张图 |
| `WORKBUDDY_SHAPE_IMAGE_DIM` | `1536` | 缩图长边上限 |
| `WORKBUDDY_SHAPE_IMAGE_QUALITY` | `3` | ffmpeg `-q:v`，越小越清晰也越大 |
| `WORKBUDDY_SHAPE_IMAGE_MAX` | `262144`（256 KiB） | 单张超过这个字节数才重编码 |
| `WORKBUDDY_SHAPE_FFMPEG` | 自动探测 | ffmpeg 可执行文件路径 |
| `WORKBUDDY_CN_BASE` | 空（用 `copilot.tencent.com`） | 国内区网关主机覆盖；只接受官方 CN 白名单主机（`copilot.tencent.com` / `*.tencentbuddy.com` / `*.workbuddy.cn` / `*.codebuddy.cn`），必须 https；chat、billing、目录读取都跟随；`Origin`/`Referer` 仍用 billing 主机 |

> 这与 `openfilm-fix` 那个独立代理不是同一件事：那个代理服务的是 **OpenFilm → DeepSeek**
> 这条链路（不经过本桥），本节的整形服务的是**任何客户端 → 本桥 → WorkBuddy**。两者互不替代。

## 常见问题

**只有国内版，可以安装吗？** 可以。默认只注册检测到登录的区域；之后登录另一区域再跑一次安装。

**ZCode 里看不到新 provider？** 重启 ZCode。写配置不会热更新到已经打开的会话。

**提示 "Bridge is not running at http://127.0.0.1:10108"？** 桥接进程没起来（或已经退出）。
双击 `Start-Bridge.cmd`，或跑 `node src/cli.ts serve`；装过的话也可以重启计划任务
（`schtasks /run /tn WorkBuddyConnectBridge`）。这条提示出现在 `status` / `models` / `install` /
`smoke` 任何一个命令里，都是同一个原因。

**提示 "No bridge state in ..."？** 这台机器还没生成过桥接状态（第一次运行）。先跑一次
`node src/cli.ts serve` 或安装脚本，它会在 `%USERPROFILE%\.workbuddy-connect` 建 `bridge.json`
（内含本地 Bearer 密钥与端口），之后其它命令才有东西可读。

**端口占用？** 首次安装可传 `-Port`。已有桥接在运行时不要起第二份副本；用原来的项目目录更新或先卸载。

**WorkBuddy 401 或登录过期？** 打开对应区域的 WorkBuddy 重新登录，再重试状态 / 安装。不要把 token 发给别人排障。
WorkBuddy 5.13+ 在 Windows 上也把实时认证文件迁到了 `~/.workbuddy/auth/`；本 fork 的自适应探针
现在与 macOS 一致先读它再回落 `AppData`，所以重新登录后**无需任何配置**。若 `accounts` 仍显示
旧账号，删掉 `%USERPROFILE%\.workbuddy-connect\workbuddy-<region>-auth.json` 再重试。

**CN 请求返回 `401` + openresty / APISIX HTML 页面？** 这是网关边缘拒绝（响应体是 HTML 而不是业务 JSON），
上游把它单列为 `gateway_auth`，**不**当作"凭据已吊销"的结论：同一个 token 可能在别的路由上仍是 200，
匿名请求也会拿到逐字节相同的页面。先确认 Credential 文件是不是桌面端当前在用的那份（`accounts`
里看 domain/expiry），再看是不是某个 CN 主机被网络按 SNI 拦截——可以用 `WORKBUDDY_CN_BASE`
指到白名单里的另一台同构主机（例如 `https://wb.tencentbuddy.com`）重试。若换主机仍是同样的边缘 401，
再考虑在桌面端重新登录或切换账号。

**模型调用返回 `model_busy` / `model_not_found`？** `model_busy` 是业务码 `14003`（模型级限流，不是账号限流），
上游建议换一个不忙的模型；`model_not_found` 是业务码 `11102`（该模型 id 已退役），目录缓存可能还留着旧 id，
重跑一次 `install` 刷新目录即可。桥不会因为这两类错误换号。

**模型调用返回 `soft_rate`（429）？** 上游限流（业务码 6004）。若上游在错误体里写了重置时间（如
`将在 … UTC+8 重置` / `will reset at … UTC+8`），桥会把 `Retry-After` 换算成秒数并附带
`x-should-retry: false` 返回给客户端；解析不出时间时不编造。账号积分耗尽（业务码 `14018`
"Credits exhausted"）会被归为 `hard_credit`（402），不是限流。

**模型存在但调用失败？** 目录可见不代表每个模型都已验证。检查自己账号的权限、积分和网络；服务端限流或更新也可能导致失败。

**能接别人的账号吗？** 不能也不应该。桥接只用本机已登录的账号。

**开机时冒出黑色控制台窗口？** 2.0 起不会了。之前计划任务的动作直接是 `powershell.exe`（它再拉起
`node.exe`），而任务计划器在交互式会话里启动控制台程序时，Windows 会先给它的控制台分配窗口，
程序自己再怎么 `-WindowStyle Hidden` 也来不及——那一下闪窗就是这么来的。现在动作改成
`wscript.exe` 跑 `scripts/Launch-Bridge.vbs`：wscript 是 GUI 子系统宿主，**根本不分配控制台**，
再由它以隐藏方式启动 PowerShell 监督进程和 node 子进程。升级后再跑一次安装（或
`Remove-BridgeTask.ps1` + `Install-BridgeTask.ps1`）即可切到新布局，旧布局的任务会被原地迁移。

**macOS / Linux 能用吗？** macOS 已支持：`scripts/macos/install-macos.sh` 安装 launchd 服务并注册
provider，解密会自动探测 App bundle（或 `WORKBUDDY_ELECTRON_PATH` 指定），登录文件先探
`~/.workbuddy/auth/` 再回落 `~/Library/Application Support/`（见上文「macOS 安装」）。
Linux 仅保留登录文件探测与手动 `serve` / `install`，未提供后台托管脚本。

## 卸载

```powershell
node src/cli.ts remove --region both        # 或双击 Uninstall.cmd
node src/cli.ts remove-opencode --region both   # OpenCode 侧单独撤（也可先跑这个）
```

它会移除本桥接注册的 provider、停止桥接、删掉计划任务与启动快捷方式，保留你自己的其他
provider 和 WorkBuddy 桌面登录。删插件只需在 ZCode 的插件管理里卸载；已经运行的桥接请先按上面卸载。

## 开发

变更记录见 [CHANGELOG.md](CHANGELOG.md)。

```powershell
npm test                # 单元测试（62 个，不访问真实 WorkBuddy 账号）
npm run build:plugin    # 把运行时代码同步进插件自包含目录（改版本号后必须跑）
npm run check:plugin    # 校验插件内副本与源码一致
```

版本号只有一个来源：`package.json` 的 `version`。`/healthz` 和 `--version` 都读它
（`src/version.ts`），所以不会出现"包里写 1.0.1、接口还报 1.0.0"这种漂移。

`npm test` 与 `npm run check:plugin` 需要 Node 24 或更新；桥接本身只要 22.18。

Windows 后台托管回归检查（会创建并删除独立的测试计划任务，不调用模型）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tests/bridge-task.integration.ps1
```

## 来源与许可

基于 [corrinehu/dsh-workbuddy-connect](https://github.com/corrinehu/dsh-workbuddy-connect)（MIT）改编，
并保留其上游协议实现与 MIT 许可。本版本把接入目标从 DSH 改为 ZCode：去掉 DSH / OpenCodex
运行依赖，新增 ZCode provider 注册（`src/zcode.ts`）、ZCode 插件与技能分发，并加入
WorkBuddy 5.6.2+ 加密登录文件的本地解密。详细来源见 [NOTICE.md](NOTICE.md)。

使用 WorkBuddy 客户端接口，非官方开放 API。WorkBuddy 或 ZCode 更新后可能需要适配；
本项目与腾讯、WorkBuddy、Z.AI 无官方关联。请遵守对应服务条款，仅使用自己有权使用的账号和额度。
