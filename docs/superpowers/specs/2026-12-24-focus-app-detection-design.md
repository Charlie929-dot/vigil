# 专注目标的预期应用与网站校验 — 设计

日期：2026-12-24
状态：待批准
分支：`t3/focus-app-detection`

## 意图与原因

VIGIL 桌面端已经通过原生 watcher 持续知道前台应用、窗口和浏览器域名，但专注计时仍只按墙上时钟累计：25 分钟一到就整轮计入，不管实际是在目标应用里还是在刷别的程序。希望专注时用已有的检测能力核对“这段时间是不是真的花在这个目标上”。

目标不一定是学习。每个目标可以可选地关联一个「守护规则 → 应用管控」里已有的应用组，以及一组预期网站；专注时按这两项判断当前前台是否在预期范围内，偏离超过宽限就自动暂停计时，回到预期后自动继续。没有设置预期项的目标和「自由专注」保持原来的计时方式。锁屏/休眠也并入同一套自动暂停/恢复，不再单独弹旧横幅；外部助手可以读取并设置**自己写入的**目标的预期应用组与预期网站。

## 目标 / 非目标 / 反目标

### 目标

- 目标（`FocusTask`）新增可选的「预期应用组」和「预期网站」；前者引用当前规则应用组 ID，后者是域名列表。
- 有可判定预期的专注轮次中，根据前台进程与浏览器域名判断是否在预期内；持续偏离超过约 15 秒时自动暂停计时，回到预期后自动继续。
- 超过 15 秒宽限后的偏离时间不计入专注（宽限内的短暂切窗仍算有效时间）：番茄钟必须攒满完整有效时长才完成本轮，`goalTree` 轮次、目标累计、回顾记录和 `/api/focus/complete` 的分钟数都使用有效时长。
- 锁屏/休眠与偏离共用一套暂停原因、界面和恢复流程：锁屏/休眠期间自动暂停，解锁/唤醒后根据当前前台决定自动继续或保持暂停，取代现有单独的「锁屏或休眠后已暂停计时」横幅。
- 用户能在目标上看懂“这一轮预期什么、当前在不在预期内、为什么暂停”；可以在目标编辑入口设置/修改预期。
- 外部助手可通过现有 HTTP、MCP、stdio 适配器和本机守护聊天通道，读取并设置**自己写入的**目标的预期字段（新增、追加、修改），且只能在自身所有权和版本校验下操作。
- 桌面端、`npm run dev` 网页预览、功能探索和 Ctrl+K 都能找到入口并体验关键状态（含模拟）。
- 不改变守护规则的配额、时段、拦截逻辑，也不把前台观察变成额度或奖励。

### 非目标

- 不新增截图、键盘、窗口内容、标题持久化或新的原生采集；只复用现有前台进程/域名与系统锁屏/休眠事件。
- 不保存逐应用、逐网站的专注明细，不增加“专注质量分数”或服务端专注会话字段。
- 空闲不算偏离也不会暂停（避免阅读文档时因长时间无输入被暂停）；检测不可用时不暂停。
- 不因新增字段改变现有学习清单/配额/签名规则逻辑；助手不能借预期字段读取完整规则、其他目标或用户自己的目标。
- 不新增依赖，不改打包/权限/更新路径。

### 反目标

- 把前台检测到的应用时间折算成应用组额度、守护加时或奖励。
- 让未设置预期的目标、自由专注、休息阶段、锁屏解锁、手动暂停或检测失败的轮次被错误暂停/卡死。
- 让助手绕过所有权、版本校验或字段白名单读取/修改别的目标。
- 用“偏离就拦截/遮罩”替代用户选定的“自动暂停计时”。

## 现状与约束

- **前台检测已有**：原生 watcher 上报前台进程、标题、域名、窗口矩形（`native/vigil-win-watcher/src/protocol.rs`），`electron/enforcer.ts` 更新 `lastForeground` 并用 `getActiveHost()` 取当前域名；桌面主进程每秒采样一次并只在活跃时记录用量（`electron/main.ts:1521`、`electron/usageHistory.ts`）。隐私模式暂停用量采样并隐藏统计。
- **应用组已有，但不含浏览器**：`PolicyConfig.appGroups` 是“名称 + `apps` 进程列表 + 时段 + 每日额度”（`src/types.ts`、`server/policy.js`）。规则判定中浏览器（`RECOGNIZED_BROWSERS`）不参与应用组匹配，只按域名判定（`server/policy.js:948`）。本次只取应用组的 `apps` 成员用于专注预期，不使用其时段和额度。
- **专注计时与设备暂停现状**：`src/engine/focusTimer.ts` 有三种模式（轻量番茄、自由心流、按时结束，后者用 `kind` 区分）；心流/按时结束已有 `elapsedMs/activeSince` 有效时长累计，番茄倒计时用 `endsAt`。计时状态在 `src/App.tsx`，选中目标由 `goalTree.selection` 得到，本轮目标列表是 `roundTasks`；完成时调用 `dispatchGoal({op:'round'...})` 和 `client.completeFocusRound(minutes, taskName)`（`src/App.tsx:541`、`server/device-routes.mjs:665`）。`TodayView` 渲染计时器和「本轮目标」；悬浮球通过 `launcherSummary`（`src/engine/launcher.ts`）拿计时摘要，只转发白名单字段。当前 `electron/main.ts` 监听 `powerMonitor` 的 `suspend`/`lock-screen` 后发送 `vigil:device-pause`，`src/App.tsx` 设置 `devicePaused` 并显示「锁屏或休眠后已暂停计时 / 继续专注」横幅（`gt-resume`）；本次改为统一状态并监听 `unlock-screen`/`resume` 自动恢复。
- **目标数据与助手通道**：`FocusTask` 存在本机 IndexedDB（`src/engine/useGoals.ts`），版本化；历史、回滚、移动、完成都保留扩展字段。对外由 `useGoalDelivery` 生成投影（`goal_versions`），`server/goal-inbox.mjs` 用字段白名单解析助手写入、维护 90 秒投影、按所有权返回 `list_goals`/`goal_status`；`server/mcp-rpc.mjs` 定义 `COMPANION_ACTIONS`、schema、`items` 描述和 `instructions`；`server/companion.mjs` 提供邀请提示词并转发到 `submitGoal`；`server/companion-mcp.mjs` 的 stdio 适配器按白名单解构转发；`server/local-guardian.mjs` 按动作白名单路由。当前助手写入只允许 add/append/rename/schedule/move/delete，且只能操作自己创建的目标。
- **入口与模拟**：目标卡片在 `GoalBoard`，操作菜单有 `more/copy/split/day/note` 弹层；今日专注页「本轮目标」在 `TodayView`；用量/回顾在 `ReviewView` + `AppUsage`。`DevDesktopStage` 提供任务栏模拟应用（当前 `vscode`、`bilibili`、`clean`），`devDesktopSim` / `devDesktopBridge` / `tourClient` 支撑网页预览与功能探索；`DevInjectPanel` 可切 `watcherReady`、`privacyMode` 等运行时开关；`DevAssistantPreview` 模拟助手同步。

## 方案取舍

### 方案一：自动暂停，回到预期后自动继续（已选）

持续比对前台；偏离超过宽限后自动暂停计时并显示原因，回到预期应用或网站自动继续。番茄钟攒满完整有效时长才完成本轮；心流和按时结束同样只累计判定内的时间。锁屏/休眠也进入同一个暂停状态，解锁/唤醒后按当前前台自动继续或保持暂停。

- 规则直观：设 25 分钟就真的需要在目标上 25 分钟。
- 不引入达标比例或“半截轮次”；轮次、目标累计和回顾分钟天然都是有效时间。
- 代价：番茄钟墙钟结束时间会随暂停顺延；读纸质书这类不碰预期程序的专注需要不设预期项，或另外手动处理。

### 方案二：倒计时照走，结束后按有效分钟扣减（未选）

墙钟倒计时到点结束，同时只累计预期内时间；结束后记录有效分钟，目标轮次只加有效分钟，并另设达标比例（如 80%）决定本轮是否算轮次。

- 到点结束时间固定，但会出现“坐了 25 分钟只算 17 分钟”的落差。
- 达标比例是人为参数，轮次和目标进度要区分“完成/未达标”，语义更复杂；未选。

## 行为决策

### 1. 目标字段与编辑

- `FocusTask` 新增可选字段：
  - `expectedAppGroupId?: string`：引用当前守护规则 `policy.appGroups` 中的分组 ID。
  - `expectedDomains?: string[]`：规范化后的预期网站域名，不带协议、路径和 `www.` 前缀。
- 限制放在共享常量里（追加到 `server/limits.js`，供引擎/UI/校验/助手 schema/提示词/测试引用）：偏离宽限 `FOCUS_OFF_TARGET_GRACE_MS = 15000`；单个目标预期域名最多 `GOAL_EXPECTED_MAX_DOMAINS = 16` 个、每个最长 `GOAL_EXPECTED_DOMAIN_MAX_LENGTH = 253` 字符；应用组 ID 最长 `GOAL_EXPECTED_APP_GROUP_MAX_LENGTH = 64`；一轮并集最多 `FOCUS_EXPECTED_MAX_DOMAINS = 64` 个域名、`FOCUS_EXPECTED_MAX_PROCESSES = 300` 个进程；投影 `goal_versions` 请求体上限 `GOAL_VERSIONS_MAX_BYTES = 256 * 1024`。超出一轮并集上限时不截断、也不阻止开始专注，而是整轮停用校验并显示警示（见第 2 节）。
- 编辑入口：目标行「更多」菜单新增「预期应用与网站」，打开目标弹层（与备注/安排日期同一弹层体系）：
  - 「预期应用组」单选下拉：不设置 + 当前规则里的各应用组（显示标签与成员摘要）；规则里没有应用组时提示先在「守护规则 → 应用管控」创建。
  - 「预期网站」标签列表可移除，输入框添加；使用现有域名规范化（`normalizeDomainInput` / `normalizeDomainList`）并逐项提示无效输入，超过上限禁用添加。
  - 说明文案点明：专注时离开这些应用/网站超过约 15 秒会自动暂停计时，回来继续；锁屏/休眠也会暂停，解锁后按当前窗口决定是否继续；两项都不设置则不校验。
  - 保存通过 `tree.edit` 的 `patch` 一次提交；清空时移除字段（不存空字符串/空数组）。目标已设置时，目标行显示一个小标识（含标题提示），点击可直接打开该弹层；未设置时通过「更多」菜单进入。
- 校验在 `goalTree.ts` 的 `edit` 分支完成：类型、长度、域名规范化、上限；不要求分组当前一定存在（规则可能稍后修改），但界面显示“应用组已不存在”的警示。
- 目标历史与回滚保留这两个字段；拆解/新增目标不继承预期（用户需要时在新目标上设置）。`GoalChanges` 历史预览如展示目标差异，应至少保留并标出“预期设置已变更”（不必显示完整域名列表给无关入口）。

### 2. 本轮预期如何确定

- 只对 `focus` 阶段启用校验；休息阶段不校验。
- 在本轮目标变化时（开始专注设置 `roundTasks`，以及本轮内添加/移出目标时）从当前 `roundTasks` 解析一次并快照到本轮预期：
  - 对每个成员：若 `expectedAppGroupId` 在当前 `policy.appGroups` 中找到，加入该组 `apps` 的规范化进程名（去重；浏览器进程忽略，浏览器只走域名）；找不到则记入 `missingGroups`。`expectedDomains` 规范化后加入。
  - 多个成员取并集。
  - 某个成员没有预期字段，不贡献任何约束；所有成员都没有可用预期（进程和域名都为空）时，本轮不校验，按原方式计时，本轮目标卡片显示“未设置预期，不做校验”或静默不显示（用户未设置时避免噪声；仅在有设置但解析失败时警示“预期应用组已不存在，本轮不校验”；若部分应用组缺失但仍可解析，警示对应剩余范围：仅剩应用为“预期应用组已不存在，仅按其余预期应用校验”，仅剩网站为“预期应用组已不存在，仅按预期网站校验”，两者都有为“预期应用组已不存在，仅按其余预期应用与网站校验”）。
  - 并集超过一轮上限（进程 > 300 或域名 > 64）时：不截断，整轮停用校验、按原方式计时，并显示“预期范围过大，本轮不校验”。因为静默截断会漏掉合法预期而误暂停，直接拒绝开始专注又会因无关的规则修改挡住用户。
- **固定快照**：快照只在本轮**开始**（设置 `roundTasks` 时）和**本轮成员变化**（添加/移出/完成目标）时重算；重算时按修改后的当前目标字段与当前规则重新解析全部成员。普通的目标字段编辑、规则应用组编辑、助手 `set_goal_expectation` 写入都不改变进行中的轮次，只在下一次开始专注时生效；若目标被移出本轮再重新加入，则按当时字段重算。
- 本轮成员变化（移出带预期的目标、中途加入带预期的目标）重新解析后，按规范化后的 `{进程集合, 域名集合}` 比较：
  - **集合不变**（例如加入一个没有预期的目标）→ 保留现有宽限/暂停状态和 `token`，不做任何动作。
  - **变为停用**（为空、解析失败或超上限）→ 立即注销检测、清除 `autoPaused`（若处于自动暂停则在该时刻恢复计时）并清空状态。
  - **变为另一个有效集合** → 分配新 `token`、从变化时刻重新起算 15 秒宽限并重新注册；若原本处于自动暂停，先在变化时刻恢复计时，再按新集合判定（仍在偏离则最多 15 秒后再次暂停，符合新预期的应用或网站则会直接转为命中）。不保留旧集合的宽限或暂停状态，避免“自动暂停后换预期却永远等不到 resume”或提前暂停。
- 不继承父目标/子目标的预期；只认本轮选中的目标自身的字段。用户可以选择父目标，或在子目标上另行设置。

### 3. 前台判定

共享纯函数模块（建议 `src/engine/focusExpectation.ts`）负责解析与判定；桌面主进程和开发模拟复用同一模块。

输入：`{ watcherReady, process, host, self }`（`self` 表示前台窗口属于 VIGIL 自己的任一窗口，由主进程按自身窗口句柄/进程识别）。

判定顺序：

1. `watcherReady` 为假、进程为空或 `unknown` → `unavailable`。
2. `self` 为真，或规范化进程名属于 `PROTECTED_SYSTEM_PROCS`（系统外壳、锁屏、搜索、输入法、任务管理、截图等） → `neutral`。
3. 进程属于 `RECOGNIZED_BROWSERS` → 只看域名：`host` 存在且命中任一预期域名（复用 `domainMatches`，包含子域名）→ `match`；`host` 缺失 → `offTarget`（原因 `browser-unknown`）；有域名但不命中 → `offTarget`（原因 `browser`）。
4. 其他进程：规范化进程名在预期进程集合中 → `match`；否则 `offTarget`（原因 `app`）。

补充：

- 浏览器即使出现在应用组 `apps` 里也不按进程放行，一律按域名判断。
- 空闲与系统界面属于 `neutral`，不因它们本身触发自动暂停（保持专注计时行为，避免阅读文档时因长时间无输入被暂停）。锁屏窗口的 `lockapp` 本身也是 `neutral`；真正的锁屏/休眠由主进程的电源事件驱动统一暂停（见第 4 节）。
- 无法判定（`unavailable`）按原方式继续计时，不暂停、不扣时间；若此刻正处于自动暂停，则自动恢复并提示“检测不可用，继续计时”。检测恢复后继续判定。
- 隐私模式下本地判定照常运行；主进程推给界面的状态不带具体进程名/域名，只显示“已在预期内 / 不在预期内”等通用文案。不新增落盘或外发数据；`foreground-usage.json` 现有隐私行为不变。

### 4. 统一的自动暂停、锁屏/休眠与自动恢复

- **暂停模型**：`Timer` 增加 `autoPaused?: 'offTarget' | 'device'`。自动暂停复用现有暂停计算（清 `endsAt` / 冻结 `activeSince` 并写入 `elapsedMs`）；手动暂停没有 `autoPaused` 字段。自动暂停时 `start` 不生效（包括悬浮球/快捷控制），但 `pause`、`reset`、`skip`、`finish`、切换模式/样式都清除 `autoPaused`；`finish` 按已累计有效时长结束本轮。三种模式的有效时长规则不变：
  - **轻量番茄**：自动暂停冻结剩余 `seconds`，恢复后继续倒计时；只有倒计时走到 0 才完成本轮，`advanceTimer` 计入完整有效时长，墙钟结束时间相应顺延。
  - **自由心流**：只累计判定内/未锁屏时间；结束时 `elapsedFocusMs` 即有效时长（沿用满 1 分钟才计入、每 5 分钟建议休息等现有规则）。
  - **按时结束**：`deadlineAt` 固定不变；自动暂停只停止累计，到点仍按已累计有效时长收尾（不足 1 分钟按现有规则不计入）。
- **系统暂停状态同步**：主进程在任何时候（包括没有注册预期时）在锁屏/休眠/解锁/唤醒变化时推送 `state`，事件带 `systemPaused: boolean` 与最近事件时刻；注册预期和 `getRuntimeStatus`/IPC 响应也返回当前 `systemPaused`。渲染进程始终记录当前系统暂停状态；只要计时器进入运行或自动暂停状态且 `systemPaused` 为真（例如锁屏期间 `autoStartNext`、悬浮球/快捷键启动、重置后再开始），立刻在对应时刻以 `reason: 'device'` 暂停，保证锁屏期间不计时。解锁后按上面的解锁规则恢复。
- **主进程统一检测**：`electron/main.ts` 每秒采样时驱动一个 `FocusMonitor`（建议独立模块便于测试），同时接收 `powerMonitor` 的 `lock-screen`/`unlock-screen`/`suspend`/`resume`。用 `locked`/`suspended` 两个布尔量记录系统状态（同时触发时只在两者都解除后视为解锁/唤醒）。采样输入来自 `enforcer.lastForeground`、`enforcer.getActiveHost()`、`enforcer.watcherReady`、当前隐私模式、自身窗口判定和系统暂停状态。渲染进程不需要每秒拿原始前台数据；只接收带时间戳的 `state` / `pause` / `resume` 事件。
- **检测注册范围**：本轮有有效预期且计时器正在运行或处于 `autoPaused` 时向主进程注册预期集合；手动暂停、重置、跳过、结束、离开专注、本轮结束或预期停用时注销。手动继续时重新注册，获得新的 `token` 和完整 15 秒宽限。锁屏/休眠期间**保留**已注册的预期，由主进程挂起偏离判定并在解锁后重新判定；没有注册预期时电源事件照常发送给渲染进程。
- **偏离宽限**：
  - 主进程每秒判定一次；只有**连续**的 `offTarget` 采样累计宽限：从首个偏离采样时刻 `offSince` 起计；遇到 `match`、`neutral`、`unavailable` 都中断连续性并清空 `offSince`。宽限未满 15 秒时计时继续（短暂切窗不计为偏离，时间照常有效）。
  - 达到 `FOCUS_OFF_TARGET_GRACE_MS` 时发出 `pause`（`reason: 'offTarget'`），事件 `at = offSince + FOCUS_OFF_TARGET_GRACE_MS`；之后偏离时间不计入。
  - 在已自动暂停时遇到 `match`、`neutral` 或 `unavailable` 都发出 `resume`，`at = 当前采样时刻`；从该时刻重新累计。`unavailable` 同时切换提示为检测不可用。
  - 每次开始/结束一轮、更换预期、关闭后重新打开检测都会分配新的 `token`；旧 token 的事件被界面忽略，避免过期事件误暂停。
- **锁屏/休眠（统一替换旧横幅）**：
  - 主进程在进入锁屏或休眠时发送 `pause`（`reason: 'device'`，`at = 事件时刻`），即使没有注册预期也会发送；渲染进程只在处于专注轮次且计时器正在运行或已自动暂停时应用（休息阶段、未开始、手动暂停均忽略）。
  - 渲染进程收到 `device` 暂停时：若正在运行则在事件时刻暂停并设 `autoPaused: 'device'`；若已 `autoPaused: 'offTarget'` 则把原因升级为 `'device'`（保持已冻结的有效时长）；同时取消未完成的偏离宽限。锁屏/休眠期间主进程不发送偏离暂停/恢复事件。
  - 解锁/唤醒（`locked` 和 `suspended` 都解除）时主进程按当前状态处理：
    - 有已注册预期：读取下一次采样（≤ 1 秒）的前台判定；`match`、`neutral` 或 `unavailable` 时发出 `resume`（`at = 采样时刻`），计时自动继续；若仍是 `offTarget`，发出 `state` 把原因切回 `'offTarget'` 并**保持暂停**（不重新给 15 秒宽限），直到离开该应用/网站。
    - 没有注册预期（未设置预期的目标、自由专注、或预期已停用）：直接发出 `resume`（`at = 解锁/唤醒时刻`），解除 `device` 暂停，计时自动继续。
  - 手动暂停不会因设备暂停/解锁而改变；设备暂停不覆盖手动暂停。旧 `vigil:device-pause` 通道、`App` 的 `devicePaused` 状态与 `gt-resume` 横幅移除，由同一状态行和主按钮呈现（见「交互与文案」）。
  - 锁屏/休眠发生在休息阶段或未开始专注时不暂停；按时结束模式的截止时刻不因锁屏顺延，到点仍按已累计有效时长完成（`timerDue` 保持按时触发，不等解锁；若锁屏期间到点，解锁后渲染进程按已累计有效时长结算，日期/审计沿用现有完成处理，`autoStartNext` 若在锁屏状态下启动下一轮则立刻被系统暂停规则冻结）。
- **完成轮次**：目标轮次累计、`goalTree` 的 `rounds`、`completeFocusRound` 分钟数、回顾里的 session 都取有效 `focusSeconds`；不新增持久化字段。若本轮发生过自动暂停，完成提示可补充“本轮自动暂停 N 次，偏离/锁屏时间未计入”（仅在当前会话内计数，不持久化）。
- **悬浮球**：`launcherSummary` 的白名单转发 `timer.autoPaused` 的安全枚举值（`'offTarget' | 'device'` 或省略，不含目标/网站文本）；`DesktopLauncher` 在自动暂停时显示暂停态且不提供继续，按原因提示等待回到预期或锁屏已暂停。

### 5. 回退与边界

- 未设置预期、自由专注、休息阶段、`watcherReady=false`、非桌面/非 Windows 网页环境：不做偏离判定，保持原计时；锁屏/休眠的设备暂停仍通过主进程电源事件生效（桌面端）。
- 目标引用规则里已删除/不存在的应用组：该组不贡献进程；若仍设置了预期网站，则只按网站判定并显示警示；若最终无可用预期，则本轮不校验。
- 本轮成员变化即时重解析（按当前规则快照）；普通目标字段/规则应用组编辑不改变进行中的轮次。
- 从旧版本升级：`FocusTask` 无新字段时行为不变；版本记录/回滚自动保留新字段（需要测试）。
- 桌面端 watcher 重启期间：进入 `unavailable`，不会因一次采样失败暂停；若当时自动暂停则恢复。锁屏解锁时 `unavailable` 也按恢复计时处理（无法判定不困住用户）。
- 渲染进程销毁/刷新：主进程对来自已销毁/跳转 webContents 的监听做清理，避免向旧窗口发事件；新页面重新注册预期。旧页面留下的电源暂停状态不会外泄给下一个轮次。

### 6. 外部助手读写预期设置

- **所有权与隐私边界**：沿用现有规则——助手只能读取/修改自己写入的目标（`owner`/`ownerId` 判定），看不到用户自己创建的目标或其他助手的目标；不能通过预期字段获得完整规则。`list_goals` 额外返回最小应用组目录 `expectedAppGroups: Array<{ id, label }>`（实时取自当前签名规则，仅 id 与名称，不含 `apps` 成员、时段或额度），用于助手选择 `expectedAppGroupId`；已有规则协作权限的助手仍可另行调用 `rules` 读取完整规则。目标名称、预期字段和待同步事件仍按现有目标同步通道留在本机/服务端投影中，不发给其他助手。
- **读取**：
  - `useGoalDelivery` 生成的 `goal_versions` 行只在字段存在时附带 `expectedAppGroupId` / `expectedDomains`；投影只包含助手所有的条目（现有过滤：`t.ownerId` 存在，或根条目 `g.owner` 存在），用户手动添加到助手目标下的子条目没有 `ownerId`，不进入投影。`server/goal-inbox.mjs` 的投影校验与保存逻辑接受这两个字段（类型、长度、规范化上限，不要求应用组当前存在，避免规则修改后丢失）。
  - `list_goals` 的每个 `items[]` 条目（包含根条目）在设置了预期时返回 `expectedAppGroupId` / `expectedDomains`；`goal_status(goalId)` 返回 `{ goalId, synced, revision?, missingTime?, expectedAppGroupId?, expectedDomains? }`；无 `goalId` 的补时请求查询保持原样。不另在根 `goals[]` 对象上复制一份预期字段。`list_goals` 同时实时返回 `expectedAppGroups: Array<{ id, label }>`。
  - `list_goals` 的 `pending` 保持现有字段（`requestId?`, `action`, `goalId`, `name?`, `targetGoalId?`），并补充：`set_goal_expectation` 待同步事件带 `expectedAppGroupId?` / `expectedDomains?`；`add_goal`/`append_goal` 若某行设置了预期，带 `itemExpectations: [{ index, expectedAppGroupId?, expectedDomains? }]`，`index` 是展开后的行序（与 `items` 解析顺序和 `append_goal` 回执 `itemIds` 顺序一致）。这样批量里不同条目的预期可在同步前确认。
- **所有权与可见性**：
  - 读取沿用现有规则：助手只能看到自己创建的顶层目标和助手自己追加的条目；用户后来手动加在该目标下的子条目不在投影中，助手不可读也不可写（与其他字段一致）。
  - 写入预期沿用严格归属：顶层目标要求 `goal.owner === peerId`；子条目要求 `item.ownerId === peerId`（即助手自己追加的条目）。用户手动添加到助手目标下的子条目不在投影中，服务端因找不到对应投影行或归属不符而拒绝（403/400）；桌面 `goals.applyEvent` 也按 `ownsNode` 再校验一次。`set_goal_expectation` 不接受其他助手的目标。
- **新增/追加时写入**：`add_goal` / `append_goal` 的 `items` 每项对象可选加入 `expectedAppGroupId`（非空字符串）与 `expectedDomains`（字符串数组）；沿用 `items` 字符串简写时不能设置预期。与 `set_goal_expectation` 使用同一套校验：应用组必须存在于提交时的当前规则 `appGroups`（否则 400「未找到应用组」），域名严格规范化/去重/排序并遵守上限，非法字段/未知字段仍整批拒绝。
- **修改已有目标**：新增动作 `set_goal_expectation`：
  - 请求：`{ action: 'set_goal_expectation', id, goalId, baseRevision, expectedAppGroupId?, expectedDomains? }`；`goalId` 可以是自己的顶层目标或自己写入的子条目。语义为**整体替换**该目标的预期：省略 `expectedAppGroupId` 或传空字符串/null 表示清空应用组；省略 `expectedDomains` 或传 `[]` 表示清空网站；需要同时保留两项时先 `list_goals` 读取后一起传回。
  - 校验：归属见上；`baseRevision` 沿用现有版本冲突规则（投影可用时先校验，桌面应用事件时再校验）；应用组、域名、类型、上限与 add/append 相同；空值清空字段。成功后返回 `{ status: 'accepted', id, goalId }`，回执按规范化后的字段 + `baseRevision` 做指纹幂等，同一 `id` 内容不同仍 409。
  - 桌面应用：`GoalEvent` 增加 `set_goal_expectation` 和预期字段；`goals.applyEvent` 在所有权/版本校验后更新对应条目字段、`record` 生成新版本（历史保留、可回滚），并像其他助手修改一样作为未读变动呈现；移动/改名/排期/完成等既有操作通过对象展开保留预期字段。进行中的专注轮次使用开始时的快照，不因该事件改变（见第 2 节）。
- **全交互面同步（按 AGENTS.md 清单）**：
  - `server/goal-inbox.mjs`：`fields` 白名单、`parseItems`、`submitGoal` 动作/校验/指纹/事件/回执、`syncGoalVersions` 投影校验、`list_goals`/`goal_status`/pending 输出、`readCompanionBody` 对 `goal_versions` 使用 `GOAL_VERSIONS_MAX_BYTES`。
  - `server/mcp-rpc.mjs`：`COMPANION_ACTIONS`、工具描述、`items` 描述、`GOAL_TOOL_NOTE`、`instructions`、动作参数 `expectedAppGroupId`/`expectedDomains`（含 chrome/stdio 共用 schema）；新增动作 enum 每个值都必须出现在描述或 instructions 中（现有契约测试强制）。
  - `server/companion.mjs`：邀请/连接提示词「今日小目标」段、`request` 动作白名单、需要 `touch()` 的写动作列表；`server/companion-mcp.mjs`：动作列表与 stdio 转发字段解构（补 `expectedAppGroupId`、`expectedDomains`）；`server/local-guardian.mjs`：本机守护聊天动作白名单。
  - `src/engine/exploration.ts` 的 `goalSyncPrompt`、`sync` 功能说明与提示词同步说明新字段/新动作；`server/prompt-contract.test.mjs` 用共享常量生成/断言限制与动作文档；`src/components/DevAssistantPreview.tsx` 增加可交互模拟（给示例目标设置预期并展示、再清空），不连接真实服务。
  - 文档同步：`docs/external-agent-today-goals.md`、`docs/LOCAL_GUARDIAN.md`、`docs/PRIVACY.md`、`docs/WORKBENCH.md`、`docs/goal-workflow.md`、`README.md`、`README_EN.md`（说明助手可读写自己目标的预期、应用组目录只含 id/标签、其他目标和完整规则不暴露）。
- **不兼容边界与超限恢复**：不含新字段的旧请求、旧回执指纹与旧工具描述/提示词 token 契约保持不变；旧版助手忽略新字段仍可正常工作。`goal_versions` 由 `readCompanionBody` 按 `GOAL_VERSIONS_MAX_BYTES`（256 KiB）放行并在 `syncGoalVersions` 再校验。桌面生成完整投影若超上限，不因此让全部目标同步永久失败：先尝试省略 `expectedDomains` 保留 `expectedAppGroupId`，仍超限则省略全部预期字段，并在请求中带 `expectationsComplete: false`；服务端保存该标记，`list_goals` 返回 `expectationsComplete`（缺省 true）告知助手预期字段当前不完整。名称/归属本身已超限属于既有问题，沿用现有重试。恶意/畸形超限请求返回 413。

## 交互与文案

- **目标卡片**：设置预期后显示小标识与摘要（如“预期：学习工具 · mooc.example”），点击编辑；「更多」菜单始终有「预期应用与网站」。
- **今日专注 → 本轮目标**：有判定时在目标下方显示一行预期摘要：
  - `预期：学习工具 · mooc.example`（多个以 · 分隔，过长截断，`title` 显示完整）
  - 运行中实时状态（`role="status"`，避免频繁打断读屏；状态变化时才播报）：
    - 在预期内：`当前：VS Code ✓` / `当前：Edge · mooc.example ✓`
    - 宽限中：`当前：bilibili（偏离 6 秒）`
    - 偏离自动暂停：`已暂停计时 · 当前：bilibili（偏离） · 回到预期应用或网站后自动继续`
    - 隐私模式隐藏具体名称：`已暂停计时 · 当前不在预期范围 · 回到预期后自动继续`
    - 中性窗口（VIGIL 自身、系统界面）：`当前窗口不参与判定 · 计时继续`
    - 检测不可用：`检测未就绪，按原方式计时`
    - 锁屏/休眠自动暂停：`已暂停计时 · 锁屏或休眠 · 解锁后自动继续`（有预期时：`解锁并回到预期应用或网站后自动继续`；无预期时：`解锁后自动继续`）
    - 预期停用（未设置、应用组不存在或范围过大）：目标预期摘要位置显示对应警示，不显示实时状态行
  - 主按钮在自动暂停时显示 `等待回到预期…` 或 `解锁后自动继续` 并禁用；跳过/重置等工具保留；本轮目标列表仍可移出目标。旧的 `gt-resume` 锁屏横幅与“继续专注/稍后”按钮删除。
- **一次进入本轮**：目标弹层保存成功关闭；无需额外确认。错误（无效域名/超限）在弹层内展示，不关闭弹层。
- **完成后**：现有绿叶提示继续显示有效分钟数；若自动暂停过，副文案补充暂停次数。
- **回顾**：不改现有统计结构；有效分钟自然进入今日/近 7 天专注时长与热力图；用量统计仍是原始前台用量（不标成专注有效时间）。

## 跨层改动清单（供计划阶段拆分）

| 层 | 位置 | 改动 |
| --- | --- | --- |
| 类型/常量 | `src/types.ts`、`server/limits.js` | `FocusTask` 新字段；`Timer.autoPaused`；`GoalEvent` 新动作/字段；统一焦点事件类型；共享常量与上限 |
| 目标引擎 | `src/engine/goalTree.ts`、`goals.ts`、测试 | edit patch 校验/规范化、助手 `set_goal_expectation` 应用、历史/回滚兼容 |
| 判定/状态机 | 新 `src/engine/focusExpectation.ts` + 测试 | 解析并集、前台判定、宽限与设备暂停状态机、token |
| 计时器 | `src/engine/focusTimer.ts`、`launcher.ts`、测试 | `autoPaused: 'offTarget' \| 'device'` 转换、有效时长完成、悬浮球安全枚举 |
| 桌面检测 | 新 `electron/focusMonitor.ts`、`electron/main.ts`、`electron/preload.ts`、`src/types.ts`、`electron/desktop.test.ts` | 每秒采样、自身窗口/系统中性、隐私脱敏事件、锁屏/解锁/休眠/唤醒事件、授权 IPC、清理 |
| 渲染接入 | `src/App.tsx`、`TodayView.tsx`、`GoalBoard.tsx`、`DesktopLauncher.tsx`、`src/engine/desktopClient.ts` / `client.ts` | 订阅统一事件、注册预期、自动暂停/恢复、移除 `devicePaused`/旧横幅、目标编辑弹层、状态展示 |
| 助手 API | `server/goal-inbox.mjs`、`server/mcp-rpc.mjs`、`server/companion.mjs`、`server/companion-mcp.mjs`、`server/local-guardian.mjs`、`src/engine/useGoals.ts`、`src/engine/goals.ts` | 新动作、字段白名单、投影/目录返回、校验/指纹/上限、所有权/版本、提示词与转发 |
| 开发预览/助手模拟 | `src/engine/devDesktopSim.ts`、`devSimPresets.ts`、`devSimSchema.ts`、`src/components/DevDesktopStage.tsx`、`DevInjectPanel.tsx`、`DevAssistantPreview.tsx`、`tourClient.ts` | 模拟前台（预期应用/预期网站/偏离网站）、同一状态机、隔离示例、锁屏/解锁模拟、助手设置预期模拟 |
| 探索/Ctrl+K | `src/engine/exploration.ts`、`exploration.test.ts`、`FeatureGuide` 挂钩、`server/prompt-contract.test.mjs` | 新增“专注预期校验”条目/步骤/搜索词/提示词；更新 `goalSyncPrompt` 与 schema 契约 |
| 文档 | `docs/WORKBENCH.md`、`docs/PRIVACY.md`、`docs/goal-workflow.md`、`docs/external-agent-today-goals.md`、`docs/LOCAL_GUARDIAN.md`、`README.md`、`README_EN.md` | 入口、锁屏统一行为、助手可读写范围与隐私边界；检查过期指引 |

不需要改 `server/policy.js`、`server/guardian-rules.mjs` 的规则判定/加时逻辑或 `server/mcp.mjs` 旧学习计划接口；需要改的是目标通知与助手协作面。

## 验证与交付

- 单元/契约测试：
  - 预期解析并集、浏览器只按域名、子域名匹配、无域名识别、缺失应用组、上限（单目标与并集超限停用）与规范化、多个目标并集/无预期/只设一项。
  - 状态机：只有连续偏离累计宽限，命中/中性/不可用会中断并恢复；宽限内不暂停、满 15 秒暂停时间戳、恢复时间戳、负向/过期 token、watcher 中断、从偏离改为中性/不可用时的恢复。
  - 预期集合变化（仅由本轮成员添加/移出/完成触发重解析）：集合不变保持状态；变为停用立即恢复计时；变为新集合分配新 token 并重新计宽限（含从自动暂停恢复的情况）；目标字段编辑、规则修改和助手写入预期不改变进行中轮次。
  - 计时器与锁屏统一：三种模式的自动暂停/恢复；锁屏/休眠暂停在偏离宽限、自动暂停、手动暂停、休息/未开始、无预期轮次下的行为；锁屏期间启动/`autoStartNext`/重置后开始会立即被系统暂停；`lock-screen`+`suspend` 重复/交错时只在全部解除后恢复；解锁到预期/中性/不可用自动恢复、解锁到偏离保持暂停并切回 `offTarget`、无预期解锁直接恢复；按时结束在自动暂停/锁屏期间仍按截止时刻完成；手动暂停不被自动恢复；自动暂停时 start 无效；reset/skip/finish/切换清除标记；有效时长完成与不足 1 分钟；历史/回滚字段保留。
  - 桌面：采样源、自身窗口/系统进程中性、隐私模式下事件不带名称、IPC 载荷上限与非法输入拒绝、webContents 销毁清理、`launcherSummary` 只转发安全枚举。
  - 助手读写：`server/goal-inbox.test.mjs` 覆盖新字段校验（应用组不存在/无效域名/超限/类型错误）、add/append 写入、`set_goal_expectation` 替换/清空/幂等/版本冲突/所有权（用户添加的子条目不在投影中且不可写）、读取投影与 `list_goals`/`goal_status`/pending（含 `itemExpectations`）/`expectedAppGroups` 目录（仅 id/label）/`expectationsComplete`、其他助手/用户目标不可见、禁写/撤销/未授权拒绝、旧请求指纹与回执不变、`goal_versions` 大小边界与超限降级/413；`server/local-guardian.test.mjs`、`server/mcp.test.mjs`、`server/prompt-contract.test.mjs`、`server/v22-architecture.test.mjs` 覆盖各入口转发与动作清单；`src/engine/goals.test.ts` 覆盖事件应用与版本历史；`DevAssistantPreview` 模拟不连真实服务。
  - 探索：功能目录、步骤、搜索词/提示词契约测试通过。
- 实际走查（实现后执行）：`npm test`、`npm run build:web`、`npm run check:hygiene`、`git diff --check`。脚本可稳定检测的错配补进契约测试或 `scripts/check-hygiene.mjs`。
- 浏览器/桌面实测：按 AGENTS.md 在干净浏览器从 `npm run dev`（默认 4173）走首次打开、已有数据、窄窗口：创建/编辑目标预期、开始专注、切换模拟前台观察宽限→自动暂停→恢复→完成、模拟锁屏/解锁、模拟助手设置预期，确认入口在首次打开和小窗口都找得到。桌面专属部分（真实 watcher、最小化到悬浮球/窗口节流、真实锁屏/休眠/唤醒、隐私模式、watcher 中断、助手经服务端写入与读取）另用 Electron/服务端验证，并在交接中写明哪些是模拟、哪些是实测。

## 我的默认选择（供审阅）

- 15 秒宽限内的短暂偏离仍计入有效时间（只有超过宽限才暂停）；采样精度 1 秒。只有连续的偏离采样累计宽限，命中、中性窗口或检测不可用都会打断连续性。
- 空闲、系统界面、VIGIL 自身窗口视为中性；真正锁屏/休眠并入统一自动暂停，解锁/唤醒后：有预期时按当前前台判定（命中/中性/检测不可用自动继续，仍偏离则保持暂停且不重给宽限），无预期时直接自动继续。旧横幅和手动“继续专注”删除；手动暂停不受影响。
- 应用组只取成员进程，不看其开放时段/每日额度；浏览器始终按预期域名判断。
- 预期快照只在开始专注和本轮成员变化时重算；不继承父/子目标；拆解/新目标不复制；修改规则、目标字段或助手写入预期都在下一次开始专注生效。成员变化重算并比较规范化集合：相同则保留状态，变为停用即恢复计时，变为新集合则从变化时刻重新计 15 秒宽限。
- 锁屏/休眠期间若计时器进入运行（含锁屏中开始或 `autoStartNext`），立即按系统暂停状态冻结，不计入有效时长；按时结束仍按截止时刻完成。
- 外部助手只能读写自己写入目标的预期字段（用户手动添加的子条目不在投影中，不可读也不可写）；`list_goals` 返回应用组的 `{id,label}` 最小目录帮助选择，不暴露成员/时段/额度；写入时要求应用组当前存在，修改走新动作 `set_goal_expectation` 并使用完整替换语义；投影超 256 KiB 时先省略预期字段并标记 `expectationsComplete: false`，不让原有目标同步永久卡住。
- 隐私模式下判定继续但界面不显示具体程序/网址；预期设置保存在本机 IndexedDB，助手写入时按现有目标同步通道经服务端排队/投影。
- 不新增“专注质量报告/分数”；自动暂停次数只在当前轮次提示中显示。
- 并集超过一轮上限（300 进程 / 64 域名）时整轮停用校验并警示，不截断、不阻止开始专注；`goal_versions` 超 256 KiB 时先省略预期字段并标记 `expectationsComplete: false`，不阻塞原有目标字段同步。

## 留给实现阶段决定的事项

- 组件拆分、CSS 命名与具体布局、图标选择；弹层字段的键盘顺序与窄窗口样式。
- 主进程采样模块的具体类/函数命名，以及统一焦点事件的 IPC 通道名与事件字段命名（建议单一 `vigil:focus-state` 推送，含 `kind: 'pause' | 'resume' | 'state'`、`reason`、`at`、`token`）。
- 演示场景具体放哪个任务栏按钮/探索步骤；需覆盖“预期应用命中、预期网站命中、偏离网站/应用、检测不可用、锁屏/解锁、助手设置预期”状态。
- 测试文件拆分与是否需要新增 Playwright 冒烟脚本。
