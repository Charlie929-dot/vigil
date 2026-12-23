<div align="center">

# VIGIL

**Local-First, Out-of-the-Box Open-Source Focus Guardian for Windows 10/11**

Zero-server instant start · Built-in OpenAI / DeepSeek / Ollama Guardian · External Personal Agent (MCP / Relay Bridge)

[![CI](https://github.com/Charlie929-dot/vigil/actions/workflows/ci.yml/badge.svg)](https://github.com/Charlie929-dot/vigil/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Charlie929-dot/vigil?include_prereleases&label=Release)](https://github.com/Charlie929-dot/vigil/releases)
[![License](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%2010%2F11-0078D6?logo=windows)](https://github.com/Charlie929-dot/vigil/releases)

[简体中文文档](README.md) · [Download Latest Release](https://github.com/Charlie929-dot/vigil/releases) · [Privacy & Permissions](docs/PRIVACY.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

</div>

---

## Why VIGIL?

Most focus blockers either enforce rigid all-or-nothing locks (forcing you to uninstall them the moment an urgent task arrives) or stream your window titles and browsing history to cloud servers.

**VIGIL** brings a negotiable, cryptographically verified focus pact right to your local machine:

- **True Out-of-the-Box Experience**: Install and launch—VIGIL automatically boots and pairs its bundled local guardian server in the background. Pick a focus preset and start immediately with **no server setup and no account**.
- **Dual-Track AI Guardian**:
  - **Built-in LLM Track (Zero Server)**: Plug in any OpenAI-compatible API key (OpenAI, DeepSeek, OpenRouter, Anthropic-compatible gateways) or local **Ollama** to negotiate temporary passes (`temp_grant`) and earn bonus break time (`bonus_grant`) for finishing tasks.
  - **External Personal Agent Track**: Connect Claude Desktop, Cursor, Codex, or your own agent via **29 stdio MCP tools**, an outbound-only **Relay Bridge (`/ws/relay`)**, or **Webhooks**—with optional **External PA Independent Key Authority** (zero signing authority on the relay server).
- **Lightweight & Privacy-First Engineering**:
  - `< 2 MB` zero-dependency Rust Win32/UIA foreground & browser address watcher (`VigilWinWatcher.exe`) with monotonic clock budgeting and gentle pre-shield warnings.
  - Chrome / Edge / Firefox Manifest V3 browser extension using `declarativeNetRequest` to block distractions at the network layer, talking only to `127.0.0.1:47821` with **zero third-party telemetry**.
  - **Windows DPAPI** encrypted storage for API keys, Bridge Tokens, and offline trust vault; one-click **Privacy Protection Mode** strips window titles and URL paths from outbound context.
  - Emergency approval starts on signed receipt and applies to one exact target. Offline self-confirmation requires a signed preauthorization.

---

## Architecture

```mermaid
flowchart LR
  subgraph WinPC["Windows 10/11 Desktop (Local-First)"]
    App["VIGIL Electron App<br/>Rules / Chat / Gentle Shield / DPAPI Vault"]
    Watcher["VigilWinWatcher.exe (Rust)<br/>Win32 Foreground + UIA Address Bar"]
    Ext["Chrome / Edge / Firefox MV3 Extension<br/>declarativeNetRequest Network Guard"]
    LocalSrv["Bundled Zero-Dep Node.js Server<br/>127.0.0.1:47820 · ECDSA P-256"]

    Watcher <-->|stdin/stdout JSON| App
    Ext <-->|127.0.0.1:47821<br/>Bridge Token + Origin| App
    App <-->|HTTP + WS| LocalSrv
  end

  LLM["Built-in LLM Guardian<br/>OpenAI / DeepSeek / OpenRouter / Local Ollama"]
  PA["External Personal Agent<br/>Claude Desktop / Cursor / Codex / Custom"]

  LocalSrv -.->|Optional · Direct| LLM
  LocalSrv -.->|Optional · MCP / Relay Bridge / Webhook| PA
```

> **Platform Support**: The desktop companion and native watcher target **Windows 10/11**. The zero-dependency `server/` (Node.js 20+) runs anywhere—Linux, macOS, Windows, or Docker.

---

## Quick Start

### Option 1: Prebuilt Windows Release (Recommended)

1. Download from [GitHub Releases](https://github.com/Charlie929-dot/vigil/releases):
   - **`VIGIL-Setup-<version>.exe`** — Standard Windows NSIS installer (recommended)
   - **`VIGIL-Portable-<version>.exe`** — Standalone portable binary
   - **`vigil-extension-v<version>.zip`** — Chrome / Edge MV3 extension. Firefox developers use `vigil-firefox-v<version>.zip` for Mozilla submission.
2. Launch **VIGIL**:
   - The bundled local guardian engine starts and pairs automatically.
   - **Step 1**: Choose a preset (**Focus Study**, **Developer Focus**, or **Light Blacklist**) and optional distracting domains/curfew. Click **Start Guarding Now** to begin immediately, or continue to Step 2.
   - **Step 2 (Optional)**: Enter an LLM API Key or local Ollama endpoint and test the connection (encrypted at rest via Windows DPAPI), or switch to the External Personal Agent tab.
   - **Step 3 (Optional)**: Select a browser under **Settings → Browser extension (偏好设置 → 浏览器扩展)**. Store buttons open the official catalogs. For Chrome or Edge, copy `chrome://extensions/` or `edge://extensions/` into the address bar, enable Developer Mode, and load the bundled extension directory. Once connected, a running extension can open its manager directly. Firefox 142+ opens `about:addons` directly. Install the signed XPI from the gear menu or temporarily load the Firefox ZIP in `about:debugging#/runtime/this-firefox`. Paste the desktop Bridge Token in each browser's extension popup and save.

> **Windows SmartScreen Notice**: Releases are built directly by GitHub Actions from public source without a commercial EV code-signing certificate. If SmartScreen shows *"Windows protected your PC"*, click **More info → Run anyway** and optionally verify your download against `SHA256SUMS.txt`:
> ```powershell
> Get-FileHash .\VIGIL-Setup-2.12.0.exe -Algorithm SHA256
> ```

### Option 2: Build & Run from Source

Requirements: **Windows 10/11**, **Node.js 20+**, **Rust stable** ([rustup.rs](https://rustup.rs)).

```powershell
git clone https://github.com/Charlie929-dot/vigil.git
cd vigil
npm install

# One-command desktop dev (auto-builds Rust watcher if needed + Electron + Vite)
npm run dev:app

# Run automated tests and repository hygiene checks
npm test
npm run check:hygiene

# One-command full build & packaging (NSIS + Portable + Extension ZIP -> release/)
npm run dist
```

Run `npm run dev` for the browser desktop simulator. The taskbar's **注入数据 (Inject data)** panel provides scenario presets, simulated desktop runtime toggles, and JSON injection for snapshots, goals, sessions, assistant permissions, approval history, windows and app changes. Injected data stays in the isolated browser development state and is never bundled into production builds.

---

## Editing and signing rules

With internal Guardian enabled, turn on 规则协作 for a trusted paired assistant in 偏好设置 → 外部助手. Either side can propose a change. The other side must approve it within 30 minutes. Guardian verifies the original version and signs the change locally. Chat, reminders and supervision stay with the assistant. See the [HTTP and MCP examples](docs/LOCAL_GUARDIAN.md#助手操作).

In the original mode, open 守护规则 to edit schedules, application groups and websites. Select 核对变更 to review the draft, then 签名并应用 to sign and apply it. Drafts support undo and survive tab changes until you quit. The current rules stay active until signing. Signing ends any active group extension.

Local and remote editing is enabled by default for paired devices. The server signs each update and the client verifies it before applying the new rules. Upgrade and restart existing remote servers to enable this default. Set `VIGIL_ALLOW_CLIENT_POLICY_EDIT=0` to disable direct remote edits. In `external_pa` mode the PA retains signing authority.

## Self-Hosting the Zero-Dependency Server (Docker / Node.js)

```bash
git clone https://github.com/Charlie929-dot/vigil.git && cd vigil
docker compose up -d --build
docker compose logs -f
```

Or run directly with Node.js 20+:

```bash
VIGIL_PORT=47820 VIGIL_AGENT_MODE=relay node server/index.mjs
```

`docker-compose.yml` binds `127.0.0.1:47820` (`VIGIL_BIND_ADDR`) and defaults `VIGIL_QUIET_TOKENS=1` for safety (when connecting a Personal Agent, read `adminToken` from `./vigil-server-data/state.json` without sharing it publicly). Pairing lockout (`PAIRING_CODE_INVALIDATED` after 10 consecutive failures) persists across restarts; regenerate a code via `POST /api/admin/pairing-code` with your admin token.

### Connecting via MCP (Claude Desktop / Cursor / Codex)

`server/mcp.mjs` exposes 29 stdio MCP tools with zero `npm install` required:

```json
{
  "mcpServers": {
    "vigil-parent": {
      "command": "node",
      "args": ["/path/to/vigil/server/mcp.mjs"],
      "env": {
        "VIGIL_SERVER_URL": "http://127.0.0.1:47820",
        "VIGIL_ADMIN_TOKEN": "<your-admin-token>"
      }
    }
  }
}
```

> Use an **absolute path** to `server/mcp.mjs` in `args` so MCP clients can launch it from any working directory. If you run the outbound **Relay Bridge** (`server/bridge.mjs`), its localhost control API (`127.0.0.1:47826`) requires the `X-Vigil-Bridge-Secret` header (auto-written to `~/.vigil/bridge-secret`, or set `VIGIL_BRIDGE_SECRET`).

For full details on Relay Bridge (including Windows PowerShell commands), Webhooks, Privacy Mode, External Presets, and Security Environment Variables, see [README.md](README.md) and [docs/PRIVACY.md](docs/PRIVACY.md).

---

## License

Licensed under the [Apache License 2.0](LICENSE). See [NOTICE](NOTICE) for details.
