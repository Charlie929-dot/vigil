# Changelog

All notable changes to **VIGIL** are documented in this file.

## [Unreleased]

- Launch the Windows watchdog scheduled task through headless `conhost.exe` so it no longer leaves a blank Windows Terminal window on screen when Windows Terminal is the default terminal.
- Publish the Firefox extension on Mozilla Add-ons: Settings → Browser extension links to the public listing and installation steps, and installed copies update through Firefox.
- Push emergency requests to authorized stdio MCP assistants over an authenticated companion event stream and MCP `notifications/message`; include `startedAt` and `receivedAt` so reused request IDs notify again and reconnecting clients approve or deny directly instead of receiving twice. Other clients can still query `emergency_inbox`.
- Make the one-command bootstrap claim pairing and print the 6-digit code before installing the service, keep the encrypted session if installation fails, store an absolute profile path independent of `$HOME`, enforce LF for the shell script, fail closed when `--claim` cannot persist the profile, and install services without elevating user-writable directories (user systemd only for non-root, with root path/file/Node checks before writing or executing).
- Surface server validation errors (including `add_goal` `items` rejections) in the CLI and stdio MCP responses, log sanitized heartbeat failure reasons, and label only the actual outdated server or PA Bridge in upgrade guidance.
- Make external assistant connections survive rebuilt servers and rotating egress proxies: a paired profile recovery key now authenticates fresh instances without local files or re-pairing, `VIGIL_COMPANION_TOKEN_FILE` and `VIGIL_PROXY_FILE` are re-read for every request with a 407 retry, and route probes are cached instead of repeated on every call.
- Relax the companion heartbeat to 5-second beats with a 30-second online window and automatic retry backoff, so short network or proxy interruptions no longer flap forced guarding. Keep the settings panel compact by showing the verification step only while a request is pending and surfacing recovery and proxy options in the stdio note.
- Prefer a direct Tailscale private connection for Serve heartbeats; environment proxies (and their rotating credentials) are only used as a fallback when the direct path fails, so a 407 from a platform proxy no longer drops an assistant that is already on the same tailnet.
- Turn the default connection prompt into a one-command bootstrap: an authenticated `/api/companion/bootstrap` script and `/api/companion/adapter/*` bundle install the adapter, recovery key, systemd heartbeat and `vigil-call` CLI under `~/.vigil-companion`, print the 6-digit code for confirmation and keep working through rebuilt servers; adding `--call` to the adapter gives non-MCP harnesses a credential-free JSON CLI.

## [2.13.0] - 2026-12-24

- Simplify connecting an external assistant: turn on assistant support, copy one connection prompt, match the 6-digit code and confirm; MCP, stdio and other advanced options stay under a collapsible section. Reconnecting a replacement assistant can remove the previous credential after confirmation.
- Add a `--heartbeat` headless mode to the stdio companion adapter so long-running assistants can pair, restore from `VIGIL_COMPANION_PROFILE_KEY` with `VIGIL_COMPANION_NAME` (and optional `VIGIL_COMPANION_PROFILE_DIR`), keep sending heartbeats and exit when revoked. The desktop now refreshes local Guardian contact pulses directly.
- Mark an assistant offline after 3 seconds without authenticated communication; stdio adapters and other heartbeat loops send a contact heartbeat every second.
- Show server and Bridge upgrade guidance in chat and settings, and expose deployment/upgrade, extension install and 72-hour key handover prompts in settings.
- Remove the legacy unlock token flow, unsigned handover format, legacy status parser and dead code; sanitize agent prompt fields and harden device contact, route and outbound redirect checks. Share prompt limits and action constants, pin workflow actions and align CI and release checks.

## [2.12.0] - 2026-12-23

- Streamline external assistant pairing in settings with an「开启并配对」flow, copyable invite prompt, step checklist and advanced connection settings collapsed by default.
- Refresh plan reminders with a compact card layout and a keyboard-accessible snooze interval menu.
- Attach Windows background shields as native child windows on restricted apps in the watcher, keeping masks aligned as windows move or resize and releasing them on close, minimize or stop.

## [2.11.0] - 2026-12-23

- Plan goals by day with Today, Later, This round, Backlog and Archive views, a multi-line composer, one-tap rollover, rescheduling, abandon reasons and undo.
- Let companion assistants list their own goals, append items, move subtrees and delete entries while keeping revisions, receipts and ownership checks.
- Prevent the Windows main window from staying obscured on blur and dismiss VIGIL on background clicks.

## [2.10.1] - 2026-12-23

- Choose Stable or Nightly in update settings and switch channels without a manual reinstall.
- Improve launcher controls and in-app guidance.

## [2.10.0] - 2026-12-23

- Review companion join requests and check connection routes from the desktop.
- Manage a self-hosted VIGIL Connect relay with pinned mutual TLS certificates and bounded SSH reconnects.

## [2.9.0] - 2026-12-23

- Start with six common walkthroughs and find advanced guides through All, categories or Ctrl+K. Skip completed lessons and end the sequence without looping.
- Require external assistant confirmation for time grants and quit requests. Retire built-in chat approval endpoints.
- Fix Windows launcher folding on blur and refresh settings guidance.

## [2.8.1] - 2026-12-22

- Restore signed emergency release to all desktop apps and browser sites. Keep offline self-release limited to its signed target.
- Replace the single app or website selector with an explicit global emergency request and signed `*` scope.

## [2.8.0] - 2026-12-22

- Restore global emergency access during approved emergency sessions, including curfew and browser tabs.
- Remove the obsolete bundled Firefox 2.6.0 installer from the setup menu. Firefox updates come from AMO after approval.

## [2.7.0] - 2026-12-22

- Cancel and resubmit pending legacy emergency requests. Upgrade remote services and assistants together for site-specific approvals.
- Check for desktop updates five seconds after startup, every ten minutes, and on wake or network recovery. Retry failed checks after one, five and ten minutes.
- Open app quotas from the status bar under the floating orb. Simplify the goal list and retain existing focus history.
- Search feature guides with multiple keywords and filter unexplored features.
- Install Firefox from a bundled signed XPI, or copy the Chrome or Edge extension folder. Extension releases now have independent version numbers.
- Update goal collaboration and site-specific emergency access. The bundled Firefox 2.6.0 XPI predates site-specific emergency access.

## [2.6.0] - 2026-12-22

- Review foreground app usage for today or the last seven days. Privacy mode pauses sampling and hides the report.
- Shield visible portions of restricted background windows on Windows.
- Add a Firefox extension archive for temporary testing or Mozilla signing.

## [2.5.1] - 2026-12-22

- Completed goal trees now move to the archive automatically. Reopen them from Today without losing notes or history. Recurring goals and trees with pending steps stay visible.
- Rule proposals and the signer picker now show local assistant aliases to distinguish assistants with the same name.
- On Windows, supported browsers can use the visible top-level document URL when a web app has no address bar. This helps VIGIL recognize allowed sites in standalone web apps.

## [2.5.0] - 2026-12-22

- Import Markdown lists, organize nested goals, schedule work and set reminders from Today.
- Review goal changes proposed by paired assistants and find rule guidance through feature exploration.
- Watchdog setup and removal now run without elevation. New watchdog backups stay in the current user's profile.
- Windows verifies the downloaded package again and waits for the installer helper before quitting.

## [2.4.2] - 2026-12-21

- Windows update checks now use a static GitHub Releases manifest instead of the anonymous REST API. Checks run 12 seconds after launch and every six hours, with a manual check in Settings.
- The release workflow generates latest.json and SHA256SUMS.txt together. Downloads must match both hashes when the manifest is available.
- Restored the 2.2 floating menu and panel transitions, simplified minimize and restore effects, and fixed first-run controls hidden by the preview taskbar in small windows.

## [2.4.1] - 2026-12-21

### Security & Reliability Hardening
- Watchdog scheduled task runs with `Limited` privileges, locale-independent SID ACLs, reparse-point checks, and safe CLI quoting.
- Packaged in-app updater ignores `VIGIL_UPDATE_URL`, restricts HTTPS downloads/redirects to official GitHub release hosts, and verifies `SHA256SUMS.txt`.
- Server & desktop SSRF hardening (`redirect: 'error'` and hex IPv4-mapped IPv6 / cloud metadata blocking), strict server-sign proposal validation, and fail-closed `VIGIL_AUTHORITY_PUBLIC_KEY_*` loading.
- Aligned extension DNR curfew/bypassCurfew priorities with `server/policy.js` (curfew-only scope, parent-deny exclusion, truth-table regression tests), fixed watcher crash circuit-breaker recovery, and capped Rust UIA worker threads.
- Browser bridge endpoints now require the bridge token; the extension no longer exposes `blocked.js` / `blocked.css` as web-accessible resources.

### Tooling
- `check:hygiene` verifies script references, version/doc alignment, MCP tool counts and security red lines; CI adds `PSScriptAnalyzer` and `--locked` Rust checks.

## [2.4.0] - 2026-12-20

### Highlights
- **Local Guardian & External Companion Workbench**: Added internal Local Guardian approval desk, quick request overlay, companion MCP pairing/revocation, today-goal handoff, and interactive feature exploration (`Ctrl+K` & guided tours).

## [2.2.0] - 2026-12-17

### Highlights
- **True Out-of-the-Box Local Experience**: Auto-bootstraps and pairs the bundled local guardian server on first launch with a streamlined 3-step onboarding wizard (1-click instant start, quick-pick distraction sites, optional AI guardian, optional browser extension).
- **Dual-Track Digital Parent**:
  - Built-in OpenAI-compatible & local Ollama LLM guardian with DPAPI-encrypted key storage, connection testing, persona presets, and server-side safety guardrails.
  - External Personal Agent integration via 23 zero-dependency stdio MCP tools, outbound-only Relay Bridge (`/ws/relay`), Webhooks, and optional independent PA signing authority (`external_pa`).
- **Lightweight Rust Native Watcher**: Replaced legacy watcher with `< 2 MB` stripped `VigilWinWatcher.exe` supporting Win32 foreground tracking, UI Automation browser address reading, and protected system process filtering (`TaskMgr`, `SystemSettings`, `consent`, etc.).
- **Security & Privacy Hardening**:
  - Windows DPAPI encrypted trust vault & secret storage.
  - BrowserBridge `Origin` / `X-Vigil-Bridge-Token` authentication.
  - `/api/pair` sliding-window brute-force rate limiting and code auto-invalidation.
  - Strict CORS allowlist, `VIGIL_QUIET_TOKENS`, and Privacy Protection Mode (strips window titles & URL paths from outbound telemetry).
- **One-Command Build & CI/CD Packaging**: Automated Windows NSIS installer, Portable executable, Chrome/Edge MV3 extension ZIP, and `SHA256SUMS.txt` generation via GitHub Actions.
