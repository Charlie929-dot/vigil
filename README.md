<div align="center">

# VIGIL

[目标、计划与专注](docs/goal-workflow.md) · [悬浮球与审批预览](docs/WORKBENCH.md) · [内部 Guardian](docs/LOCAL_GUARDIAN.md) · [联调清单](docs/GUARDIAN_CHECKLIST.md)

**本地优先、开箱即用的开源桌面专注守护器（Windows 10/11）**

本机或云端模型审核 · [本机与远端 Agent 配对](docs/LOCAL_GUARDIAN.md#助手在其他电脑或服务器) · 支持 Tailscale 私网、HTTP 和 MCP

[![CI](https://github.com/Charlie929-dot/vigil/actions/workflows/ci.yml/badge.svg)](https://github.com/Charlie929-dot/vigil/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Charlie929-dot/vigil?include_prereleases&label=Release)](https://github.com/Charlie929-dot/vigil/releases)
[![License](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%2010%2F11-0078D6?logo=windows)](https://github.com/Charlie929-dot/vigil/releases)

[English Documentation](README_EN.md) · [下载最新版 (Releases)](https://github.com/Charlie929-dot/vigil/releases) · [隐私与权限说明](docs/PRIVACY.md) · [参与贡献](CONTRIBUTING.md) · [安全策略](SECURITY.md)

</div>

---

## 内部 Guardian 与外部 Agent

**内部 Guardian** 由 VIGIL 管理。打开「偏好设置 → 内部守护者」选择本机模型或云端 API，配置审批预算。模型支持视觉时可开启「允许附图审核」。使用同一审核模型，每次都需预览并确认，云端上传会单独提示。本机服务核验规则和额度并签发许可证。点击悬浮球旁的「申请与记录」即可直接申请。

**外部 Agent** 是你已有的助手，可以运行在同一台电脑或另一台设备。无论是 Muse、Dute、Dot，还是 Claude Code、DeepSeek harness，只要能通过 HTTP 或 stdio MCP 完成配对，就能代为申请、补充理由、查询自己的记录。为可信助手开启「规则协作」后，它还可以主动提案或签署你提交的修改。打开「偏好设置 → 外部助手」复制邀请或 MCP 配置，核对并确认。日常聊天、记忆、监督和提醒留在原产品。

[查看界面](docs/WORKBENCH.md) · [接入外部助手、独立运行与可选窗口证据](docs/LOCAL_GUARDIAN.md)

下文的内置聊天、Personal Agent 全权限工具和 Relay 适用于原模式。启用内部 Guardian 后，请使用上面的专用入口。

## 为什么选择 VIGIL？

大多数专注软件要么是“一刀切硬锁”导致一遇到正事就只能卸载，要么依赖云端账号上传你的全部窗口与浏览记录。

**VIGIL** 把「可协商的专注契约」带回你自己的电脑：

- **真正开箱即用**：下载安装并打开后，本机守护引擎**自动启动与配对**，选一个专注预设即可立刻生效——**无需个人服务器、无需注册账号**。
- **可选[双 Agent 模式](docs/LOCAL_GUARDIAN.md)**：已配对助手或内置申请页提交申请，内部 Guardian 独立审批，复用现有临时许可证。
- **原模式兼容**：
  - 已配置的旧版对话模式保留原记录。新接入的模型统一用于审核。
  - **极客接入 Personal Agent**：提供 **29 个标准 stdio MCP 工具**、**全出站 Relay Bridge（`/ws/relay`）** 与 **Webhook**，并支持 **PA 独立私钥权威模式**（中继服务器零签名权限）。
- **硬核且克制的工程实现**：
  - `< 2 MB` 零依赖 Rust 原生 Win32/UIA 前台监听助手（`VigilWinWatcher.exe`），单调时钟计时、温和预警与遮罩。
  - Chrome / Edge / Firefox Manifest V3 网络层拦截扩展（`declarativeNetRequest`），仅与本机 `127.0.0.1:47821` 通信，**零第三方遥测**。
  - **Windows DPAPI** 本地加密存储 API Key、Bridge Token 与离线信任库；支持一键开启「隐私保护模式」剥离窗口标题与 URL 路径。
  - 突发情况可申请全局应急放行全部应用与网站，外部助手确认收件后开始 60 秒审批。详见[应急通道](docs/LOCAL_GUARDIAN.md#应急通道)。

---

## 系统架构

```mermaid
flowchart LR
  subgraph WinPC["Windows 10/11 本机（纯本地优先）"]
    App["VIGIL Electron 桌面端<br/>规则 / 对话 / 预警与遮罩 / DPAPI 信任库"]
    Watcher["VigilWinWatcher.exe (Rust)<br/>Win32 前台窗口 + UIA 地址栏监听"]
    Ext["Chrome / Edge / Firefox MV3 扩展<br/>declarativeNetRequest 网络层拦截"]
    LocalSrv["内置零依赖 Node.js 守护服务<br/>127.0.0.1:47820 · ECDSA P-256 签名"]

    Watcher <-->|stdin/stdout JSON| App
    Ext <-->|127.0.0.1:47821<br/>Bridge Token + Origin| App
    App <-->|HTTP + WS| LocalSrv
  end

  LLM["内置 LLM 家长<br/>OpenAI / DeepSeek / OpenRouter / 本机 Ollama"]
  PA["外部 Personal Agent<br/>Claude Desktop / Cursor / Codex / 自定义 Agent"]

  LocalSrv -.->|可选 · 开箱直连| LLM
  LocalSrv -.->|可选 · MCP / Relay Bridge / Webhook| PA
```

> **平台支持说明**：桌面端与原生监听助手目前仅支持 **Windows 10/11**；`server/` 服务端为零依赖 Node.js 20+，可在 Linux / macOS / Docker 任意平台独立自托管。

---

## 快速开始

### 方式 1：下载桌面版开箱即用（推荐）

1. 前往 [GitHub Releases](https://github.com/Charlie929-dot/vigil/releases) 下载：
   - **标准安装版（推荐）**：`VIGIL-Setup-<version>.exe`（NSIS 安装器，支持自定义安装路径与开机自启）
   - **免安装便携版**：`VIGIL-Portable-<version>.exe`（单文件直接运行）
   - **浏览器扩展包（可选）**：Chrome / Edge 使用 `vigil-extension-v<version>.zip`。Firefox 开发者提交包为 `vigil-firefox-v<version>.zip`。
2. 启动 VIGIL：
   - 本机守护引擎会自动启动并完成配对，无需任何手动配置。
   - **第 1 步**：选择专注预设（**专注学习** / **开发者专注** / **轻量黑名单**），按需勾选分心网站或宵禁——此时已可直接点击「直接开始守护」立刻使用。
   - **第 2 步（可选）**：为内部 Guardian 选择本机或云端审核模型，也可稍后配置。外部助手在进入后单独配对。
   - **第 3 步（可选）**：在「偏好设置 → 浏览器扩展」选择 Chrome、Edge 或 Firefox。商店按钮会用所选浏览器打开官方扩展目录，不代表 VIGIL 已上架。
     - Chrome / Edge 首次安装请复制 `chrome://extensions/` 或 `edge://extensions/` 到对应浏览器，开启开发者模式，加载桌面端提供的扩展目录或解压后的 Chromium 包。已连接且运行中的新版扩展可响应「打开扩展管理页」。
     - Firefox 142+ 可直接打开 `about:addons`，从齿轮菜单安装 Mozilla 签名的 XPI。临时调试和上架操作见 [Firefox 提交说明](docs/FIREFOX.md)。
     - 在桌面端复制令牌，粘贴到对应浏览器的扩展弹窗并保存。每个浏览器需单独连接。Ctrl+K 搜索「Firefox」或「插件」可进入演示。

> **Windows SmartScreen 提示说明**：本开源版本由 GitHub Actions 从公开源码直接构建，暂未购买商业 EV 代码签名证书。首次运行安装程序时，若 Windows SmartScreen 弹出“Windows 已保护你的电脑”，点击 **更多信息 → 仍要运行** 即可。你也可以用 `SHA256SUMS.txt` 校验下载文件完整性：
> ```powershell
> Get-FileHash .\VIGIL-Setup-2.8.1.exe -Algorithm SHA256
> ```

### 方式 2：从源码一条命令开发或打包

环境要求：**Windows 10/11**、**Node.js 20+**、**Rust stable**（用于构建原生监听助手，可通过 [rustup.rs](https://rustup.rs) 安装）。

```powershell
git clone https://github.com/Charlie929-dot/vigil.git
cd vigil
npm install

# 一条命令启动桌面端联调（自动检查并构建 Rust 监听助手 + Electron + Vite）
npm run dev:app

# 运行全套测试与仓库规范检查
npm test
npm run check:hygiene

# 一条命令完成全量构建并打包 Windows 安装器、便携版与浏览器扩展 zip（产物在 release/）
npm run dist
```

---

## 编辑与签名

**已启用 Guardian** 时，在「偏好设置 → 外部助手」为已配对助手开启「规则协作」。进入「守护规则」编辑并核对变更，提交给助手签署。助手也可主动提案，由你确认。Guardian 核对后签名并应用，全程无需退出。[操作指南与 HTTP / MCP 示例](docs/LOCAL_GUARDIAN.md#不退出-guardian-修改规则)

**原模式** 下，在「守护规则」中调整时段、应用组和网站，选择「核对变更」查看差异，再点「签名并应用」。草稿可撤销，切换页面时保留，退出应用后丢弃。签名前继续执行原规则。重新签名会结束当前应用组加时。

本机及远程模式默认允许已配对设备编辑规则。核对后由服务器签名，设备验签通过后生效。已有远程部署需更新服务器并重启。设置 `VIGIL_ALLOW_CLIENT_POLICY_EDIT=0` 可关闭远程设备直接编辑。独立私钥模式（`external_pa`）仍需由 PA 签名。

## 原模式下的内置 LLM 家长与外部 Personal Agent

| 维度 | 原内置 LLM 家长 | 原外部 Personal Agent |
|---|---|---|
| **前置条件** | 仅需 LLM API Key 或本机 Ollama，零服务器 | 自有 Agent（Claude Desktop / Cursor / Codex / 自定义 Agent） |
| **接入方式** | 沿用已有对话配置 | stdio MCP、全出站 Relay Bridge（`/ws/relay`）或 Webhook |
| **协商与裁决** | 支持 `temp_grant`、`bonus_grant`、`group_grant`、`set_tasks`、`revoke_grant` | 28 个 MCP 工具全量控制 + 长轮询唤醒 + 流式回复 |
| **防越权护栏** | 服务端硬上限（单次临时/奖励 ≤ 60m、禁止绕过宵禁或清空规则） | 可选 **PA 独立私钥权威模式**（`external_pa`），中继零签名权限 |
| **隐私控制** | 支持「隐私保护模式」剥离窗口标题与 URL 路径 | 同上，且可部署在私有内网或隔离 VM |

---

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

### 服务端安全与 LLM 环境变量

| 变量 | 说明 |
|---|---|
| `VIGIL_CORS_ORIGINS` | 逗号分隔的额外允许跨域源（默认仅允许 `localhost`、`127.0.0.1`，仅在回环或本地试用模式下允许 `file://` 与 `null`；`/ws/relay` 升级握手同样校验该白名单） |
| `VIGIL_QUIET_TOKENS` | 设为 `1` 时禁止在启动日志中明文打印 `VIGIL_ADMIN_TOKEN`（`docker-compose.yml` 默认启用 `1`） |
| `VIGIL_TRUST_PROXY` | 设为 `1` 时信任反向代理附加的 `X-Forwarded-For` 最右端地址用于 `/api/pair` 限频统计 |
| `VIGIL_LLM_BASE_URL` | OpenAI 兼容接口地址（如 `https://api.openai.com/v1` 或 `http://127.0.0.1:11434/v1`） |
| `VIGIL_LLM_API_KEY` | 内置 LLM API Key（仅加载至服务端内存，不写入 `state.json`） |
| `VIGIL_LLM_MODEL` | 模型名称（如 `gpt-4o-mini`、`deepseek-chat`、`qwen2.5:14b`） |
| `VIGIL_LLM_PERSONA` | 人格风格：`gentle`（温和陪伴，服务端默认）/ `clear`（原则清晰，桌面端向导默认）/ `minimal`（极简高效） |
| `VIGIL_LLM_NAME` | 内置 LLM 守护者显示名称（未设置时回退到 `VIGIL_AGENT_NAME` / `Personal Agent`；启用内置 LLM 且两者均为空时默认 `Vigil 助手`） |

> 服务端对 `POST /api/pair` 内置滑动窗口限频（单 IP 10 分钟内最多 5 次失败，超限返回 `429` 与 `Retry-After`；连续 10 次失败自动作废当前 6 位配对码并持久化作废状态，重启不会自动恢复，需由管理员调用 `POST /api/admin/pairing-code` 重新生成）。

---

## 原模式接入外部 Personal Agent（MCP / Relay Bridge / Webhook）

### MCP 配置示例（Claude Desktop / Cursor / Codex）

`server/mcp.mjs` 提供 29 个标准 stdio MCP 工具，无需 `npm install` 即可直接运行：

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
- 本机控制端口默认监听 `127.0.0.1:47826`（支持 `GET /status`、`GET /stream` SSE、`GET /wait` 长轮询与 `POST /send`），**强制鉴权**：调用时需读取 `~/.vigil/bridge-secret`（Windows 为 `%USERPROFILE%\.vigil\bridge-secret`）或环境变量 `VIGIL_BRIDGE_SECRET`，并附带 `X-Vigil-Bridge-Secret`（或 `Authorization: Bearer <secret>`）请求头。同时可选配置 `VIGIL_LOCAL_HOOK_URL` 或 `VIGIL_ON_EVENT_CMD` 触发事件唤醒。

### PA 在临时 VM 上运行时如何恢复对话

服务端需要持久化数据目录。Bridge 重连时，服务端会补发聊天记录中仍待回复的消息，沿用原消息 ID。PA 应按消息 ID 去重，执行操作前检查最近审计记录。

- 有常驻 Bridge 时，使用 `vigil_wait_events`。本地 Bridge 不可用或等待超时后，MCP 会查询服务端收件箱。
- 如果 PA 平台支持独立于 VM 的定时唤醒，可以每分钟唤醒一次。仅靠轮询时，可在服务端设置 `VIGIL_AGENT_MODE=mcp_inbox`。PA 侧需要可用的 `VIGIL_SERVER_URL` 与 `VIGIL_ADMIN_TOKEN`。
- 每次启动或唤醒后，调用 `vigil_get_inbox`，合并 `unansweredMessages`，以最后一条的 `id` 作为 `vigil_reply_chat` 的 `replyTo`。Bridge 离线时 MCP 可直接通过 HTTP 回复。没有待处理消息时退出本次唤醒。

Vigil 不会自行启动已被回收的 VM。邮件触发需要 PA 平台另行配置，邮件只宜用作提醒，不能作为执行策略的授权。

### Webhook 回调（可选）

```bash
VIGIL_AGENT_MODE=webhook \
VIGIL_AGENT_WEBHOOK_URL=http://127.0.0.1:3000/hooks/vigil \
VIGIL_AGENT_WEBHOOK_TOKEN=<optional-secret> \
node server/index.mjs
```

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
- **浏览器扩展返回 `403` 或提示未连接**：确认桌面端正在运行且 `127.0.0.1:47821` 可达；在桌面端 **偏好设置 → 浏览器扩展** 复制 `Bridge Token` 粘贴到扩展弹窗并点击「保存」。
- **配对接口返回 `429 Too Many Requests` 或 `PAIRING_CODE_INVALIDATED`**：连续输错配对码触发了限频保护，等待 `Retry-After` 秒数后重试；若连续失败 10 次，旧配对码的作废状态会持久化写入 `state.json`（重启服务端不会自动解锁），请携带管理员令牌调用 `POST /api/admin/pairing-code` 重新生成配对码。
- **隐私保护模式**：在 **设置 → 系统偏好** 开启后，上报给服务端与 LLM 的心跳、事件仅保留应用进程名与顶级主机名，窗口标题与 URL 路径/查询参数均在本机剥离，且不影响本机窗口标题白名单匹配。

## 参与贡献与开源许可

- 欢迎提交 Issue 与 Pull Request！详见 [CONTRIBUTING.md](CONTRIBUTING.md) 与 [CHANGELOG.md](CHANGELOG.md)。
- 安全漏洞请按 [SECURITY.md](SECURITY.md) 指引负责任地披露。
- 本项目采用 [Apache License 2.0](LICENSE) 开源许可，详见 [NOTICE](NOTICE)。

### Windows 启动与更新排查

在托盘检查「开机自动守护」。若登录时出现旧版本，请同时核对当前用户的 Run 项 `com.vigil.guardian` 和计划任务 `VIGIL-Watchdog` 的 `-ExePath`，两者应指向同一个已安装的 VIGIL.exe。看门狗应使用普通权限。修改任务后需重新登录才能保证旧实例退出。

桌面版启动 5 秒后检查更新，此后每 10 分钟检查一次。唤醒或恢复联网时立即检查，失败后依次间隔 1、5、10 分钟重试，已有待下载或待安装的更新时暂停轮询。按 Ctrl+K 搜索「应用版本与更新」可手动检查。发现新版时悬浮球显示角标，下载和安装仍由用户触发。

发布工作流在打包后执行 `node scripts/release-manifest.mjs`，从同一组文件生成 `SHA256SUMS.txt` 和 `latest.json`，随 GitHub Release 上传。桌面版读取[最新版本清单](https://github.com/Charlie929-dot/vigil/releases/latest/download/latest.json)，无需 GitHub REST API 或令牌。下载后同时核对清单与校验文件。仅在清单返回 404 时兼容旧发布，通过官方最新版本跳转和校验文件检查。清单损坏或校验不符时停止更新。

悬浮球沿用 2.2 版菜单和面板动效，系统开启减少动态效果时关闭过渡。

### Windows 看门狗

从托盘菜单选择「启用防强杀看门狗（当前用户）」，也可在首次提示时选择「稍后」。请以普通用户身份运行。计划任务使用 Limited 权限，备份位于 `%LOCALAPPDATA%\Vigil-Watchdog`。如旧版任务无法移除，请在任务计划程序中检查 VIGIL-Watchdog 的权限。卸载保留旧版 ProgramData 目录。

### 目标、签署助手与网页应用

- 普通目标和全部子步骤完成后立即自动归档，已有的完成记录也会收起。含待安排步骤或重复日程的目标保留在列表中。在「今日专注 → 今日目标 → 已归档」查看备注与历史、撤销完成或重新打开全部步骤。归档不自动清除，仍计入 3000 项上限。重复目标仅完成当次。删除后进入回收站，保留 30 天。
- 在「外部助手」点击名字设置本机备注。守护规则的签署列表、提交按钮和提案记录优先显示备注，身份仍以助手 ID 为准。
- 在「守护规则 → 网站访问」添加助手联络域名，签署生效后无需重复添加到学习网站。Windows 上的 Firefox、Chrome 等浏览器优先读取地址栏，无地址栏时尝试识别唯一可见的顶层网页地址。跳转到其他站点后按新域名判断。若无法识别，请检查对应浏览器配置文件中的 VIGIL 扩展是否已连接。

### Windows 后台窗口遮罩

在「守护规则 → 应用分组 → 后台窗口遮罩」拖动滑块查看分屏示例。真实桌面上，受限应用退到后台时，VIGIL 按窗口层级遮住仍可见的矩形区域。完全覆盖或最小化后撤下遮罩。后台不重复计时，也不读取后台窗口标题或网页地址。网站限制仍需浏览器扩展。

监听助手在进程外接收 Windows 窗口变化通知，按约 32 毫秒合并连续事件，保留 300 毫秒周期复核。最多处理前 128 个窗口、8 块屏幕及每屏 512 个遮罩矩形。超出上限可能漏遮。透明、异形、独占全屏、受保护窗口及混合缩放可能影响效果。后台遮罩不注入进程、不模拟按键、不采集屏幕，无法保证与每款游戏反作弊或考试软件兼容。共享整个屏幕时对方可能看到遮罩，单独共享应用窗口时遮罩可能不在共享画面中。

### 应用用量统计

从主界面打开「专注回顾」，或按 Ctrl+K 搜索「用量统计」。可切换今天和近 7 天，按前台使用时长查看应用排名和占比。桌面端从本版本运行后开始采样，同名进程合并，浏览器内各网站合并计时。切换应用时的不足一秒可能漏计。锁屏、空闲满一分钟或隐私模式下暂停。每天最多记录 256 个进程名，统计独立于娱乐额度。网页开发预览提供模拟数据。
