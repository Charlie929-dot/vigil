# 外部助手与本机审批

## 从桌面开始

托盘按本机服务确认的有效心跳判断守护状态，无需另连中继。设置页会保留最后通信时间，单凭时间戳无法确认强制守护已启用。

完成初始规则后点击「立即开始守护」（可在引导第 2 步选择完成后直达外部助手或浏览器扩展）。打开「偏好设置 → 外部助手」，面板分为「连接与权限」与「网络与诊断」两段视图，顶部显示监听状态、在线助手数量和是否处于强制守护。点击「开启外部助手」，在「连接 AI 助手」里复制连接提示词发给助手，核对 6 位数字后点「确认连接」。助手需支持 HTTP 或 stdio MCP；只支持 MCP 的客户端可展开「助手只能配置 MCP？（高级方式）」。已连接卡片逐项说明目标管理、应急审批和规则协作的作用，可分别开关、重新连接或移除（移除需二次确认）。

已配对助手可先调用 `vigil_status`（或 `{"action":"status"}`）一次查看当前权限、桌面在线态、生效中的临时放行（含 `grantId`）、待确认本机申请与待处理退出/规则/应急摘要（按各自权限裁剪）。所有领域错误均附带结构化 `details`（含 `code`、`retryable` 及版本冲突时的 `currentRevision` / `currentDigest`），CLI `--call` 同时支持 `vigil_*` 语义别名并保留完整错误详情。

从拦截页或今日额度卡片提交用途。支持补充的接口在前 5 分钟可补充一次，助手在 15 分钟内用申请编号调用 `query` 查看报告，再用 `confirm` 确认。补充不会延长确认期限。未确认时保持限制。最多同时等待 4 条申请，历史保留上限为 200 条，清理时保留当天已消耗额度的记录。

## 可选的独立审批后台

默认跟随桌面退出。可在守护者设置中开启「后台独立运行」并保存。手动配置时请先退出应用，在本机 guardian.json 中同时设置 `"enabled": true` 和 `"backgroundService": true`，再启动桌面。独立进程在当前登录用户下运行，不安装 Windows 系统服务、不修改开机启动。注销、系统重启或进程崩溃后需重新启动客户端。重开客户端会验证本机服务身份并复用原配对。每个数据目录只允许运行一个服务入口。不要使用多个副本或直接改写运行中的 state.json。

| 能力 | 完全退出桌面，独立进程仍在 |
| --- | --- |
| Companion | 已配对助手仍可查询、提交、按条件补充。已签发的许可证按原时间到期 |
| 临时放行 | 仅最近 30 秒内有匹配当前规则、用量日期和监视器状态的有效心跳时可签发。服务重启不沿用旧心跳。证据不足返回需补充，推理期间失效则不签发 |
| 执行 | 不再监测前台、累计桌面用量、显示遮罩、采集窗口或提供本机浏览器桥。浏览器中已安装的规则可能仍生效。签发不会启动执行器或立即解除拦截 |
| 本机操作 | 重新打开桌面，等待心跳同步，再操作申请页、配对确认或紧急恢复。记录页仅供查阅 |

**停止和恢复**。先退出桌面。使用安装目录 resources/server 中的控制脚本或在仓库根目录运行下列 PowerShell 命令（需要 Node 20.8+）。将路径替换为实际包含 state.json 的目录，独立运行且端口不同的可在末尾追加端口号。

```powershell
$dir = Join-Path $env:APPDATA 'VIGIL/local-server'
node server/service-control.mjs status "$dir"
node server/service-control.mjs stop "$dir"
```

控制脚本读取本机凭证进行实例校验，不输出密钥。停止会关闭入口、中断未完成审批并保留配对和账本。确认原进程已退出后再编辑配置或升级。保持开关开启并打开客户端即可恢复；改为 false 并打开客户端则恢复跟随退出。仅关闭窗口或改变文件不会停止运行中的后台。服务模式冲突时先停止原进程，不能通过重置数据绕开。见[联调清单](GUARDIAN_CHECKLIST.md)。

## 内置入口

「申请记录」只用于搜索、筛选和查看审批结果。需要申请时，在独立申请页从规则中选择受限应用或网站，也可输入其他受限域名。网站申请仅支持文字。本机应用拦截页可直接为当前进程提交无图申请，或打开完整申请页预填进程。白名单或模式匹配的进程可通过「输入其他进程名」选择，服务端仍会核对签名规则。可选 5、15、30 分钟或自定义 1–1440 分钟；不再设用户手调的每日额外额度，由外部助手独立决定是否放行。已授权外部助手发起的 `submit` 会在验证目标与用量同步后直接签发临时许可，不受当前规则列表限制（浏览器本体、系统保护进程、本机地址与助手自身域名除外），并可用 `revoke_grant` 提前收回；设备端申请仍只可选择规则内受限目标，提交后等待外部助手 `confirm`。页面显示申请时间、申请和获批时长、审批理由与异常状态。可刷新记录，不能在记录页提交或补充申请。理由累计最多 200 个 Unicode 码点（含分隔换行）。仅签发对应目标的临时许可，不授予宵禁豁免。

配对设备通过 `POST /api/guardian` 提交结构化请求（下文三种格式），另可传 `{"action":"overview"}` 查看额度和记录。客户端断开后后台继续审批。超时请先刷新，重发使用同一编号。启用本机外部助手模式时不使用内置对话入口。旧版内置模型、聊天和 Webhook 配置已删除，不再读取相关字段或环境变量；历史消息保留。旧版全局临时解锁 `unlock1`、`/api/admin/signed-unlock` 与 `legacyUnlocked` 状态也已删除，请使用精准临时放行、临时加时或宵禁通行证；旧助手需要更新或重新配对。

新申请的文字草稿按应用区分，仅限本次会话。详情分别展示批准时长、许可证签发与到期时间、执行器观测到的前台时间。后者是匹配临时许可的累计采样，心跳重发不会重复累加。它不能证明用户在看屏幕，也不会延长许可或退回预算。无样本、旧记录或尚未同步许可时按实际情况标明，勿将「已批准」视为执行器已放行。

## 让助手写入今日小目标

普通配对默认开启全部目标读写，反向申请默认关闭。原受限授权需在「偏好设置 → 外部助手」重新开启。读/状态类业务工具调用默认随附精简版 `todayGoals`（`summary: true`，仅返回根目标摘要、子项/备注/附件计数与总计数 `counts`，避免全量展开）；写操作（`vigil_create_goal` / `vigil_update_goal` / `vigil_move_goal` / `vigil_delete_goal` / `vigil_restore_goal`）与 `batch` 回执只返回改动结果，不再附带全量 `todayGoals`。查树或子步骤时务必按 `rootId` / `parentId` 调用 `vigil_list_goals`（支持 `summary` 与 `fields` 服务端过滤），不要按名字猜。若 `todayGoals.itemsFrom` 为 `result.items`，请从 `result.items` 读取列表。仅 `complete` 且列表为空表示今日无目标。离线、无权限或超时均不可判空。超过 100 项或 128 KiB 时按 `partial` 的 `nextCursor` 传入 `vigil_list_goals` 的 `cursor` 续查。其他日期传 `from` 和 `to`。请更新客户端，旧动作与 `details` 参数已移除。

### 发现可用工具

旧版 MCP 用 initialize 握手。支持新版的已配对客户端可调用 MCP 方法「server/discover」，并通过 `subscriptions/listen` 订阅 `notifications.toolsListChanged`。收到确认后，工具变更通知会带上订阅编号，客户端应重新调用 `tools/list`。HTTP 断开事件流即可取消，stdio 可用 `notifications/cancelled`。重连后需重新订阅。通知不会自动启动助手对话。

MCP 客户端通过 `tools/list` 获取当前工具和参数。HTTP 客户端用配对 Bearer 凭证向 `POST /api/companion` 发送 `{"action":"discover"}`，检查 `permissions`、`tools`、`changes` 和版本。权限、版本或在线状态变化后重新列举。宿主可能缓存旧工具，必要时重新连接。调用时仍会检查授权。若仅发现旧工具，先核对本机桌面、服务和适配器是否都已更新并在线。

### 全部目标

此范围包括手写和其他助手创建的目标、备注、进度、回收站及关联轮次的时长和备注。只交付到配对的本机桌面。关闭或移除助手后，已经分享的内容无法收回。

1. 读/状态类工具调用默认随附精简根目标摘要 `todayGoals`（`summary: true`，含根目标、子项/备注/附件计数与总计数 `counts`），`vigil_status` 还会同时内联 `targets` 与 `rules`，优先直接复用已有信息减少工具调用；写操作与 `batch` 回执仅返回改动结果，不附带全量 `todayGoals`。需要展开目标树、按条件筛选、查归档/回收站或指定日期时，按 `rootId` / `parentId` 调用 `vigil_list_goals`（不要按名字猜），并可传 `summary: true` 或 `fields` 按需裁剪返回字段。桌面离线时返回只读快照（`stale:true`）。按返回的游标翻页，数据变化后重新查询。
2. 仅指定日期传 `plannedDay`。指定时段传本机同日的 `start` 和 `end`，可同时传相同日期的 `plannedDay`。改回仅日期时同时传 `start:null`、`end:null` 和目标日期。用 `vigil_create_goal` 创建目标，传 `parentId` 和 `baseRevision` 可向现有目标追加步骤。用 `vigil_update_goal` 的 `patch` 修改指定字段，其他字段保持原样；备注与协作统一为时间线 `notes`/`note`（按时间线追加，不覆盖已有内容），仅追加备注时直接调 `vigil_update_goal` 传 `goalId` 与 `note`（无需 `baseRevision` 与 `patch`，支持离线无冲突合并），也可在写操作上附带 `note` 一次完成。例如用 `{"id":"edit_001","goalId":"原目标编号","baseRevision":5,"patch":{"start":"2027-01-01T19:00","end":"2027-01-01T20:30"}}` 调整时间，替换实际编号、版本和本机日期。跨树 `vigil_move_goal` 要同时提供目标根版本 `targetRevision`。任务树进度由桌面维护，助手不能用 `patch.done` 完成或重开任务树节点。
3. `vigil_delete_goal` 将子树移入回收站，`vigil_restore_goal` 在保留期内恢复。永久删除仅用户在本机操作。复盘使用 `vigil_focus_history`，旧轮次缺少分项数据时按未知处理。
4. 每次新请求使用新 `id`，原样重试沿用原编号。收到 `failed` 且 `retryable: true` 时，原样重发操作会重新入队，可调整 `waitMs`；触发限流或队列满（HTTP 429）时错误 `details` 会附带建议等待毫秒数 `retryAfterMs`。查询回执不会触发重试。修改请求内容须使用新编号。桌面在线时目标与资料读写默认自动等待同步返回 `synced` 或 `failed`（也可显式传 `waitMs` `0–10000` 毫秒控制，传 `0` 立即返回 `accepted`）；仅在仍返回 `accepted` 或 `pending` 时再用原编号调用 `vigil_goal_receipt`。收到 `synced` 才能确认桌面已处理。发生版本冲突（`REVISION_CONFLICT`）时会回带目标最新快照 `latestSnapshot` 与 `currentRevision`，核对后再用新版本和新 `id` 重试，切勿盲覆盖。离线、超时或权限变化不代表目标为空或已写入。
5. 目标预期用 `vigil_create_goal` / `vigil_update_goal` 的 `expectedApps`（应用进程名，最多 16 个）与 `expectedDomains`（网站域名，最多 16 个、每个最长 253 个字符）设置；数组整体替换，清空传 `null`，省略保持不变。旧的 `expectedAppGroupId` 已停用，携带时整批返回 400 迁移提示。专注本轮时，授权助手写入的预期由服务端签发、桌面在本机验签后，同时作为允许范围与全局规则之上的额外放行（不突破宵禁，受保护进程与浏览器本体锁定等既有例外不变；全局规则允许或预期放行的项继续计时，被全局规则拦截且不在预期内的项约 15 秒后自动暂停）。替换或清空预期、撤权/解绑或 `revoke all` 会更新或撤销目标凭据并随最新快照立即生效；撤销助手后不再签发或使用其目标凭据。设置或替换非空预期的目标写入会在入队前预检：若当前没有服务端签名权限，返回 503 并整批拒绝，不向桌面派发；若按目标合并后凭据条数超过 `GOAL_ALLOWANCE_MAX_GRANTS`（256 个）或凭据目标总数超过 `GOAL_ALLOWANCE_MAX_TARGETS`（2048 项），返回 429 并整批拒绝，同样不派发，不会出现目标字段已写入却没有凭据的正常路径；仅清空预期不签发新凭据，不需要签名权限。

桌面用已固定的守护公钥验证目标授权集合及其独立版本。旧快照、签名不符或尚未确认的撤销均停用额外放行。撤销记录超出保留窗口时，桌面通过带随机值的心跳核对最新签名集合。等待期间收到新的撤销会使本次核对失效。 `synced` 表示桌面已处理请求，`result.dryRun` 为真时未写入，也不会签发或撤销放行凭据。若 `result.goalAllowance` 为 `failed`，本次预期未获放行。核对权限后用新请求编号重新提交完整的应用和网站列表。首次写入后回执丢失时，原样重试可凭本机保存的原始投递编号补办放行。服务端只保留最近 2000 次待确认投递的摘要，授权版本或权限变化后拒绝补办。

在助手权限中先授予「全部目标」，再单独开启「目标资料」。旧配对默认关闭。授权后 `vigil_list_goals` / `todayGoals` 会在根目标附带附件清单，助手可通过本地适配器的 `vigil_attachment_fetch` 一键拉取文件到本机目录自由阅读、通过 `vigil_attachment_put` 一键将本机文件分片上传并提交为目标附件，或使用 `vigil_attachment_list` / `vigil_attachment_read` / `vigil_attachment_write` / `vigil_attachment_commit` 读写资料库副本。撤销授权会使原传输与回执失效，无法收回助手已读取的内容。

桌面在线时用 `vigil_attachment_list` 按 `goalId` 列出资料，进入文件夹时带上 `attachmentId`。用 `vigil_attachment_read` 传资料编号和 `baseRevision`，按返回的字节偏移量 `offset` 继续读取至 `eof`。用 `vigil_attachment_write` 上传 Base64 分片，原始数据每片最多 32 KiB。首片（未传 `transferId`）可省略 `offset` 默认从 0 开始（显式传入须为 0），新建传 `name`，更新传资料编号和当前版本。续传须沿用返回的 `transferId` 和 `offset`，最后用 `vigil_attachment_commit` 传目标和传输编号提交。每片和提交各用新请求编号，按上述回执流程确认。

## 不退出 Guardian 修改规则

聊天、监督和提醒继续由外部助手负责。临时放行由已授权外部助手直接签发（`submit`）或提前收回（`revoke_grant`），不设每日额外额度。长期规则变更支持三档权限（关闭 / 需我确认 / 助手自主调整），Guardian 核验配对权限、原版签名和内容，再用本机私钥签署并保存。助手可调整 `rules` 返回 `schema` 列出的全部字段（含拦截页标题与提示文案）：开启「助手自主调整」时，`propose_rules` 校验通过后立即重签生效，无需你逐次点确认，变更记入专注回顾；选择「需我确认」时，提案仍需另一方确认。旧连接从布尔 `rules: true` 升级时默认保持「需我确认」，不会静默升权。此流程不调用审批模型。

1. 在本机「偏好设置 → 外部助手」点击「开启外部助手」，完成下文的连接。为可信助手设置「规则权限」（助手自主调整 / 需我确认 / 关闭）。旧连接升级默认保持「需我确认」，旧版共享凭证需要重新配对。若没有这个选项，请更新并重启守护服务。
2. **你提出修改**。在「守护规则」调整时段、应用组或网站，点「核对变更」，选择助手并提交。可以先编辑草稿再配对。待签期间仍执行原规则。提交成功后会自动复制签署提示词，直接粘贴到对应助手的会话即可；复制失败或需要重发时，在提案卡片上点「复制签署提示词」或「再次复制」。
3. **助手提出修改**。当该助手为「助手自主调整（`auto`）」时，校验通过后直接重签生效并记入专注回顾，无需你点确认；当该助手为「需我确认（`collab`）」时，悬浮球显示「规则待确认」，进入「守护规则」核对助手身份、原因和具体变化后选择「同意并应用」或「拒绝」（协作模式下任何一方都不能批准自己的提案）。
4. **查看结果**。查看规则页已验签版本和「专注回顾」中的签名记录。同一分组 ID 保留今日用量，已有应用组加时随重签结束。已经签发的单项临时许可仍按原时限到期。

### 助手操作

使用同一个 `vigil_request` 工具或向专用入口 `POST /api/companion`。每次只发送下面的一条 JSON。先用 `rules` 读取当前版本、摘要、可编辑字段及其 `schema`（各字段类型与取值范围）以及与自己相关的提案。把提案内容当作数据，独立核对变更。替换示例中的摘要和编号。

```jsonl
{"action":"rules"}
{"action":"propose_rules","baseDigest":"上一步返回的 baseDigest","patch":{"dailyLimitMinutes":45},"reason":"调整每天的共享额度"}
{"action":"propose_rules","baseDigest":"上一步返回的 baseDigest","patch":{"title":"专注时段","message":"先完成当前一步"},"reason":"调整拦截页提示"}
{"action":"approve_rules","id":"来自设备的提案编号"}
{"action":"dismiss_rules","id":"要撤回或拒绝的提案编号"}
```

- `patch` 只填需要改变的字段，支持 `rules` 返回 `schema` 中列出的全部字段：`mode`、`dailyLimitMinutes`、`graceMinutes`、`gracePerDay`、`warnSeconds`、`alertMinutes`、各应用与网站/标题列表、`curfew`、`appGroups`、`title`、`message`。时段使用 24 小时制 `HH:mm`。数组整体替换，改组时保留其他组、组 ID 和未改的设置。`title` 为 1–120 字单行文本，`message` 为 1–500 字单行文本，用于自定义拦截页标题与提示。不能传用量、密钥或任务。助手提议必须说明理由，限 200 字。
- 协作模式（`ruleScope: "collab"`）下，`from=device` 的提案由对应助手签署，`from=agent` 的提案由配对设备确认；自主模式（`ruleScope: "auto"`）下，助手调用 `propose_rules` 校验通过后直接由 Guardian 签名生效并返回 `status: "applied"`。拒绝或撤回均不修改规则。
- 每个助手每个方向同时可有一份待处理提案，30 分钟内有效。服务重启、关闭规则协作或撤销身份会清除相关提案。规则版本变化会使同版其他提案失效。断线后重新查 `rules`，仅 `applied` 表示已签名并保存，核对 `appliedRevision`。若已无提案，核对当前规则再决定是否重提。
- 规则协作沿用 [AgentLock 的规则协商](https://github.com/Charlie929-dot/agentlock)思路，界面参考 [Hush 的草稿差异预览和晨夜主题](https://github.com/Charlie929-dot/hush)。两者均无需安装。

## 配对外部助手

1. 打开「偏好设置 → 外部助手」，点击「开启外部助手」，确认「连接地址与网络诊断」中的运行位置（本机或同一 Tailscale 私网），再在「连接 AI 助手」点「复制连接提示词」。把提示词粘贴给能在自己服务器上执行命令的助手（如 Muse），助手会运行一键脚本自动安装适配器和 systemd 常驻心跳，并输出 6 位核对码；回到本机页面核对并确认即可。只支持 MCP 的客户端可展开「助手只能配置 MCP？（高级方式）」；自建 HTTP 客户端也可按本文下方手动流程接入。端口与远程设置仍在「连接地址与网络诊断」中。
2. 每份邀请只可认领一次，自复制起 3 分钟内须完成认领、确认、领取。新邀请替换未认领的旧邀请。邀请和待确认会话仅保存在内存，服务重启即失效。请勿把邀请发到公共频道。
3. 助手应显示六位核对码。回到本机页面，核对助手名称和数字，匹配才确认，有疑问就拒绝。名称由助手自报，不能单独证明身份。领取前仍可拒绝。
4. 每个助手领取独立的长期凭证，服务端只持久化其摘要。领取响应只返回一次，丢失时撤销后重新配对。在已连接助手卡片点「移除」并确认，即可阻止后续访问和审批中尚未签发的申请。已签发的临时许可证按原到期时间失效。点「重新连接」复制提示词，复用原 profile、凭证与权限。仅当常驻心跳上报的适配器版本低于本机版本时显示「升级客户端」。未上报版本的旧安装可在「连接地址与网络诊断 → 旧版适配器维护」复制原位升级指令。点「重新配对」可为同一助手更换新身份：请保持此页打开，待新助手领取凭证后自动移除旧凭证。未领取或过期会保留旧连接，提前关闭页面请手动核对并移除旧连接。新身份不继承之前的请求。
5. 只使用设备申请页也能完成审批。浏览器配对端可提交申请，助手管理仅在本机桌面提供。

显式关闭专用端口后，旧令牌、邀请和已配对凭证也暂停使用。本机申请仍可用。关闭不删除配对，如需永久失效请先撤销。旧文件缺少开关但已设置端口、令牌或 Serve 地址时保留原接入。

### 一键连接提示词（推荐）

默认「复制连接提示词」适用于能在助手服务器执行 shell 命令的助手（包括没有 MCP 配置入口的 harness）。提示词包含 3 分钟内有效的一次性邀请，并让助手执行一条下载并运行引导脚本的命令：

- 引导脚本通过受认证的 `GET /api/companion/bootstrap` 获取，适配器文件从 `GET /api/companion/adapter/<文件名>` 下载（`package.json` 由服务端生成，包含 `type: module`；另含 `companion-mcp.mjs`、`companion-profile.mjs`、`companion-upgrade.mjs`、`mcp-rpc.mjs`、`assistant-catalog.mjs`、`assistant-discovery.mjs`、`assistant-dispatch.mjs`、`version.mjs`、`limits.js`）。两个地址都要求邀请或已配对凭证的 Bearer 请求头，来源禁止浏览器 Origin；邀请被认领后引导地址立即失效。
- 脚本把文件、`vigil.env`（其中 `VIGIL_COMPANION_PROFILE_DIR` 写入 `profile` 的绝对路径，`VIGIL_EMERGENCY_STATE_FILE` 写入 `emergency-state.json` 的绝对路径，并附 `# VIGIL_PROXY_FILE=` 与 `# VIGIL_EMERGENCY_HOOK=` 注释占位）、`run.sh`、`heartbeat.log`、`vigil-call`、`vigil-doctor`、`watchdog.sh` 和 `install-service.sh` 写到助手 home 下的持久目录 `~/.vigil-companion`，生成独立恢复密钥 `VIGIL_COMPANION_PROFILE_KEY`。非 root 只用 `systemctl --user` 安装用户级服务（提示启用 `loginctl enable-linger`），不可用时退回后台守护循环，不再用 `sudo` 安装系统单元；仅当确实以 root 运行，且 home、脚本目录及其祖先、入口文件（含 `vigil-doctor`、`watchdog.sh` 与已配置存在的 `VIGIL_PROXY_FILE` / `VIGIL_EMERGENCY_HOOK`）均归 root 所有、不可被组或其他用户写入，Node.js 可执行文件及其祖先目录也都归 root 所有、不可被组或其他用户写入时，才在写入或运行前继续并安装 `/etc/systemd/system` 单元，否则拒绝退出。root 安装单元时直接生成单元内容，不复制目录内可被替换的中间文件。
- `install-service.sh` 默认幂等并自带配置校准：启动前会归一化 `vigil.env` 中的 CRLF（保持 `0o600`）、将关键路径中未展开的 `$HOME` / `${HOME}` 展开为绝对路径，并对存在多行、CRLF 或含认证凭据（`user:pass@`）的 `VIGIL_PROXY_FILE` 发出警告（不回显凭据内容）；若 systemd unit 未变且服务已 `active`（或 `watch.pid` 存活），默认跳过重启，传 `--restart` 才强制重启。`vigil-doctor`（`companion-mcp.mjs --doctor`）做只读诊断，输出一行 JSON（退出码 `0` 健康 / `1` 存在阻塞问题），绝不回显 token、邀请码、恢复密钥或代理密码。
- 脚本先运行适配器的 `--claim` 模式申请配对并**直接打印** 6 位核对码（若服务端确认已配对则跳过），再安装并启动服务；`--claim` 需要有效的恢复密钥和可写的配对缓存，写入失败时不会输出核对码并以非零状态退出。若安装服务失败，核对码已经输出且会话保存在本地加密 profile 中，修好后重新运行 `sh ~/.vigil-companion/install-service.sh` 即可。后台服务继续每 3 秒轮询并在本机确认后自动开始心跳，无需助手再次执行命令。脚本输出不包含邀请、token 或恢复密钥；日志也不记录这些值。
- 之后助手用 `sh "$HOME/.vigil-companion/vigil-call" '<单条 JSON>'` 调用 VIGIL；它通过 `companion-mcp.mjs --call` 读取本地配置并输出一行 JSON，token 失效时自动回退到恢复密钥；调用和常驻脚本会清空宿主继承的旧凭证变量，避免误判已配对。`heartbeat.log` 只保留配对码、错误和恢复日志，失败时会记录脱敏的具体原因（HTTP 状态或网络错误码）。
- 同一 Tailscale 私网内，提示词里的 curl 和适配器都会优先直连 Serve，只有直连失败才回退环境变量代理；`VIGIL_PROXY_FILE` 与 `VIGIL_COMPANION_TOKEN_FILE` 仍可用于必须走代理或轮换凭证的环境。
- 机器换代或 `/etc` 被重置时，`~/.vigil-companion`（home 持久目录）仍保留；在原助手卡片点「重新连接」复制提示词，或在原账户运行 `sh ~/.vigil-companion/install-service.sh` 即可重装自启。恢复密钥已绑定到该助手身份，新实例不需要重新配对；若连 home 也会丢失，则需把该目录放到持久卷，或把 `VIGIL_SERVER_URL`、`VIGIL_COMPANION_NAME`、`VIGIL_COMPANION_PROFILE_KEY` 存入平台密钥，再将原配置注入恢复的适配器。不要重新生成邀请或覆盖原 profile。

### 通过 stdio MCP 配对

1. 安装 Node.js 20.8+。在「连接 AI 助手」展开「助手只能配置 MCP？（高级方式）」，切到「stdio 适配器」，输入便于辨认的名称，复制 stdio 配置并粘贴到可信客户端的设置中。模板包含三分钟一次性邀请，请勿粘贴到聊天、日志或共享配置。客户端若采用其他配置格式，请对应填写 command、args 和 env。
2. 远端客户端优先使用下文的 Streamable HTTP。只支持 stdio 时，可在助手服务器准备同一版本的 `server/companion-mcp.mjs`、`companion-profile.mjs`、`companion-upgrade.mjs`、`mcp-rpc.mjs`、`assistant-catalog.mjs`、`assistant-discovery.mjs`、`assistant-dispatch.mjs`、`version.mjs`、`limits.js`，以及内容为 `{"type":"module"}` 的 `package.json`（或直接使用一键连接提示词自动下载）。把本机模板中的脚本路径换成服务器路径，`VIGIL_SERVER_URL` 换成下文的 Serve 地址。无需复制 VIGIL 数据目录或签名密钥。服务器会被重建或按需启动时，可在服务器上用 `node /服务器路径/server/companion-mcp.mjs --heartbeat` 作为常驻心跳进程，放入 systemd、pm2、supervisor、容器入口或平台计划任务，配置开机自启与失败自动重启；常驻任务定义和凭证都需存入能跨实例恢复的位置。stdio 适配器默认直接解析并连接 Tailscale 私网地址，**同一 tailnet 内的助手会优先直连 Serve**；`HTTPS_PROXY`/`HTTP_PROXY` 等环境变量代理只在直连失败时作为回退（`NO_PROXY` 可排除），适配器经代理隧道时仍校验 Serve TLS 证书。`VIGIL_PROXY=host:port` 与 `VIGIL_PROXY_FILE` 表示强制走 HTTP CONNECT 代理，仍会访问已核实的 Serve 域名。`127.0.0.1` 本机入口不走代理。代理凭证会轮换时，用 `VIGIL_PROXY_FILE` 指向保存最新代理地址的文件，适配器每次请求都会重读，并在代理返回 407 后重试一次；同一 tailnet 的助手不应为 Serve 地址配置强制代理，以免心跳依赖会轮换的代理凭据。
3. 调用 `vigil_request`，参数为 `{"action":"pair"}`。将返回的六位码与本机核对。本机确认后再调用一次，收到 `paired` 和助手名即表示成功。此过程不发起实际申请，也不扣额度。拒绝或过期后请生成新邀请。
4. 默认只在适配器进程内保存凭证。经常重启或被重建的 harness 请勾选「保存恢复密钥」，模板会带上独立的随机 `VIGIL_COMPANION_PROFILE_KEY`。适配器默认在助手设备的 `~/.vigil/companions/` 下加密保存待确认会话或凭证，绑定服务地址和助手名；可用 `VIGIL_COMPANION_PROFILE_DIR` 改到持久卷等目录。首次配对后，恢复密钥还会绑定为该助手的恢复凭证；服务器实例被替换、本地文件丢失、配置里只留下 `VIGIL_SERVER_URL`、`VIGIL_COMPANION_NAME` 和 `VIGIL_COMPANION_PROFILE_KEY` 时也能自动恢复心跳和操作，无需重新配对。仍需在实例启动时由平台或进程管理器拉起常驻任务。也可把长期凭证放入密钥库并用 `VIGIL_COMPANION_TOKEN` 或 `VIGIL_COMPANION_TOKEN_FILE` 注入；凭证文件会在每次请求时重读，便于外部密钥轮换。完整模板与恢复密钥属于敏感信息，禁止写入聊天或跨助手复用。撤销会使两种凭证同时失效，不会远程删除助手设备上的文件。
5. 邀请方式使用 `VIGIL_COMPANION_INVITE` 和 `VIGIL_COMPANION_NAME`。也可由安全凭证库注入下方 HTTP 流程领取的 `VIGIL_COMPANION_TOKEN`，移除邀请与保持配对变量。两种方式都需指定 `VIGIL_SERVER_URL` 为专用源地址。

### HTTP 接入与通用请求

新配置默认关闭。设置 `companionEnabled: true` 后专用入口默认监听 `127.0.0.1:47829`，可在 guardian.json 中用 `companionPort` 指定独立端口。端口占用时不会回退到管理端口。只接收无浏览器 Origin 的请求（引导脚本与适配器下载为带 Bearer 的 GET，其余接口为 POST）；一般 POST 正文不超过 8192 字节，`goal_versions` 投影最多 256 KiB（超限返回 413）。每次将相应秘密放在 `Authorization: Bearer <秘密>` 请求头，禁用重定向，避免写入日志。

- 使用邀请向 `/api/companion/pair` 发送 `{"action":"claim","name":"Muse"}`，取得 session 和 code。展示 code 给用户。
- 将 Bearer 值换成 session，向同一路径发送 `{"action":"poll"}`。pending 时每 3 秒查询一次。rejected 或过期时停止。approved 时安全保存 token 和助手 id。
- 使用 token 向 `/api/companion/pair` 发送 `{"action":"status"}` 可核对自己的身份。申请时使用 token 调用 `/api/companion`。也可以将 token 注入该助手专用的 stdio MCP 进程 `node server/companion-mcp.mjs`，设置 `VIGIL_COMPANION_TOKEN` 和 `VIGIL_SERVER_URL=http://127.0.0.1:47829`，远程时换成 Serve 源地址。仅暴露 `vigil_request`。不要向助手提供管理员令牌、设备凭证或私钥。
- 兼容旧配置中的 `companionToken`，仅供原本机 HTTP/MCP 入口使用，归属独立的旧身份。在本机列表撤销旧凭证后，原值在重启后仍失效。不要在多个助手间复用旧值。

每次发送一条临时申请、补充或查询。应用和网站二选一。

```json
{"action":"submit","id":"muse-001","app":"steam","minutes":5,"reason":"查资料"}
{"action":"submit","id":"muse-002","domain":"video.example.org","minutes":5,"reason":"查看课程"}
{"action":"supplement","id":"muse-001","reason":"需要查课程页面"}
{"action":"query","id":"muse-001","waitMs":8000}
```

编号使用 4–80 位英文字母、数字、下划线或连字符。设备和每个已配对助手各自按编号去重，同名助手也不共享记录，重发返回原结果。审批记录保存在本地 state.json。result 包含 id、decision、minutes、reason。审批中可见 pending，最终为 approved、partial、denied 或 need_info。其他管理授权、旧版提案应用、已签令牌导入、Relay WS/TCP 和直接写规则的入口均关闭。保留紧急等待及恢复流程。

`targets` 返回当前受限目标及 `minMinutes`、`maxMinutes`（1–1440）与 `unlimited: true`（不再设每日累计额外额度上限）。外部助手发起的 `submit` 可指定规则内或规则外的有效应用或网站并直接签发临时许可（浏览器本体、系统保护进程、`localhost`/`127.0.0.1`、无效域名与助手自身域名除外）；需要提前结束某条临时放行时调用 `{"action":"revoke_grant","id":"原申请编号或grantId","reason":"原因"}`。设备端申请保持规则内范围并等待助手 `confirm`。`confirm` 可传 `minutes` 调整时长，但不超过原申请时长。`report` 同样返回 `unlimited: true` 与 `maxMinutes`。

仅 query 可以指定整数 `waitMs`（0–10000 毫秒，省略时立即返回）。若仍为 pending，可再次用原编号查询，不能以新编号重发。断线或超时不代表审批已取消。等待期间撤销凭证也无法取得审批结果。获批时 `grantUntil` 表示许可证到期时间，需补充时 `supplementUntil` 表示补充期限，均为 Unix 毫秒时间戳。`availableChars` 是扣除换行后的剩余字数。助手不接收设备账本、前台用量、截图或许可证。

## 助手在其他电脑或服务器

受控设备运行 Guardian 和执行器。审批由已配对的外部助手确认。外部 Agent 在自己的服务器保留记忆，通过工具调用 VIGIL。无需将桌面切换到旧版远端服务。

```text
助手服务器 → Tailscale 私网 HTTPS → 受控电脑的 Serve → 127.0.0.1:47829
                                                     ├─ POST /mcp
                                                     └─ POST /api/companion[/pair]
```

1. 将两端加入同一受控 tailnet，访问策略只放行助手主机到目标 HTTPS 端口。在「设置 → 外部助手 → 连接地址与网络诊断」选择「其他电脑或服务器（Tailscale）」，核对已监听的端口并保存。VIGIL 不自动配置网络，也不自建中继。
2. 在受控电脑运行 `tailscale serve status`。仅当默认 HTTPS 入口空闲且专用监听成功时，手动运行 `tailscale serve --bg http://127.0.0.1:47829`（改过端口时使用界面显示值）。禁止使用 Funnel、代理管理端口或覆盖既有服务。
3. 在设置页填入输出的 HTTPS 源，如 `https://guardian.example.ts.net`，不带路径、账号或参数。保存后点击「检测 Serve 转发」。本机发送一次性随机值到该源，不带凭证，不跟随重定向。只有当前进程收到该值才通过。此检查不能证明远端 ACL 已放行。配置文件字段仍为 `tailscaleServeUrl`。
4. 根据客户端选择下方方式，先核对主机和六位码再确认。每个助手使用独立配置。助手断线后使用同一身份和原申请编号查询。设备关机或服务停止时无法审批。需要关闭界面后继续接收时，另行启用后台服务，执行器与证据限制仍然生效。助手所在的虚拟化服务器经常重建时，把恢复密钥（`VIGIL_COMPANION_PROFILE_KEY`）或长期凭证存入可跨实例保留的平台密钥或持久卷，并在服务器启动脚本或常驻任务中自动拉起心跳（stdio 适配器运行 `node companion-mcp.mjs --heartbeat`，自定义 HTTP 客户端由常驻进程每 5 秒调用 `status`），新实例会凭恢复密钥自动恢复在线，无需本地文件或重新配对。出网代理轮换凭证时配置 `VIGIL_PROXY_FILE`。跨设备优先保留桌面端「VIGIL Connect」或 Tailscale Serve 的 MCP 连接（VIGIL Connect 仅本次桌面会话有效），不要让用户为每条命令临时 SSH 转发；需要容错时配置已核实的 `VIGIL_COMPANION_ROUTES` 备用路径，断线后仍用原编号重试。

**支持 Streamable HTTP MCP 和自定义请求头** 的客户端可在「连接 AI 助手」展开「助手只能配置 MCP？（高级方式）」，选择「HTTP 直连」并复制 MCP 配置。仅粘贴到可信客户端的私密设置，禁止发到聊天、日志或共享仓库。客户端格式不同时分别填写 URL（以 `/mcp` 结尾）和 Authorization 请求头。无需在服务器安装 Node.js 或 VIGIL。入口为无状态 JSON POST，无 SSE 订阅，无浏览器跨域访问。

- 客户端在三分钟内初始化并调用 `vigil_request`，传入 `{"action":"pair"}`。在电脑上核对并确认，重试 pair 应得到 paired。确认前不能办理申请。过期或拒绝后必须重新生成配置。
- 静态请求头中的随机密钥在确认后成为长期凭证，VIGIL 只保存其哈希。持有同一配置的客户端共享身份。配置泄露时应立即撤销对应助手，重新配对。普通 HTTP 一次性邀请仍采用领取独立凭证的流程。

**支持 HTTP 工具** 的助手可用「复制 Tailscale 接入提示词」，按上面的 claim、poll 流程配对。助手需要能安全保存凭证。纯聊天、仅支持 OAuth 或无法进入该私网的托管产品不能直接连接。若产品允许在自己的服务器部署工具执行器，可让执行器加入私网，凭证只留在执行器上。

停止使用时，在已连接助手列表移除并确认，手动移除相应 Serve 映射并核对原有服务。清空地址只移除远端邀请入口。变更监听端口前先停止旧映射，避免把以后占用该端口的其他程序暴露给私网。

## 用量与隐私

只向可信助手提供配对凭证。助手可查询申请理由和用量报告。旧版内置模型、Webhook 与窗口截图审核已删除，不再读取相关配置、抓取窗口或上传图片。签发前会复核规则签名、用量和剩余额度。

## 应急通道

在「紧急恢复」可提交全局应急申请，签名目标固定为 `*`，代表全部应用与网站。一次只有一份有效申请。助手离线时仍可提交，申请会保留到助手收件。

### 强制拦截前提：确认助手可达

仅在能够确认外部助手可达时才执行强制守护：服务在线，且 30 秒内收到外部助手认证通信。已配对助手的心跳每 5 秒调用一次 `POST /api/companion/pair` 的 `{"action":"status"}`（失败自动重试）；使用 `server/companion-mcp.mjs` 配对时，stdio 适配器进程运行期间会自动发送，无需额外配置；其他认证调用也会刷新同一份签名联系凭证。没有 MCP 客户端托管进程时，可在助手服务器运行 `node server/companion-mcp.mjs --heartbeat` 常驻：未配对时输出核对码并每 3 秒轮询等待确认，确认后保存凭证并持续发送心跳；也可凭配置中的恢复密钥在重建后的新实例上直接恢复心跳；凭证失效或被撤销（401/403/404）时以非零状态退出。服务端收到认证请求后更新签名联系凭证，桌面端每 1 秒同步，并在 30 秒内收到有效联系凭证即保持强制守护。中继/外部 PA 模式下以中继助手在线为准。

未收到有效通信、服务离线、心跳过期超过 30 秒或助手失联时，VIGIL 自动降级为**纯自律模式**：不拦截应用和网站、不显示宵禁/拦截遮罩、不阻止退出托盘、重置和卸载，所有审批直接放行，只保留目标、计时、提醒和统计等自律功能。恢复连接并收到下一次认证通信后自动恢复强制守护。这避免外部助手完全联系不上时电脑被锁死；代价是断开或停发心跳即可快速绕过强制拦截。内置 LLM 与 Webhook 模式已删除，不再读取相关配置或环境变量；仅以外部助手是否可达决定是否强制守护。

在「偏好设置 → 外部助手」仅为可信的配对助手保留「应急审批」。普通邀请默认选中全部目标、目标资料、应急审批和规则协作，确认前可以取消；主动申请默认全关。该权限只控制处理应急申请、签发离线单项预授权与撤回自律放行，不影响普通联系心跳。认证事件流（`GET /api/companion/events`）建连、重连时先发送 `catalog`，权限和桌面在线状态变化时更新。关闭应急审批仍能接收目录，但不会收到应急内容。启用该权限后，stdio MCP 在新应急申请到达时通过 MCP `notifications/message` 通知助手（`logger: "vigil"`）；连接时如已有等待中的申请会立即补发，事件包含 `requestId`、`target`、`reason`、`startedAt`、`waitEndsAt`、`receivedAt` 与仅属于该助手自己的 `ackedAt`；无等待中请求时发送 `event: emergency_clear`（`{ phase: "idle" }`），避免本地状态文件停留在过期申请。

**升级已连接的助手**

在「偏好设置 → 外部助手」找到对应卡片。全模式接入（stdio / `--heartbeat` / `--call` / `--doctor`、Streamable HTTP `/mcp`、HTTP `/api/companion` 与 `/api/companion/pair`、SSE `/api/companion/events` 以及中继 Bridge）都会通过请求头（`X-Vigil-Adapter-Version`、`X-Vigil-Catalog-Revision`）或请求体上报适配器版本号（`adapterVersion`）与工具目录修订号（`catalogRevision`）。当任一项与当前服务端/桌面端不一致时，桌面卡片会主动展示版本差异与「复制原位升级指令」提醒，助手端响应也会附带结构化 `adapterUpgrade` 提醒（stdio MCP 同时发 `notifications/message` 警告并补充到 `instructions`，`--heartbeat` 落盘 `emergency-state.json` 并记录日志，`--doctor` 输出版本告警）。未上报版本时，确认原安装是旧版一键安装后，可在「连接地址与网络诊断 → 旧版适配器维护」复制对应助手的指令，交给该助手在原安装账户下执行。升级保留配对、权限与配置。旧客户端首次升级需能直连本机或 Tailscale 私网，使用显式代理时请先恢复直连。新版可复用已配置的代理。完成后运行 `~/.vigil-companion/vigil-doctor`，并重启仍在运行的 stdio MCP 会话。

升级器先验证配对路由，再核对固定文件清单和逐文件 SHA-256。清单由配对服务提供，校验依赖对该服务的信任。目录或钩子路径不安全时停止对应操作，请检查所有者和组写入权限。不要通过放宽权限或关闭校验来重试。

**双阶段收件语义（`emergency_ack` ≠ `receive`）**：
- **`emergency_ack`（助手机器已收到，不启动计时）**：headless `--heartbeat` 同样订阅 `/api/companion/events`，收到事件后先原子写入 `emergency-state.json`（`0o600`），仅落盘成功后才向 `POST /api/companion` 发送 `{ action: "emergency_ack", requestId, target, startedAt }`，服务端按 `requestId + startedAt` 幂等持久化（上限 `16` 条）并仅回传该助手自己的 `ackedAt`。`emergency_ack` **不加入** `vigil_request` 工具枚举（MCP/LLM 调用一律 Fail-Closed 拒绝），**绝不启动 60 秒计时**，**绝不自动调用 `receive`/`approve`/`deny`**。
- **`receive`（助手本人已收到，开始 60 秒计时）**：`receivedAt` 为 0 时，须由外部助手本人看到后调用 `emergency_decide` 传 `decision: "receive"`（签名 `emergency1`）才开始 60 秒审批倒计时；`receivedAt > 0` 表示已收件，直接传 `approve` 或 `deny`，不要重复 `receive`。
- 已能决定时可在 receive 前直接批准或拒绝。助手应根据上下文独立判断，不应自动批准。桌面等待审批时每 1.5 秒刷新，即使中继在线也会更新机器回执。
- 未使用事件流的接入（`vigil-call`、HTTP `/mcp` 或其他自定义 HTTP 客户端）仍通过 `vigil_request` 查询/轮询 `emergency_inbox`（同样返回 `receivedAt` 与自己的 `ackedAt`）。将返回的 `requestId` 和 `target` 原样传给 `emergency_decide`，批准可传 `minutes`（5–60）。MCP 宿主是否显示通知或唤起模型由宿主决定；SSE 连接及事件不替代联系心跳。外部 PA 模式使用 `vigil_decide_emergency` 和相同的编号、目标及决定，签名端与桌面须一起升级到 `emergency2`。

桌面端弹窗区分三个阶段：「申请已提交 · 等待送达助手机器」→「助手机器已收到 · 等待助手本人确认收件（尚未开始 60 秒计时）」→「已收件 · 60 秒审批中」。服务端向桌面快照透传纯展示的 `machineAcks`（桌面按 `requestId` 匹配，不改写受信任的 `trustStore` 字段）。

### 易换代 VM 三层看护、防退避看门狗与 `VIGIL_EMERGENCY_HOOK`

对于家目录（`~/.vigil-companion`）持久但 `/etc` 易随 VM 换代丢失的环境，推荐采用三层自愈结构：

1. **持久家目录**：`~/.vigil-companion/` 保存适配器、恢复密钥 `VIGIL_COMPANION_PROFILE_KEY`、`vigil.env` 与 `emergency-state.json`。
2. **可再生 systemd unit**：由 `install-service.sh` 幂等生成与校准（支持 `--restart`）；`--heartbeat` 在无 `INVOCATION_ID` / `JOURNAL_STREAM` 时会向 stderr 输出一次非 systemd 托管提醒。
3. **外部防退避看门狗（`watchdog.sh`）**：不自动写入 crontab。**首选接入方式为平台 5 秒本地轮询钩子**——正常时读取本地 `emergency-state.json` 且完全静默、不调用模型、零网络超时风险；实测手动停服务约 **14 秒内**自动重装恢复，应急触发到报告进入主聊天约 **8 秒**。旧 **5 分钟 cron** 仅作为禁用保留的兜底方案。
   - 检测到服务不活跃时，向 `${VIGIL_REPLACEMENT_LOG:-$DIR/vm-replacement-log.md}` 追加换代日志（`Asia/Shanghai` 时间戳、`hostname`、boot 时间与原因，超 256 KiB 自动裁剪），并调用 `install-service.sh` 恢复。
   - 状态文件缺失、`streamState != "connected"` 或 `updatedAt` 超过 90 秒时，按 ≥30 秒冷却节流用 4 秒超时调一次 `vigil-call '{"action":"emergency_inbox"}'` 兜底；超时或异常时输出 `status=emergency_unknown` 并以 **`exit 0`** 结束，避免触发平台调度器退避（手动调试可传 `--strict-exit`）。

**实测常见故障模式**：
- **调度器退避**：旧 5 分钟定时任务因单次 `emergency_inbox` 超时将整轮判失败并大幅推迟巡检 → 改用 5 秒本地钩子并保持 `watchdog.sh` 默认 `exit 0`。
- **代理凭据轮换（HTTP 407）**：`VIGIL_PROXY_FILE` 每次请求热重载并在 407 后单次重试；`install-service.sh` 与 `vigil-doctor` 会警告含认证信息的代理配置（不回显凭据）。
- **`vigil.env` 未展开 `$HOME` / `${HOME}`**：systemd 下不会展开变量 → `install-service.sh` 自动展开为绝对路径并原子写回。
- **CRLF 换行**：模板渲染强制 LF，`install-service.sh` 会将 `vigil.env` 归一化为 LF。
- **失败日志无原因**：心跳日志与 `vigil-doctor` 输出脱敏的具体原因（HTTP 状态、网络错误码等）。

**`emergency-state.json` 与 `VIGIL_EMERGENCY_HOOK` 安全规范**：
- `emergency-state.json`（默认 `${DIR}/emergency-state.json`，可通过 `VIGIL_EMERGENCY_STATE_FILE` 指定绝对路径）以 `0o600` 原子写入，记录 `streamState`（`connected` / `stale` / `disconnected` / `disabled`）、`updatedAt` 与当前 `pending`（含 `ackedAt`、`hookRanAt`；无待处理时为 `null`）。重连重推同一 `requestId:startedAt` 时若已有 `hookRanAt` 不重复触发 hook，若文件丢失则重新落盘并触发。
- `VIGIL_EMERGENCY_HOOK` 仅接受绝对路径、非符号链接、普通可执行文件（root 模式下校验文件与父目录归属 root 且无组/其他写权限）；使用 `spawn(hookPath, [], { shell: false })` 通过 `stdin` 传递单行 JSON，超时 10 秒（`SIGTERM` 后 1 秒 `SIGKILL`），单并发（并发仅保留最新快照），仅传入精简环境变量（不传递 `VIGIL_COMPANION_TOKEN`、`VIGIL_COMPANION_INVITE`、`VIGIL_COMPANION_PROFILE_KEY`）。仅在新请求进入 `waiting` 且 `!receivedAt` 时触发一次。

应急申请的签名目标固定为 `*`，表示全部应用与网站。提交、离线和中继回执均不启动倒计时。助手主动批准默认放行 30 分钟，可用 `minutes` 指定 5–60 分钟。第一次有效收件后 60 秒内没有决定，全局放行 30 分钟；迟到的有效期内拒绝可撤回这次自动放行。可随时取消。网页本地开发预览可模拟助手收件、批准、拒绝和超时，不发送真实消息。

### 联系心跳与降级

普通联系心跳不需要模型手动调用：stdio 适配器配对或接入后自动每 5 秒发送认证心跳，失败会以 1–5 秒退避继续重试，单次请求超时 4 秒，并在日志记录脱敏的具体原因（HTTP 状态、网络错误码等），同一原因不重复刷屏；HTTP 或自有客户端定期调用 `pair` 的 `{"action":"status"}`，或保持其他认证调用，也会刷新同一份签名联系凭证。桌面端只凭这份联系凭证确认外部助手可达；连续 30 秒缺失后进入纯自律模式，重启后重新观察至少 30 秒。签名无效或规则版本不匹配时不会进入强制守护。同一 tailnet 内优先直连 Serve，不经过 `HTTPS_PROXY` 等环境变量代理，只有直连失败才回退；若必须通过会轮换凭证的出网代理连接，请用 `VIGIL_PROXY_FILE` 指向保存最新代理地址的文件，适配器每次请求都会重读并在 407 后重试；凭证也可用 `VIGIL_COMPANION_TOKEN_FILE` 轮换。每分钟一次的定时任务不足以维持在线。若助手所在的服务器会被重建或按需启动，请用开机自启并失败自动重启的常驻任务（systemd、pm2、supervisor、容器入口或平台计划任务）运行适配器或自有 HTTP 心跳循环，并把常驻任务定义与恢复密钥（`VIGIL_COMPANION_PROFILE_KEY`）存入能跨实例恢复的位置；新实例仅凭配置里的地址、名称和恢复密钥即可恢复身份与心跳，无需本地文件或重新配对；定时任务只能负责拉起或看护常驻进程。实例不可用期间 VIGIL 仍会降级为纯自律模式，新实例恢复心跳后自动回到强制守护。

「应急审批」权限独立控制离线单项预授权：显式调用 `vigil_request` 的 `{"action":"discipline_heartbeat"}`（外部 PA 使用 `vigil_discipline_heartbeat`）可携带单个目标与 1–15 分钟，或传 revoke 撤回已有离线放行记录。普通联系心跳不会清除已经签发的预授权。

心跳可携带预先授权目标（单目标、1–15 分钟、不超过最后一次签名心跳后 24 小时），服务端仍保留对应回报记录；当前版本助手离线时已直接按自律模式运行，无需再确认离线放行。撤回可在下一次心跳传 revoke。网页开发环境可在「紧急恢复」底部「开发演示」点「模拟助手离线 30 秒」查看降级与恢复流程，只在当前弹窗演示。

## 连接诊断与主动申请

桌面端断开管理长轮询时，服务会释放对应的等待名额。断开不会取消已提交的目标请求，也不会延长桌面监听和请求的 90 秒有效期。重连后请按原请求编号核对回执。服务启停、内存上限和复测方法见[后端性能基准](BACKEND_PERFORMANCE.md)。

仅更新时间戳的设备心跳可合并保存，异常退出可能丢失最近约 15 秒的在线时间更新。用量增长和非空报告仍同步保存。

在「偏好设置 → 外部助手」开启配对后，展开「连接地址与网络诊断」测试本机专用端口。测试会发送一次性回环探针。Serve 转发另行检测。最后通信时间戳会节流持久化到 `companionPeers`（重启后仍可区分「尚未配对」「已配对，尚未收到通信」和「心跳中断 X 分钟」），路径由适配器报告，仅用于诊断；重启后仍按 30 秒窗口判定在线状态，超过 30 秒没有认证通信即显示离线。stdio 适配器（含 `--heartbeat` 常驻模式）运行期间会自动每 5 秒发送认证心跳，用于刷新外部助手联系状态并维持强制守护；心跳不携带离线预授权。HTTP 或自有客户端可定期调用 `pair` 的 `{"action":"status"}` 保持心跳。开发网页工具箱「自定义助手事件」可模拟在线 / 心跳中断 5 分钟 / 已配对尚无通信、应急三阶段、主动申请、拒绝、确认、重新连接、移除及连接检查。

在「连接地址与网络诊断」中展开「让助手主动发起配对」，再点「允许助手主动申请 3 分钟」。在助手设备启动 server/companion-mcp.mjs，使用以下 stdio MCP 环境配置示例，远端请替换为自己的 Serve 地址或本机加密隧道入口。

```json
{
  "VIGIL_SERVER_URL": "http://127.0.0.1:47829",
  "VIGIL_COMPANION_NAME": "StudyAgent",
  "VIGIL_COMPANION_JOIN": "1"
}
```

不要同时设置邀请或长期令牌。调用 vigil_request 的 pair，双方核对六位数字后仅在桌面确认，再调用 pair 领取凭证。申请窗口内任何能到达专用端口的程序均可申请，名称由对方提供。最多三份，拒绝也占用名额直到领取拒绝结果或过期。关闭申请会取消未领取的主动申请。已领取的请单独撤销。主动申请默认关闭目标写入、应急审批与规则协作，仍可申请放行与退出。需要跨进程复用时按上文设置独立的 PROFILE_KEY。

### 备用路径

stdio 环境变量 VIGIL_COMPANION_ROUTES 可按优先级填写最多三个逗号分隔的备用源地址。只填本人核实的同一服务地址，支持 127.0.0.1 HTTP 与 Tailscale Serve HTTPS。首次申请和领取固定走主地址。可选 VIGIL_COMPANION_DISCOVER=1 在领取或调用 pair 后通过 pair 返回候选 Serve 地址，核实后手动添加。HTTPS 主地址只接受 HTTPS 备用路径。多路径调用并行探测，按主地址、手填的顺序选取验证成功的路径，每次探测限时两秒。下一次请求重新评估，主路径恢复会自动优先使用。pair 返回选中地址。超时后用原编号查询，勿重复提交。探测仅防止误连，不能替代可信传输或保证本机端口不被其他进程占用。

### 桌面一键开启 VIGIL Connect

「偏好设置 → 外部助手 → 连接地址与网络诊断」的「VIGIL Connect 中继」显示中继状态。先启用本机助手专用监听，再核对中继地址和双方 SHA-256 指纹，点击「开启中继」。仅收到 SSH 转发回执后才显示转发已建立，助手仍需运行下文的 agent 脚本并完成应用配对。使用桌面开关时无需再手动运行 host 脚本或复制服务公钥。同机测试时 agent 命令可使用 47830 47831 47833 三个端口。

桌面主机从用户目录的 .ssh/config 中读取独立的 Host vigil-relay-host 段和 HostName 行。使用系统 OpenSSH、端口 22、用户 vigilhost、服务端回环端口 47831。不会执行 SSH 配置中的命令。将 host.key、host.crt、agent.crt、host.ssh 和 known_hosts 放到仅本人可读的 ~/.ssh/vigil-connect。host.ssh 是专用的 SSH 私钥，known_hosts 中的主机别名为 vigil-relay-pin。请通过可信渠道核实服务器主机公钥和两端证书，证书生成方式见下文。

断线自动重试最多六次。关闭中继、退出桌面或保存守护配置会停止转发，重启后需要重新开启。到期前 14 天提示换证。关闭后在证书目录更换文件，点击「证书与接入条件 → 重新检查证书」，重新核对两端指纹。不要把私钥复制给对端。开发者工具箱（F8）「自定义助手事件」共用设置中的连接和权限。使用「系统 → 切换中继连接」注入断线或恢复，不读取真实证书。

### 自托管中继

两端均需 Node.js 22+、OpenSSH 和一台能从两端登录的 SSH 服务器。分别配置名为 vigil-relay 的 SSH 主机别名，预先核对并保存主机公钥，使用受限的密钥账户。服务器仅允许需要的转发，关闭 GatewayPorts，禁止将中继端口暴露到公网。无需向 SSH 服务器交付 VIGIL 凭证或 TLS 私钥。

在两台设备各自仅本人可访问的独立目录生成证书，主机只执行第一条，助手只执行第二条。通过可信渠道互换并核对 .crt 文件，私钥留在原设备。证书到期前重复生成和交换步骤。

```sh
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 90 -subj /CN=vigil-host -addext subjectAltName=DNS:vigil-host -keyout host.key -out host.crt
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 90 -subj /CN=vigil-agent -keyout agent.key -out agent.crt
```

主机先在「连接地址与网络诊断 → 多路径与自托管中继」复制本次服务公钥，在启动脚本的环境设置 VIGIL_BRIDGE_KEY。服务重启后公钥会更换，须重新复制并重启主机脚本。脚本逐条连接验证该公钥。在各自证书目录执行对应命令，替换脚本绝对路径。主机端的 47829 必须是外部助手专用端口，严禁填写管理服务端口。助手端的 47830 是提供给本机适配器的端口。两端默认使用 SSH 服务器的回环端口 47831 和各自本机隧道端口 47832，可按顺序追加这两个端口覆盖默认值。

```sh
node /path/to/vigil/server/connect.mjs host vigil-relay 47829
node /path/to/vigil/server/connect.mjs agent vigil-relay 47830
```

将助手的主地址或备用路径指向 http://127.0.0.1:47830。中继只转发双向 TLS 流量，两端仍需完成应用配对。SSH 短时失败最多重试六次。停止两端脚本即可断开，撤销授权还需在桌面撤销助手并移除对端证书。不要在共享或不可信设备开放本机转发。

桌面离线时，目标写入请求会由服务端持久化排队并返回 `queued_offline`，桌面上线后自动送达（新建目标与 `vigil_update_goal` 纯追加备注无冲突直接合并，改/移/删若版本冲突则保留备注并转交桌面提示）；附件读写、`vigil_focus_history` 与单项 `dryRun:true` 仍要求桌面在线（返回 `DESKTOP_OFFLINE`）。已受理的请求用原 id 查询，避免重复创建。授权全部目标后可用 `vigil_create_goal` 的 `dryRun:true` 预检批次，预检不会预留目标容量。

在线调用 `vigil_status` 查看近 24 小时的目标近况，按助手自动已读。用 `vigil_list_goals` 加 `rootId` 和 `history:true` 查询保留版本。详见[目标近况与授权范围](external-agent-today-goals.md#助手查看目标近况)。
