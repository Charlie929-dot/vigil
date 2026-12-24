# Security Policy

## Supported Versions

Security fixes are applied to the latest `2.x` release on the `main` branch.

| Version | Supported |
|---|---|
| 2.13.x | Yes |
| < 2.13 | No |

## Security Architecture Highlights

- **Local-First & Zero Telemetry**: Browser extension and desktop watcher run locally and communicate only over loopback (`127.0.0.1:47821` / `127.0.0.1:47820`).
- **Cryptographic Policy Integrity**: Policies, temporary grants, bonus grants, and revocations are signed with **ECDSA P-256** and verified locally against a pinned authority key (`electron/trustStore.ts`).
- **Encrypted Secret Storage**: Sensitive local credentials (built-in LLM API Key, Bridge Token, trust vault) are encrypted via **Windows DPAPI** (`safeStorage`) when available.
- **Browser Bridge Hardening**: All non-health loopback bridge endpoints require a timing-safe `X-Vigil-Bridge-Token` header; CORS only allows extension origins (`chrome-extension://` / `moz-extension://`) and rejects arbitrary web origins with `403`.
- **Pairing Brute-Force Protection**: `POST /api/pair` enforces a sliding-window IP rate limit (5 failures / 10 min → `429`) and invalidates the 6-digit pairing code after 10 consecutive failures.
- **Privacy Protection Mode**: Optionally strips full window titles, URL paths, and query parameters before sending context to configured LLM or Personal Agent endpoints.

## Reporting a Vulnerability

Please **do not** report security vulnerabilities in public GitHub issues.

Instead, report privately via [GitHub Security Advisories](https://github.com/Charlie929-dot/vigil/security/advisories/new) with:
- A clear description of the vulnerability and impact
- Steps to reproduce or proof-of-concept
- Affected component (`electron/`, `server/`, `extension/`, or `native/vigil-win-watcher/`)

We will acknowledge reports within 72 hours and coordinate a fix before public disclosure.
