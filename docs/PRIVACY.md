# VIGIL 隐私政策与浏览器扩展权限说明 (Privacy Policy)

最后更新：2026-12-22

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

内部 Guardian 默认使用本机推理。用户主动选择云端并确认后，文字审批会把应用、时长、理由、用量和规则摘要、近期审批摘要发送给选定服务商，适用该服务商的数据保留政策。附图审核默认关闭。若选择支持图片的云端模型，截图只在用户选择目标窗口、预览并逐次确认发送地址后随申请上传。服务商可能保留图片。旧版手工图片文件不会上传到云端。Windows 桌面将云端密钥用系统安全存储加密后写入 `guardian.json`，配置读取接口不返回密钥。

外部 Agent 使用单独的配对身份。开启「规则协作」后，该助手可读取应用列表、网站、窗口标题匹配规则、时段、额度和涉及它的提案。规则接口不返回实际窗口标题、任务、前台用量、其他助手的提案或私钥。提案只在服务内存中保留，生效的修改会记录在本机签名审计中。VIGIL 不读取外部记忆库。请仅把邀请交给可信客户端，并避免在申请理由中填写敏感信息。MCP 的「重启后保持配对」会在助手设备本地加密保存配对状态。保护好包含解密密钥的 MCP 配置，停用时先在 VIGIL 撤销对应身份。

已配对助手默认可以[写入今日小目标](./LOCAL_GUARDIAN.md#让助手写入今日小目标)，可在「偏好设置 → 外部助手」逐个关闭。助手只收到请求编号、目标编号、提交状态，以及自己写入的目标和条目名称与编号，用于确认同步和避免重复；无法通过此接口读取用户手动添加的目标、进度或历史。后台暂存未投递的目标内容，桌面保存并确认收取后清理正文，保留归属、请求摘要和编号用于校验重试。

今日小目标、待确认变动和版本历史保存在本机 IndexedDB。升级时保留原清单。删除的目标和微步骤可在 30 天内恢复，也可提前彻底删除。到期后在运行期间或下次启动时清理。重置本机数据会清除这些记录。单独删除或回滚目标不改写既有专注和审计记录，其中可能包含当时的目标名称。助手凭证不能访问客户端状态接口。

「功能探索」只在本机 localStorage 保存已探索的功能编号，重置本机数据时同步清除。独立演示使用内存中的示例数据，不读写真实会话、目标库、凭证或探索进度，不连接助手或审批服务。网页开发预览（`npm run dev`）的数据注入面板与场景预设仅在开发环境加载，模拟状态保存在当前浏览器独立的 `localStorage` 键中，不发送到外部服务，也不进入生产构建。演示内的复制使用临时剪贴板。目录中的配置提示词由你主动复制和发送，不附带目标、密钥或配对凭证。浏览器扩展指引可能包含本机安装路径，发送前请检查。

1. **本机存储**：
   - **桌面端信任库（Windows DPAPI）**：桌面端 `trust-vault.dat` 中的敏感凭据（内置 LLM API Key、BrowserBridge Token、固定的权威公钥与离线信任状态）在 Windows 上使用 **Windows DPAPI**（Electron `safeStorage`）加密落盘。
   - **守护服务端数据目录**：内置或自托管 Node.js 守护服务将其 ECDSA 私钥与 `state.json`（包含策略、用量、`adminToken` 与已配对设备令牌；**不持久化**内置 LLM API Key）保存在本机数据目录中，并以最小文件权限（POSIX `0o600`）保护。
2. **可选的外部连接（由用户主动配置）**：
   - **内置 LLM 家长模式**：仅在用户主动填写并启用 LLM API（如 OpenAI、DeepSeek、OpenRouter 或本机 Ollama）且发起对话协商时，将当前协商消息与必要的策略摘要发送至用户指定的 API 端点。
   - **自托管 Personal Agent 模式**：仅在用户主动配置个人 VIGIL 服务端 URL 时，桌面端与用户自行部署的服务器通信。

## 4. 隐私保护模式（Privacy Protection Mode）

用户可在桌面端 **设置 → 系统偏好** 中随时开启「隐私保护模式」：

- 开启后，桌面端上报给服务端、内置 LLM 对话上下文或外部 Personal Agent 的心跳、聊天与告警事件**仅保留应用进程名与站点顶级主机名**，自动剥离完整窗口标题、网页路径、查询参数与应急说明中的 URL 细节。
- 本地桌面端的 `allowedTitles`（窗口标题白名单）裁决仍在纯本机内存中完成，开启隐私保护模式不影响本地守护准确度。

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
- **Local Credential Storage**: On Windows, the desktop client encrypts its trust vault (LLM API key, Bridge Token, pinned authority key) with Windows DPAPI (`safeStorage`). The optional/bundled Node.js guardian server stores its ECDSA key and `state.json` locally with restricted permissions (`0o600` on POSIX) and never persists LLM API keys to `state.json`.
- **Privacy Protection Mode**: When enabled in desktop settings, only process names and top-level hostnames are shared with optional user-configured LLM endpoints or self-hosted servers; full window titles, URL paths, and query strings are stripped.
- Optional window review requires an explicit opt-in and a preview. When a cloud model is selected, the approved image is sent to the configured provider only after a separate confirmation for that request. Provider retention policies apply.
- **No Page Content Access**: The extension never injects content scripts into web pages and never reads page DOM, cookies, passwords, or form inputs.

## 内部 Guardian 独立审批与可选窗口证据

独立后台与窗口取图都默认关闭。选择独立运行后，桌面完全退出时仍可响应已配对助手，但不会代替桌面执行器监测、计时或抓取窗口。Windows 本机申请页可按次请求选定窗口的预览，采集前和发送前均需确认。自动截图在内存中短暂处理，不写入文件、账本或助手响应。手动提供的文件由用户自行删除。模型返回的文字理由会保存在本机，请确认自行部署的模型不记录或转发截图。详见[授权、取消、停用与数据范围](LOCAL_GUARDIAN.md)。

## 应用用量统计

桌面端在本机 foreground-usage.json 中按日保存最近 7 天的前台进程名与使用秒数，每天最多 256 个进程名。隐私模式暂停采样并隐藏统计，已有记录不会立即删除。
