<div align="center">
# VIGIL

[目标、计划与专注](docs/goal-workflow.md) · [悬浮球与审批预览](docs/WORKBENCH.md) · [助手接入](docs/LOCAL_GUARDIAN.md) · [联调清单](docs/GUARDIAN_CHECKLIST.md)

**本地优先、开箱即用的开源桌面专注守护器（Windows 10/11）**

本地规则与助手确认 · [本机与远端 Agent 配对](docs/LOCAL_GUARDIAN.md#助手在其他电脑或服务器) · 支持 Tailscale 私网、HTTP 和 MCP · [主动申请、多路径与 VIGIL Connect 桌面中继](docs/LOCAL_GUARDIAN.md#连接诊断与主动申请)

[![CI](https://github.com/Charlie929-dot/vigil/actions/workflows/ci.yml/badge.svg)](https://github.com/Charlie929-dot/vigil/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Charlie929-dot/vigil?include_prereleases&label=Release)](https://github.com/Charlie929-dot/vigil/releases)
[![License](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%2010%2F11-0078D6?logo=windows)](https://github.com/Charlie929-dot/vigil/releases)

[English Documentation](README_EN.md) · [下载最新版 (Releases)](https://github.com/Charlie929-dot/vigil/releases) · [隐私与权限说明](docs/PRIVACY.md) · [参与贡献](CONTRIBUTING.md) · [安全策略](SECURITY.md)

</div>

---

## 助手接入

计时、规则匹配和额度检查由本机执行。桌面端打开「偏好设置 → 外部助手」，顶部显示监听状态、在线助手数量与强制守护状态。点击「开启外部助手」，复制连接提示词发给助手，助手执行一键脚本自动安装常驻心跳并显示 6 位数字，核对确认即可；MCP 等高级方式收在折叠项里。已连接卡片逐项说明权限作用，可随时开关、重新连接或移除（移除需二次确认）。监听地址、Tailscale 与中继收在「连接地址与网络诊断」中；部署、迁移与升级提示词收在「升级、迁移与手动接入」。网页预览可使用「自定义助手事件」，不会连接真实助手；运行 `npm run dev` 时，开发工具栏提供「操作」与「滴管」两个模式工具：选「滴管」后点击未注入控件注入，再点已注入控件吸取撤回；点「操作」或按 Esc 恢复普通交互。点「面板」（或按 F8）选择「场景 → 完整工作日」可载入多层目标、排期、四周回顾、审批与配对设备，确认后替换浏览器工作区数据。其他场景可切换真实桌面场景、模拟运行时并注入测试快照、目标、会话、审批或应用变动数据，仅影响当前浏览器中的开发演示状态。

延时申请由本机提交后，助手用申请编号调用 `query` 查看报告，再用 `confirm` 确认（确认窗口 15 分钟，不能超过申请时长，不设每日额外额度）；助手自己发起的 `submit` 验证通过后直接签发，也可调用 `revoke_grant` 提前收回。退出也需确认。未确认时保持限制。旧版内置模型与 Webhook 配置已删除，不再读取。在「偏好设置 → 外部助手 → 目标管理」可开启或关闭全部目标读写。每次工具调用都会分享今日目标及备注，其他日期用 `vigil_list_goals` 查询。只定日期用 `plannedDay`，指定时段用 `start` 和 `end`，三者同传须同日。旧受限授权需重新开启。新普通配对默认选全部，请在确认前核对范围。全部权限允许读取和修改手写及其他助手的目标、进度和备注，恢复已删除项，查看关联专注记录与轮次备注。旧权限不会自动扩大。连接后可用 MCP `tools/list` 或 HTTP `discover` 查看可用工具。详见[助手权限与目标同步](docs/LOCAL_GUARDIAN.md#让助手写入今日小目标)。


**外部 Agent** 是你已有的助手，可以运行在同一台电脑或另一台设备。无论是 Muse、Dute、Dot，还是 Claude Code、DeepSeek harness，只要能通过 HTTP 或 stdio MCP 完成配对，就能直接签发或提前收回（`revoke_grant`）规则内或规则外有效应用/网站的临时放行（1–1440 分钟，不设每日额外额度）、处理本机申请并查询记录。为可信助手设置「规则权限」后，它还可以读取可改字段 schema，按「助手自主调整」（免确认直接重签生效）或「需我确认」调整规则。打开「偏好设置 → 外部助手」复制邀请或 MCP 配置，核对并确认。日常聊天、记忆、监督和提醒留在原产品。

[查看界面](docs/WORKBENCH.md) · [接入外部助手与独立运行](docs/LOCAL_GUARDIAN.md)


## 为什么选择 VIGIL？

大多数专注软件要么是“一刀切硬锁”导致一遇到正事就只能卸载，要么依赖云端账号上传你的全部窗口与浏览记录。

**VIGIL** 把「可协商的专注契约」带回你自己的电脑：

- **真正开箱即用**：下载安装并打开后，本机守护引擎**自动启动与配对**，选一个专注预设即可立刻生效——**无需个人服务器、无需注册账号**。
- **外部助手协作**：
  - 规则、计时和额度检查在本机执行；延时、退出和应急审批只由已配对的外部助手确认。
  - **极客接入 Personal Agent**：提供 **标准 stdio MCP 工具** 与 **全出站 Relay Bridge（`/ws/relay`）**，并支持 **PA 独立私钥权威模式**（中继服务器零签名权限）。
- **全屏勿扰**：今日专注 → 进入沉浸模式 → 左上角「勿扰中」。勿扰仅在全屏内生效，锁定后桌面端尝试将 Windows 通知切为「仅闹钟」，保留专注结束音。解锁、退出全屏或关闭勿扰时恢复原手动设置，期间手动切换到其他模式则保留你的选择。网页仅模拟。闹钟、应用自绘弹窗和独立音效仍可能出现。
- **专注预期校验与自动暂停**：
  - 授权助手可为今日目标显式写入预期应用（`expectedApps`，最多 16 个进程名）与预期网站（`expectedDomains`，最多 16 个域名，支持子域名），不再引用规则应用组；专注本轮时，经服务端签发并由本机验签的预期凭据既是允许范围，也是全局规则之上的额外放行（不突破宵禁，受保护进程与浏览器本体锁定等既有例外不变）。全局规则允许或预期放行的项继续计时；只有被全局规则拦截且不在预期内的项连续偏离约 15 秒才自动暂停，回到允许范围后自动继续。短暂切窗和中性窗口不暂停，检测不可用时按原方式计时。
  - 助手可以同时设置目标和子步骤的预期。只有完整匹配且通过验签的预期才会在专注时额外放行。
  - 有预期字段但无匹配凭据（如升级前旧字段或签发失败）时，详情「放行」行显示「未授权」且不产生额外放行；仅有旧版预期应用组时只显示停用提示、不显示放行行；空预期不显示放行行。预期仅授权助手可写、界面只读。
  - 完成或移出本轮最后一个目标时，计时自动暂停。可直接点「继续」自由专注，也可先添加目标再点「继续」。按时结束的截止时间不变。
  - 锁屏/休眠统一并入自动暂停：解锁时前台在允许范围、中性窗口或检测不可用时自动继续，仍偏离则保持暂停；完成只累计有效时长，提示本轮自动暂停次数。入口在「今日专注 → 今日目标 → 更多 → 预期应用与网站」，详见[按预期范围计时](docs/goal-workflow.md#按预期范围计时)。
- **硬核且克制的工程实现**：
  - `< 2 MB` 零依赖 Rust 原生 Win32/UIA 前台监听助手（`VigilWinWatcher.exe`），单调时钟计时、温和预警与遮罩。
  - Chrome / Edge / Firefox Manifest V3 网络层拦截扩展（`declarativeNetRequest`），仅与本机 `127.0.0.1:47821` 通信，**零第三方遥测**。
  - **Windows DPAPI** 本地加密存储 Bridge Token、固定的权威公钥与离线信任状态；支持一键开启「隐私保护模式」剥离窗口标题与 URL 路径。
  - 偏好设置 → 外部助手 → 添加助手。普通邀请默认全选，确认核对码前可取消目标资料、应急审批或规则协作，也可缩小目标范围。主动申请默认全关。点「重新连接」复制提示词，复用原 profile、凭证与权限。全模式适配器（stdio / `--heartbeat` / `--call` / `--doctor`、Streamable HTTP `/mcp`、HTTP `/api/companion`、SSE 事件流与中继 Bridge）都会自动上报适配器版本号与工具目录修订号，任一项与本机不一致时，桌面卡片与助手端响应都会主动提醒升级并提供原位升级指令。未上报版本的旧安装可在「连接地址与网络诊断 → 旧版适配器维护」复制原位升级指令。
  - 突发情况可申请全局应急放行全部应用与网站，外部助手本人确认收件（`receive`）后才开始 60 秒审批。为助手开启「应急审批」后，stdio MCP 适配器连接会保持事件流并收到 MCP 通知；headless `--heartbeat` 同样订阅事件流，写入本地 `emergency-state.json`（可配安全 `VIGIL_EMERGENCY_HOOK`）并发出机器回执 `ack`（仅确认机器已收到，不启动计时），同时提供 `vigil-doctor` 自检、幂等自校准 `install-service.sh` 与防退避 `watchdog.sh` 看护。只有收到有效外部助手心跳时才强制拦截；助手失联或服务离线时自动降级为纯自律模式，并显示离线中断时长，不锁死电脑。详见[应急通道](docs/LOCAL_GUARDIAN.md#应急通道)。

---

## 系统架构

```mermaid
flowchart LR
  subgraph WinPC["Windows 10/11 本机（纯本地优先）"]
    App["VIGIL Electron 桌面端<br/>规则 / 审批 / 预警与遮罩 / DPAPI 信任库"]
    Watcher["VigilWinWatcher.exe (Rust)<br/>Win32 前台窗口 + UIA 地址栏监听"]
    Ext["Chrome / Edge / Firefox MV3 扩展<br/>declarativeNetRequest 网络层拦截"]
    LocalSrv["内置零依赖 Node.js 守护服务<br/>127.0.0.1:47820 · ECDSA P-256 签名"]

    Watcher <-->|stdin/stdout JSON| App
    Ext <-->|127.0.0.1:47821<br/>Bridge Token + Origin| App
    App <-->|HTTP + WS| LocalSrv
  end

  PA["外部 Personal Agent<br/>Claude Desktop / Cursor / Codex / 自定义 Agent"]

  LocalSrv -.->|可选 · MCP / Relay Bridge| PA
```

> **平台支持说明**：桌面端与原生监听助手目前仅支持 **Windows 10/11**；`server/` 服务端为零依赖 Node.js 20+，可在 Linux / macOS / Docker 任意平台独立自托管。

---

## 快速开始

### 方式 1：下载桌面版开箱即用（推荐）

1. 前往 [GitHub Releases](https://github.com/Charlie929-dot/vigil/releases) 下载：
   - **标准安装版（推荐）**：`VIGIL-Setup-<version>.exe`（NSIS 安装器，支持自定义安装路径与开机自启）
   - **免安装便携版**：`VIGIL-Portable-<version>.exe`（单文件直接运行）
   - **浏览器扩展包（可选）**：Chrome / Edge 使用 `vigil-extension-v<version>.zip`。Firefox 142+ 可直接从 [Mozilla 附加组件商店](https://addons.mozilla.org/firefox/addon/f66c8835570e48b1aee4/) 安装；开发者提交包为 `vigil-firefox-v<version>.zip`。
2. 启动 VIGIL：
   - 本机守护引擎会自动启动并完成配对，无需任何手动配置。
   - **第 1 步**：选择专注预设（**专注学习** / **开发者专注** / **轻量黑名单**），按需勾选分心网站或宵禁——此时已可直接点击「直接开始守护」立刻使用。
   - **第 2 步**：点击「立即开始守护」。如需审批，进入「偏好设置 → 外部助手」开启监听并配对。
   - **第 3 步（可选）**：在「偏好设置 → 浏览器扩展」选择 Chrome、Edge 或 Firefox。
     - Chrome / Edge 首次安装请复制 `chrome://extensions/` 或 `edge://extensions/` 到对应浏览器，开启开发者模式，加载桌面端提供的扩展目录或解压后的 Chromium 包。已连接且运行中的新版扩展可响应「打开扩展管理页」。
     - Firefox 142+ 已在 [Mozilla 附加组件商店](https://addons.mozilla.org/firefox/addon/f66c8835570e48b1aee4/) 公开发布：在设置页点击「打开 Firefox 附加组件商店」（或复制商店链接到 Firefox），点击「添加到 Firefox」并确认权限即可安装，后续更新由 Firefox 自动完成。也可通过「打开 Firefox 扩展管理页」进入 `about:addons` 核对。临时调试可在「开发测试 · 临时加载 ZIP」复制 ZIP 路径，再到 `about:debugging#/runtime/this-firefox` 临时载入。详见 [Firefox 提交与发布说明](docs/FIREFOX.md)。
     - 在桌面端复制令牌，粘贴到对应浏览器的扩展弹窗并保存。每个浏览器需单独连接。Ctrl+K 搜索「Firefox」或「插件」可进入演示。

> **Windows SmartScreen 提示说明**：发布工作流支持用 `CSC_LINK` / `CSC_KEY_PASSWORD` 为安装包做代码签名；未配置证书时构建产物仍为未签名版本，首次运行若 SmartScreen 弹出“Windows 已保护你的电脑”，点击 **更多信息 → 仍要运行** 即可。你也可以用 `SHA256SUMS.txt` 校验下载文件完整性：
> ```powershell
> Get-FileHash .\VIGIL-Setup-2.13.0.exe -Algorithm SHA256
> ```

### 方式 2：从源码一条命令开发或打包

环境要求：**Windows 10/11**、**Node.js 20+**、**Rust stable**（用于构建原生监听助手，可通过 [rustup.rs](https://rustup.rs) 安装）。

```powershell
git clone https://github.com/Charlie929-dot/vigil.git
cd vigil
npm install

# 网页预览。网页和桌面联调默认从 4173 逐个尝试空闲端口，保留已有服务。
# 可用 VIGIL_DEV_PORT 覆盖，实际地址见当前目录的 .vigil-dev-server.json。
npm run dev

# 一条命令启动桌面端联调（自动检查并构建 Rust 监听助手、Electron 和 Vite）
npm run dev:app

# 浏览器回归需要 Python Playwright 和 Chromium。ui-review 会构建网页并启动独立的临时服务。
npm run ui-review
# 也可单独检查拦截页和悬浮球。悬浮球测试要求本工作树已启动 npm run dev，
# 默认读取 .vigil-dev-server.json，也可用 VIGIL_DEV_PORT 指定实际端口。
npm run smoke:blocked-focus
npm run smoke:launcher-hover

# Windows 主窗口失焦、收起与展开透明度、动画中断回归（需先关闭开发版桌面应用）
npm run smoke:windows-frame

# 运行全套测试与仓库规范检查
npm test
npm run check:hygiene

# 一条命令完成全量构建并打包 Windows 安装器、便携版与浏览器扩展 zip（产物在 release/）
npm run dist
```

开发版按工作树隔离桌面数据、单实例锁和本机服务端口，窗口和托盘标为「VIGIL 开发版」。开发版不会安装或修复系统看门狗。浏览器扩展仍使用固定端口 47821，同时运行时由先启动的实例占用。

---

## 编辑与签名

进入「守护规则 → 应用分组」，将应用拖到已有分组，或拖到任一「新建应用组」按钮创建分组。浏览器等受保护进程无法加入受限分组，松开后会显示原因。

**已启用 Guardian** 时，在「偏好设置 → 外部助手」为已配对助手设置「规则权限」（支持「助手自主调整」「需我确认」「关闭」）。助手可读取 `rules` 返回的字段 schema（含拦截页标题与提示文案）：在「助手自主调整」模式下校验通过后由 Guardian 直接重签生效；在「需我确认」模式下则生成提案等待另一方确认。旧连接升级默认保持「需我确认」。全程无需退出。[操作指南与 HTTP / MCP 示例](docs/LOCAL_GUARDIAN.md#不退出-guardian-修改规则)

**原模式** 下，在「守护规则」中调整时段、应用组和网站，选择「核对变更」查看差异，再点「签名并应用」。草稿可撤销，切换页面时保留，退出应用后丢弃。签名前继续执行原规则。重新签名会结束当前应用组加时。

本机及远程模式默认允许已配对设备编辑规则。核对后由服务器签名，设备验签通过后生效。已有远程部署需更新服务器并重启。设置 `VIGIL_ALLOW_CLIENT_POLICY_EDIT=0` 可关闭远程设备直接编辑。独立私钥模式（`external_pa`）仍需由 PA 签名。

## 外置本地预设与安全环境变量

仓库默认不包含任何个人域名或小众应用配置。如需保留个人日常规则，可通过本机文件或环境变量加载（不提交到 Git）：

### 外置本地预设

- `VIGIL_ASSISTANT_DOMAINS`：逗号分隔的「助手免锁域名」（例如 `assistant.example,chat.example`），宵禁期间自动放行其根域与未被显式禁止的子域。
- `VIGIL_PRESET_FILE`：指向本机 JSON 预设文件的路径（例如 `~/.vigil/personal-preset.json`；桌面端默认也会自动检查该路径）。存在该文件时，引导页会自动显示「加载本地自定义预设」按钮。

```json
{
  "name": "个人专注预设",
  "assistantDomains": ["assistant.example"],
  "allowedDomains": ["docs.example", "github.com"],
  "blockedDomains": ["video.example"],
  "allowedApps": ["code", "windowsterminal"],
  "agentApps": ["codex", "claude", "cursor"],
  "dailyLimitMinutes": 30
}
```

### 服务端安全环境变量

| 变量 | 说明 |
|---|---|
| `VIGIL_CORS_ORIGINS` | 逗号分隔的额外允许跨域源（默认仅允许 `localhost`、`127.0.0.1`，仅在回环或本地试用模式下允许 `file://` 与 `null`；`/ws/relay` 升级握手同样校验该白名单） |
| `VIGIL_QUIET_TOKENS` | 设为 `1` 时禁止在启动日志中明文打印 `VIGIL_ADMIN_TOKEN`（`docker-compose.yml` 默认启用 `1`） |
| `VIGIL_TRUST_PROXY` | 设为 `1` 时信任反向代理附加的 `X-Forwarded-For` 最右端地址用于 `/api/pair` 限频统计 |

> 服务端对 `POST /api/pair` 内置滑动窗口限频（单 IP 10 分钟内最多 5 次失败，超限返回 `429` 与 `Retry-After`；连续 10 次失败自动作废当前 6 位配对码并持久化作废状态，重启不会自动恢复，需由管理员调用 `POST /api/admin/pairing-code` 重新生成）。

---

## 接入外部 Personal Agent（MCP / Relay Bridge）

### MCP 配置示例（Claude Desktop / Cursor / Codex）

`server/mcp.mjs` 提供 标准 stdio MCP 工具，无需 `npm install` 即可直接运行：

**Claude Desktop**（`claude_desktop_config.json`）与 **Cursor**（`.cursor/mcp.json`）：

```json
{
  "mcpServers": {
    "vigil-parent": {
      "command": "node",
      "args": ["/path/to/vigil/server/mcp.mjs"],
      "env": {
        "VIGIL_SERVER_URL": "http://127.0.0.1:47820",
        "VIGIL_ADMIN_TOKEN": "<你的管理员令牌>"
      }
    }
  }
}
```

**Codex CLI**（`~/.codex/config.toml`）：

```toml
[mcp_servers.vigil-parent]
command = "node"
args = ["/path/to/vigil/server/mcp.mjs"]

[mcp_servers.vigil-parent.env]
VIGIL_SERVER_URL = "http://127.0.0.1:47820"
VIGIL_ADMIN_TOKEN = "<你的管理员令牌>"
```

如需启用 **PA 独立私钥权威模式**（中继服务器零签名权威），先执行 `node server/pa-signer.mjs init` 生成密钥对（默认保存在 `~/.vigil/pa-keys`），再在 MCP `env` 中追加 `VIGIL_PA_KEYS_DIR` 并调用 `vigil_authority_enroll`。

### 全出站 Relay Bridge（适合无入站隔离环境）

**Linux / macOS (Bash)**：

```bash
VIGIL_SERVER_URL=https://my-server.vigil.local:47820 \
VIGIL_ADMIN_TOKEN=<你的管理员令牌> \
VIGIL_AGENT_NAME=<你的Agent名称> \
node server/bridge.mjs
```

**Windows (PowerShell)**：

```powershell
$env:VIGIL_SERVER_URL='https://my-server.vigil.local:47820'
$env:VIGIL_ADMIN_TOKEN='<你的管理员令牌>'
$env:VIGIL_AGENT_NAME='<你的Agent名称>'
node server/bridge.mjs
```

- 如仅需中继对话而无需规则管理权限，可将 `VIGIL_ADMIN_TOKEN` 替换为最小权限的 `VIGIL_RELAY_TOKEN`。
- 自动绕过本机、单段内网主机名及私网 IP 的系统代理；如必须经出口代理连接，可设置 `VIGIL_PROXY=proxy-host:3130`。
- 本机控制端口默认监听 `127.0.0.1:47826`，可通过 `VIGIL_BRIDGE_PORT` 更改端口（支持 `GET /status`、`GET /stream` SSE、`GET /wait` 长轮询与 `POST /send`），**强制鉴权**：调用时需读取 `~/.vigil/bridge-secret`（Windows 为 `%USERPROFILE%\.vigil\bridge-secret`）或环境变量 `VIGIL_BRIDGE_SECRET`，并附带 `X-Vigil-Bridge-Secret`（或 `Authorization: Bearer <secret>`）请求头。同时可选配置 `VIGIL_LOCAL_HOOK_URL` 或 `VIGIL_ON_EVENT_CMD` 触发事件唤醒。

Bridge 只缓存最近的事件与 256 个消费游标。长时间离线或订阅断开后，请用保存的 `cursor` 作为 `after` 重连，并核对服务端收件箱。本地日志不会自动截断。详见[运行限制与稳定性测试](docs/BACKEND_PERFORMANCE.md)。

中继离线队列写入失败时，请检查磁盘空间和目录权限，恢复后用原消息编号重试。
中继快照损坏、超限或不可读会阻止服务启动。请保留原件并按[恢复步骤](docs/BACKEND_PERFORMANCE.md#中继启动失败时如何恢复)处理。

### PA 在临时 VM 上运行时如何恢复对话

服务端需要持久化数据目录。Bridge 重连时，服务端会补发聊天记录中仍待回复的消息，沿用原消息 ID。PA 应按消息 ID 去重，执行操作前检查最近审计记录。

- 有常驻 Bridge 时，使用 `vigil_wait_events`。本地 Bridge 不可用或等待超时后，MCP 会查询服务端收件箱。
- 如果 PA 平台支持独立于 VM 的定时唤醒，可以每分钟唤醒一次。仅靠轮询时，可在服务端设置 `VIGIL_AGENT_MODE=mcp_inbox`。PA 侧需要可用的 `VIGIL_SERVER_URL` 与 `VIGIL_ADMIN_TOKEN`。
- 每次启动或唤醒后，调用 `vigil_get_inbox`，合并 `unansweredMessages`，以最后一条的 `id` 作为 `vigil_reply_chat` 的 `replyTo`。Bridge 离线时 MCP 可直接通过 HTTP 回复。没有待处理消息时退出本次唤醒。

Vigil 不会自行启动已被回收的 VM。邮件触发需要 PA 平台另行配置，邮件只宜用作提醒，不能作为执行策略的授权。

---

## Docker 自托管部署（Linux / macOS / 服务器）

`server/` 零外部依赖，可直接用 Docker Compose 启动：

```bash
git clone https://github.com/Charlie929-dot/vigil.git && cd vigil
docker compose up -d --build
docker compose logs -f
```

或使用 Node.js 20+ 直接运行：

```bash
VIGIL_PORT=47820 VIGIL_AGENT_MODE=relay node server/index.mjs
```

首次启动后数据持久化于 `./vigil-server-data`（`docker-compose.yml` 默认仅绑定 `127.0.0.1:47820` 并开启 `VIGIL_QUIET_TOKENS=1` 隐藏管理员令牌明文；接入 Personal Agent 时可从 `./vigil-server-data/state.json` 读取 `adminToken`，切勿公开分享）。公网部署建议配合反向代理（HTTPS）并设置 `VIGIL_PUBLIC_URL`、`VIGIL_CORS_ORIGINS` 与 `VIGIL_TRUST_PROXY=1`。

---

## 常见问题与排障

- **快速诊断 4 项运行状态**：点击悬浮球底座，可直接查看原生监听助手存活状态（支持一键重启）、服务端连接与签名校验、家长大脑在线状态以及浏览器扩展连接状态。
- **网站拦截页**：点击「回到专注」或按 Esc 会请求显示已运行的 VIGIL 窗口，收到成功回执后关闭当前标签页。连接失败时可重试或手动关闭标签页。
- **浏览器扩展返回 `403` 或提示未连接**：确认桌面端正在运行且 `127.0.0.1:47821` 可达；在桌面端 **偏好设置 → 浏览器扩展** 复制 `Bridge Token` 粘贴到扩展弹窗并点击「保存」。
- **配对接口返回 `429 Too Many Requests` 或 `PAIRING_CODE_INVALIDATED`**：连续输错配对码触发了限频保护，等待 `Retry-After` 秒数后重试；若连续失败 10 次，旧配对码的作废状态会持久化写入 `state.json`（重启服务端不会自动解锁），请携带管理员令牌调用 `POST /api/admin/pairing-code` 重新生成配对码。
- **隐私保护模式**：在 **设置 → 系统偏好** 开启后，上报给服务端 的心跳、事件仅保留应用进程名与顶级主机名，窗口标题与 URL 路径/查询参数均在本机剥离，且不影响本机窗口标题白名单匹配。

## 参与贡献与开源许可

- 欢迎提交 Issue 与 Pull Request！详见 [CONTRIBUTING.md](CONTRIBUTING.md) 与 [CHANGELOG.md](CHANGELOG.md)。
- 安全漏洞请按 [SECURITY.md](SECURITY.md) 指引负责任地披露。
- 本项目采用 [Apache License 2.0](LICENSE) 开源许可，详见 [NOTICE](NOTICE)。

### Windows 启动与更新排查

在托盘检查「开机自动守护」。若登录时出现旧版本，请同时核对当前用户的 Run 项 `com.vigil.guardian` 和计划任务 `VIGIL-Watchdog` 的 `-ExePath`，两者应指向同一个已安装的 VIGIL.exe。看门狗应使用普通权限，桌面端启动时会自动修复仍指向旧版路径的任务。修改任务后需重新登录才能保证旧实例退出。

推送到 `main` 会构建 Windows Nightly。推送与 package.json 版本一致的 `vX.Y.Z` 标签会并行构建稳定版和 Nightly。Nightly 使用 `X.Y.Z-nightly.构建号`，在 [Nightly 预发布页](https://github.com/Charlie929-dot/vigil/releases/tag/nightly) 滚动替换安装包和便携版。旧下载失效时请重新检查。

在「偏好设置 → 应用版本与更新」选择稳定版或 Nightly，切换后立即检查并清除上一渠道的待安装状态。重启后跟随已安装版本的渠道。允许同一基础版本互切，不回退到更低的基础版本。网页预览只模拟更新。

桌面版启动 5 秒后检查更新，此后每 10 分钟检查一次。唤醒或恢复联网时立即检查，失败后依次间隔 1、5、10 分钟重试，已有待下载或待安装的更新时暂停轮询。按 Ctrl+K 搜索「应用版本与更新」可手动检查。发现新版时主界面右上角显示带版本号的醒目更新按钮，悬浮球显示角标，下载和安装仍由用户触发。安装并重新启动后，首次启动会自动弹出「更新完成」窗口展示本次更新内容；该提示来自用户数据目录的 `update-restart-marker.json`（含来源/目标版本、更新说明和写入时间），仅在目标版本与当前运行版本一致且写入不超过 24 小时时读取并立即删除，只用于界面展示，不参与安装或权限判断。

发布工作流在打包后执行 `node scripts/release-manifest.mjs`，从同一组文件生成 `SHA256SUMS.txt` 和带 ECDSA P-256 签名的 `latest.json`（需要仓库 Secret `VIGIL_UPDATE_SIGNING_KEY`，缺失时发布失败），随 GitHub Release 上传。稳定版读取[最新版本清单](https://github.com/Charlie929-dot/vigil/releases/latest/download/latest.json)，无需 GitHub REST API 或令牌。应用内置发布公钥，下载前先验签清单，找不到或无法验签的清单不会回退到未签名的旧流程；下载后同时核对清单与校验文件。安装包缓存在系统临时目录的 `vigil-update` 中，启动时只保留最新一个；已存在且校验通过的安装包直接复用，不重复下载，安装前再次校验 SHA-256，配置了发布证书指纹时还会校验 Authenticode 签名，安装结束后删除。

悬浮球菜单和面板直接开合，无需等待过渡动画。「偏好设置 → 外观与基础 → 主题样式」可切换日夜模式和配色，点「点选控件」后在控件旁的工具箱里调色、改大小、移位置和换背景图，也可上传主题或「保存为主题样式」，按名称切换或删除整套外观与专注背景。「今日专注」→「更多」→「背景皮肤」可添加、切换和移除多张图片、动图和静音循环视频，点「应用」保存到本机，详见[主题与背景](docs/goal-workflow.md#主题与背景)。

主窗口隐藏或最小化、只剩悬浮球时，计划到点、目标变动、计时结束或自动暂停、应用更新、审批与规则待确认、系统异常和应用安装卸载变动会以思考气泡在球旁逐条升起，每次最多显示 4 条，不会定时消失。点 × 关闭或点击气泡跳转并高亮对应位置，已处理的提醒编号保存在本机，再次最小化或重启后不重复提示，主界面提醒仍然保留；展开快捷面板时气泡暂时隐藏，隐私保护模式下只显示通用摘要。Windows 桌面版通过单独的透明置顶小窗显示，只有气泡区域响应点击；网页开发预览可用工具箱「单条到期计划」配合「最小化到悬浮球」体验，说明见 [悬浮球与审批预览](docs/WORKBENCH.md#悬浮球思考气泡)。

### Windows 看门狗

从托盘菜单选择「启用防强杀看门狗（当前用户）」，也可在首次提示时选择「稍后」。请以普通用户身份运行。计划任务使用 Limited 权限，备份位于 `%LOCALAPPDATA%\Vigil-Watchdog`。正常退出后看门狗进程随之关闭，下次启动时自动恢复。旧版 `VIGIL-Guardian-Daemon` 任务和启动项会在启用看门狗或卸载时一并移除；如旧版 `VIGIL-Watchdog` 任务无法移除，请以管理员权限在任务计划程序中删除后重新启用。卸载保留旧版 ProgramData 目录。

### 目标、签署助手与网页应用

- 普通目标和全部子步骤完成后立即自动归档，已有的完成记录也会收起。含待安排步骤或重复日程的目标保留在列表中。在「今日专注 → 今日目标 → 已归档」查看备注与历史、撤销完成或重新打开全部步骤。归档不自动清除，仍计入 3000 项上限。重复目标仅完成当次。删除后进入回收站，保留 30 天。
- 新建根项时可选择「目标树」或「任务树」。任务树用总览窗口设置单元上限，文本中的 `[8u]` 会预填上限；点「+」推进 1 个单元，长按或右键可选其他数量。展开后「推进概览」默认收起为进度线，最后一个子任务尾部悬停可追加。详见[任务树、同级追加与节点附件隔离](docs/goal-workflow.md#任务树同级追加与节点附件隔离)。
- 在「外部助手」点击名字设置本机备注。守护规则的签署列表、提交按钮和提案记录优先显示备注，身份仍以助手 ID 为准。
- 在「守护规则 → 网站访问」添加助手联络域名，签署生效后无需重复添加到学习网站。连接浏览器扩展并浏览网页后，常访站点会自动出现在「常访站点候选」，选择加入目标后点一下即可纳管。Windows 上的 Firefox、Chrome 等浏览器优先读取地址栏，无地址栏时尝试识别唯一可见的顶层网页地址。跳转到其他站点后按新域名判断。若无法识别，请检查对应浏览器配置文件中的 VIGIL 扩展是否已连接。
- 在「偏好设置 → 外观与基础 → 已配对设备与令牌」查看已配对设备，撤销丢失设备的访问权限或轮换令牌。撤销后该设备立即失效；轮换后旧令牌失效且新令牌只显示一次。远程连接模式请在本机桌面端管理。
- 在「今日专注 → 今日目标 → 更多 → 预期应用与网站」（或点击目标行「预期」标识）查看预期应用、预期网站、「放行」状态（已授权/未授权）和有权修改该目标预期的助手名单。专注本轮时，已授权的预期会在全局规则之上额外放行（宵禁仍生效）；全局规则允许或预期放行的项继续计时，被全局规则拦截且不在预期内的项连续偏离约 15 秒自动暂停。回到允许范围、中性窗口或检测不可用时自动继续；解锁时按同一判定，前台在允许范围、中性或检测不可用时继续，仍偏离则保持暂停；锁屏/休眠使用同一暂停状态，无旧横幅。有预期字段但无匹配凭据时「放行」行显示未授权且不产生额外放行，只按全局规则继续计时；仅有旧版预期应用组时只显示停用提示、不显示放行行；空预期不显示放行行。网页开发预览中，场景预设、引导和注入模板会为示例预期附带开发预览模拟凭据，可在带预期的示例目标上直接用工具箱切换 VS Code / 网课 / Bilibili 前台并点「系统锁屏」/「系统解锁」体验；没有匹配模拟凭据的注入预期显示未授权且不额外放行；「自定义助手事件」的模拟设置/清空预期同步到当前浏览器的今日目标。真实前台检测、锁屏/休眠与系统通知需桌面端。隐私模式下判定仍在本机运行，但实时状态与事件不显示当前前台的进程名或网站域名（只显示通用命中/偏离文案），你为本轮目标设置的预期摘要仍会显示在本机界面；不新增逐应用或逐网站专注历史。

### Windows 后台窗口遮罩

在「守护规则 → 应用分组 → 后台窗口遮罩」拖动滑块查看分屏示例。真实桌面上，受限应用退到后台时，VIGIL 会把遮罩直接附着在对应窗口上。遮罩随窗口移动、缩放或被上层普通窗口覆盖，不需要跟随前台位置重算形状；窗口最小化或被完全盖住时随原窗口一起隐藏，移开普通窗口后仍保持遮挡，不留残影。直接点击被遮住的窗口会把它切回前台并恢复拦截页，不会放行应用。后台不重复计时，也不读取后台窗口标题或网页地址。网站限制仍需浏览器扩展。

监听助手在进程外接收 Windows 窗口变化通知，按约 32 毫秒合并连续事件，保留 300 毫秒周期复核。最多处理前 128 个窗口与 128 个后台遮罩。遮罩由监听助手创建独立原生子窗口并直接附着到受限窗口，不向受限应用注入代码、不模拟按键、不采集屏幕。透明、异形、独占全屏、受保护或提权窗口及混合缩放可能无法附着遮罩或影响效果，无法保证与每款游戏反作弊或考试软件兼容。共享整个屏幕时对方可能看到遮罩，单独共享应用窗口时遮罩可能不在共享画面中。

### 应用用量统计

从主界面打开「专注回顾」，或按 Ctrl+K 搜索「专注回顾」。可切换今天和近 7 天，按前台使用时长查看应用排名和占比。桌面端运行时采样，同名进程合并，浏览器内各网站合并计时。切换应用时的不足一秒可能漏计。锁屏、空闲满一分钟或隐私模式下暂停。每天最多记录 256 个进程名，统计独立于娱乐额度。网页开发预览提供模拟数据。

### 功能探索与指引维护

点击主界面的探索进度，先试计时、今日目标、白噪、额度、回顾和快捷搜索。「专注预期校验」等其余功能可在「全部」分组中查看，或按 Ctrl+K 搜索（如「预期应用」「预期放行」「允许范围」）；实际使用对应功能后（例如收到带预期的目标）也会出现在「常用」。随时可选「全部」、分组或按 Ctrl+K 搜索，例如「截止时刻」「重复日程」「预期网站」「锁屏」。演示使用独立样例，打开演示或复制提示词不会记为已配置。

修改入口时，同步检查 `src/engine/exploration.ts` 的简述、搜索词、步骤和定位，以及实际使用后的进度判定。常用步骤只讲当前动作，补充用法放入 `more`。运行 `npm test -- src/engine/exploration.test.ts`，再从空进度和已有进度验证。PR 工作流会对教学定位和打开入口的代码改动发出提醒。仅改按钮文案或行为时仍需人工核对。

## 目标资料与协作

在「今日专注 → 目标的更多操作 → 目标资料」关联文件、文件夹或链接，也可以拖入文件或粘贴 PNG 截图。子项共用顶层资料。Windows 需安装 Git 到标准位置。原件保持引用，编辑副本后点「回存副本」。单个副本上限 16 MiB。历史版本保存在本机独立 Git 仓库，移除关联不删除历史，恢复另存新版，磁盘占用会增长。网页开发预览仅模拟，刷新清空。

「偏好设置 → 外部助手」中仅对信任的全部目标助手另开「目标资料」。授权范围包括关联文件夹与子目录中当前及未来新增的内容。撤销阻止后续访问，无法收回已经读取的副本。

## 更新说明工作流

Nightly 和正式版直接使用发布提交中手写的 RELEASE_NOTES.md，正文单独验签。正式版的 CHANGELOG.md 更新提案需要允许 Actions 创建 PR。手动从 Nightly 降到较旧稳定版需确认兼容性风险。

创建整天计划时，先给 `vigil_create_goal` 的 `batch` 加上 `dryRun:true`。预检不入队，按项返回首个参数错误。检查 `valid` 后去掉该字段正式提交。版本、容量和本机时间以桌面执行为准。写入回执按 `goalIds` 顺序返回 `notes`，单项另有 `note`。若 `notesOmitted:true` 请重查，备注属于私人数据。

在线调用 `vigil_status` 查看近 24 小时的目标近况，按助手自动已读。用 `vigil_list_goals` 加 `rootId` 和 `history:true` 查询保留版本。详见[目标近况与授权范围](docs/external-agent-today-goals.md#助手查看目标近况)。
