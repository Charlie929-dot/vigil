# Companion Heartbeat Watchdog, Headless Emergency Push & Machine Ack Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Absorb kabubu's VM-replacement watchdog pattern and add headless `--heartbeat` SSE emergency push with durable `emergency-state.json`, optional safe `VIGIL_EMERGENCY_HOOK`, server-persisted machine `ack` (distinct from signed assistant `receive`), persistent `lastSeen` offline duration, `vigil-doctor`, and idempotent self-calibrating `install-service.sh`.

**Architecture:** Reuse the existing single-process `--heartbeat` adapter and `GET /api/companion/events` SSE stream (Approach A in the spec). Keep `emergency_ack` as a lightweight, non-signing, server-persisted delivery receipt on `store.state.emergency`—never added to `emergency1`, `server/policy.js`, `electron/trustStore.ts`, or the LLM-facing `vigil_request` enum. Desktop `electron/sync.ts` passes through only validated, display-only `machineAcks` matched by `requestId`, while the server strictly validates `requestId + server startedAt`.

**Tech Stack:** Node.js 20.8+ ESM (`.mjs`/`.js`), POSIX `sh`, TypeScript/React (Vite), Electron sync layer, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-25-companion-heartbeat-watchdog-design.md`

## Global Constraints

- Do NOT modify `emergency1` token format, `server/policy.js` emergency verification rules, or `electron/trustStore.ts` countdown state machine.
- `emergency_ack` MUST NOT be added to `COMPANION_ACTIONS` in `server/mcp-rpc.mjs` (HTTP `POST /api/companion` only; Fail-Closed on MCP/LLM tool calls).
- Heartbeat process MUST NEVER call `emergency_decide` (`receive`, `approve`, or `deny`).
- All shell templates and generated scripts MUST use LF line endings.
- Under `CURRENT_UID = 0`, `install-service.sh` and `VIGIL_EMERGENCY_HOOK` MUST preserve `safe_root_dir` / `safe_root_file` checks (root-owned, non-symlink, no group/other write bits); fail closed on violation.
- Never print, log, write to `emergency-state.json`, or pass to `VIGIL_EMERGENCY_HOOK` env: tokens, invite codes, recovery keys (`VIGIL_COMPANION_PROFILE_KEY`), or proxy credentials.
- Constants live solely in `server/limits.js`: `COMPANION_EMERGENCY_MAX_ACKS = 16`, `COMPANION_EMERGENCY_HOOK_TIMEOUT_MS = 10_000`, `COMPANION_LAST_SEEN_PERSIST_INTERVAL_MS = 60_000`.
- `watchdog.sh` MUST exit `0` by default on transient probe timeouts/errors (optional `--strict-exit` for manual debugging). Preferred integration is a 5-second local polling hook (silent when healthy, no LLM call when normal); 5-minute cron is a disabled/fallback option.
- All user-visible UI changes must keep `npm run dev` preview (`src/components/DevAssistantPreview.tsx`), `src/engine/exploration.ts`, docs, and tests in sync.

## Review Focus

1. **Late `emergency_ack` for a reused `requestId` with an old `startedAt`**: server rejects with 409 and never attaches the stale ack to the newer request (tested in Task 1).
2. **Unwritable/corrupt `emergency-state.json` target when SSE `emergency` arrives**: adapter logs concrete error, does NOT send `emergency_ack`, and keeps the heartbeat loop alive (tested in Task 2).
3. **`VIGIL_EMERGENCY_HOOK` receiving shell metacharacters in `reason` or inheriting secret env vars**: `spawn(..., { shell: false })` passes `reason` only via stdin JSON and strips `VIGIL_COMPANION_TOKEN`, `VIGIL_COMPANION_INVITE`, and `VIGIL_COMPANION_PROFILE_KEY` from `env` (tested in Task 2).
4. **Spoofed/oversized `rawSnap.emergency` from an untrusted server snapshot**: `mergeLocalTrustState()` ignores every field except validated display-only `machineAcks` (length ≤ `COMPANION_EMERGENCY_MAX_ACKS`, valid field types, matching `requestId` only when local is `waiting && !receivedAt`) (tested in Task 4).
5. **5-second `watchdog.sh` running while `emergency-state.json` is stale/disconnected and `emergency_inbox` times out**: throttles fallback probes (≥30s cooldown), outputs unknown status, and exits `0` (tested in Task 3).

---

### Task 1: Shared limits, server `emergency_ack` persistence, SSE clear/re-push & throttled `lastSeen`

**Files:**
- Modify: `server/limits.js`
- Modify: `src/types.ts`
- Modify: `server/store.mjs`
- Modify: `server/admin-routes.mjs`
- Modify: `server/local-guardian.mjs`
- Modify: `server/companion.mjs`
- Test: `server/local-guardian.test.mjs`
- Test: `server/connection.test.mjs`

**Interfaces:**
- Produces in `server/limits.js`:
  - `COMPANION_EMERGENCY_MAX_ACKS = 16`
  - `COMPANION_EMERGENCY_HOOK_TIMEOUT_MS = 10_000`
  - `COMPANION_LAST_SEEN_PERSIST_INTERVAL_MS = 60_000`
- Produces in `src/types.ts`:
  - `export interface EmergencyMachineAck { peerId: string; peerName?: string; ackedAt: number; requestId: string; startedAt: number; }`
  - `EmergencyState.machineAcks?: EmergencyMachineAck[]`
- Produces in `server/store.mjs`:
  - `store.onEmergencyChange?: () => void`
  - `store.recordCompanionEmergencyAck(peer, input) -> { ok: true, ackedAt: number, alreadyAcked: boolean } | { ok: false, error: string }`
- Produces in `server/companion.mjs`:
  - `POST /api/companion` action `'emergency_ack'` accepting `{ action: 'emergency_ack', requestId, target, startedAt? }` and returning `{ ok: true, result: { phase, receivedAt, ackedAt, alreadyAcked } }`
  - `GET /api/companion/events` emits `event: emergency` (adds `ackedAt` scoped to that peer only) and `event: emergency_clear` (`{ phase: 'idle' }` on connect when no waiting request, or `{ requestId, startedAt, phase }` when waiting clears)
  - Persists `peer.lastSeen` and `peer.reportedRoute` on `store.state.companionPeers` throttled by `COMPANION_LAST_SEEN_PERSIST_INTERVAL_MS`

- [ ] **Step 1: Write failing tests for `emergency_ack`, SSE `emergency_clear`, `receive` broadcast, and `lastSeen` persistence**

In `server/local-guardian.test.mjs`, add tests asserting:
- `POST /api/companion` `{ action: 'emergency_ack', requestId, target, startedAt }` by an authorized peer succeeds, sets `machineAcks`, keeps `receivedAt === 0`, `waitEndsAt === 0`, `phase === 'waiting'`.
- Duplicate `emergency_ack` from the same peer returns `{ alreadyAcked: true }` with the original `ackedAt`.
- `emergency_ack` rejects with 403 for unauthorized (`emergency !== true`) peer and legacy shared token, and rejects with 409 for wrong `requestId`, wrong `target`, mismatched `startedAt` (reused `requestId` late ack), or `phase !== 'waiting'`.
- Exceeding `COMPANION_EMERGENCY_MAX_ACKS` (16) evicts oldest ack entry so `machineAcks.length <= 16`.
- `emergency_inbox` and SSE `event: emergency` return only that peer's own `ackedAt` (0 for another peer that hasn't acked).
- `decision: 'receive'` pushes an updated `event: emergency` with `receivedAt > 0` to connected SSE streams.
- Connecting SSE while `phase === 'idle'` sends `event: emergency_clear`, and resetting emergency via `store.issueServerRevoke('all')` or `store.tick()` expiry emits `event: emergency_clear`.

In `server/connection.test.mjs`, add a test asserting:
- Heartbeat persists `peer.lastSeen` and `peer.reportedRoute` into `store.state.companionPeers`, throttles writes within `COMPANION_LAST_SEEN_PERSIST_INTERVAL_MS`, restores `lastSeen` in a fresh `createCompanions(store, ...)` instance after restart, rolls back in-memory fields if `store.save()` throws, and flushes dirty `lastSeen` on `stop()`.

- [ ] **Step 2: Run targeted tests to verify they fail**

Run: `npx vitest run server/local-guardian.test.mjs server/connection.test.mjs`
Expected: FAIL on missing `emergency_ack`, `emergency_clear`, `machineAcks`, and unpersisted `lastSeen`.

- [ ] **Step 3: Add constants to `server/limits.js` and `EmergencyMachineAck` to `src/types.ts`**

Add the three constants in `server/limits.js` under the companion liveness section. Add `EmergencyMachineAck` and `machineAcks?: EmergencyMachineAck[]` to `EmergencyState` in `src/types.ts`.

- [ ] **Step 4: Implement `recordCompanionEmergencyAck` and `onEmergencyChange` in `server/store.mjs` and wire in `server/admin-routes.mjs` and `server/local-guardian.mjs`**

- In `server/store.mjs`:
  - `recordCompanionEmergencyAck(peer, input)`: verify `this.state.guardianEnabled`, `this.state.companionPeers?.includes(peer)`, `peer.emergency === true`, `em.phase === 'waiting'`, `em.target`, `em.requestId === input.requestId`, `em.target === input.target`, and if `input.startedAt !== undefined`, `Number(input.startedAt) === (Number(em.startedAt) || 0)`.
  - Deduplicate by `peer.id` + `em.requestId` + `(Number(em.startedAt) || 0)`; evict oldest entries to enforce `COMPANION_EMERGENCY_MAX_ACKS`. Call `this.save()` only when a new ack is appended.
  - Clear `machineAcks` implicitly whenever `this.state.emergency` is replaced with a fresh object (`idle` reset or new request).
  - Call `try { this.onEmergencyChange?.(); } catch {}` after emergency transitions in `issueServerRevoke('all')` and both `tick()` branches (`auto_released` and `idle` reset).
- In `server/admin-routes.mjs`: call `try { store.onEmergencyChange?.(); } catch {}` after revoke-all resets `store.state.emergency`.
- In `server/local-guardian.mjs`: after `createCompanions(...)`, wire `store.onEmergencyChange = () => companions.notifyEmergency()`.

- [ ] **Step 5: Implement `emergency_ack` dispatch, SSE `emergency_clear`/`receive` broadcast, and throttled `lastSeen` persistence in `server/companion.mjs`**

- In `dispatch()`: handle `input?.action === 'emergency_ack'`; require paired `peer` (reject legacy `companionToken` with 403) and `peer.emergency === true` (403); call `store.recordCompanionEmergencyAck(peer, input)`; throw 409 if `!result.ok`; return `{ phase: em.phase, receivedAt: Number(em.receivedAt) || 0, ackedAt: result.ackedAt, alreadyAcked: result.alreadyAcked }`.
- In `decideCompanionEmergency` branch: change `if (em.phase !== 'waiting') notifyEmergency();` to call `notifyEmergency()` whenever `em.phase !== 'waiting' || (Number(em.receivedAt) || 0) > 0`.
- In `emergencyEvent(peerId)` and `emergency_inbox`: include `ackedAt` matching `peerId` + `em.requestId` + `Number(em.startedAt) || 0` (else `0`).
- In `notifyEmergency()` and SSE connect handler: when no waiting request exists, emit `event: emergency_clear` with `{ requestId: last.requestId, startedAt: last.startedAt, phase: em.phase }` (on transition) or `{ phase: 'idle' }` (on connect). Store `stream.lastPhase` so `emergency_clear` is emitted once per clear transition on each connection.
- Prefill `activity` from persisted `peer.lastSeen` and `peer.reportedRoute` on `createCompanions` init. In `record()`, throttle persistence to `peer.lastSeen`/`peer.reportedRoute` using `COMPANION_LAST_SEEN_PERSIST_INTERVAL_MS` or route change, rollback on `store.save()` error, and do a best-effort save of dirty `lastSeen` entries in `stop()`.

- [ ] **Step 6: Run targeted tests to verify they pass**

Run: `npx vitest run server/local-guardian.test.mjs server/connection.test.mjs`
Expected: PASS

- [ ] **Step 7: Commit Task 1**

```bash
git add server/limits.js src/types.ts server/store.mjs server/admin-routes.mjs server/local-guardian.mjs server/companion.mjs server/local-guardian.test.mjs server/connection.test.mjs
git commit -m "feat(companion): add emergency_ack persistence, SSE clear events, and throttled lastSeen"
```

---

### Task 2: Headless `--heartbeat` SSE push, `emergency-state.json`, `VIGIL_EMERGENCY_HOOK`, `--doctor`, and systemd detection

**Files:**
- Modify: `server/companion-mcp.mjs`
- Test: `server/companion-adapter.test.mjs`

**Interfaces:**
- Consumes: `POST /api/companion` `emergency_ack`, `GET /api/companion/events` (`event: emergency` + `event: emergency_clear`), `COMPANION_EMERGENCY_HOOK_TIMEOUT_MS`, `COMPANION_EVENT_PING_MS` from `server/limits.js`.
- Produces in `server/companion-mcp.mjs`:
  - CLI flag `--doctor` (mutually exclusive with `--heartbeat`, `--claim`, `--call`): prints one JSON line `{ ok, checks, warnings, ... }` and exits `0` (healthy) or `1` (blocking issue).
  - Env vars: `VIGIL_EMERGENCY_STATE_FILE` (default `${path.dirname(profileDir)}/emergency-state.json` when `VIGIL_COMPANION_PROFILE_DIR` is set), `VIGIL_EMERGENCY_HOOK` (optional absolute executable path).
  - Atomic JSON file format (`0o600`): `{ version: 1, streamState: 'connected' | 'stale' | 'disconnected' | 'disabled', updatedAt, lastEventAt, lastConnectedAt, lastError, pending: { requestId, target, reason, startedAt, waitEndsAt, receivedAt, ackedAt, hookRanAt } | null }`.
  - One-time stderr notice in `--heartbeat` when neither `INVOCATION_ID` nor `JOURNAL_STREAM` is set.

- [ ] **Step 1: Write failing tests in `server/companion-adapter.test.mjs`**

Add tests asserting:
- `--heartbeat` opens `/api/companion/events`, writes `emergency-state.json` (`0o600` on POSIX, `streamState: 'connected'`, `pending` populated) **before** sending `POST /api/companion` `{ action: 'emergency_ack', requestId, target, startedAt }`, updates `ackedAt` in the state file, and never sends `emergency_decide`.
- When `VIGIL_EMERGENCY_STATE_FILE` points inside an unwritable/non-directory path (e.g., an existing regular file path as parent), `--heartbeat` logs concrete error reason, does NOT send `emergency_ack`, and keeps sending heartbeats.
- On reconnect with server re-pushing the same `requestId:startedAt`, existing state file with `hookRanAt` suppresses duplicate hook execution (while missing `ackedAt` still retries `emergency_ack`); if `emergency-state.json` is deleted before reconnect, re-push re-creates it and fires the hook again.
- `event: emergency_clear` clears `pending` to `null` without calling hook; HTTP 403 on `/api/companion/events` sets `streamState: 'disabled'` while heartbeat continues.
- `VIGIL_EMERGENCY_HOOK`: invoked with `shell: false`, receives JSON via stdin including `reason` containing shell metacharacters (`$(echo pwned); rm -rf /`) safely unexecuted, does NOT inherit `VIGIL_COMPANION_TOKEN`, `VIGIL_COMPANION_INVITE`, or `VIGIL_COMPANION_PROFILE_KEY`, enforces timeout (`SIGTERM` -> `SIGKILL`), and caps concurrency at 1 (coalesces overlapping events to latest).
- `stopHeadless` on `SIGTERM` persists `streamState: 'disconnected'`.
- `--doctor`: returns exit `0` + `{ ok: true }` on valid config & reachable server; returns exit `1` on unexpanded `$HOME` or unreachable server; warns (without echoing secret URL/password) when `VIGIL_PROXY_FILE` contains `user:pass@`; never echoes token/invite/profileKey.
- `--heartbeat` logs the one-time non-systemd warning when `INVOCATION_ID` and `JOURNAL_STREAM` are unset, and omits it when `INVOCATION_ID` is set.

- [ ] **Step 2: Run targeted tests to verify they fail**

Run: `npx vitest run server/companion-adapter.test.mjs`
Expected: FAIL on missing `--heartbeat` SSE handling, state file, hook, `--doctor`, and systemd notice.

- [ ] **Step 3: Implement atomic state persistence, SSE `emergency_clear`/`stale` tracking, machine `ack`, and safe hook runner in `server/companion-mcp.mjs`**

- Implement `writeJsonAtomicSync(filePath, data)` (temp file + `0o600` + `renameSync`, removes temp on error and rethrows).
- Extend `createSseParser(onEvent)` to emit `{ event, data }` (or pass `(eventName, data)` callback) for both `emergency` and `emergency_clear`.
- Allow `headless` in `startEventWatch()` and call `startEventWatch()` whenever `headless` starts with a token or transitions from pairing/recovery to having a token.
- Add 10s stale-check timer while connected: if `Date.now() - lastChunkAt > COMPANION_EVENT_PING_MS * 2`, persist `streamState: 'stale'`. Restore `'connected'` on next chunk. Persist `'disabled'` on HTTP 403 and `'disconnected'` on disconnect/abort/exit.
- Implement `handleHeadlessEmergency(data)` enforcing strict order: (1) atomically write `emergency-state.json` preserving existing `ackedAt`/`hookRanAt` for matching `requestId:startedAt`; (2) only after write succeeds, send `emergency_ack` (if `ackedAt` not yet set) and update `ackedAt`; (3) only when `!(data.receivedAt > 0)` and `!entry.hookRanAt`, trigger `runEmergencyHook(payload)` and persist `hookRanAt`.
- Validate `VIGIL_EMERGENCY_HOOK` via `lstatSync` (absolute path, no NUL, regular file, not symlink, executable; under `process.getuid?.() === 0`, check root ownership and no `0o022` bits on file and parent directories). Spawn with `shell: false`, minimal env (`PATH`, `HOME`, `TMPDIR`, `LANG`, `LC_ALL`, `TZ`), single-flight lock + latest-pending slot, `COMPANION_EMERGENCY_HOOK_TIMEOUT_MS` timeout (`SIGTERM`, then `SIGKILL` after 1s), log sanitized stderr ≤300 chars.

- [ ] **Step 4: Implement `--doctor` mode and `--heartbeat` systemd check in `server/companion-mcp.mjs`**

- Add `--doctor` flag handling (mutually exclusive with `--heartbeat`, `--claim`, `--call`). Keep checks read-only, short-timeout (`COMPANION_HEARTBEAT_TIMEOUT_MS`), never echoing secrets. Note: allow `--doctor` to run and report invalid config instead of exiting early with plain stderr when `VIGIL_SERVER_URL` contains `$HOME` or credential files are missing.
- In `--heartbeat` startup, if `!process.env.INVOCATION_ID && !process.env.JOURNAL_STREAM`, log the single-line systemd notice to stderr.

- [ ] **Step 5: Run targeted tests to verify they pass**

Run: `npx vitest run server/companion-adapter.test.mjs`
Expected: PASS

- [ ] **Step 6: Commit Task 2**

```bash
git add server/companion-mcp.mjs server/companion-adapter.test.mjs
git commit -m "feat(companion-adapter): add headless SSE push, emergency state file, hook, and doctor"
```

---

### Task 3: Bootstrap calibration, idempotent `install-service.sh`, `vigil-doctor` & silent anti-backoff `watchdog.sh`

**Files:**
- Modify: `server/companion-bootstrap.sh`
- Test: `server/connection.test.mjs`

**Interfaces:**
- Consumes: `--doctor` and `VIGIL_EMERGENCY_STATE_FILE` / `VIGIL_EMERGENCY_HOOK` / `VIGIL_PROXY_FILE` from Task 2.
- Produces in `~/.vigil-companion/`:
  - `vigil.env` containing `VIGIL_EMERGENCY_STATE_FILE='${DIR}/emergency-state.json'` (plus commented `# VIGIL_PROXY_FILE=` and `# VIGIL_EMERGENCY_HOOK=`)
  - `vigil-doctor` wrapper (`chmod 700`)
  - `watchdog.sh` silent anti-backoff script (`chmod 700`) supporting optional `--strict-exit`
  - Idempotent self-calibrating `install-service.sh` supporting optional `--restart`

- [ ] **Step 1: Write failing tests in `server/connection.test.mjs`**

Add tests checking the rendered bootstrap script and generated scripts (and executing them in temp dirs with stubbed `systemctl`/`node` where available on POSIX, or validating script structure + executing via Git Bash/`sh` when available):
- `companion-bootstrap.sh` and generated scripts contain no `\r` (LF only).
- `install-service.sh` root safety checks cover `vigil-doctor`, `watchdog.sh`, and configured existing `VIGIL_PROXY_FILE` / `VIGIL_EMERGENCY_HOOK`.
- `install-service.sh` normalizes CRLF in `vigil.env` (`0o600`), expands `$HOME/` and `${HOME}/` in path variables to resolved absolute `$HOME_DIR`, and warns (without echoing credentials) if `VIGIL_PROXY_FILE` is multiline or contains `user:pass@`.
- `install-service.sh` skips restart when unit text matches and `systemctl is-active --quiet vigil-companion.service` returns 0; forces restart when `--restart` is passed.
- `watchdog.sh`:
  - Is completely silent and makes zero `vigil-call` requests when service is active, `streamState === 'connected'`, `pending === null`.
  - Prints pending summary (without calling `emergency_decide`) when `pending != null`.
  - When service is inactive, appends Asia/Shanghai timestamp, `hostname`, boot time (`uptime -s` or `/proc/stat` fallback), and reason to `${VIGIL_REPLACEMENT_LOG:-$DIR/vm-replacement-log.md}`, invokes `install-service.sh`, verifies `is-active`.
  - When `emergency-state.json` is stale/disconnected/missing, throttles fallback `vigil-call '{"action":"emergency_inbox"}'` using `$DIR/.last-inbox-probe` (≥30s cooldown), prints unknown status on timeout/failure, and exits `0` by default (exits non-zero only with `--strict-exit` on recovery failure).

- [ ] **Step 2: Run targeted tests to verify they fail**

Run: `npx vitest run server/connection.test.mjs`
Expected: FAIL on missing calibration, idempotency, `vigil-doctor`, and `watchdog.sh`.

- [ ] **Step 3: Update `server/companion-bootstrap.sh`**

- Add `VIGIL_EMERGENCY_STATE_FILE='${DIR}/emergency-state.json'` and commented optional placeholders to `vigil.env`.
- Emit `vigil-doctor` (`chmod 700`) clearing inherited token/join env and invoking `companion-mcp.mjs --doctor`.
- Update `install-service.sh`:
  - Extend `safe_root_file` loop to include `vigil-doctor`, `watchdog.sh`, and any configured existing `VIGIL_PROXY_FILE`/`VIGIL_EMERGENCY_HOOK` in root mode.
  - Add config calibration helper before unit check: normalize CRLF in `vigil.env` atomically (`chmod 600`), expand `$HOME`/`${HOME}` in `VIGIL_COMPANION_PROFILE_DIR`, `VIGIL_EMERGENCY_STATE_FILE`, `VIGIL_PROXY_FILE`, `VIGIL_EMERGENCY_HOOK`, validate `VIGIL_PROXY_FILE` (non-empty single line, warn on `user:pass@` without echoing URL).
  - Add `--restart` flag; compare generated unit text with existing unit and check `is-active --quiet` before deciding to rewrite/restart; verify `is-active --quiet` after start/restart; apply same liveness check to `watch.pid` fallback.
- Emit `watchdog.sh` (`chmod 700`) implementing the 5-second silent local polling hook template with replacement logging, `node -e` parsing of `emergency-state.json`, 30s-throttled `emergency_inbox` fallback, and default `exit 0` (optional `--strict-exit`).

- [ ] **Step 4: Run targeted tests to verify they pass**

Run: `npx vitest run server/connection.test.mjs`
Expected: PASS

- [ ] **Step 5: Commit Task 3**

```bash
git add server/companion-bootstrap.sh server/connection.test.mjs
git commit -m "feat(bootstrap): add idempotent install-service calibration, vigil-doctor, and watchdog.sh"
```

---

### Task 4: Desktop `machineAcks` passthrough, persistent offline duration, three-stage emergency UI & Dev preview

**Files:**
- Modify: `electron/sync.ts`
- Modify: `src/engine/companionView.ts`
- Modify: `src/components/CompanionPanel.tsx`
- Modify: `src/components/EmergencyModal.tsx`
- Modify: `src/components/DevAssistantPreview.tsx`
- Test: `src/engine/companionView.test.ts`
- Test: `src/components/EmergencyModal.test.ts`
- Test: `server/security-hardening.test.mjs` (or new `electron/sync.emergency.test.ts` — prefer placing alongside existing `electron/` test conventions)

**Interfaces:**
- Consumes: `EmergencyMachineAck`, `EmergencyState.machineAcks`, `COMPANION_EMERGENCY_MAX_ACKS`, persisted `peer.lastSeen`.
- Produces:
  - `electron/sync.ts` `mergeLocalTrustState()` attaches validated display-only `machineAcks` on `snap.emergency` when local `phase === 'waiting' && !receivedAt && rawSnap.emergency?.requestId === local.requestId`.
  - `companionLastSeen()` returns `已配对，尚未收到通信` when `lastSeen` is undefined, and `心跳中断 X 秒/分钟/小时` when offline (`>= COMPANION_ONLINE_WINDOW_MS`).
  - `EmergencyModal.tsx` displays three distinct states for `waiting` matching `machineAcks` by `requestId` only.
  - `DevAssistantPreview.tsx` provides interactive in-memory toggles for offline states and the three emergency delivery stages.

- [ ] **Step 1: Write failing tests**

- In `src/engine/companionView.test.ts`:
  - Assert `companionLastSeen(undefined, now)` returns `label: '已配对，尚未收到通信'`.
  - Assert offline timestamps return `'心跳中断 30 秒'`, `'心跳中断 1 分钟'`, `'心跳中断 5 分钟'`, `'心跳中断 2 小时'`.
  - Assert `companionSummary` with paired offline peers includes the offline interruption duration in `detail` (`心跳中断`), while `pairedCount === 0` keeps `'等待连接'`.
- In `src/components/EmergencyModal.test.ts`:
  - `waiting` with no matching `machineAcks`: renders `申请已提交 · 等待送达助手机器` and states countdown has not started.
  - `waiting` with matching `machineAcks` (matching `requestId` even with **different** `startedAt`) and no `receivedAt`: renders `助手机器已收到 · 等待助手本人确认收件`, shows peer name, states **尚未开始 60 秒计时**, does NOT render countdown ring.
  - `waiting` with `receivedAt > 0`: continues to render `外部助手 已收件 · 等待审批` and countdown ring.
- Add a focused test for `sanitizeMachineAcks(localEmergency, rawEmergency)` (exported helper used by `mergeLocalTrustState` in `electron/sync.ts`): rejects spoofed `phase: 'approved'`, drops mismatched `requestId`, drops invalid field types, caps length at `COMPANION_EMERGENCY_MAX_ACKS`, and returns `undefined` when local `phase !== 'waiting'` or `receivedAt > 0`.

- [ ] **Step 2: Run targeted tests to verify they fail**

Run: `npx vitest run src/engine/companionView.test.ts src/components/EmergencyModal.test.ts`
Expected: FAIL on old labels and missing `machineAcks` waiting state.

- [ ] **Step 3: Implement `mergeLocalTrustState()` `machineAcks` passthrough in `electron/sync.ts`**

Extract a pure helper `attachDisplayMachineAcks(local, raw)` and call it inside `mergeLocalTrustState()` immediately after `snap.emergency = { ...this.trustStore.data.emergency }`. Validate `raw.requestId === local.requestId`, `local.phase === 'waiting' && !local.receivedAt`, array length ≤ `COMPANION_EMERGENCY_MAX_ACKS`, and per-item `peerId` (string), `ackedAt` (finite positive number), `requestId` (matching string), `startedAt` (finite non-negative number), optional `peerName` (truncated string ≤64). Never copy any other field from `raw`.

- [ ] **Step 4: Update `src/engine/companionView.ts`, `src/components/CompanionPanel.tsx`, and `src/components/EmergencyModal.tsx`**

- Update `companionLastSeen()` and `companionSummary()` copy to match spec Section 6.7 (`已配对，尚未收到通信` / `心跳中断 X 分钟`).
- Verify `CompanionPanel.tsx` displays `presence.label` cleanly (no redundant stale fallback text).
- Update `EmergencyModal.tsx` to match `emergency.machineAcks` by `requestId` only and render the three exact stages from Section 6.7.

- [ ] **Step 5: Add interactive simulation controls in `src/components/DevAssistantPreview.tsx`**

In-memory only (zero network, zero real credentials):
- Toggle demo peer presence: `在线` / `心跳中断 5 分钟` / `已配对尚无通信`.
- Toggle demo emergency delivery state reusing `EmergencyModal` (or its exact labels): `等待送达` / `助手机器已收到（未计时）` / `助手已收到（60 秒审批中）`.

- [ ] **Step 6: Run targeted tests to verify they pass**

Run: `npx vitest run src/engine/companionView.test.ts src/components/EmergencyModal.test.ts`
Expected: PASS

- [ ] **Step 7: Commit Task 4**

```bash
git add electron/sync.ts src/engine/companionView.ts src/components/CompanionPanel.tsx src/components/EmergencyModal.tsx src/components/DevAssistantPreview.tsx src/engine/companionView.test.ts src/components/EmergencyModal.test.ts
git commit -m "feat(ui): distinguish machine ack vs assistant receive and show offline duration"
```

---

### Task 5: Prompt contract, exploration catalog, documentation sync & full verification

**Files:**
- Modify: `server/companion.mjs` (`bootstrapPrompt` only)
- Modify: `server/mcp-rpc.mjs` (`instructions` and `decision` description only)
- Modify: `src/engine/exploration.ts`
- Modify: `docs/LOCAL_GUARDIAN.md`
- Modify: `docs/GUARDIAN_CHECKLIST.md`
- Modify: `docs/PRIVACY.md`
- Modify: `README.md`
- Modify: `README_EN.md`
- Test: `server/prompt-contract.test.mjs`

**Interfaces:**
- Consumes: Final behavior and exact names from Tasks 1–4 (`vigil-doctor`, `watchdog.sh`, `emergency-state.json`, `VIGIL_EMERGENCY_HOOK`, `emergency_ack` HTTP-only, `ack` ≠ `receive`).

- [ ] **Step 1: Update `server/prompt-contract.test.mjs` with new failing contract assertions**

Assert:
- `COMPANION_ACTIONS` and `adapterTools[0].inputSchema.properties.action.enum` do **NOT** include `'emergency_ack'`.
- `bootstrapPrompt`, `instructions`, and `companionSetupPrompt` / `introductions.emergency` reflect: `vigil-doctor`, `watchdog.sh`, `emergency-state.json`, `ack` (助手机器已收到) ≠ `receive` (助手已收到，开始 60 秒计时), and 5s hook / anti-backoff guidance.

- [ ] **Step 2: Run contract test to verify it fails**

Run: `npx vitest run server/prompt-contract.test.mjs`
Expected: FAIL on missing prompt/exploration tokens.

- [ ] **Step 3: Update prompts, exploration catalog, and docs**

- `server/companion.mjs` `bootstrapPrompt`: mention `vigil-doctor`, `watchdog.sh` (5s hook primary, 5m cron fallback, exit 0), `emergency-state.json`, `VIGIL_EMERGENCY_HOOK`, and `ack` ≠ `receive`.
- `server/mcp-rpc.mjs`: clarify in `instructions` and `decision.description` that headless `--heartbeat` sends `ack` (助手机器已收到, does not start timer) while only the assistant itself sends `receive` (开始 60 秒计时).
- `src/engine/exploration.ts`: update `companionSetupPrompt`, `introductions.emergency`, and search keywords (`看门狗`, `换代`, `doctor`, `自检`, `心跳`, `离线`, `ack`).
- Update `docs/LOCAL_GUARDIAN.md`, `docs/GUARDIAN_CHECKLIST.md`, `docs/PRIVACY.md`, `README.md`, and `README_EN.md` concisely and accurately per spec Section 6.8.

- [ ] **Step 4: Run full verification suite**

Run:
- `npx vitest run server/prompt-contract.test.mjs`
- `npm test`
- `npm run build:web`
- `npm run check:hygiene`
- `git diff --check`

Expected: All pass with exit code `0`.

- [ ] **Step 5: Commit Task 5**

```bash
git add server/companion.mjs server/mcp-rpc.mjs src/engine/exploration.ts docs/LOCAL_GUARDIAN.md docs/GUARDIAN_CHECKLIST.md docs/PRIVACY.md README.md README_EN.md server/prompt-contract.test.mjs
git commit -m "docs(companion): sync watchdog, doctor, and machine ack prompts and guides"
```

---

## Self-Review Check

- **Spec coverage**: Sections 6.1–6.8 mapped to Tasks 1–5 with zero uncovered requirements (including the 23:43 5-second hook update and builder-check fixes for `electron/sync.ts`, `requestId`-only UI matching, `store.getClientSnapshot()`, and `notifyEmergency()` on `receive` / `tick()` / revoke-all).
- **Review Focus**: All 5 high-risk failure modes have explicit assertions in Tasks 1, 2, 3, and 4.
- **Type consistency**: `EmergencyMachineAck`, `machineAcks`, `recordCompanionEmergencyAck`, `emergency_ack`, `emergency_clear`, `VIGIL_EMERGENCY_STATE_FILE`, `VIGIL_EMERGENCY_HOOK`, `streamState`, `hookRanAt`, `ackedAt` match identically across every task.
- **No placeholders**: Every file path, signature, test assertion, and commit command is concrete.
