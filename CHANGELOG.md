# Changelog

All notable changes to **VIGIL** are documented in this file.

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
