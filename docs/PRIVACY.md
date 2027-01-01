# VIGIL 隐私政策与浏览器扩展权限说明 (Privacy Policy)

最后更新：2026-12-25

VIGIL 是一款本地优先、开源透明的桌面专注守护软件与配套浏览器扩展（Chrome / Edge / Firefox Manifest V3）。本文档说明 VIGIL 浏览器扩展与桌面端所需的权限范围、本地数据流向、隐私保护模式以及遥测声明。

## 1. 零第三方遥测声明

- **不采集产品遥测，不出售用户数据**：VIGIL 不接入任何第三方分析 SDK、广告追踪器或集中式遥测服务器。
- **所有默认通信均在本机完成**：浏览器扩展仅与本机回环地址 `http://127.0.0.1:47821` 上的 VIGIL 桌面端桥接服务通信，不向外部公网服务器发送浏览记录。
- **开源可审计**：全部源码以 Apache-2.0 协议公开发布，任何用户均可自行审计或从源码构建。

## 2. 浏览器扩展权限用途

VIGIL 扩展仅申请实现网页专注守护所必需的最小权限集合：

| 权限 / 主机范围 | 具体用途 | 数据流向 |
|---|---|---|
| `declarativeNetRequest` | 在浏览器网络层根据用户本机策略编译放行/拦截规则（包含主页面与内嵌子框架），防止分心网站在额度耗尽或宵禁时加载 | 纯浏览器本地规则引擎，无外发 |
| `storage` | 在 `chrome.storage.local` / `chrome.storage.session` 缓存桌面端在线状态、策略元数据、Bridge Token 与当前标签页待恢复 URL | 仅存储在浏览器本地 |
| `tabs` | 读取标签页 URL，仅把来源（协议、主机、端口）或主机名送至本机桥接做策略核验与前台计时，以及在策略判定为拦截时将当前标签页重定向至扩展内置的 `blocked.html` 提示页 | 仅发往本机 `127.0.0.1:47821` |
| `webNavigation` | 在主框架导航开始与提交时触发本地策略核验，及时拦截受限站点 | 仅发往本机 `127.0.0.1:47821` |
| `alarms` | 定时唤醒 MV3 后台脚本，同步桌面端最新的临时放行与宵禁策略 | 纯本地调度，无外发 |
| `http://127.0.0.1:47821/*` | 与本机 VIGIL 桌面端 BrowserBridge 通信（强制校验 `X-Vigil-Bridge-Token`，同时校验浏览器扩展 `Origin`） | 仅本机回环地址 |
| `http://*/*`、`https://*/*` | 使 `declarativeNetRequest` 与导航核验能够匹配用户自定义的任意允许/禁止域名规则 | 仅在浏览器与本机桥接之间处理 |

Firefox 版声明 `browsingActivity`。保存令牌后，导航核验和申请仅向本机桌面端传递站点来源，前台采样只传主机名。完整地址留在浏览器内用于恢复页面。清除令牌可断开连接。

> 扩展**不读取**网页正文内容、表单输入、Cookie、剪贴板、书签或完整浏览历史。

Windows 后台遮罩只在本机使用窗口句柄、进程 ID、进程名和矩形。桌面端按策略选出仍可见的受限后台窗口并通知监听助手；监听助手在自身进程内创建原生遮罩子窗口，直接附着到目标窗口，随目标窗口移动和缩放，并在目标窗口关闭、最小化或停止监听时释放。桌面端在内存中保留最新布局。此路径不读取后台窗口标题、网页地址或屏幕像素，不向审批服务发送布局。

## 3. 数据存储与外部连接说明

VIGIL 不再包含内置 LLM、Webhook 或窗口截图审批模式；旧版相关配置字段和环境变量不会被读取，也不会向内置模型、云端模型或 Webhook 发送数据。应用审批和规则协作只由用户主动配对的外部助手确认，外部助手可以是本机客户端或另一台设备上的客户端。

外部 Agent 使用单独的配对身份。开启规则权限后，该助手可读取应用列表、网站、窗口标题匹配规则、时段、额度、拦截页标题与提示文案及涉及它的提案，以及可改字段的类型与范围 schema。规则接口不返回实际窗口标题、任务、前台用量、其他助手的提案或私钥。提案只在服务内存中保留，生效的修改会记录在本机签名审计中。VIGIL 不读取外部记忆库。请仅把邀请交给可信客户端，并避免在申请理由中填写敏感信息。默认连接提示词会让助手在自身服务器的 `~/.vigil-companion` 保存适配器、恢复密钥、加密配对缓存和 systemd unit；这些文件只在用户主动复制提示词并完成配对后生成，脚本输出和日志不包含邀请、token 或恢复密钥。stdio 适配器的「保存恢复密钥」会在助手设备本地（默认 `~/.vigil/companions/`，可用 `VIGIL_COMPANION_PROFILE_DIR` 指定）加密保存配对状态，并把恢复密钥的摘要绑定到该助手身份，使重建后的实例可凭同一恢复密钥恢复心跳。常驻心跳进程会把恢复密钥、token 或加密后的配对缓存保存在助手服务器配置或指定目录中；保护好包含恢复密钥、解密密钥或 token 的配置与目录，停用时先在 VIGIL 撤销对应身份。

仅已开启「应急审批」的已配对助手可保持 `GET /api/companion/events` 事件流。有新应急申请时，服务端向该流推送申请编号、目标、理由、`startedAt`、`waitEndsAt`、`receivedAt` 与仅属于该助手自己的 `ackedAt`；stdio 适配器将其转为 MCP `notifications/message`，headless `--heartbeat` 则以 `0o600` 权限原子写入本地 `emergency-state.json` 并仅记录必要的投递与流状态（不含 token、邀请码、恢复密钥或代理凭据），随后发出的 HTTP 专用 `emergency_ack` 回执仅含 `peerId`、`peerName`、`ackedAt`、`requestId`、`startedAt`（上限 16 条，随请求重置清空）。若用户主动配置了本地 `VIGIL_EMERGENCY_HOOK`，调用时使用 `shell: false` 与精简环境变量，不向子进程传递 `VIGIL_COMPANION_TOKEN`、`VIGIL_COMPANION_INVITE` 或 `VIGIL_COMPANION_PROFILE_KEY`。`vigil-doctor`、心跳日志与 `install-service.sh` 校准输出绝不回显代理密码、token、邀请码或恢复密钥。服务端仅按节流间隔在 `companionPeers` 持久化 `lastSeen` 与 `reportedRoute`（仅用于重启后展示离线中断时长，不改变 30 秒在线判定）。

外部助手提交或查询审批时，只会收到该助手有权查看的申请编号、应用或网站、申请时长、理由、单次时长上限、规则摘要和用量报告。VIGIL 不采集或上传窗口截图、屏幕像素或聊天记录，也不调用内置模型。远端请求由用户配置的桌面服务或 Tailscale Serve 入口接收，适用用户自己选择的网络与托管环境。

「偏好设置 → 外部助手 → 目标管理」按助手授权。普通新配对默认选「全部目标」，并预选目标资料、应急审批与「助手自主调整」规则权限。确认前可逐项调整或关闭。关闭应急审批后仍可接收工具目录。反向申请默认关闭，已有助手升级后不会自动扩大权限（旧版布尔规则权限默认保持「需我确认」）。详见[配对与目标管理](./LOCAL_GUARDIAN.md#让助手写入今日小目标)。

**全部目标**允许该助手查询和修改你手写的目标、其他助手的目标、子项、备注、排期及完成情况，也能查看和恢复尚未过期的回收站条目。助手可读取相关目标的累计投入、最近 2000 轮内已结束的关联专注记录和轮次备注，旧轮次可能没有分项时长。不提供自由专注、实时前台应用或浏览记录。只在本机桌面按需读取。撤权可阻止后续访问，无法收回已送达的数据。请只授权可信助手。

普通配对默认开启全部目标读写，反向申请默认关闭。原受限授权需在「偏好设置 → 外部助手」重新开启。读/状态类业务工具调用默认随附精简版 `todayGoals`（`summary: true`，仅含根目标摘要与计数），写操作与 `batch` 回执只返回改动结果、不再附带全量 `todayGoals`。按 `rootId` / `parentId` 调 `vigil_list_goals` 可展开目标树（支持 `summary` 与 `fields` 过滤）。若 `todayGoals.itemsFrom` 为 `result.items`，请从 `result.items` 读取列表。仅 `complete` 且列表为空表示今日无目标。离线、无权限或超时均不可判空。超过 100 项或 128 KiB 时按 `partial` 的 `nextCursor` 传入 `vigil_list_goals` 的 `cursor` 续查。其他日期传 `from` 和 `to`。请更新客户端，旧动作与 `details` 参数已移除。

今日小目标、待确认变动和版本历史保存在本机 IndexedDB，升级时保留原清单。目标预期在界面只读，仅授权助手可在权限范围内修改。目标的预期应用与预期网站作为目标字段保存在本机 IndexedDB；授权助手写入后，服务端只为该目标保存目标编号、应用与网站列表、签发者与审计信息并签发内部签名凭据，不保存或下发逐应用/域名使用明细，也不引用守护规则应用组。桌面在本机用权威公钥验签后才决定是否额外放行。删除的目标和微步骤可在 30 天内恢复，也可提前彻底删除。到期后在运行期间或下次启动时清理。重置本机数据会清除这些记录（包括目标上的预期设置）。单独删除或回滚目标不改写既有专注和审计记录，其中可能包含当时的目标名称。助手凭证不能访问客户端状态接口。

预期更新回执在本机传递完整预期的摘要以核对一致性。桌面在本地回执中保留原始投递编号，服务端仅保存待确认投递的摘要。两者均不随结果返回给助手。

专注预期判定与放行判定只在本机进行：运行时将当前前台进程名或浏览器域名与本机规则、本机验证的目标预期凭据比较，不新增逐应用、逐网站的专注明细或历史，也不向服务端或外部助手发送实时判定结果、实时专注状态或新增的逐应用/域名使用明细。`foreground-usage.json` 的现有用量统计行为不变。

「功能探索」只在本机 localStorage 保存已探索的功能编号，重置本机数据时同步清除。独立演示使用内存中的示例数据，不读写真实会话、目标库、凭证或探索进度，不连接助手或审批服务。网页开发预览（`npm run dev`）的数据注入面板与场景预设仅在开发环境加载，模拟状态保存在当前浏览器独立的 `localStorage` 键中，不发送到外部服务，也不进入生产构建；其中的模拟前台、锁屏/解锁、模拟凭据和助手预期演示同样只影响该开发状态，不读取真实前台或连接真实服务。演示内的复制使用临时剪贴板。目录中的配置提示词由你主动复制和发送，不附带目标、密钥或配对凭证。浏览器扩展指引可能包含本机安装路径，发送前请检查。

1. **本机存储**：
   - **桌面端信任库（Windows DPAPI）**：桌面端 `trust-vault.dat` 中的敏感凭据（BrowserBridge Token、固定的权威公钥与离线信任状态）在 Windows 上使用 **Windows DPAPI**（Electron `safeStorage`）加密落盘。
   - **守护服务端数据目录**：内置或自托管 Node.js 守护服务将其 ECDSA 私钥与 `state.json`（包含策略、用量、`adminToken` 与已配对设备令牌）保存在本机数据目录中，并以最小文件权限（POSIX `0o600`）保护。外部助手凭证只保存摘要，不保存明文。
   - **设备令牌管理**：桌面端「偏好设置 → 外观与基础 → 已配对设备与令牌」可查看设备并撤销或轮换令牌；撤销与轮换会立即使旧令牌失效，并断开该设备的中继连接。设备管理接口仅接受管理员令牌，远程连接模式请在本机桌面端管理。轮换后的新令牌只显示一次。
   - **更新完整性**：应用内置发布公钥校验已签名的 `latest.json`，缺失或验签失败时拒绝更新；下载安装包后核对 SHA-256，如在发布代码中固定了证书指纹还会校验 Authenticode 签名。
2. **可选的外部连接（由用户主动配置）**：
   - **外部 Personal Agent / 外部助手**：仅在用户主动开启专用监听并完成配对后，已配对的助手才能通过本机回环、Tailscale Serve 私网或用户自行部署的服务器访问审批与规则接口。
   - **自托管实例**：仅在用户主动配置自己的 VIGIL 服务端 URL 或中继时，桌面端与用户自行部署的服务器通信。

## 4. 隐私保护模式（Privacy Protection Mode）

用户可在桌面端 **设置 → 系统偏好** 中随时开启「隐私保护模式」：

- 开启后，桌面端上报给服务端或外部 Personal Agent 的心跳、聊天与告警事件**仅保留应用进程名与站点顶级主机名**，自动剥离完整窗口标题、网页路径、查询参数与应急说明中的 URL 细节。
- 本地桌面端的 `allowedTitles`（窗口标题白名单）裁决仍在纯本机内存中完成，开启隐私保护模式不影响本地守护准确度。
- 预期更新回执在本机传递完整预期的摘要以核对一致性。对助手返回的结果不包含该摘要。
- 专注预期判定与放行判定仍在本机运行，凭据也在本机验签；隐私保护模式下，推送给界面与悬浮球的实时状态、事件只包含「是否在允许范围内」等通用状态和时间戳，不含当前前台的进程名或网站域名；你为本轮目标配置的预期摘要与警示仍会显示在本机界面。用量统计继续按现有隐私规则暂停采样并隐藏历史。
- 悬浮球思考气泡只在本机渲染，不新增服务端数据或外部助手接口。为避免重启后重复提示，本机偏好设置最多保存 36,000 个已处理的计划提醒编号和 12 个其他提醒编号，不保存气泡正文。重置本地数据会清除记录。常规模式可显示目标名、待审批对象、助手名、版本号与变动应用名；隐私保护模式下全部改为通用摘要（如「有 N 项计划到点提醒」「外部助手更新了 N 个目标」），不显示目标名、应用名、助手名或待审批对象。气泡点击只打开主界面内固定页面，不携带任意地址或参数。

## 5. 数据删除

- 卸载浏览器扩展即可立即清除扩展在 `chrome.storage` 中的全部本地缓存。
- 卸载 VIGIL 桌面端并删除本地应用数据目录即可彻底移除所有策略、用量记录与加密凭据。

---

## Summary (English — For Browser Store Review)

- **Zero Third-Party Telemetry**: VIGIL collects, sells, and transmits no analytics, tracking, or browsing history to any developer-controlled or third-party servers.
- **Local-Only Bridge**: The browser extension communicates exclusively with the user's local VIGIL desktop companion on `http://127.0.0.1:47821` (authenticated via `X-Vigil-Bridge-Token` plus extension `Origin` verification).
- **Minimal Permissions**:
  - `declarativeNetRequest`: Enforces user-configured focus/curfew domain rules locally at the network layer.
  - `storage`: Stores local bridge status, policy metadata, bridge token, and last blocked URL for seamless resume.
  - `tabs` & `webNavigation`: Sends only origins or hostnames (Firefox `browsingActivity`) to check navigation against local focus rules via `127.0.0.1:47821` and redirects blocked tabs to the bundled `blocked.html`.
  - `alarms`: Periodically refreshes policy state from the local desktop bridge.
- **Local Credential Storage**: On Windows, the desktop client encrypts its trust vault (Bridge Token, pinned authority key, and offline trust state) with Windows DPAPI (`safeStorage`). The optional/bundled Node.js guardian server stores its ECDSA key and `state.json` locally with restricted permissions (`0o600` on POSIX). External assistant tokens are stored only as hashes.
- **Privacy Protection Mode**: When enabled in desktop settings, only process names and top-level hostnames are shared with the configured self-hosted server or external Personal Agent; full window titles, URL paths, and query strings are stripped. Focus expectation checks still run locally, but live status and events sent to the UI omit process names and website domains (the configured expectation summary remains visible locally); no new per-app or per-site focus history is stored.
- **No Built-in LLM, Webhook, or Screenshot Upload**: VIGIL does not read or upload screen pixels or window screenshots, and removed internal model/Webhook configuration is ignored. Approvals are confirmed only by external assistants the user explicitly pairs.
- **No Page Content Access**: The extension never injects content scripts into web pages and never reads page DOM, cookies, passwords, or form inputs.

## 外部助手独立后台

独立后台默认关闭。选择独立运行后，桌面完全退出时已配对助手仍可查询、提交并按条件确认申请，但服务端不会代替桌面执行器监测前台、计时、显示遮罩或抓取窗口。签发临时许可前仍需最近 30 秒内匹配当前规则与用量日期的有效心跳。详见[授权、取消、停用与数据范围](LOCAL_GUARDIAN.md)。

## 应用用量统计

桌面端在本机 foreground-usage.json 中按日保存最近 7 天的前台进程名与使用秒数，每天最多 256 个进程名。隐私模式暂停采样并隐藏统计，已有记录不会立即删除。

## 目标资料与协作

在「今日专注 → 目标行内「附件」按钮」关联文件、文件夹或链接，也可以拖入文件或粘贴截图。子项共用顶层附件。Windows 需已安装 Git（标准路径或 PATH 可找到）。原件保持引用，无本机路径的文件会直接导入库内副本，编辑副本后点「回存副本」。单个副本上限 16 MiB。历史版本保存在本机独立 Git 仓库，移除关联不删除历史，恢复另存新版，磁盘占用会增长。网页开发预览仅模拟，刷新清空。

「偏好设置 → 外部助手」中仅对信任的全部目标助手另开「目标资料」。授权范围包括关联文件夹与子目录中当前及未来新增的内容。撤销阻止后续访问，无法收回已经读取的副本。

授权全部目标后，助手可从写入回执读取对应目标的备注，包含移入回收站的条目。批量预检不创建目标，但和其他业务调用一样可能附带今日目标及其备注。请勿将回执复制到不可信的日志或服务。

## 外观与自定义背景

主题、分区样式、整体外观参数和已保存的主题样式仅在本机保存。点选控件设置的图片背景会保留本地压缩图与裁剪位置，方便重新取景。点选原控件，在「背景图」中点「移除」并保存即可删除当前背景。带图片的主题样式仍保留独立副本，需要另行删除。控件与整体外观导入本地图片时，仅允许 PNG、JPEG 和 WebP 光栅图片（单张不超过 8 MB），经本机画布重新压缩并剥离 EXIF 元数据后保存，不接受 SVG 或外部 URL，也不随主题 JSON 导出。主题样式引用背景库，删除样式不会删除背景副本。计时背景不上传、不随规则备份同步。普通图片以压缩副本保存，动图和视频在本机数据库中保留原始内容，可能含拍摄位置、时间或音轨。静音播放不会删除源音轨。在点选工具栏的「整体 → 背景图」点击「清除」并保存、在背景面板选择移除并应用，或重置本机数据，可删除应用内副本。扩展主题仅保存在浏览器扩展本地存储。

### 开发网页的数据边界

开发者工具箱（F8）负责注入事件，工作区使用与桌面相同的控件。整体外观在 `npm run dev` 网页预览模式下使用当前会话的独立隔离存储（`sessionStorage`），不污染桌面端配置。目标与历史保存在当前浏览器的本地数据库，关闭面板不会撤销修改。预设和含 `tasks` 的注入会替换目标，请使用独立浏览器配置。附件副本仅在当前页面会话保留。开发工具不需要真实令牌、证书或私人资料，请勿粘贴这些内容。

在线调用 `vigil_status` 查看近 24 小时的目标近况，按助手自动已读。用 `vigil_list_goals` 加 `rootId` 和 `history:true` 查询保留版本。详见[目标近况与授权范围](external-agent-today-goals.md#助手查看目标近况)。
