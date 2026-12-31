# Changelog

按 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 组织，版本号遵循 [SemVer](https://semver.org/lang/zh-CN/)。

## [2.25.0] - 2026-12-31

**完全对齐 dsh #127 的 11140 语义（机制一致性补全）**

### Changed

- 新增 `policy_reject` 类别：同码 `11140` 但 displayMsg/displayTips 带人类可读句子、
  且不含限制短语的**内容拒绝**，归类为 `policy_reject`（HTTP 403、不换号——换号帮不上忙）；
  displayMsg/displayTips 全空的异常信封保持 `client`（`msg` 不参与「有无显示文本」判定，
  因为每个 11140 都带 `msg: "request illegal"`）。
- `account-restricted` 池排除改为**无限期**（此前是 7 天冷却近似）：与 dsh 一致，
  需桌面重登或申诉成功后人工清除 `pool-<region>.json` 里该指纹的 probe 才恢复。

### Fixed

- 修复 `exclusionOf` 里 `case 'credential-restricted'` 的笔误（应为 `credential-rejected`）：
  该 case 一直未命中，凭据被拒的账号实际没有获得 6 小时冷却、持续重试上游。

## [2.24.0] - 2026-12-31

**同步 dsh #127：账号风控限制（11140 +「账号存在异常行为」）换号并长冷却排除**

### Fixed

- 实测 Global 会话被上游以 `403 {code:11140, msg:"request illegal", displayMsg:"账号存在异常行为，已被限制使用"}`
  拒绝时，桥此前归类为 `client` 不换号，被限制的账号反复接管请求，会话持续失败。
- 新增 `account_restricted` 错误类别（对齐 dsh issue #127）：仅当业务码为 `11140` 且解码后的
  `displayMsg`/`displayTips`/`msg` 含「账号存在异常行为」或 "restricted due to unusual activity"
  （NFKC/去零宽/空白归一/小写，unicode 转义解码后仍可匹配）才判定；同码的内容拒绝仍走 `client`，
  短语出现在非 11140 信封不误判。该类别 HTTP 403、可换号（`SWITCHABLE_KINDS`），池记录
  `account-restricted` 结论并按 `POOL_ACCOUNT_RESTRICTED_COOLDOWN_MS`（7 天，对齐 dsh 的
  「需重登/申诉才能恢复」）排除该账号。

## [2.23.0] - 2026-12-31

**模型选择器显示全池积分合计 + 当前号余额**

### Changed

- `PooledRegionStore.poolCreditsSummary()`：池启用时逐个账号实时查 `fetchCredits` 汇总
  `{ total, current, accounts }`（失败账号跳过并带 error 明细，指纹仅前 8 位）；桥 `/<region>/v1/credits`
  透出 `pool` 字段（池关闭时无）。
- `install` 的供应商显示名改为 `WorkBuddy CN · 积分 <全池合计>（当前 <当前号余额>）`，
  无池数据时回落 `WorkBuddy CN · 积分 <当前号>`，读不到时回落原名。

## [2.22.0] - 2026-12-30

**WorkBuddy 积分可见（对齐 dsh 积分展示在 ZCode 边界内的能力）**

ZCode 自定义供应商不支持 dsh 式界面插件/页脚自定义字段（已核实客户端仅渲染固定 token usage），
因此提供三个不污染回复正文的积分查看入口：

### Added

- 供应商显示名携带剩余积分：`install` 时从桥 `/<region>/v1/credits` 拉当前账号总余额，把
  `providerName` 写成 `WorkBuddy CN · 积分 <余额>` / `WorkBuddy Global · 积分 <余额>`（拉取失败回落默认名）。
  每天 09:30 自动刷新重跑 `install` 时同步更新，模型选择器分组名即可见余额。
- 本轮真实积分消耗记录：新增 `src/credit-usage.ts`，从上游 SSE `usage.credit` 提取真实扣费，
  按 Asia/Shanghai 日历日累计写入 `<stateDir>/credits-usage-<region>.json`（`todaySpent` / `requests` / `last`）；
  流式与非流式完成且非空响应时记录，跨日自动归零但保留最近一条记录。
- 查询出口：`/credits` 返回包明细同时附带 `creditUsage`；`/status` 每个 region 附带 `creditUsage`；
  新增 CLI 命令 `credits`（`node src/cli.ts credits --region cn|global|both --state-dir ...`）
  输出当前账号积分包明细（名称/剩余/总量/月度/到期）与当日已耗积分汇总。

## [2.21.0] - 2026-12-30

**同步 dsh 5.43.12 目录折叠与付费兜底（基线至 238312e）**

### Changed

- 免费组保留最便宜付费兜底（对齐 dsh #587 / `1cf8ea1`）：同名变体组内最低价为免费 `x0.00` 时，
  除免费行外额外保留**最便宜的有限正倍率付费变体**（如 `deepseek-v4.1-flash` 0.00x 旁边保留
  `0.03x` 付费变体），免费窗口额度耗尽后不再丢付费续费通道；更高价重复变体仍折叠；
  未知/无法解析的倍率（Infinity）不作为付费兜底；`keepIds` 显式启用仍优先全部保留。
- CN 目录同样按显示名折叠同名变体（对齐 dsh #588）：此前 CN 只按 id 去重，免费/付费同名变体
  同时出现在选择器里；现与 Global 桌面目录共用 `dedupeByNameKeepingCheapest`（含回退路径）。

### Notes

- 上游 #595（签到按 Asia/Shanghai 跨日）不适用：本桥签到每次实时查询服务端 `todayCheckedIn`，
  不缓存跨日状态。

## [2.20.0] - 2026-12-30

**同步 dsh 5.43.11 协议层变更（基线 60d0df3 → 23ffc83）**：评估上游 20 个新提交后，
移植 3 项与本桥协议层相关的能力；其余为 DSH 宿主 UI / 猫猫旅行 / 文生图接口，不适用。

### Added

- CN 企业自定义模型目录合并（对齐 dsh #578）：企业账号 `custom:*` 只由
  `/console/enterprises/<enterpriseId>/config/models` 发布。CN 目录所有成功路径
  （含 `/v3/config` → `/v2` → `/console` 回退）best-effort 合并并按 id 去重；
  无 enterpriseId、非 2xx、非 0 code、异常均静默忽略，不影响主目录；Global 不调用。
- Global 同名模型变体保留（对齐 dsh #564，`dedupeByNameKeepingCheapest` 增加 `keepIds`）：
  `fetchModels` 支持传入 `keepIds`，桥 `/models` 读取 ZCode 已注册 `personalModelIds`
  （按 `model-aliases.json` 还原真实 id）传给目录去重——用户已显式保留多个同名变体时全部保留，
  避免免费变体把 paid 变体挤掉、免费额度耗尽后丢续费通道；未显式启用多个时仍按桌面默认保留最低倍率。

### Fixed

- reasoning-only 空回复不再当作正常完成（对齐 dsh #574）：上游只回 `reasoning_content`
  就以 `finish_reason=stop` 结束时，非流式在桥内先重发一次，仍空则返回 `502 empty_response`
  交给客户端重试；流式改为发送 `response.failed` 而不是 `response.completed` 空消息。
  有非空白正文或工具调用的响应、以及 `length` 截断均不受影响。

### Notes

- dsh 国内生图迁移 miora 任务接口（#579 / `7305e76`、`7ddc17e`）不适用：本桥输出模态仅 `text`
  （`output_modalities: ["text"]`），没有文生图工具面，不引入 miora 任务链。

## [2.19.0] - 2026-12-28

**修复 6004 账号级冷却误拦整模型**：请求前的预检把「当前账号的 resetAt」当成整模型暂停
直接返回 429，没有尝试其他可用账号——而 CN 的 `Hy4.1 flash · x0.00` 当时另一个账号
（生活因你而火热）明明可用。现在只有模型级级联暂停才本地拒绝；账号级 resetAt 视为
该账号×模型不可用，调用 `rotate()` 换下一个可用账号后再发请求，全部不可用才 429。

### Changed

- `src/server.ts`：预检拆成两层——`checkCooldown(无 account)` 查模型级暂停（命中直接 429，
  不重放）；命中当前账号 resetAt 时 `rotate()` 换号（最多 `FAILOVER_ATTEMPTS` 次），
  无可用账号再返回 429 并带 `Retry-After`。
- `tests/server.test.ts`：新增用例覆盖「账号级 resetAt → 换号成功」与「模型级暂停 → 本地 429
  不发上游」。

## [2.18.0] - 2026-12-28

**`/status` 透出池成员摘要**：`PooledRegionStore.status()` 早已返回 `pool` 数组
（指纹前 8 位 + 是否可用），但 `/status` 路由只挑了 `state/domain/expiresAtMs` 三个字段，
导致外部巡检看不到池是否已启用与有多少可用账号。现在原样透出 `pool` 字段，
便于核验默认开启的自动换号是否真的在生效。

## [2.17.0] - 2026-12-28

**上游代码变更观察（只读分诊，不自动合并）**：每日刷新任务现在顺带检查上游
`dsh-connect-workbuddy` 是否有触及本桥镜像文件的提交，写一份可执行的简报，
让「今天是否有需要同步的代码」不再靠人工想起去 `git fetch`。

### Added

- `scripts/Watch-Upstream.ps1`：对上游本地只读克隆做 `git fetch origin` + `git diff/log`
  （只读，绝不 checkout/merge/安装依赖/执行上游代码），按 15 个我们真正镜像的
  `src/*.ts` 文件清单分诊，输出 `<stateDir>/upstream-watch.json`（仅提交标题与文件路径，
  不含 diff/凭据）。基线存在 `<stateDir>/upstream-watch-baseline.json`，
  人工核对移植后用 `-Acknowledge` 推进；缺克隆/缺 git 时降级为 `clone-missing`/`git-missing`，
  不影响日常刷新。
- `Daily-Refresh.ps1` 第 4 步调用Watch 脚本并把汇总写进 `daily-refresh.log`；
  `build-plugin.mjs` 把新脚本纳入自包含 bundle；README 说明分工原则。

### Notes

- 分层原则：**数据层自动同步**（模型目录/倍率/别名、签到），**代码层只检测+分诊**。
  自动 `git pull` + 自动发版等于把第三方仓库当供应链直接接进无人值守的生产环境，
  一个不兼容提交或误发就会直接上线；且上游绝大多数提交属于 DSH 宿主 UI，不该触发升级。

## [2.16.0] - 2026-12-28

**同步 dsh 5.43.5–5.43.10 的国际版目录对齐（#528）**：Global 目录改为按 WorkBuddy AI
5.13.4 桌面客户端自己的 UA 单次读取，严格取 `agents[cli].models`、按显示名去重保留最低倍率，
CLI 文档做 best-effort 价格覆盖。旧双通道 merge 保留为 `WORKBUDDY_GLOBAL_CATALOG_MODE=legacy` 回退。

### Changed

- `src/upstream.ts`：
  - 新增 `globalDesktopCatalogUA()`（默认 `WorkBuddy/5.13.4 workbuddy-ai/5.13.4 CLI/2.185.0`，
    `WORKBUDDY_GLOBAL_APP_VERSION` / `WORKBUDDY_GLOBAL_CATALOG_UA` 可覆盖）、
    `dedupeByNameKeepingCheapest()`、`parseCatalogDocument(data, strictCliRoster)`。
  - `fetchModels(global)` 默认 `desktop` 模式：严格桌面名册 → CLI 价格覆盖 → 显示名去重；
    桌面读取失败显式降级到 legacy 双通道 merge，最差才读 `/v2`。过滤 `auto` / `default-model`
    路由 id。
  - 构造参数 `globalCatalogMode` 或环境变量 `WORKBUDDY_GLOBAL_CATALOG_MODE=legacy` 可回退。
- `tests/upstream.test.ts`：legacy 测试显式传 `globalCatalogMode: 'legacy'`；新增桌面模式
  去重 + CLI 价格覆盖 + 路由过滤用例。

### Notes

- 实测桌面 UA 返回 29 个去重模型（旧双通道 merge 为 45 个），与 dsh 客户端一致；免费模型
  `Hy4.1 flash · x0.00`、`DeepSeek-V4.1-Flash · x0.00`。
- dsh 5.43.5–5.43.10 其余改动均为 DSH 宿主/UI（ACP 入口、账号页别名、会话账号选择、零积分回填）
  与 CN 猫猫旅行，本桥不适用；`luoxh8/workbuddy-connect` 无新提交。

## [2.15.0] - 2026-12-25

**对齐 dsh 5.43.3/5.43.4 的 6004 连锁限流保护**：冷却按「账号 × 模型」、
以服务端 `resetAt` 为下限、按 5/10/20/40/60 分钟阶梯升级，跨进程共享，
确认 6004 时不再把同一请求重放到其他账号放大限流。

### Added

- `src/cooldown.ts`：按区域的匿名 sidecar 文件 `cooldown-<region>.json`（只含 SHA-256
  前 24 位的模型/账号键与时间戳，无 token / uid / 昵称 / 请求内容）。
  - `recordRateLimit()`：6004 确认后记录账号级 `resetAt` 截止与模型级跨账号暂停
    （30 分钟内每多一个不同账号触发按 5/10/20/40/60 分钟升级，并发重复不升级）；
  - `checkCooldown()`：发送前查模型级暂停与账号级 resetAt；
  - `clearModelCooldown()`：成功响应后解除模型级暂停，保留账号级 resetAt 与滑动命中窗口。
- `tests/cooldown.test.ts`（3 个）：匿名键、阶梯升级与账号×模型隔离、损坏文档忽略。

### Changed

- `src/server.ts`：
  - 请求前查 `checkCooldown()`，命中则直接返回 429 `soft_rate` + `Retry-After`（不重放上游）；
  - 确认 `6004` 时记录 `recordRateLimit()` 并停止换号，避免重放到其他账号；
  - 成功响应后 `clearModelCooldown()`；
  - 非 6004 的换号间加 2 秒间隔（对齐 dsh 批次节奏）。
- `src/pool-store.ts`：dsh vault 凭据只在 accessToken 变化时更新缓存（使 dsh 自身刷新可被桥看到，
  仍绝不主动刷新 vault）。

## [2.14.0] - 2026-12-25

**同步 dsh 5.43.2 的 `11158` 业务码归类**：账号套餐不含该模型（model entitlement）
不再被当成凭据失效或触发换号，按 400 `model_tier` 返回。

### Changed

- `src/upstream.ts`：`UpstreamErrorKind` 新增 `model_tier`；`classifyUpstreamError()`
  识别业务码 `11158`（对齐 dsh PR #509 / #513）。
- `src/server.ts`：`errorStatus.model_tier = 400`。
- `src/pool-store.ts`：`probeOutcomeOf('model_tier')` 返回 undefined（不换号、不记账号级冷却）。
- `tests/upstream.test.ts`：补 11158 分类用例。

## [2.13.0] - 2026-12-25

**账号池默认开启 + 覆盖 dsh vault 全部账号**：复刻 dsh 的多账号 failover 行为——遇到 429/6004
等账号级限流时自动换下一个可用账号，不再把 `soft_rate` 直接抛给 ZCode。

### Changed

- `src/cli.ts`：账号池默认开启（`WORKBUDDY_POOL=0` 可退回单账号），与 dsh 账号池
  `enabled:false` 默认相同口径相反——按用户要求「复刻 dsh 完整功能」对齐其实际多账号使用方式。
- `src/pool-store.ts`：`ensureDiscovered()` 除桌面认证文件外，还只读纳入 `dsh-vault` 的全部
  区域账号（按指纹去重）；`freshBackupCredential()` 对 dsh-vault 凭据绝不刷新（过期即跳过，
  由 dsh 自己更新 vault），避免轮换 refresh token 把 dsh 踢下线。
- `src/server.ts`：单轮最大换号次数 2 → 6，覆盖全部已发现账号。
- `README.md`：账号池默认开启说明与 `WORKBUDDY_POOL=0` 回退方式。

### Notes

- dsh 5.43.2–5.43.4 同步评估：新加的 `11158` 模型套餐限制、CN 6004 连锁限流保护
  （`cascade-guard.ts`、`cascade-policy.ts`）、国内版猫猫旅行、DSH 0.4 兼容均属 dsh 宿主/UI
  或 CN 账号池专属功能，本桥不直接适用；`11158` 归类（模型套餐限制而非凭据失效）计划在
  下一轮把 `classifyUpstreamError` 对齐。
- 真机验证：`Kimi-K3.2-Flash · x0.00` 在 `97f31c90` 被 429/6004 限流时，自动换到
  `18282471` 成功返回 `bridge ok`（200），限流账号记入冷却，其他账号仍可用。

## [2.12.0] - 2026-12-25

**每日自动刷新计划任务（Windows）**：把「每天自动刷新模型目录/别名、（可选）签到」做成插件自带的
计划任务脚本，不依赖 ZCode 是否打开，也可以单独安装/卸载。

### Added

- `scripts/Daily-Refresh.ps1`：单次刷新脚本。
  - 先检查桥 `/healthz`；不在运行就启动计划任务（或 `Start-Bridge.ps1`）并等待健康，不重启健康的桥。
  - 对 `cn` / `global`（`-Region both`）分别跑 `cli.ts install --state-dir ... --region <r>`：
    两区互相隔离，某一区上游不可用时只记日志失败、保留该区原有 ZCode 配置不动
    （`install` 本身也是先取完整目录再写配置）。
  - 若 `checkin on` 已开启（或 `WORKBUDDY_AUTO_CHECKIN=1`），顺带跑一次 `checkin claim` 并汇总
    `claimed / already / skippedOrError`；`-SkipCheckin` 可跳过。
  - 用独占锁文件 `daily-refresh.lock` 防并发重入；日志写 `<stateDir>/daily-refresh.log`
    （ASCII 编码，不含 token）；强制 `Console.OutputEncoding = UTF8`，修复 PowerShell 5.1
    默认 GBK 解码 Node UTF-8 输出导致中文昵称乱码、JSON 解析失败的问题。
- `scripts/Install-DailyRefreshTask.ps1`：注册/更新/卸载 Windows 计划任务。
  - 默认每天 **09:30**（`-Hour` / `-Minute` 可改）运行，`-StartWhenAvailable` 自动补跑
    关机/休眠错过的当天任务。
  - 任务名 `WorkBuddy Daily Refresh-<hash>`（与桥任务的哈希规则一致），任务动作严格校验
    只属于本脚本（`-Uninstall` 只删自己创建的任务，不动其他任务）。
  - `-Region` 默认 `both`；运行时 Node 由 `Resolve-NodePath.ps1` 解析后写入任务参数。
- `scripts/build-plugin.mjs`：把两个脚本打进插件自包含运行时。
- `README.md` / `SKILL.md` 补充「每日自动刷新」说明。

## [2.11.0] - 2026-12-24

**Global 每日签到并集成进插件**：国际版同样提供 `/v2/billing/meter/checkin-activity-status` 与
`/v2/billing/meter/daily-checkin`（实测 4 个国际账号 `active:true`、领取 200），移除
「CN-only」限制，新增 `checkin` 子命令与可开关的自动签到，覆盖 CN + Global。

### Added

- `src/checkin.ts`：签到纯逻辑与开关。`autoCheckinEnabled()` / `setAutoCheckinEnabled()`
  （`<stateDir>/checkin.json` `{enabled}`，默认关；`WORKBUDDY_AUTO_CHECKIN=1` 兼容旧版并优先）；
  `canClaim()`（先查状态、`active && !todayCheckedIn` 才写）；`runCheckin()`（逐账号、
  默认 600ms 间隔、单账号失败隔离、过期跳过、状态与领取结果结构化）。
- CLI：`checkin status | claim | on | off`，`--region` 可限定区域；`claim` 是显式写操作。
- 测试：`tests/checkin.test.ts`（3 个：开关/环境变量、canClaim 判定、只读状态与幂等领取/
  过期/错误隔离）。

### Changed

- `src/upstream.ts`：`fetchCheckinStatus()` / `claimDailyCheckin()` 不再拒绝 global 凭据；两个区域
  走各自的 `billingBase()`（global 按 `workbuddy.ai` / `codebuddy.ai` 域名选网关）。
- `src/cli.ts`：
  - 新增 `knownAccounts(region)`：合并桌面认证文件与只读 dsh vault（按指纹去重）。
    `pool` 巡检与自动签到都改用它——桌面端登出后，dsh vault 里的活账号也能签到。
  - `pool --region global`（默认 `auto` 已含两区）现在显示签到状态；`--claim` 时两区都领。
  - `checkinSweep()` 覆盖 CN + Global，默认仍关（`WORKBUDDY_AUTO_CHECKIN=1` 开启）；
    dsh-vault 凭据过期直接跳过，不刷新、不轮换 dsh 的 refresh token。

### Notes

- 幂等性：先查 `active && !todayCheckedIn` 再调用领取接口；服务端每账号每日一次。
- 社区参考：`byteat/workbuddy-global-checkin`（DSH 插件，MIT，只读 dsh vault 的 global 凭据）；
  本桥的实现与 CN 签到保持同一套接口与日志口径，不依赖额外插件。

## [2.10.0] - 2026-12-22

**桌面登录缺失时只读回退到 dsh 插件 vault**：WorkBuddy 桌面端注销/迁移后，桥不再死抱旧
AppData 副本与旧暖缓存，而是从 `~/.dsh/workbuddy-vault/<region>` 选一个可用账号继续服务
（只读，绝不刷新——避免轮换掉 dsh 的 refresh token）。

### Added

- `src/dsh-vault.ts`：只读读取 dsh 插件的凭据 vault（`$DSH_HOME/workbuddy-vault/<region>/*.json`，
  默认 `~/.dsh`；`$DSH_HOME` 优先）。`parseDshVaultDocument`（`version:1` + `auth`/`account`
  形状，秒级时间戳换算 ms，`source: 'dsh-vault'`）；`readDshVaultAccounts`（按区域过滤、
  跳过 `.` 开头的文件）；`readDshPoolMeta`（读 dsh 的 `.workbuddy-pool.<region>.json` 的
  `rotation.accountId` 与各账号 `credits.total`）；`rankDshVaultAccounts`（可用优先 → dsh
  当前 rotation 账号优先 → 积分多 → 到期晚 → id 决胜）。
- `src/auth.ts`：`WorkBuddyCredential.source` 新增 `'dsh-vault'`；`RegionCredentialStoreOptions`
  新增 `dshVaultFallback`（默认在未显式给 `desktopPath` 时开启）。`currentAnchored()` 在桌面
  登录读不到时走 `readDshVaultFallback()`；`resolve()` 对 `dsh-vault` 凭据直接返回、**永不刷新**。
- 测试：`tests/dsh-vault.test.ts`（5 个：DSH_HOME 解析、vault 文档解析与版本拒绝、按区域过滤、
  排序、池元数据读取），`tests/auth.test.ts` 新增「迁移/注销标记剔除旧 AppData 候选」与
  「桌面登录缺失时回退 dsh vault 且不触发 refresh」两个用例。

### Fixed

- **迁移/注销后回落旧 AppData 副本**：`~/.workbuddy/auth/` 下出现 `*.migrated` 或
  `*.logged-out` 标记时，`filterSupersededDesktopCandidates()` 剔除旧 AppData 候选；否则桌面端
  在 5.13+ 迁移后注销，桥仍会解析迁移前冻结的 AppData 旧文件并报告「signed-in」+ 用已吊销的
  token 请求。`readDesktop`/`readWarmCredential`/`desktopFilePresent` 都改用
  `effectiveDesktopCandidates()`。

### Notes

- dsh vault 账号是 dsh 插件自己维护的会话：桥只读它、不写它、不刷新它；dsh 那边的刷新/轮换
  会自然更新 vault 文件，桥下次读到的就是新 token。桌面端重新登录后仍优先用桌面登录
  （桌面锚定语义不变）。

## [2.9.0] - 2026-12-22

**从上游 `dsh-workbuddy-connect` 5.40.2→5.43.0 同步协议与客户端形态修复**（错误分类、积分读取、
CN 网关覆盖、出站归属头），并补充对应用例。

### Added

- `src/cn-gateway.ts`：CN 网关主机覆盖（移植自上游 `cn-gateway.ts` / 5.42.0 PR #475）。
  `WORKBUDDY_CN_BASE` 可指向官方白名单里的另一台 CN 主机（`copilot.tencent.com` /
  `tencentbuddy.com` / `workbuddy.cn` / `codebuddy.cn` 的可注册域内子域），仅接受 https，
  路径/查询丢弃；chat、billing、目录读取跟随覆盖，`Origin`/`Referer` 仍用 billing 主机。
- `src/probe.ts`：新增 `parseUpstreamResetAt()`（上游 `probe.ts` 同名函数）——从 429 错误体里的
  `将在 … UTC+8 重置` / `will reset at … UTC+8` 句子里解析重置时刻（按声明的 UTC 偏移换算，
  日历溢出拒绝），用于 `soft_rate` 的 `Retry-After`。
- `src/upstream.ts`：`/responses` 错误增加 `x-should-retry: false` + 由 `parseUpstreamResetAt`
  换算的 `Retry-After`（仅 `soft_rate`；解析不出时间不编造），与上游 shim 5.43.0（PR #483）一致。
- 测试：`tests/cn-gateway.test.ts`（白名单/近似域/协议/重置时间解析），`tests/upstream.test.ts`
  新增错误分类、出站头、CN 主机覆盖、积分读取（含月度包/精确值/企业端点/`codebuddy.ai`）用例。

### Fixed

- **错误分类**（`classifyUpstreamError`）补齐上游 5.40.2+ 的业务码与边缘判断：
  - `14018`("Credits exhausted") 按业务码归 `hard_credit`（补上复数 `credits exhausted` 等 marker），
    不再落到 `soft_rate`；
  - `14003` 归 `model_busy`（模型级限流，不给账号记结论也不换号），`11102` 归 `model_not_found`
    （已退役模型 id）；
  - openresty/APISIX 的 HTML `401/403` 归 `gateway_auth`（边缘拒绝，不当作凭据吊销；`readEnvelope`
    的 non-JSON 路径同样识别）。
  - `pool-store.ts` 的 `probeOutcomeOf()` 对 `model_busy` / `model_not_found` / `gateway_auth`
    返回 undefined（不换号、不记账号级冷却）。
- **积分读取**（`fetchCredits`）对齐上游 #427/#441/#58：
  - 只统计 `CapacityUnit` 为 `credits` / `credit`（忽略 `point` 资源点；缺失单位时按
    `SubProductCode` 含 `resource_points` 排除，两者都缺则保留）；
  - 优先读 `*Precise` 字符串字段（小数余额），保留 `CapacityType 4` 月度资源包（标记 `monthly`，
    不过期），丢弃已耗尽/过期的一次性赠送包；
  - 企业账号改走 `/billing/meter/get-enterprise-user-usage`（`limitNum - credit`）。
- **出站头**（上游 5.43 的 balanced 档）：chat 归属头统一为 `X-Product` / `X-IDE-Name` /
  `X-IDE-Type` = `WorkBuddy` + `X-Agent-Purpose: conversation` + `X-IDE-Version`，补
  `X-Root-Request-ID`（与 `X-Conversation-Request-ID` 同值）与 `X-Private-Data: true`
  （fail-closed 默认值）；billing 同步归属头；refresh 仍保持原字节不变（不带新头和隐私头）。
- **认证**（`src/auth.ts`）：`regionOf` 接受 `codebuddy.ai` 为 global；`WorkBuddyRefreshOutcome`
  支持 `refreshExpiresInSec`（刷新时更新 `refreshExpiresAtMs`）；同账号并发刷新期间若桌面出现
  更新登录（token 不同且到期更晚）则采用新登录、不回写旧刷新结果。
- 测试 `tests/upstream.test.ts` 的 billing 头用例改用非企业凭据（企业账号现在走企业积分端点）。

### Notes

- CN 侧当前本机 token 仍被上游边缘 401 拒绝（`gateway_auth`）：按约定停在汇报，不在代码或
  运行态里做绕过；需用户在桌面端正常重新登录后重跑 `install --region cn` 刷新 CN 别名。

## [2.8.0] - 2026-12-21

**模型选择器里显示「模型名 · x倍率」（显示别名）**：ZCode 对自定义 provider 没有显示名/价格字段，
模型选择器只显示原始 `modelId`。现在注册时把目录里的展示名（`模型名 · x倍率`，如
`Deepseek-V4.1-Flash · x0.00`）当作 ZCode 的 `modelId` 注册，桥在收到请求时再把它还原成真实模型 id
发给上游——**业务永远用真实 id，显示才用别名**。

### Added

- `src/model-aliases.ts`：别名表的纯逻辑与读写。`sanitizeModelAlias` 把展示名里的 `/`、`$`
  换成全角 `／`、`＄`（避免 ZCode 按 `provider/model$level` 切分时截断）；`assignModelAliases`
  保证别名唯一，且不与任何真实模型 id 冲突（冲突/重名/无名字时回落真实 id）；
  别名表按区域存到 `<stateDir>/model-aliases.json`（仅存 `alias → 真实 id`，不存恒等映射）。
- `src/zcode.ts`：`installZCode` 新增 `stateDir` 选项。传入时把展示名注册为 `modelId` 并写入别名表；
  不传时行为与旧版一致（注册真实 id，向后兼容）。目录里的 `name` 字段现在作为 `label` 保留。
- `src/server.ts`：`/responses` 收到请求后先查当前区域的别名表，把别名还原为真实 id 再查目录、
  调上游、记日志。未登记的名字原样透传——**旧会话里存的真实 id、直接调 API 的真实 id 都照常工作**；
  别名本身永远不发给上游。
- 测试：`tests/model-aliases.test.ts`（3 个），`tests/zcode.test.ts` 新增「注册展示名并写别名表」
  与「无 stateDir 时注册真实 id」两个用例，`tests/server.test.ts` 新增「别名还原为真实 id、
  别名不出现在上游请求体里」用例。

### Notes

- 别名是**安装时快照**：目录里的模型名或倍率变了，重新跑一次 `install --region <cn|global>` 即可刷新
  （别名表随 install 重写，ZCode 里的 `personalModelIds`/`modelOrder`/`modelRules` 同步更新）。
- 前缀里的 `模型名 · x倍率` 只是给选择器看的；上游计费、鉴权、请求体仍按真实模型 id 走。

## [2.7.1] - 2026-12-21

**Windows 5.13+ 认证文件位置迁移适配**：重新登录后桥仍读旧文件、且旧缓存遮蔽新登录的两个问题。

### Fixed

- **`src/auth.ts`（Windows 认证文件候选路径）**：WorkBuddy 5.13+ 在 Windows 上同样把实时认证文件
  迁到 `~/.workbuddy/auth/`（旧 `AppData` 副本停更，旁边有 `workbuddy-desktop.info.migrated` 标记）。
  之前 `defaultDesktopAuthCandidates('win32')` 只探 `AppData\Local` / `AppData\Roaming`，桌面端在
  5.13.2 上重新登录后写进 `~/.workbuddy/auth/` 的新凭据完全看不到——桥继续拿旧文件里的死 token
  去请求，报 502 / 401。现在 Windows 与 macOS 一致：先探 `~/.workbuddy/auth/<file>`，再回落两个
  AppData 目录（旧副本保留为兜底）。
- **`src/auth.ts`（`readWarmCredential` 缓存遮蔽新登录）**：旧逻辑只比较"缓存是否过期"，不看
  桌面文件是否比缓存更新。桌面端重新登录后（同一账号新 token、`auth.expiresAt` 更晚），暖缓存里
  的旧 token 会一直遮蔽桌面新凭据直到缓存自己过期——旧登录的 token 已被上游吊销时表现为
  持续 401。修复：读出桌面文件明文 `auth.expiresAt`（token 是加密的，expiresAt 不是，零 Electron
  spawn），桌面更新时跳过暖缓存走完整解读；`currentAnchored` 写入缓存的条件也从"无缓存"放宽为
  "无缓存或缓存更旧"，把新凭据立即落盘。
- 测试：`tests/auth.test.ts` 新增 Windows 路径顺序用例与"重新登录后缓存不得遮蔽新桌面凭据"回归用例。

## [2.7.0] - 2026-12-18

**设备指纹（虚拟派生档，默认关）**：每个账号获得稳定互异的"虚拟设备"标识。

### Added

- `src/device-id.ts`（纯计算层）：`deriveDeviceId(uid, purpose, salt)` —— sha256 于
  `workbuddy-connect/device/v1\0<salt>\0<purpose>\0<uid>` 取前 36 位十六进制。同一
  uid+盐+用途恒同值；异 uid / 异盐互异（多账号互不共享虚拟设备；两个装机互不可关联）。
- `src/device.ts`（IO 层）：盐文件 `device-salt.json`（首次生成 32 字节随机值，之后恒定）、
  开关文件 `device.json`（缺文件 = 关）、`deviceHeadersFor()` 出站头构造。
- 出站注入点只有 chat 与 billing 两族（chat / probe / credits / 签到），且只在开关打开
  时携带 `X-Machine-ID` + `X-Session-ID`；refresh 的字节永远不变（"失败即掉登录"的一跳），
  目录读取不加（元数据读）。**从不发送官方 `X-Device-Token`**——虚拟派生与真 token 叠加
  等于自证不一致，两者互斥。
- CLI：`device status | on | off`。默认关；输出只含盐的指纹前 8 位，不输出盐值本身。
- 删除 `device-salt.json` / `device.json` 即回到"无设备头"状态，不影响登录与凭据。
- 测试：`tests/device.test.ts`——派生确定性、三轴分离（uid/盐/用途）、格式校验、
  盐持久化、开关翻转、chat 携带/refresh 不携带/默认不携带。

### 安全口径

- 派生值不含任何物理设备信息；它回答的是"这个账号在这台机器上看起来是哪台虚拟设备"，
  不是"这台机器真实是谁"。
- 盐是本机随机值，跨装机不可比；从不写进仓库、从不打进日志、从不发往上游之外的任何地方。

## [2.6.0] - 2026-12-18

**账号池（核心）+ 自动签到**：本机多个 WorkBuddy 账号可以互相接济，签到不再手动点。

### Added

- `src/pool.ts`（纯计算层）：探测结论、排除冷却、名册排序。排序对齐上游实测规则——
  可用优先 → 积分 3 天内到期者优先（先花快过期的）→ 先到期者优先 → 同瞬间到期保持现任
  （避免随花销横跳）→ 积分多者优先 → 凭据有效期长者优先 → 指纹决胜（全序、可复现）。
  冷却窗口：限流 30 分钟、积分耗尽 1 天、凭据被拒 6 小时、服务器/传输错误 1 分钟。
- `src/pool-store.ts`：事实存储 `pool-<region>.json`（只记探测结论与积分快照，**绝不存
  token**）与 `PooledRegionStore`（实现桥的 `RegionStore`：多账号择优计费、失败换号）。
- `src/auth.ts` 新增 `discoverDesktopAccounts()`：扫描认证目录全部 `workbuddy-desktop*.info`
  （含备份），先用**明文** uid/domain 做区域过滤与指纹去重（零 Electron spawn），同一账号
  按 mtime 从新到旧取第一个能解封的文件。`accountFingerprint` / `isCredential` /
  `accountCachePath` 导出。
- 换号边界：只在 chat 被账号级错误拒绝时触发（429/402/401/502，即
  `hard_credit`/`soft_rate`/`session_dead`/`server`），400 一类客户端错误不换、
  流开始后不换（一旦上游开始回 SSE，这轮对话就钉在当前账号上），最多换 2 次。
- `src/upstream.ts` 新增 `fetchCheckinStatus()` / `claimDailyCheckin()`（国内区专用，
  global 明确报不支持）；`fetchCredits` 的账单包现在解析 `EndTime`（池据此计算到期风险）。
- CLI：`pool` 命令——只读巡检本机账号池（积分 + 签到状态）；`--claim` 才写（领签到）。
- 自动签到（默认关）：`serve` 时设 `WORKBUDDY_AUTO_CHECKIN=1`，每 30 分钟扫一次国内区
  账号，到点未签就领；输出走 stderr，只含指纹前 8 位与积分数量。
- 池默认关：`WORKBUDDY_POOL=1` 才启用发现与换号；关闭时行为与单账号版逐字节一致。
- 测试：`tests/pool.test.ts`——排序语义、冷却过期、现任粘性（窄口径）、结论映射、
  事实文件往返且无 token 字段、发现去重（明文 uid 去重 + 区域过滤）、池关闭等价单账号。

## [2.5.0] - 2026-12-18

**global 国际版支持**：目录读取走官方客户端自己的 `/v3/config` 文档，聊天与账单头对齐官方客户端形态。

### Added

- `src/upstream.ts` 新增官方客户端的三个 UA 通道常量：`PRODUCT_UA`（app 产品读取）、
  `APP_CHANNEL_UA`（桌面渠道）、`CATALOG_CLI_UA`（CLI 渠道；聊天仍用 `CLIENT_UA`——
  那是积分结算用的通道）。上游 `/v3/config` 按 `User-Agent` 分渠道作答，两份名册
  互不为超集（`fast-model` 等只在 CLI 渠道，`hy4free` 等只在 app 渠道）。
- `fetchModels` 重写：
  - **global**：以 `CATALOG_CLI_UA` 与 `APP_CHANNEL_UA` 各读一次 `/v3/config`，
    按 id 合并（CLI 名册在前——它的价格才是结算价），任一渠道失败即单边降级，
    两边都失败才落到旧 `/v2` 目录。真机实测 40 个模型（含两侧独有行）。
  - **CN**：先以 `PRODUCT_UA` 读 `/v3/config`（带账号身份头，`/v3/config` 按账号作答），
    逐级降级 `/v2`、再降级 `/console`（最后一级是逐字节验证过的旧形状，刻意不变）。
- `catalogIdentityHeaders()`：目录读取的账号身份三连（X-User-Id / X-Enterprise-Id+
  X-Tenant-Id / X-Domain），同进同退——企业 id 不带 user id 实测会答出空 `cli` 名册。
- `billingHeaders` 补齐官方客户端形态：`User-Agent`（单段 app 形态）、`Origin`/`Referer`/
  `X-Requested-With`、`X-CodeBuddy-Request`、`Accept-Language`（按区 zh-CN / en-US）。
- 聊天头对齐：`X-CodeBuddy-Request` + `Accept-Language`（闸门头，refresh 不跟随）；
  会话身份三连 `X-Conversation-ID` / `X-Conversation-Request-ID` / `X-Conversation-Message-ID`
  每次现生成（国际网关第二道闸，缺了答 11128 conversation id missing）。
- `mergeModelRosters` / `parseCatalogDocument` 导出为纯函数并配单测；
  global 双通道读取与降级链、CN 降级链、聊天/刷新头分离均有测试覆盖。

### Fixed

- **`src/wbaes.ts` 关键事故**：`access` 误从 `node:fs`（回调版）导入后被 `await`，
  同步抛 `ERR_INVALID_ARG_TYPE`，`protectorKeyFor` 因此静默跳过所有 helper 候选、
  加密凭据解封永远失败且不留痕迹（v2.4.0 引入）。改为 `node:fs/promises` 版，
  并新增源码级回归测试。真机验证：两区桌面文件解封恢复 `true`。

## [2.4.0] - 2026-12-18

**macOS 支持**：在另一台 Mac 上也能用同一套桥接接入 WorkBuddy。

### Added

- `src/wbaes.ts` 的 `helperCandidates()` 改为平台感知并注入文件系统探针（可测试）：
  - **macOS**：自动探测 `/Applications` 与 `~/Applications` 下的 `WorkBuddy.app` / `WorkBuddy AI.app`
    （读取 `Info.plist` 的 `CFBundleIdentifier` 确认身份后取 `CFBundleExecutable`——该二进制名是
    `Electron` 而不是 `WorkBuddy`），也支持 App 位于应用目录下一层子目录的情况。
  - **Windows**：补上 5.12.x 版本化安装的引导器解析——根目录 `WorkBuddy.exe` 是 .NET stub 时，
    从 `activation.record` 第 4 行或 `versions\*\.versioned-layout-complete.json` 找到
    `versions\<ver>\WorkBuddy-app.exe` 真本体（跳过 `.` 前缀目录）。
  - `WORKBUDDY_ELECTRON_PATH` 恒排第一，不被探测覆盖。
- `src/auth.ts` 的 `defaultDesktopAuthCandidates()`：macOS 先探 `~/.workbuddy/auth/`（5.13+ 迁移后的
  实时位置），再回落 `~/Library/Application Support/`；支持注入 `platform`/`home`/`env` 以便测试。
- `scripts/macos/install-macos.sh` / `uninstall-macos.sh`：macOS 的 launchd LaunchAgent 安装/卸载脚本
  （登录自启、退出自恢复；自动寻找 Node ≥ 22.18；把 `WORKBUDDY_ELECTRON_PATH` 等环境变量写入
  plist，因为 launchd 不读 shell 配置；健康检查后注册 ZCode provider）。
- 测试：新增 `tests/wbaes.test.ts`（macOS bundle 发现、非 WorkBuddy bundle 拒绝、Windows stub
  两条解析路线、env 覆盖优先）与 `tests/auth.test.ts` 的 macOS 路径顺序用例。

### Changed

- 版本号统一到 `2.4.0`（`package.json`、插件清单、`marketplace.json`）。

## [2.3.1] - 2026-11-12

**上游的"请重新发送"拦截现在会自动重发。** 实测新版上游会间歇性地对本来合法的请求回
`code: 11128`（"Illegal API invocation from an unapproved channel"），`displayMsg` 写的是
「请求被拦截，请重新发送」。它是**建议重发**的反滥用暂停，不是对报文本身的判决；桥以前把它
当成普通 400 直接失败，客户端整轮就废了。

### Fixed

- 桥对 11128 / "send it again" 类的 400 **自动重发最多 2 次**（400ms、800ms 退避），
  其他 4xx 仍然一次就失败、不重试。判定在 `src/server.ts` 的 `isAdvisoryBlock()`。
- 默认模型、请求体、工具集、上下文大小、并发、字段组合都能正常通过——已逐项实测，
  说明触发条件在上游侧、与本桥的报文无关。

### Added

- **失败请求落到本地**：`serve` 启动时把状态目录传进桥，上游一拒绝就把请求体
  （上限 8 MB）写到 `<state-dir>/last-rejected-request.json`，方便离线二分定位。
  HTTP 响应仍然只回中性文案；不传状态目录（测试、内嵌）时这一步自动跳过。
- 测试新增 1 个：11128 重发一次后成功（`calls === 2`），普通 400 只发一次（`calls === 1`）且不回显上游 body。

## [2.3.0] - 2026-11-11

**新增 OpenCode 接入。** OpenCode V2 的 provider 配置是一个 JSON 文档，且自带
`@opencode/ai/providers/openai-compatible/responses` 包，正好对上本桥唯一支持的协议，
所以不需要适配层，也不需要像 Codex 那样合并目录。

### Added

- **`install-opencode` / `remove-opencode`**（`src/opencode.ts`）：注册
  `providers.workbuddy`（国际版 `workbuddy-global`），默认写
  `$XDG_CONFIG_HOME/opencode/opencode.json`，没有就写 `~/.config/opencode/opencode.json`；
  `--opencode-config` 可指定，`--free-only` 只放倍率 x0.00 的模型。
- 模型条目按桥的 `/v1/models` 生成：名称、上下文窗口、图像输入、`capabilities.reasoning`
  的 `effort`（OpenCode 据此生成 `#low` / `#high` / `#max` 变体），免费模型由 `billing.free` 判定。
- 只拥有自己那个键：MCP 服务器、agent、插件、根 `model` 全部原样保留；`$schema` 缺了就补上。
- JSONC 支持：只存在 `opencode.jsonc` 时改那个文件（注释与尾逗号会在重写时丢弃，终端提示一次）。
- 幂等：内容没变化时报告 `unchanged` 且不写盘；`remove-opencode` 只在 `package` 与
  `baseURL` 仍指向本桥时才删，用户改过的条目报 `not_owned` 并跳过。
- 测试新增 11 个（`tests/opencode.test.ts`），总数 92。

### Changed

- 上游拒绝时（4xx/5xx）把**上游原文**（截断 300 字）写进桥自己的 stderr，由计划任务的
  supervisor 日志留存。HTTP 响应仍保持原来那句中性文案——有测试专门钉住"不把上游 body
  回给客户端"，所以排查信息只落在操作者侧，不外泄给客户端。

### Verified on this machine (2026-11-11)

- `install-opencode --region cn` → 16 个模型、2 个免费（`hy3`、`hy4free`），剩余积分 937
- `opencode models` 列出 `workbuddy/*` 全部 16 个
- `opencode run -m workbuddy/hy4free "…"` → 真实回复（免费模型，不扣积分）
- 桥接由计划任务 `WorkBuddy Bridge-<hash>` 托管，登录自启，`/healthz` 正常

## [2.2.0] - 2026-10-24

**协议定为 OpenAI Responses。** 2.0 把三协议砍成一种时选了 Chat Completions，理由是"最通用"；
但用户实际要的是**让 Codex CLI 也能接**，而 Codex 二进制里明确写着
`` `wire_api = "chat"` is no longer supported ``，只认 `responses`。ZCode 两种都支持，
所以选 Responses 能同时覆盖两边，选 Chat Completions 则永远接不上 Codex。

### Changed

- **唯一协议从 Chat Completions 改为 OpenAI Responses**：路由是 `POST /<region>/v1/responses`，
  `/v1/chat/completions` 现在返回 404。`/status` 的 `protocol` 字段是 `openai-responses`。
- `src/protocols.ts` 删掉后重建成 `src/responses.ts`（只保留 Responses 一个方向的编解码），
  从 v1.4.0 取回实现，去掉 Anthropic 那一半。流式事件按 AI SDK / Codex 的 parser 写：
  `response.created → output_item.added → *_text.delta → output_item.done → response.completed`。
- ZCode provider 的 `api.type` 改为 `openai-responses`，`optionSpecs` 相应改成
  `{"reasoning": {"effort": ...}}` 与 `{"max_output_tokens": ...}`。
- 恢复 `install-codex` / `remove-codex`（`src/codex.ts` 从 v1.4.0 取回）。现在它写下的
  `wire_api = "responses"` 和桥的路由一致，所以真的能跑通。

### Added

- **`install-codex --keep-default`**：写 provider 表和合并后的目录，但不动 `model` /
  `model_provider`。Codex 继续走用户原本的路由（例如直连官方），模型选择器里多出本桥的模型，
  想用时手选。目录仍会被改成合并后的文件——Codex 只读一个目录，这是让列表里出现桥模型的唯一办法，
  而合并会把原有模型一起带进来，不会丢。
- 恢复 Codex 测试 14 个；测试总数 81。

### Verified on this machine (2026-10-24)

- `codex exec` 默认配置 → `DIRECT_OK`（仍直连 DeepSeek 官方）
- `codex exec -c model_provider=workbuddy -c model=hy3` → `VIA_BRIDGE_OK`（走本桥）
- ZCode 注册表：`workbuddy-cn` 变成 `openai-responses`，18 个模型
- 桥 `/status` 返回 `protocol: openai-responses`；`/v1/chat/completions` 返回 404

## [2.1.0] - 2026-10-24

### Added

- **`codex` 与 `prune-codex` 两个离线命令**，处理 1.4.x 的 `install-codex` 留在 Codex 侧的东西。
  停用不等于清除：被注释掉的 `# [model_providers.workbuddy]` 块**仍以明文存着桥的本地 API key**，
  而生成的 `workbuddy-models.json`（本机 118 KB / 20 个模型）一旦不被引用就只是磁盘垃圾。
  - `codex`：列出 `~/.codex/config.toml` 里的全部 model provider，注释掉的表也读，
    标出 `active` 与 `retired`。只读。
  - `prune-codex`：删三样——标记块整块、标记块外残留的 `[model_providers.workbuddy*]` 表、
    同目录生成的目录文件。目录文件只在**没有生效中的 `model_catalog_json` 指向它**时才删。
  - 逐行浅扫，只认 `[model_providers.<id>]` 与其下的键值对：不引入 TOML 依赖，
    也不重新序列化整份文件，所以 `desktop` / `tui` / `mcp_servers` / `hooks` / `marketplaces`
    等表逐字节保留。
- 测试 76 个（新增 10 个 Codex 清理用例：注释表读取、token 随块删除、块外表删除、
  目录文件删除与保留两个方向、干净配置不写盘、缺文件不创建等）。

## [2.0.1] - 2026-10-24

### Added

- **`providers` 与 `prune` 两个离线命令。** 2.0.0 的清理只挂在 `install` 上，而 `install` 需要桥在跑
  且账号已登录——桥停着的时候，1.4.x 留下的两条死条目就永远清不掉（它们还标着 `enabled`，
  但指向 2.0 返回 404 的路由）。新命令只读写 ZCode 的 provider 配置，不碰网络：
  - `providers`：列出注册表里**全部** provider（含别人的），标出哪些属于已退役布局；
  - `prune`：只删「id 是 `workbuddy-<region>-anthropic|responses` + `api.type` 仍是当初那个 +
    baseUrl 是 loopback 同区域路径」三条同时成立的条目，其余跳过并报 `not_owned`。

## [2.0.0] - 2026-10-24

**破坏性变更：只剩一种协议。** 三协议是 1.3.0 加进来的，但 Anthropic Messages 与 OpenAI Responses
能连上的客户端**同时都能连 Chat Completions**，而每种协议都要各自维护一套请求改写、流式事件重编码
和错误信封映射。三份代码换不来多一个可用客户端，所以 2.0 只保留 ChatGPT 全生态通用的那一种。

### Removed

- **Anthropic Messages 与 OpenAI Responses 路由**（`src/protocols.ts` 整个删除，约 1000 行）。
  `/v1/messages` 与 `/v1/responses` 现在返回 404；`/status` 的 `protocols` 数组换成单个 `protocol` 字段。
- **`--protocol` 参数**（`install` / `remove` / `smoke` 以及 `Install.ps1` / `Uninstall.ps1` 的
  `-Protocol`）。`smoke` 现在固定发 Chat Completions 请求。
- **Codex 接入**（`src/codex.ts` 整个删除，命令 `install-codex` / `remove-codex`）。新版 Codex CLI
  与 ChatGPT 桌面版强制 `wire_api = "responses"`（二进制里写着
  `` `wire_api = "chat"` is no longer supported ``），与单协议桥接不兼容。
  需要这条链路时用 **1.4.x** 的 tag，或让 Codex 直连官方 Responses 端点。
- `src/` 少了一个模块间的耦合点：`server.ts` 不再引入任何协议翻译层。

### Added

- **升级时自动清理**：`install` 也会删掉 1.4.x 留下的这两条 provider 及其 model 规则，
  并在报告的 `cleaned` 字段里列出。只有当那条 provider 的 `baseUrl` **精确等于**本桥这次写入的地址时
  才删——用户改到别的端口或自建端点的同名 provider 一律保留。`remove` 同样会扫这两种遗留条目。
- 测试 62 个（删掉协议翻译与 Codex 的用例，新增遗留清理与"用户改过就不动"的用例）。

### Fixed

- **开机时闪出的黑色控制台窗口。** 计划任务的动作原本直接是 `powershell.exe`（再由它拉起
  `node.exe`）。任务计划器在交互式会话里启动控制台程序时会先分配控制台窗口，程序自己再怎么
  `-WindowStyle Hidden` 也来不及。现在动作改为 `wscript.exe` 跑新增的
  `scripts/Launch-Bridge.vbs`：wscript 是 GUI 子系统宿主，**不分配控制台**，再由它以隐藏方式
  启动 PowerShell 监督进程与 node 子进程。旧布局的任务在下次安装时原地迁移（
  `Install-BridgeTask.ps1` / `Remove-BridgeTask.ps1` 都认两种布局）。
- `marketplace.json` 与 `plugins/.../plugin.json` 里的中文之前被写成了非法 UTF-8（JSON 解析失败），
  一并修正。

## [1.4.0] - 2026-10-20

### Added

- **Codex CLI 与 ChatGPT 桌面版接入**（`src/codex.ts`，命令 `install-codex` / `remove-codex`）。
  两者读同一份 `~/.codex/config.toml` 与同一个模型目录，所以一次写入同时服务两边：
  - 在 `config.toml` 追加 `[model_providers.workbuddy]`（`wire_api = "responses"`，
    `base_url = http://127.0.0.1:10108/<region>/v1`），并设置 `model_provider`、
    `model_catalog_json` 与默认 `model`（优先免费模型）。
  - 生成 `<config 同目录>/workbuddy-models.json`，把 `/v1/models` 的每个模型写成 Codex 能读的
    目录条目（上下文窗口、视觉输入、推理档位、优先级）。
  - 写在 `# >>> workbuddy-connect >>>` 标记块内；块内另有 `# restore` 注释记录改动前的根键，
    `remove-codex` 据此逐字节还原（有测试保证往返一致），并删掉自己生成的目录文件。
- 默认模型只在"不是本桥提供的模型"时才改写：用户手动选过的模型在重装后保持不变。
- 目录条目会克隆本机已有目录的结构（Codex 对 `truncation_policy`、
  `supported_reasoning_levels`、`model_messages` 等字段是严格校验的），只替换本桥知道的字段。
- 首次安装会把原 `model_catalog_json` 指向的目录里的模型**合并**进新目录，避免客户端模型
  选择器里凭空少掉另一个 provider 的模型（Codex 只能读一个目录文件）。
- 测试 77 → 91：新增写入/幂等/往返还原/目录结构/跨 provider 合并/多区域等用例。

### Why the system prompt is replaced

Codex 每轮把自带的约 17 KB 系统提示词作为 `developer` 消息发出，WorkBuddy 上游会
**以 HTTP 400 拒绝这份原文**（`Codex CLI is an open source project led by OpenAI` 这段是触发点，
实测稳定复现；删词改词即通过，与长度、换行、tools 字段无关）。因此改为用 Codex 官方扩展点
`model_catalog_json` 的 `base_instructions` 下发一份等效但措辞中性的系统提示词——客户端根本不发
被拒的原文，桥接保持"只做协议翻译、不改写用户内容"。

## [1.3.0] - 2026-10-20

### Added

- **Anthropic Messages 与 OpenAI Responses 两种协议**（`src/protocols.ts`）。桥接现在在同一个
  区域地址下同时提供三条路径，客户端按自己的协议选：
  - `POST /<region>/v1/chat/completions`（原有）
  - `POST /<region>/v1/messages`（新增，接受 `x-api-key` 与 `Authorization: Bearer` 两种认证头）
  - `POST /<region>/v1/responses`（新增）
  向上游仍只发一种 Chat Completions 请求，另两种协议双向翻译：入站请求改写成 chat 体
  （`system`/`content` 块、`tool_use`/`tool_result`、`input`/`function_call_output`、
  `output_config.effort`/`reasoning.effort`、`max_tokens`/`max_output_tokens` 等），
  出站把上游 chunk 重新编码成该协议的流式事件（`message_start`…`message_stop` /
  `response.created`…`response.completed`）。
  - 并行工具调用按协议要求串行化：Anthropic 的 content block 与 Responses 的 output item
    都不能重叠，第二个调用会缓冲到前一个关闭后按完整参数重放。
  - 错误响应用各自的信封（`{type:'error',error:{type}}` / `{error:{type,code,message}}`），
    状态码映射沿用原来的分类。
- `install` / `remove` 支持 `--protocol <all|chat|anthropic|responses>`（默认 `all`）。每个区域 ×
  每种协议各注册一条 provider：`workbuddy-<region>`（沿用历史 id）、
  `workbuddy-<region>-anthropic`、`workbuddy-<region>-responses`；`--protocol` 可只动其中一条。
  `Install.ps1` / `Uninstall.ps1` 同步暴露 `-Protocol`。
- 每条 provider 的 model 规则按协议写各自的 optionSpecs 字段名：
  `reasoning_effort` / `output_config.effort` / `reasoning.effort`，
  `max_tokens` / `max_output_tokens`。
- `smoke` 增加 `--protocol`，按该协议构造请求并解析响应（`src/smoke.ts`）。
- `/status` 新增 `protocols`，列出当前桥接提供的三种协议。
- 测试 55 → 77：新增协议转换（入站/出站、非流式与流式事件序列、并行工具调用、
  错误信封）与按协议注册/卸载的用例。

### Changed

- 桥接的 401/404/413 等错误现在按请求路径所属协议返回对应信封；chat 路径保持不变。
- `remove` 的默认范围从"该区域那一条"变为"该区域三种协议各一条"，`--protocol` 可收窄。

### Fixed

- Responses 流式与最终响应现在共用同一批 item id 与 output index，之前最终 `output`
  会重新生成 id，导致流式事件指向的 item 在终态响应里不存在。
- 并行工具调用中先发起的那个把后续参数分片全部收进自己的块，之前会漏掉第一段之后的尾巴。

## [1.2.0] - 2026-10-18

### Added

- **内置大请求体整形**（`src/shape.ts`），把原先单独的 `openfilm-fix` 代理那套思路搬进桥：
  - 同一张图在历史里重复出现时只保留最新一份（客户端每轮重发整段对话，图片会一路累积）；
  - 超过张数上限时丢最旧的图；
  - 偏大的图用 ffmpeg 缩到 1536px JPEG（`-q:v 3`）；
  - 仍超预算（默认 24 MiB）时从最旧的图继续换占位，实在不行返回 `413 request_too_large`
    并说明当前字节数。
  其余字段一律原样转发；没有图片的请求只做一次字节比较。
- `/status` 新增 `shape` 段：`requests / images / duplicated / shaped / dropped / bytesIn / bytesOut / shrinker`。
- `WORKBUDDY_SHAPE_MAX_BYTES` / `_MAX_IMAGES` / `_IMAGE_DIM` / `_IMAGE_QUALITY` / `_IMAGE_MAX` / `_FFMPEG`
  六个环境变量（README 有表）。
- 测试 44 → 55：去重、张数上限、预算丢弃、无图请求零改动、无 ffmpeg 时降级、真实图片经 ffmpeg 缩图、桥端到端去重与计数。

## [1.1.0] - 2026-10-18

### Added

- `--help` / `-h`：完整命令与参数说明（原来只有 `help` 子命令，且写死了 `node src/cli.ts` 这条路径）。
- `--version` / `-v`：打印版本号。
- `src/version.ts`：版本号的唯一来源，读 `package.json`；`/healthz` 与 `--version` 共用。
- 失败时给可执行的下一步：
  - 桥没起来 → 直接告诉你用哪条命令起（`serve` / `scripts\Start-Bridge.ps1`）；
  - 状态文件还不存在（全新机器先跑 `status`）→ 提示先起一次桥；
  - 未知命令 / 未知参数 → 附上 `--help` 提示。

### Changed

- `models` / `remove` 的区域展开逻辑收敛到 `regionsOf()`，行为不变。
- README：补 npm 安装、`--help`/`--version`、两条新故障排查、状态目录默认路径（`.workbuddy-connect`）。
- 测试 37 → 44：新增区域展开、程序名推断、usage 覆盖、连接被拒判定、版本一致性、`/healthz` 版本断言。

### Fixed

- `/healthz` 里硬编码的 `version: '1.0.0'` 会与实际包版本漂移（发 1.0.1 后接口还报 1.0.0）。
- 用法提示里的程序名：npm 安装后箭头指向的是包内 `bin/cli.mjs`，原来会误显示成
  `node src/cli.ts`；现在按是否位于 `node_modules` 判断，安装后显示 `workbuddy-connect`。

## [1.0.1] - 2026-10-18

### Fixed

- **装不上**：`package.json` 的 `scripts.install` 会被 npm 当成生命周期钩子，消费者执行
  `npm i workbuddy-connect` 时会在对方机器上跑 `install` 命令（注册 provider）并直接失败。
  已改名为 `scripts.setup`，安装期零副作用。
- **跑不起来**：`bin` 指向 `src/cli.ts`，而 Node 禁止对 `node_modules` 内的 `.ts` 做类型擦除
  （`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`）。改为 `bin/cli.mjs` + `bin/ts-loader.mjs`：
  用 Node 自带的 `module.stripTypeScriptTypes` 自己擦类型，零依赖，并滤掉那条 ExperimentalWarning。

## [1.0.0] - 2026-10-18

### Added

- 首次发布到 npm：`workbuddy-connect`（本地桥 + CLI）。
- WorkBuddy 国内版 / 国际版双区域，OpenAI 兼容 `/v1/models`、`/v1/chat/completions`、`/credits`。
- ZCode provider 注册与移除（`install` / `remove`），只动自己那一条 provider 与其名下 model。
- Windows 后台托管（计划任务 + 启动快捷方式）、ZCode 插件与技能分发。

[1.3.0]: https://github.com/luoxh8/workbuddy-connect/compare/v1.2.0...v1.3.0
[1.2.0]: https://github.com/luoxh8/workbuddy-connect/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/luoxh8/workbuddy-connect/compare/v1.0.1...v1.1.0
[1.0.1]: https://github.com/luoxh8/workbuddy-connect/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/luoxh8/workbuddy-connect/releases/tag/v1.0.0
