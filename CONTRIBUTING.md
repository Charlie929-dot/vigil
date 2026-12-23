# Contributing to VIGIL

Thank you for considering contributing to **VIGIL**!

## Prerequisites

- **Desktop & Native Watcher**: Windows 10/11, [Node.js 20+](https://nodejs.org/), and [Rust stable](https://rustup.rs/) (`cargo`).
- **Server / Web Only**: Node.js 20+ on Windows, macOS, or Linux (`server/` has zero third-party npm dependencies).

## Quick Development Setup

```powershell
git clone https://github.com/Charlie929-dot/vigil.git
cd vigil
npm install

# Start Electron desktop + Vite HMR (auto-builds VigilWinWatcher.exe if needed)
npm run dev:app
```

## Useful Commands

| Command | Description |
|---|---|
| `npm test` | Run Vitest suite (frontend, Electron, server, extension policy) |
| `cargo test --manifest-path native/vigil-win-watcher/Cargo.toml` | Run Rust native watcher unit tests |
| `npm run check:hygiene` | Verify version sync and scan for accidental secrets/bad URLs |
| `npm run build` | Build web renderer, Electron main/preload, and Rust watcher |
| `npm run pack:extension` | Package `extension/` into `release/vigil-extension-v<version>.zip` |
| `npm run dist` | Full build + Windows NSIS/Portable installers + extension ZIP |

## Repository Layout

- `src/` — React 19 + TypeScript renderer UI and client helpers
- `electron/` — Electron main process, DPAPI TrustStore, SyncEngine, DesktopEnforcer, BrowserBridge
- `native/vigil-win-watcher/` — Lightweight `< 2 MB` Rust Win32 + UI Automation watcher
- `extension/` — Chrome / Edge Manifest V3 extension (`declarativeNetRequest`)
- `server/` — Zero-dependency Node.js 20+ server, ECDSA P-256 policy signer, built-in LLM guardian, Relay hub, stdio MCP tools
- `scripts/` — Build, dev, packaging, and hygiene automation scripts

## Pull Request Checklist

1. Run `npm test`, `cargo test --locked --manifest-path native/vigil-win-watcher/Cargo.toml`, and `npm run check:hygiene` locally.
2. Keep `package.json`, `server/version.mjs`, `src/engine/version.ts`, `native/vigil-win-watcher/Cargo.toml`, `CHANGELOG.md`, and `SECURITY.md` versions aligned if bumping versions. Increment `extension/manifest.json` independently for extension changes. See [Firefox publishing](docs/FIREFOX.md).
3. Never commit personal domains, API keys, local data directories, or compiled binaries.
4. Follow the security & reliability invariants in `AGENTS.md` (fail-closed defaults, least privilege, outbound `redirect: 'error'`, bounded resources, and cross-layer policy parity).
5. Add or update tests (including negative/boundary cases) for policy, bridge, server, or watcher behavior changes.
6. Keep changes focused and run a differential small review before opening a PR.
7. If you touch assistant-facing APIs or interactive surfaces, complete the assistant API and interaction maintenance review in `AGENTS.md` across all HTTP/MCP/stdio/desktop/prompt/docs/test surfaces.
