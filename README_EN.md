<div align="center">

# VIGIL

**Local-First, Out-of-the-Box Open-Source Focus Guardian for Windows 10/11**

Zero-server instant start · External Personal Agent (MCP / Relay Bridge)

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
- **External Personal Agent**: Connect Claude Desktop, Cursor, Codex, or your own agent via **stdio MCP tools** or an outbound-only **Relay Bridge (`/ws/relay`)**—with optional **External PA Independent Key Authority** (zero signing authority on the relay server). Only a reachable external assistant enables hard enforcement; otherwise VIGIL stays in self-discipline mode and never locks you out. Under Settings → External Assistants → Goal Management, turn full goal access on or off. Every tool call shares today’s goals and notes. Use `vigil_list_goals` for other dates. Set `plannedDay` for a date alone. For a time slot, send `start` and `end` on the same local date. An optional `plannedDay` must match. Standard new pairings preselect all goals. Review the scope before confirming. Full access covers manual goals and other assistants’ goals, notes, progress, trash recovery and associated focus sessions with notes. Previously restricted access is disabled until explicitly granted. Check MCP `tools/list` or the HTTP `discover` action for available operations. Rule access supports three levels (Off / Require confirmation / Autonomous adjustment) and existing peers never escalate silently. Paired assistants can directly issue or revoke (`revoke_grant`) 1–1440 minute temporary grants for valid apps or sites inside or outside current rules (browsers, protected system processes, localhost, and the assistant's own domains stay excluded) with no user-edited daily extra quota.
- **Full-screen Do Not Disturb** — Use the top-left toggle in immersive focus. Do Not Disturb only applies in full screen. When locked, VIGIL requests Windows Alarms Only and keeps the completion chime. Unlocking, leaving full screen or switching off restores the prior manual setting unless you selected another mode. Web preview is simulated. Alarms, custom popups and independent sounds may still occur.
- **Focus Expectation Verification & Auto-Pause**:
  - An authorized assistant can explicitly write expected apps (`expectedApps`, up to 16 process names) and expected websites (`expectedDomains`, up to 16 domains per goal, 253 characters each, subdomains match) on a goal; rule app groups are no longer referenced. During an active focus round, the server-signed, locally verified expectation credential acts as both the allowed scope and an extra allowance on top of global rules (curfew is never bypassed; protected processes, browser locking and other existing exceptions stay in place). Globally allowed or expectation-allowed items keep counting; only items blocked by global rules and outside the expectation auto-pause after about 15 seconds off-target, and returning to the allowed scope resumes automatically. Brief switches and neutral windows do not pause; unavailable detection keeps counting as before.
  - Nested goals can receive allowances when created. A focus allowance requires a complete match with a verified credential. A synced receipt with `result.goalAllowance: "failed"` means the goal was saved without the allowance. Resubmit both expectation fields under a new request ID after checking permissions.
  - The goal details `放行` row shows `已授权` only when a matching credential exists; expected fields with no matching credential (pre-upgrade fields or failed issuance) show `未授权` and grant no extra allowance, continuing only where global rules allow. Goals with only the retired `expectedAppGroupId` show a deprecation notice and no `放行` row; empty expectations show no `放行` row. Expectations are read-only for users and writable only by authorized assistants.
  - Completing or removing the last goal of the round pauses the timer. Press Continue to focus freely or add a goal first. A fixed deadline does not move.
  - Lock/suspend share the same auto-paused state and after unlock resume only when the foreground is in the allowed scope, is neutral, or detection is unavailable (off-target stays paused). Only effective time counts, and completion notes how many auto-pauses occurred (not persisted). Entry: Today Focus → Today's Goals → More → Expected Apps & Websites; see [Goal, Plan & Focus](docs/goal-workflow.md) (Chinese).
- **Task trees**: When creating a root item, choose Goal tree or Task tree. Task trees set unit caps in an overview dialog; `[8u]` in the title prefills the cap. Click `+` to add one unit, or long-press / right-click for other amounts. The progress overview starts collapsed as a single line. Hover the last subtask to append. Assistants cannot complete task-tree nodes with the usual done checkbox.
- **Lightweight & Privacy-First Engineering**:
  - `< 2 MB` zero-dependency Rust Win32/UIA foreground & browser address watcher (`VigilWinWatcher.exe`) with monotonic clock budgeting and gentle pre-shield warnings.
  - Chrome / Edge / Firefox Manifest V3 browser extension using `declarativeNetRequest` to block distractions at the network layer, talking only to `127.0.0.1:47821` with **zero third-party telemetry**.
  - **Windows DPAPI** encrypted storage for the Bridge Token, pinned authority key, and offline trust state; one-click **Privacy Protection Mode** strips window titles and URL paths from outbound context.
  - In Preferences → External assistants, review access before confirming the code. Invitations preselect all goals, attachments, emergency approval and autonomous rule adjustment (`ruleScope: 'auto'`). Assistant-initiated requests start with these off. Reconnect copies instructions to reuse the existing profile and credentials. All adapter modes (stdio / `--heartbeat` / `--call` / `--doctor`, Streamable HTTP `/mcp`, HTTP `/api/companion`, SSE events, and relay Bridge) report both `adapterVersion` and `catalogRevision`; whenever either mismatches the desktop/server, both the desktop card and assistant responses proactively alert the user to upgrade in place. For older installations without version reporting, open Connection diagnostics → Legacy adapter maintenance. Keep the panel open during re-pairing until the new assistant claims its credentials. If you close it early, verify both entries before removing the old one.
  - Emergency approval covers all restricted apps and sites, and starts the 60-second timer only on the assistant's signed receipt (`receive`, leading to a release of up to 30 minutes). When Emergency approval is enabled, stdio MCP adapters emit MCP notifications, while headless `--heartbeat` also subscribes to the event stream, atomically writes `emergency-state.json` (optional safe `VIGIL_EMERGENCY_HOOK`), and sends a machine-only HTTP `ack` that never starts the timer; bootstrap ships `vigil-doctor`, idempotent self-calibrating `install-service.sh`, and an anti-backoff `watchdog.sh` (default `exit 0`). Hard shields, browser blocks, curfew, and tray-quit locks require a verified assistant heartbeat; otherwise VIGIL degrades to self-discipline mode and displays the interruption duration without locking you out.

---

## Architecture

```mermaid
flowchart LR
  subgraph WinPC["Windows 10/11 Desktop (Local-First)"]
    App["VIGIL Electron App<br/>Rules / Approval / Gentle Shield / DPAPI Vault"]
    Watcher["VigilWinWatcher.exe (Rust)<br/>Win32 Foreground + UIA Address Bar"]
    Ext["Chrome / Edge / Firefox MV3 Extension<br/>declarativeNetRequest Network Guard"]
    LocalSrv["Bundled Zero-Dep Node.js Server<br/>127.0.0.1:47820 · ECDSA P-256"]

    Watcher <-->|stdin/stdout JSON| App
    Ext <-->|127.0.0.1:47821<br/>Bridge Token + Origin| App
    App <-->|HTTP + WS| LocalSrv
  end

  PA["External Personal Agent<br/>Claude Desktop / Cursor / Codex / Custom"]

  LocalSrv -.->|Optional · MCP / Relay Bridge| PA
```

> **Platform Support**: The desktop companion and native watcher target **Windows 10/11**. The zero-dependency `server/` (Node.js 20+) runs anywhere—Linux, macOS, Windows, or Docker.

---

## Quick Start

### Option 1: Prebuilt Windows Release (Recommended)

1. Download from [GitHub Releases](https://github.com/Charlie929-dot/vigil/releases):
   - **`VIGIL-Setup-<version>.exe`** — Standard Windows NSIS installer (recommended)
   - **`VIGIL-Portable-<version>.exe`** — Standalone portable binary
   - **`vigil-extension-v<version>.zip`** — Chrome / Edge MV3 extension. Firefox 142+ can install directly from [Mozilla Add-ons](https://addons.mozilla.org/firefox/addon/f66c8835570e48b1aee4/); developers use `vigil-firefox-v<version>.zip` for Mozilla submission.
2. Launch **VIGIL**:
   - The bundled local guardian engine starts and pairs automatically.
   - **Step 1**: Choose a preset (**Focus Study**, **Developer Focus**, or **Light Blacklist**) and optional distracting domains/curfew. Click **Start Guarding Now** to begin immediately, or continue to Step 2.
   - **Step 2 (Optional)**: Open Settings → External Assistant to enable the local listener, pair an external assistant, and copy its MCP / HTTP configuration.
   - **Step 3 (Optional)**: Select a browser under **Settings → Browser extension (偏好设置 → 浏览器扩展)**. For Chrome or Edge, copy `chrome://extensions/` or `edge://extensions/` into the address bar, enable Developer Mode, and load the bundled extension directory. Once connected, a running extension can open its manager directly. Firefox 142+ is published on [Mozilla Add-ons](https://addons.mozilla.org/firefox/addon/f66c8835570e48b1aee4/): click **Open Firefox Add-ons store** (or copy the store link into Firefox), choose **Add to Firefox**, and confirm the permissions; Firefox updates it automatically. **Open Firefox extension manager** still opens `about:addons`. For temporary testing, expand **Developer testing · Temporary ZIP**, copy the ZIP path, and load it temporarily at `about:debugging#/runtime/this-firefox`. Paste the desktop Bridge Token in each browser's extension popup and save. On the blocked page, click 回到专注 or press Esc to show the running desktop app. The tab closes after confirmation and stays open on failure for retry.

> **Windows SmartScreen Notice**: The release workflow supports code signing via `CSC_LINK` / `CSC_KEY_PASSWORD`; builds remain unsigned when no certificate is configured. If SmartScreen shows *"Windows protected your PC"*, click **More info → Run anyway** and optionally verify your download against `SHA256SUMS.txt`:
> ```powershell
> Get-FileHash .\VIGIL-Setup-2.13.0.exe -Algorithm SHA256
> ```

### Option 2: Build & Run from Source

Requirements: **Windows 10/11**, **Node.js 20+**, **Rust stable** ([rustup.rs](https://rustup.rs)).

```powershell
git clone https://github.com/Charlie929-dot/vigil.git
cd vigil
npm install

# Browser preview. Web and desktop dev try successive ports from 4173 and leave existing servers running.
# Override with VIGIL_DEV_PORT. Check .vigil-dev-server.json in this checkout for the actual URL.
npm run dev

# One-command desktop dev (builds the Rust watcher, Electron and Vite as needed)
npm run dev:app

# Browser checks need Python Playwright and Chromium. This builds the web app and starts a temporary server.
npm run ui-review
# Standalone checks. Launcher hover needs npm run dev in this worktree.
# It reads .vigil-dev-server.json unless VIGIL_DEV_PORT specifies the actual port.
npm run smoke:blocked-focus
npm run smoke:launcher-hover

# Windows focus, fade progression and interrupted transition regression (close the development desktop app first)
npm run smoke:windows-frame

# Run automated tests and repository hygiene checks
npm test
npm run check:hygiene

# One-command full build & packaging (NSIS + Portable + Extension ZIP -> release/)
npm run dist
```

Each checkout uses a separate desktop profile, instance lock and local service port. The development window and tray show “VIGIL 开发版”. Development builds leave the installed watchdog alone. The browser extension still uses port 47821, which belongs to the first instance to bind it.

Run `npm run dev` for the browser desktop simulator. F8 → 场景 → 完整工作日 replaces preview goals and history with a populated workday including recurring plans, approvals, devices and four weeks of focus sessions. The toolbar provides Normal (`操作`) and Pipette (`滴管`) tools plus a Panel (`面板` / F8) trigger. Select Pipette and click an un-injected control to inject data, or click an injected control again to extract/undo reversible changes; click Normal or press Esc to return to normal interaction. **目标** adds due tasks to the actual development goal list and **自定义助手事件** delivers changes with the permissions set in Settings. Presets can replace local goals. Native effects, credentials and external delivery remain isolated. The toolbox's **JSON** panel provides scenario presets, simulated desktop runtime toggles, and JSON injection for snapshots, goals, sessions, assistant permissions, approval history, windows and app changes. Goal objects may include an `id` plus `expectedApps` / `expectedDomains` (up to 16 each); `snapshot.goalExpectationCredentials` declares dev-only simulated credentials with `goalId`, `apps` and `domains` (fixed placeholder token/signature), while goal expectation fields without a matching simulated credential show `未授权` and grant no extra allowance. The retired `expectedAppGroupId` is rejected. Presets and the JSON template include matching simulated credentials for their seeded goals. The toolbox's VS Code / 网课 (`mooc.example`) / Bilibili / clean-desktop controls switch the simulated foreground, and `系统锁屏` / `系统解锁` simulate system lock and unlock; the toolbox is hidden inside isolated tours, which use a fixed simulated foreground (VS Code) and a simulated credential for the demo goal; exit the tour to use the toolbox foreground and lock controls. Injected data stays in the isolated browser development state and is never bundled into production builds.

---

## Editing and signing rules

In Guard Rules → App Groups, drag an app onto an existing group or either **New app group** button. Protected processes such as browsers show a warning and stay in place.

With the external assistant enabled, turn on 规则协作 for a trusted paired assistant in 偏好设置 → 外部助手. Either side can propose a change; `rules` returns the editable-field schema (including the block-page title and message) and limits. Rule permissions support three levels (`off`, `collab`, `auto`): in `auto` mode, valid assistant `propose_rules` updates are signed and applied immediately without requiring per-change clicks; in `collab` mode, the other side must approve within 30 minutes. Existing peers upgrade conservatively to `collab`. Guardian verifies the original version and signs the change locally. Chat, reminders and supervision stay with the assistant. See the [HTTP and MCP examples](docs/LOCAL_GUARDIAN.md#助手操作).

Open 守护规则 to edit schedules, application groups and websites. Select 核对变更 to review the draft, then 签名并应用 to sign and apply it. Drafts support undo and survive tab changes until you quit. The current rules stay active until signing. Signing ends any active group extension.

Local and remote editing is enabled by default for paired devices. The server signs each update and the client verifies it before applying the new rules. Upgrade and restart existing remote servers to enable this default. Set `VIGIL_ALLOW_CLIENT_POLICY_EDIT=0` to disable direct remote edits. In `external_pa` mode the PA retains signing authority.

## Focus Expectations and Auto-Pause

Open Today Focus → Today's Goals → More → Expected Apps & Websites (or click the `预期` badge on a goal row). This read-only view lists the goal's expected apps (process names, up to 16), expected domains (up to 16 per goal, 253 characters each, subdomains match), its `放行` status (`已授权` or `未授权`), and the assistants allowed to change the expectations. Only authorized assistants can write `expectedApps` / `expectedDomains` via `vigil_create_goal` or `vigil_update_goal`; arrays replace the whole list, `null` clears, and an omitted field stays unchanged. The retired `expectedAppGroupId` is rejected with a 400 migration error and legacy app-group data is no longer resolved. Leave both empty to keep ordinary timing. A goal row shows a compact `预期` badge; hover it for the summary (e.g. `预期：VS Code · mooc.example`), and click it to view details. Once focusing, the round target panel visibly shows `预期：…`. Splitting or creating a goal does not inherit expectations; multiple round goals take the union (round cap 300 processes / 64 domains; over the cap, verification and the extra allowance are disabled with a warning).

When an authorized assistant writes expectations, the server signs a credential for the goal's full expectation set and the desktop verifies it locally. Only a verified credential matching the goal's current expectations grants the extra allowance, and only while that goal is in the current focus round (timer running or auto-paused). During an active focus round, expected apps/sites act as the allowed scope and as an extra allowance on top of global rules: they are applied after curfew, never bypass curfew, and do not unlock protected system processes or a browser locked by blocked apps. Globally allowed items keep counting even when not listed in the goal's expectations; items blocked by global rules, without a valid expectation allowance, go off-target and auto-pause the timer after about 15 seconds. Briefly switching within the grace period still counts as effective time. Returning to an allowed app/site, a neutral window (VIGIL itself or system UI), or unavailable detection breaks the off-target streak and auto-resumes. Lock/suspend use the same auto-paused state: after unlock, an active expectation resumes only when the foreground is allowed, neutral, or detection is unavailable, and stays paused without a fresh grace period if still off-target; without an expectation it always resumes. Manual pause is not changed by device events. Goals with expected fields but no matching credential (pre-upgrade fields or failed issuance) show `未授权` and receive no extra allowance; they continue counting only when global rules allow. Goals with only the retired `expectedAppGroupId` show a deprecation notice without a `放行` row, and goals with empty expectations show no `放行` row. Oversized unions and unavailable detection keep counting normally rather than trapping the session.

Completing or removing the last goal pauses the timer. Press Continue with or without a new goal. Adding a goal alone keeps the timer paused. A fixed deadline does not move.

Only effective time counts: Pomodoro needs its full effective duration, Flow accumulates only active time, and Deadline keeps its fixed cutoff. Completion notes `本轮自动暂停 N 次，偏离/锁屏时间未计入` when auto-pauses occurred. The round expectation summary and activation are resolved at focus start and recomputed when round members change; allowance and auto-pause scope follow the latest verified snapshot, so rule edits, assistant expectation updates/clears, or revoked assistant permissions take effect immediately. In Privacy Protection Mode evaluation remains local, but live status and events omit the current foreground process and website domains (generic match/off-target copy only); the round expectation summary you configured is still visible locally. No new per-app or per-site focus history is stored.

In the `npm run dev` browser preview, scenario presets, the isolated tour and the JSON injection template attach dev-only simulated credentials to their seeded expectations, so the goal details panel shows `已授权`; injected goals with expectation fields but no matching simulated credential show `未授权` and do not receive the extra allowance. Select a goal seeded with expectations, then use the toolbox's VS Code / 网课 / Bilibili / clean-desktop buttons to switch the simulated foreground and `系统锁屏` / `系统解锁` to simulate lock/unlock; the toolbox is hidden inside isolated tours (which use a fixed simulated foreground, VS Code). The assistant preview's goal tab (`模拟设置预期` / `模拟清空预期`) issues or revokes a simulated credential inside the demo dialog only and shows its `已授权` / `未授权` status. Also try the `专注预期校验` exploration/Ctrl+K entry (search `预期应用` / `预期放行` / `允许范围`). Real foreground watching, watcher loss, system lock/suspend, and notifications require the Windows desktop app.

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

`server/mcp.mjs` exposes stdio MCP tools with zero `npm install` required:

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

> Use an **absolute path** to `server/mcp.mjs` in `args` so MCP clients can launch it from any working directory. If you run the outbound **Relay Bridge** (`server/bridge.mjs`), its localhost control API (default `127.0.0.1:47826`, configurable via `VIGIL_BRIDGE_PORT`) requires the `X-Vigil-Bridge-Secret` header (auto-written to `~/.vigil/bridge-secret`, or set `VIGIL_BRIDGE_SECRET`).

Bridge keeps recent events and up to 256 consumer cursors in memory. Reconnect with the last saved `cursor` as `after` and check the server inbox after a long gap. Local logs are not automatically truncated. See [runtime limits and stability tests](docs/BACKEND_PERFORMANCE.md).

If the relay cannot persist an offline message, check disk space and directory permissions before retrying with the same message ID.
Unreadable, malformed or oversized relay snapshots prevent startup. Preserve the originals, check permissions and restore both relay files from a matching trusted backup if needed. Deleting them can lose pending messages or cause duplicate delivery.

For full details on Relay Bridge (including Windows PowerShell commands), Privacy Mode, External Presets, and Security Environment Variables, see [README.md](README.md) and [docs/PRIVACY.md](docs/PRIVACY.md).

### Updates, devices and website candidates

- Release manifests (`latest.json`) are signed with ECDSA P-256 using the `VIGIL_UPDATE_SIGNING_KEY` repository secret and verified by the pinned public key before an update is offered. Missing or unsigned manifests are rejected instead of falling back to unsigned checksums. Installers are re-hashed before installation and, when code-signing thumbprints are configured, checked with Authenticode.
- When a new version is detected, a prominent update button with the version or download progress appears in the top-right of the main window, and the floating ball shows a badge. After installing and restarting, the first launch automatically opens an "Update complete" window with the release notes; dismissing it clears the notice. The notice is derived from a validated `update-restart-marker.json` in the user data directory (matching running version, written within 24 hours, consumed on read) and is never used for install or permission decisions.
- When the main window is hidden or minimized and only the floating ball remains, due plans, assistant goal changes, timer completion or auto-pause, app updates, pending approvals or rule confirmations, system faults and app install/uninstall changes appear as thought bubbles that rise beside the ball like bubbles in water. Up to four bubbles stay visible until you close them with ×, jump to the highlighted destination, or the underlying issue clears. The app remembers handled reminder IDs locally across restarts and minimizes. Closing a bubble leaves the main reminder intact. Privacy Mode replaces names with generic summaries. See [the workbench guide](docs/WORKBENCH.md#悬浮球思考气泡) (Chinese).
- In **Settings → Appearance & Basics → Paired devices & tokens** (local desktop mode), you can inspect paired devices, revoke a device immediately, or rotate its token. The old token stops working right away and the new token is shown once.
- After the browser extension observes visited sites, frequent sites appear under **Rules → Rules → Websites → Frequent-site candidates**. Pick a target list and click a candidate to add it to your rules.

---

## License

Licensed under the [Apache License 2.0](LICENSE). See [NOTICE](NOTICE) for details.

## Daily workflow

Press Enter to add, Shift+Enter for a newline. Paste Markdown in the goal or subtask field. Unfinished dated goals roll forward without reserving the old time slot. The idle floating panel switches between five timer modes.

Open a goal's More menu to manage files, folders, PNG screenshots and links. Install Git in its standard Windows location. Save working copies back to keep local history (16 MiB per copy). Removing a link retains history indefinitely and disk use can grow. The browser preview is simulated. Grant attachment access separately to trusted all-goals assistants only. It includes existing and future files in linked subfolders.

Nightly and stable releases use the manually written RELEASE_NOTES.md from the release commit. Notes are signed separately. Enable Actions PR creation for stable changelog proposals. Switching from Nightly to an older stable build requires explicit confirmation.

Use `vigil_create_goal` with `batch` and `dryRun:true` to check arguments without queueing. Check `valid`, then omit dryRun to submit. The desktop checks revisions, capacity and local time. Receipts include private notes in goalIds order. Read again if notesOmitted is true.

### Appearance and focus backgrounds

Preferences → Appearance → Theme styles lets you switch day/night mode and palettes. Choose Pick control, then click any control to open a toolbox beside it with only the tools it supports: color, size, position (joystick) and background image. Whole applies the same tools to the window. You can also upload a theme file or use Save as theme style to keep up to 24 local snapshots of day/night mode, palettes, control styles, window look and the selected focus background. Deleting a saved style keeps its media. The extension popup has a separate palette shared with its blocked page. In Today, open More → Backgrounds to choose a local image, animated GIF/WebP (up to 10 MB) or muted looping MP4/WebM (up to 60 MB, subject to codec support). Add up to 12 backgrounds and choose Apply to save them locally, each with its own dimming and playback settings. Animated files and videos retain original metadata and any audio tracks. Remove the background and apply to delete the copy.

With full goal access and the desktop online, `vigil_status` shows changes from the last 24 hours and marks them seen per assistant. Use `vigil_list_goals` with `rootId` and `history:true` for retained goal revisions. Attachment metadata requires separate permission.
