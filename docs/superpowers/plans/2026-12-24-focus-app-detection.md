# 专注目标的预期应用与网站校验 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let goals optionally reference a rule app group and expected website domains, auto-pause a focus round when the foreground leaves them (or the machine locks/suspends), auto-resume when back in range, and expose those fields to external assistants for their own goals.

**Architecture:** Pure TS/JS modules own expectation resolution, foreground classification, the grace/device state machine, and timer hold transitions; Electron main samples foreground and system power events and pushes timestamped events; React applies them to the existing timer and displays status. Server goal-inbox/companion surfaces carry the new fields and one new action while preserving ownership, revisions, idempotency, and the existing goal inbox allowlist.

**Tech Stack:** TypeScript + React + Vite, Electron main/preload, Vitest, zero-dependency Node server, Python Playwright browser smoke scripts.

**Spec:** `docs/superpowers/specs/2026-12-24-focus-app-detection-design.md`

## Global Constraints

- No new npm dependencies and no changes to native watcher, packaging, updater, or admin/packaged security paths.
- Constants live once in `server/limits.js`: `FOCUS_OFF_TARGET_GRACE_MS = 15000`, `GOAL_EXPECTED_MAX_DOMAINS = 16`, `GOAL_EXPECTED_DOMAIN_MAX_LENGTH = 253`, `GOAL_EXPECTED_APP_GROUP_MAX_LENGTH = 64`, `FOCUS_EXPECTED_MAX_DOMAINS = 64`, `FOCUS_EXPECTED_MAX_PROCESSES = 300`, `GOAL_VERSIONS_MAX_BYTES = 256 * 1024`.
- Goal fields: `expectedAppGroupId?: string`, `expectedDomains?: string[]`; app group stores only `apps` processes (browsers never matched by process; browser time matches domains with subdomains via `domainMatches`).
- Grace rule: only continuous off-target samples accumulate 15s; `match`, `neutral`, or `unavailable` breaks the streak and resumes if paused. Grace interval itself counts as valid time.
- Lock/suspend is unified into `Timer.autoPaused: 'offTarget' | 'device'`; no separate `devicePaused` banner/`gt-resume`; unlock resumes when foreground is match/neutral/unavailable (or always when no expectation is active) and stays paused on offTarget without a new grace.
- Privacy mode: matching remains local; events shown to the renderer omit process/host names; no new persisted per-app/per-domain focus history.
- External assistants: read/write only their own goals; user-added children under assistant goals are not projected; `expectedAppGroups` catalog exposes only `{id, label}`; new action `set_goal_expectation`; existing request fingerprints and receipts for requests without new fields stay unchanged.
- UI text is Chinese, matches the design copy, and every new user-facing entry has a desktop and dev-preview simulation path, an exploration/Ctrl+K catalog entry, and docs.
- Run `npm test`, `npm run build:web`, `npm run check:hygiene`, and `git diff --check` before handoff; never claim unrun browser/desktop checks.

## Review Focus

1. Mid-round expectation/member changes: membership changes must recompute canonical sets and never leave the timer stuck auto-paused; field/rule/assistant edits must not change an active round.
2. Lock/suspend races: starting or `autoStartNext` while locked, duplicate `lock-screen`+`suspend`, unlock into off-target/unavailable, manual pause before lock, and deadline passing while locked.
3. Missing/oversized expectations and watcher loss: must disable verification with a warning or continue counting, never trap the user or pause spuriously.
4. Assistant boundaries: user-added child under an assistant goal, other assistant/user goal, unknown app group, stale revision, duplicate request id, oversized `goal_versions` degradation.
5. Privacy/ownership of IPC: token/PID cleanup on reload, stale token events ignored, names stripped in privacy mode, orb summary only forwards safe enum values.

---

### Task 1: Shared constants, validation, expectation resolver and foreground evaluator

**Files:**
- Modify: `server/limits.js`
- Create: `server/goal-expectation.js`
- Modify: `src/types.ts`
- Create: `src/engine/focusExpectation.ts`
- Test: `src/engine/focusExpectation.test.ts`

**Interfaces:**
- Produces in `server/limits.js`: the seven constants listed in Global Constraints.
- Produces in `src/types.ts`: `FocusTask.expectedAppGroupId?: string; FocusTask.expectedDomains?: string[]; type AutoPauseReason = 'offTarget' | 'device';`
- Produces in `server/goal-expectation.js`:
  - `cleanExpectedAppGroupId(raw: unknown): string | undefined` (null/undefined/empty → undefined; non-string/control chars/>64 chars throws `Error('应用组编号无效')`).
  - `cleanExpectedDomains(raw: unknown): string[] | undefined` (null/undefined/empty array → undefined; non-array or >16 raw items or invalid host/>253 chars throws `Error('请输入 1–16 个有效域名')`; uses `normalizeDomainList`, sorted unique).
- Produces in `src/engine/focusExpectation.ts`:
  - `interface ResolvedExpectation { active: boolean; processes: string[]; domains: string[]; groupLabels: string[]; missingGroups: string[]; tooLarge: boolean; key: string }`
  - `interface ForegroundInput { watcherReady: boolean; process: string; host: string | null; self: boolean }`
  - `type ExpectationVerdict = { kind: 'match' | 'neutral' | 'unavailable' } | { kind: 'offTarget'; reason: 'app' | 'browser' | 'browser-unknown' }`
  - `resolveExpectation(members: Array<Pick<FocusTask, 'expectedAppGroupId' | 'expectedDomains'>>, policy: Pick<PolicyConfig, 'appGroups'> | null | undefined): ResolvedExpectation`
  - `evaluateForeground(expected: Pick<ResolvedExpectation, 'active' | 'processes' | 'domains'>, input: ForegroundInput): ExpectationVerdict`

- [ ] **Step 1: Write failing tests in `src/engine/focusExpectation.test.ts`**

Cover with these named tests and assertions (import policy helpers through `./policy`):

```ts
it('unions member expectations, filters browser/system apps, normalizes domains and records missing groups', () => {
  const r = resolveExpectation(
    [{ expectedAppGroupId: 'study' }, { expectedDomains: ['https://www.mooc.example/a', 'docs.example'] }],
    { appGroups: [{ id: 'study', label: '学习工具', apps: ['Code.exe', 'chrome', 'explorer'], start: '00:00', end: '00:00', minutes: 30, usedMinutes: 0, color: '#000' }] },
  );
  expect(r).toMatchObject({ active: true, processes: ['code'], domains: ['docs.example', 'mooc.example'], groupLabels: ['学习工具'], missingGroups: [], tooLarge: false });
  expect(resolveExpectation([{ expectedAppGroupId: 'gone' }], { appGroups: [] })).toMatchObject({ active: false, missingGroups: ['gone'] });
  expect(resolveExpectation([{ expectedAppGroupId: 'gone' }, { expectedDomains: ['mooc.example'] }], { appGroups: [] })).toMatchObject({ active: true, missingGroups: ['gone'], domains: ['mooc.example'] });
});

it('disables verification when the round union exceeds process or domain caps, and builds a stable canonical key', () => {
  const many = Array.from({ length: 301 }, (_, i) => `app${i}`);
  expect(resolveExpectation([{ expectedAppGroupId: 'big' }], { appGroups: [{ id: 'big', label: '大组', apps: many, start: '00:00', end: '00:00', minutes: 1, usedMinutes: 0, color: '#000' }] })).toMatchObject({ active: false, tooLarge: true, key: '' });
  const domains = Array.from({ length: 65 }, (_, i) => `site${i}.example`);
  expect(resolveExpectation([{ expectedDomains: domains }], null)).toMatchObject({ active: false, tooLarge: true });
  const a = resolveExpectation([{ expectedDomains: ['b.example', 'a.example'] }], null);
  const b = resolveExpectation([{ expectedDomains: ['a.example', 'b.example'] }], null);
  expect(a.key).toBe(b.key);
});

it('classifies unavailable, neutral, browser domain and non-browser process cases', () => {
  const expected = { active: true, processes: ['code'], domains: ['mooc.example'] };
  expect(evaluateForeground(expected, { watcherReady: false, process: 'code', host: null, self: false })).toEqual({ kind: 'unavailable' });
  expect(evaluateForeground(expected, { watcherReady: true, process: 'unknown', host: null, self: false })).toEqual({ kind: 'unavailable' });
  expect(evaluateForeground(expected, { watcherReady: true, process: 'code', host: null, self: true })).toEqual({ kind: 'neutral' });
  expect(evaluateForeground(expected, { watcherReady: true, process: 'explorer', host: null, self: false })).toEqual({ kind: 'neutral' });
  expect(evaluateForeground(expected, { watcherReady: true, process: 'code', host: null, self: false })).toEqual({ kind: 'match' });
  expect(evaluateForeground(expected, { watcherReady: true, process: 'chrome', host: 'sub.mooc.example', self: false })).toEqual({ kind: 'match' });
  expect(evaluateForeground(expected, { watcherReady: true, process: 'chrome', host: 'bilibili.com', self: false })).toEqual({ kind: 'offTarget', reason: 'browser' });
  expect(evaluateForeground(expected, { watcherReady: true, process: 'chrome', host: null, self: false })).toEqual({ kind: 'offTarget', reason: 'browser-unknown' });
  expect(evaluateForeground(expected, { watcherReady: true, process: 'steam', host: null, self: false })).toEqual({ kind: 'offTarget', reason: 'app' });
});
```

- [ ] **Step 2: Run tests to confirm failure**

Run: `npx vitest run src/engine/focusExpectation.test.ts`
Expected: FAIL because the modules/constants do not exist.

- [ ] **Step 3: Implement constants, validation and pure module**

In `server/goal-expectation.js` import `normalizeDomainList`, `isValidDomainHost`, `extractHostname` from `./policy.js`; keep helper pure and throw Chinese `Error` messages on invalid input. In `src/engine/focusExpectation.ts` import `PROTECTED_SYSTEM_PROCS`, `RECOGNIZED_BROWSERS`, `normalizeProcessName`, `domainMatches`, `extractHostname` from `./policy`, and `cleanExpected...` from `../../server/goal-expectation.js`; filter browsers/system processes out of `processes`, sort arrays, compute `key = active ? JSON.stringify({ processes, domains }) : ''`. Treat `expected.active === false` in `evaluateForeground` as `{ kind: 'unavailable' }`.

- [ ] **Step 4: Run tests and typecheck**

Run: `npx vitest run src/engine/focusExpectation.test.ts` and `npx tsc --noEmit`
Expected: tests pass and no type errors (tasks later will reference new fields).

- [ ] **Step 5: Commit**

```bash
git add server/limits.js server/goal-expectation.js src/types.ts src/engine/focusExpectation.ts src/engine/focusExpectation.test.ts
git commit -m "feat: add goal expectation resolver and foreground evaluator"
```

---

### Task 2: Presence state machine for grace, tokens, neutral/unavailable and device pause

**Files:**
- Modify: `src/types.ts`
- Create: `src/engine/focusPresence.ts`
- Test: `src/engine/focusPresence.test.ts`

**Interfaces:**
- Add to `src/types.ts`:
```ts
export interface FocusExpectationRequest { processes: string[]; domains: string[] }
export interface FocusPresenceCurrent { process?: string; host?: string }
export type FocusPresenceState = 'inactive' | 'match' | 'neutral' | 'offTargetPending' | 'offTargetPaused' | 'devicePaused' | 'unavailable';
export interface FocusPresenceEvent {
  kind: 'state' | 'pause' | 'resume';
  at: number;
  token: number;
  systemPaused: boolean;
  state?: FocusPresenceState;
  reason?: AutoPauseReason;
  detail?: 'app' | 'browser' | 'browser-unknown';
  pendingSince?: number;
  current?: FocusPresenceCurrent;
}
export interface FocusPresenceSnapshot {
  token: number; at: number; systemPaused: boolean; state: FocusPresenceState;
  reason?: AutoPauseReason; detail?: 'app' | 'browser' | 'browser-unknown';
  pendingSince?: number; current?: FocusPresenceCurrent;
}
```
- Produces in `src/engine/focusPresence.ts`:
```ts
export class FocusPresenceMachine {
  constructor(options?: { graceMs?: number });
  register(expected: FocusExpectationRequest | null, at: number): FocusPresenceSnapshot;
  systemChanged(paused: boolean, at: number, privacy: boolean): FocusPresenceEvent[];
  sample(input: ForegroundInput & { at: number; privacy: boolean }): FocusPresenceEvent[];
  getSnapshot(at: number, privacy: boolean): FocusPresenceSnapshot;
}
```

- [ ] **Step 1: Write failing tests in `src/engine/focusPresence.test.ts`**

Tests to write and assertions:

```ts
it('accumulates only continuous off-target samples and pauses at offSince + grace', () => {
  const m = new FocusPresenceMachine({ graceMs: 15000 });
  m.register({ processes: ['code'], domains: ['mooc.example'] }, 1000);
  const first = m.sample({ watcherReady: true, process: 'chrome', host: 'bilibili.com', self: false, at: 2000, privacy: false });
  expect(first).toContainEqual(expect.objectContaining({ kind: 'state', state: 'offTargetPending', pendingSince: 2000, detail: 'browser', current: { process: 'chrome', host: 'bilibili.com' } }));
  expect(m.sample({ watcherReady: true, process: 'chrome', host: 'bilibili.com', self: false, at: 16999, privacy: false }).some(e => e.kind === 'pause')).toBe(false);
  const paused = m.sample({ watcherReady: true, process: 'chrome', host: 'bilibili.com', self: false, at: 17000, privacy: false });
  expect(paused).toEqual([expect.objectContaining({ kind: 'pause', reason: 'offTarget', at: 17000, state: 'offTargetPaused', detail: 'browser' })]);
});

it('neutral, unavailable and match break the streak and resume a paused round at sample time', () => {
  const m = new FocusPresenceMachine({ graceMs: 15000 });
  m.register({ processes: ['code'], domains: [] }, 0);
  m.sample({ watcherReady: true, process: 'steam', host: null, self: false, at: 1000, privacy: false });
  expect(m.sample({ watcherReady: true, process: 'code', host: null, self: false, at: 5000, privacy: false }).some(e => e.kind === 'state' && e.state === 'match')).toBe(true);
  m.sample({ watcherReady: true, process: 'steam', host: null, self: false, at: 6000, privacy: false });
  expect(m.sample({ watcherReady: true, process: 'steam', host: null, self: false, at: 21000, privacy: false }).some(e => e.kind === 'pause')).toBe(true);
  expect(m.sample({ watcherReady: true, process: 'code', host: null, self: false, at: 22000, privacy: false })).toContainEqual(expect.objectContaining({ kind: 'resume', at: 22000, state: 'match' }));
});

it('device pause suppresses off-target and unlock resumes or stays paused based on current foreground', () => {
  const m = new FocusPresenceMachine({ graceMs: 15000 });
  m.register({ processes: ['code'], domains: [] }, 0);
  expect(m.systemChanged(true, 1000, false)).toEqual([expect.objectContaining({ kind: 'pause', reason: 'device', systemPaused: true })]);
  expect(m.sample({ watcherReady: true, process: 'steam', host: null, self: false, at: 2000, privacy: false }).some(e => e.kind === 'pause' && e.reason === 'offTarget')).toBe(false);
  expect(m.systemChanged(false, 3000, false)).toEqual([]); // waiting for first sample
  const stay = m.sample({ watcherReady: true, process: 'steam', host: null, self: false, at: 4000, privacy: false });
  expect(stay).toContainEqual(expect.objectContaining({ kind: 'state', state: 'offTargetPaused', reason: 'offTarget', systemPaused: false }));
  expect(stay.some(e => e.kind === 'resume')).toBe(false);
  expect(m.sample({ watcherReady: true, process: 'code', host: null, self: false, at: 5000, privacy: false })).toContainEqual(expect.objectContaining({ kind: 'resume', at: 5000, state: 'match' }));
});

it('unlock without an active expectation emits resume immediately; privacy strips current; new register rotates token', () => {
  const m = new FocusPresenceMachine({ graceMs: 15000 });
  m.register(null, 0);
  m.systemChanged(true, 1000, false);
  expect(m.systemChanged(false, 2000, false)).toContainEqual(expect.objectContaining({ kind: 'resume', at: 2000, state: 'inactive' }));
  m.register({ processes: ['code'], domains: [] }, 3000);
  const hidden = m.sample({ watcherReady: true, process: 'code', host: null, self: false, at: 4000, privacy: true });
  expect(JSON.stringify(hidden)).not.toContain('code');
  const before = m.getSnapshot(4000, false).token;
  m.register({ processes: ['code'], domains: [] }, 5000);
  expect(m.getSnapshot(5000, false).token).toBeGreaterThan(before);
});
```

Also add tests for: registration while system paused yields `state: 'devicePaused'` / snapshot `systemPaused: true`; `unavailable` pauses suppression and resumes paused timer; a paused round receiving `systemChanged(true)` emits a device pause and later unlock-to-offTarget switches to `offTargetPaused`.

- [ ] **Step 2: Run and confirm failure**

Run: `npx vitest run src/engine/focusPresence.test.ts`
Expected: FAIL (class missing).

- [ ] **Step 3: Implement `FocusPresenceMachine`**

State: `expected`, `token`, `offSince`, `paused: 'offTarget' | 'device' | null`, `systemPaused`, `awaitingUnlock`, `lastState`, `lastCurrent`, `lastDetail`. `register` increments token, resets streak/pause/awaitingUnlock, returns snapshot where state is `systemPaused ? 'devicePaused' : 'inactive'`. `systemChanged(true, at, privacy)` sets systemPaused, clears offSince/awaitingUnlock, and emits a single `{kind:'pause', reason:'device', state:'devicePaused', at, token, systemPaused:true, current?}`; avoid duplicate if already `systemPaused`. `systemChanged(false, at, privacy)` clears systemPaused; if no active expected emits `{kind:'resume', state:'inactive', at, token:0, systemPaused:false}` else sets `awaitingUnlock = true` and returns `[]`. `sample` emits `current` only when `privacy === false` (normalized process; host only when present), evaluates expected only when active, handles awaitingUnlock (match/neutral/unavailable → resume; offTarget → state reason offTarget, stay paused), otherwise follows the tests and design transition table. New expectation token makes old-token pause/resume consumers ignore stale events; keep token in every event.

- [ ] **Step 4: Run tests**

Run: `npx vitest run src/engine/focusPresence.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/types.ts src/engine/focusPresence.ts src/engine/focusPresence.test.ts
git commit -m "feat: add focus presence grace and device state machine"
```

---

### Task 3: Timer auto-pause transitions and orb summary

**Files:**
- Modify: `src/engine/focusTimer.ts`
- Modify: `src/engine/launcher.ts`
- Test: `src/engine/focusTimer.test.ts`, `electron/launcher.test.ts`

**Interfaces:**
- `Timer` adds `autoPaused?: AutoPauseReason`.
- `src/engine/focusTimer.ts` exports:
  - `autoPauseTimer(timer: Timer, reason: AutoPauseReason, at: number, durations?: TimerDurations): Timer`
  - `autoResumeTimer(timer: Timer, at: number, durations?: TimerDurations): Timer`
- `launcherSummary` keeps `timer.autoPaused` only when it is `'offTarget'` or `'device'`.

- [ ] **Step 1: Write failing timer tests in `src/engine/focusTimer.test.ts`**

Add tests asserting:
```ts
it('auto-pauses pomodoro, ignores start while held, preserves remaining time and resumes at event timestamp', () => {
  const cfg = { ...DEFAULT_TIMER_DURATIONS };
  let t = changeTimer(freshTimer('focus', cfg), 'start', 1000, cfg);
  t = autoPauseTimer(t, 'offTarget', 61000, cfg);
  expect(t).toMatchObject({ autoPaused: 'offTarget', endsAt: 0 });
  expect(secondsLeft(t, 90000)).toBe(1440);
  expect(changeTimer(t, 'start', 70000, cfg)).toBe(t);
  const resumed = autoResumeTimer(t, 70000, cfg);
  expect(resumed.autoPaused).toBeUndefined();
  expect(resumed.endsAt).toBe(70000 + 1440 * 1000);
  expect(secondsLeft(resumed, 70000 + 1440 * 1000)).toBe(0);
});

it('upgrades/downgrades auto pause reason without changing frozen elapsed, and clears on manual actions', () => {
  const cfg = { ...DEFAULT_TIMER_DURATIONS };
  let flow = changeTimer(freshFlow(), 'start', 1000, cfg);
  flow = autoPauseTimer(flow, 'offTarget', 31000, cfg);
  expect(elapsedFocusMs(flow, 99000)).toBe(30000);
  expect(autoPauseTimer(flow, 'device', 40000, cfg)).toMatchObject({ autoPaused: 'device' });
  expect(elapsedFocusMs(autoPauseTimer(flow, 'device', 40000, cfg), 99000)).toBe(30000);
  const resumed = autoResumeTimer(autoPauseTimer(flow, 'device', 40000, cfg), 130000, cfg);
  expect(elapsedFocusMs(resumed, 160000)).toBe(60000);
  expect(changeTimer(flow, 'reset', 40000, cfg)).toEqual(freshFlow());
  expect(changeTimer(flow, 'finish', 40000, cfg)).toMatchObject({ elapsedMs: 30000 });
  expect(changeTimer(flow, 'finish', 40000, cfg).autoPaused).toBeUndefined();
});

it('does nothing for manual paused timers, completes due deadlines, and keeps launcher summary safe', () => {
  const cfg = { ...DEFAULT_TIMER_DURATIONS };
  const running = changeTimer(freshTimer('focus', cfg), 'start', 1000, cfg);
  const manual = changeTimer(running, 'pause', 6000, cfg);
  expect(autoPauseTimer(manual, 'offTarget', 7000, cfg)).toBe(manual);
  expect(autoResumeTimer(manual, 7000, cfg)).toBe(manual);
  const deadline = changeTimer(deadlineTimer(100000, 1000), 'start', 1000, cfg);
  const held = autoPauseTimer(deadline, 'device', 11000, cfg);
  expect(timerDue(held, 100000)).toBe(true);
  expect(autoResumeTimer(held, 100000, cfg).autoPaused).toBeUndefined();
  expect(launcherSummary({ ...baseLauncherState, timer: { ...freshTimer('focus'), autoPaused: 'offTarget' } })?.timer.autoPaused).toBe('offTarget');
  expect(launcherSummary({ ...baseLauncherState, timer: { ...freshTimer('focus'), autoPaused: 'bad' as never } })?.timer.autoPaused).toBeUndefined();
});
```
Use an existing launcher fixture shape from `electron/launcher.test.ts` for `baseLauncherState`.

- [ ] **Step 2: Run and confirm failure**

Run: `npx vitest run src/engine/focusTimer.test.ts electron/launcher.test.ts`
Expected: FAIL (functions missing).

- [ ] **Step 3: Implement timer functions and launcher whitelist**

`autoPauseTimer`: if timer already autoPaused, return `{...timer, autoPaused: reason}`; if timerDue or no progress or manual paused (no `endsAt`/`activeSince`), return timer unchanged; otherwise use the existing pause math (`changeTimer(timer, 'pause', at, durations)`) and set `autoPaused: reason`. `autoResumeTimer`: only if `timer.autoPaused`; if `timerDue` return `{...timer, autoPaused: undefined}`; else clear field and apply existing start math at `at`. Update `changeTimer` so `'start'` is a no-op when `timer.autoPaused` exists and `'pause' | 'finish' | 'reset'` and mode/style switches clear `autoPaused`; `advanceTimer` next timers never carry it. Forward valid `autoPaused` in `launcherSummary`.

- [ ] **Step 4: Run tests**

Run: `npx vitest run src/engine/focusTimer.test.ts electron/launcher.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/engine/focusTimer.ts src/engine/focusTimer.test.ts src/engine/launcher.ts electron/launcher.test.ts
git commit -m "feat: model off-target and device auto pause in timer"
```

---

### Task 4: Goal tree edit, history and local assistant event application

**Files:**
- Modify: `src/engine/goalTree.ts`
- Modify: `src/engine/goals.ts`
- Modify: `src/types.ts`
- Test: `src/engine/goalTree.test.ts`, `src/engine/goals.test.ts`

**Interfaces:**
- `goalTree.Patch` includes `expectedAppGroupId` and `expectedDomains`; `goalTree.changeTree` `edit` validates via `cleanExpectedAppGroupId` / `cleanExpectedDomains` (present key with empty value clears/deletes the field from the task; invalid value throws before mutating state).
- `GoalEvent.action` adds `'set_goal_expectation'`; `GoalEvent` adds `expectedAppGroupId?: string; expectedDomains?: string[]`; `GoalSuggestion` adds the same optional fields.
- `goals.applyEvent` handles expectation fields on `add_goal`/`append_goal` rows and applies `set_goal_expectation` (ownership via existing `ownsNode`, version via `baseRevision`, replaces/deletes fields, records label `'设置预期应用与网站'`, only records when changed).

- [ ] **Step 1: Write failing tests**

In `src/engine/goalTree.test.ts` add a test that edits `expectedAppGroupId: 'study'` and `expectedDomains: ['https://www.Mooc.example/a']`, expects stored `['mooc.example']`, then edits with empty strings/arrays and expects object keys absent; invalid domain throws; unrelated `{ name }` edit and `move` preserve both fields; `rollbackItems(goal, version, true)` restores expectations, `false` keeps current expectations; splitting does not copy expectations.

In `src/engine/goals.test.ts` add tests using `updateGoals(state, { type:'receive', ... })`:
- `add_goal` rows with expectations create fields on tasks.
- `set_goal_expectation` by peer updates its own root/subitem, marks unread/version; wrong peer, wrong `baseRevision`, or user-created child under peer root does not change state.
- replacing omits/clears fields; `rename_goal`, `schedule_goal`, `move_goal`, `toggle` preserve fields; rollback restores old expectations.

Core snippet:
```ts
const ev = { action: 'set_goal_expectation' as const, goalId, peerId: 'p', actor: '助手', at: now, seq: 1,
  baseRevision: 1, expectedAppGroupId: 'study', expectedDomains: ['mooc.example'] };
updateGoals(state, { type: 'receive', batch: { stream: 's', events: [ev] } }, now);
expect(activeTasks(state).find(t => t.id === goalId)).toMatchObject({ expectedAppGroupId: 'study', expectedDomains: ['mooc.example'] });
```

- [ ] **Step 2: Run and confirm failure**

Run: `npx vitest run src/engine/goalTree.test.ts src/engine/goals.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement validation and event handling**

Build a cleaned expectation object for each row (`expectedAppGroupId`/`expectedDomains` only when set) and spread into tasks in `add_goal`/`append_goal`; for `edit`, merge patch then validate/normalize expectation fields and delete keys when cleared; for `set_goal_expectation`, map matching item with replaced fields, then `record(...)` with label. Ensure existing fingerprints/tests unaffected.

- [ ] **Step 4: Run tests**

Run: `npx vitest run src/engine/goalTree.test.ts src/engine/goals.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/engine/goalTree.ts src/engine/goals.ts src/types.ts src/engine/goalTree.test.ts src/engine/goals.test.ts
git commit -m "feat: edit and apply goal expectations locally"
```

---

### Task 5: Goal projection builder and server `goal-inbox` read/write contract

**Files:**
- Create: `src/engine/goalProjection.ts`
- Modify: `src/engine/useGoals.ts`
- Modify: `server/goal-inbox.mjs`
- Modify: `server/companion.mjs` (only the `syncGoalVersions` call)
- Test: `src/engine/goalProjection.test.ts`, `server/goal-inbox.test.mjs`

**Interfaces:**
- In `src/engine/goalProjection.ts`:
```ts
export interface GoalVersionRow {
  goalId: string; rootId: string; revision: number; missingTime: boolean;
  name?: string; parentId?: string; owner?: string;
  expectedAppGroupId?: string; expectedDomains?: string[];
}
export function buildGoalVersionRows(state: GoalState): GoalVersionRow[];
export function fitGoalVersionPayload(rows: GoalVersionRow[], maxBytes?: number): { rows: GoalVersionRow[]; expectationsComplete: boolean };
```
`buildGoalVersionRows` copies the existing `useGoalDelivery` filtering/row fields (only tasks with `t.ownerId` or root with `g.owner`; `owner: t.ownerId ?? g.owner`; includes expectation fields only when present). `fitGoalVersionPayload` measures UTF-8 bytes of `JSON.stringify({ action: 'goal_versions', rows })`; if over limit, strips `expectedDomains` from all rows and sets `expectationsComplete=false`; still over strips both expectation fields (flag remains false).
- `syncGoalVersions(store, rows, expectationsComplete = true)` stores the flag in the WeakMap projection; `list_goals` returns `expectationsComplete: snapshot?.expectationsComplete !== false`, `expectedAppGroups: [{id,label}]`, items with expectation fields, and pending fields/`itemExpectations`.
- `submitGoal`: `fields` allowlist adds expectation names; `parseItems(items, appGroupIds)` validates expectations and existence against current policy; `add_goal`/`append_goal` rows keep them; new action `set_goal_expectation` performs replacement, strict projection ownership (`current.owner === peer.id`), baseRevision, idempotent fingerprint, event (`name: ''`, baseRevision, expected fields), receipt `{ status:'accepted', id, goalId }`; `goal_status(goalId)` returns expectations.
- `readCompanionBody` allows `goal_versions` bodies up to `GOAL_VERSIONS_MAX_BYTES`; non-goal actions keep existing 8 KiB/72 KiB limits. Update both the pre-parse chunk accumulation cap (currently 72 KiB for non-pair) and the post-parse action allowance, and reject malformed/oversized non-goal requests as today.

- [ ] **Step 1: Write failing projection tests in `src/engine/goalProjection.test.ts`**

Assert:
```ts
const state = migrateGoals([], 1);
// add assistant root + assistant child + user child via updateGoals/receive; expect rows only root+assistant child, owner 'peer', expectations included
expect(buildGoalVersionRows(state)).toEqual([
  expect.objectContaining({ goalId: 'g', rootId: 'g', owner: 'peer', expectedAppGroupId: 'study', expectedDomains: ['mooc.example'] }),
  expect.objectContaining({ goalId: 'g:1', rootId: 'g', parentId: 'g', owner: 'peer' }),
]);
const full = buildGoalVersionRows(state);
expect(fitGoalVersionPayload(full, 100000)).toEqual({ rows: full, expectationsComplete: true });
const degraded = fitGoalVersionPayload(full, 80);
expect(degraded.expectationsComplete).toBe(false);
expect(degraded.rows.every(r => !('expectedDomains' in r) && !('expectedAppGroupId' in r))).toBe(true);
```
Also test fallback keeping `expectedAppGroupId` when only domains push over a mid-size limit.

- [ ] **Step 2: Write failing server tests in `server/goal-inbox.test.mjs`**

Add tests (use `store = { state:{ policy:{ appGroups:[{id:'study',label:'学习工具',apps:['code']}] } }, save(){} }`):
- `add_goal` with `items:[{name:'复习',expectedAppGroupId:'study',expectedDomains:['https://www.MOOC.example/a']}]` queues rows with normalized fields; `syncGoalVersions` then `list_goals` returns `{ expectedAppGroups:[{id:'study',label:'学习工具'}], expectationsComplete:true, goals:[{ items:[{ ..., expectedAppGroupId:'study', expectedDomains:['mooc.example'] }] }] }`; `goal_status(goalId)` returns fields; pending add includes `itemExpectations:[{ index:0, expectedAppGroupId:'study', expectedDomains:['mooc.example'] }]`.
- Invalid: unknown group, invalid domain, >16 domains, invalid type, user child not in projection rejected in `add_goal` / `set_goal_expectation` (throws).
- `set_goal_expectation`: requires projection row owned by peer and matching baseRevision; returns accepted and queues one event; replay same id/body returns same receipt; changed body same id throws `编号`; replacing with omissions clears; other peer/other goal/user child throws `自己`/找不到 row; sync/list reflects cleared fields; goalStatus includes.
- `syncGoalVersions` `expectationsComplete=false` returned by `list_goals`; `readCompanionBody` accepts a `goal_versions` body over 8 KiB and under 256 KiB and rejects over 256 KiB with 413; old add/rename fingerprints and receipts for payloads without new fields unchanged.
- `set_goal_expectation` action without goals permission/revoked eventually covered in Task 6 local-guardian tests.

- [ ] **Step 3: Run and confirm failure**

Run: `npx vitest run src/engine/goalProjection.test.ts server/goal-inbox.test.mjs`
Expected: FAIL.

- [ ] **Step 4: Implement projection, server validation and wiring**

Update `useGoalDelivery` to call the new builder/fitter and send `{ action:'goal_versions', rows, ...(expectationsComplete ? {} : { expectationsComplete: false }) }`. Update `server/companion.mjs` `syncGoalVersions(store, input.rows, input.expectationsComplete !== false)`. In `goal-inbox.mjs` keep existing list/history behavior for old requests; use strict helpers for all new fields.

- [ ] **Step 5: Run tests**

Run: `npx vitest run src/engine/goalProjection.test.ts server/goal-inbox.test.mjs src/engine/goals.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/engine/goalProjection.ts src/engine/goalProjection.test.ts src/engine/useGoals.ts server/goal-inbox.mjs server/goal-inbox.test.mjs server/companion.mjs
git commit -m "feat: expose goal expectations through goal inbox projections and actions"
```

---

### Task 6: Assistant protocol surfaces (MCP schema, prompts, stdio adapter, local guardian)

**Files:**
- Modify: `server/mcp-rpc.mjs`
- Modify: `server/companion.mjs`
- Modify: `server/companion-mcp.mjs`
- Modify: `server/local-guardian.mjs`
- Test: `server/prompt-contract.test.mjs`, `server/local-guardian.test.mjs`, `server/connection.test.mjs` (or existing stdio test file)

**Interfaces:**
- `COMPANION_ACTIONS` adds `'set_goal_expectation'`; schema adds `expectedAppGroupId` (string max 64), `expectedDomains` (array max 16, items string max 253); `items` description includes the two fields and limits; `GOAL_TOOL_NOTE`, `instructions`, tool description mention the action/fields.
- Stdio adapter `execute` goal branch includes `'set_goal_expectation'` and forwards `expectedAppGroupId`, `expectedDomains`; local guardian goal action list includes it; companion invite prompt goal paragraph mentions it and limits; companion dispatch touch list includes it.

- [ ] **Step 1: Add failing contract/route tests**

In `server/prompt-contract.test.mjs` add assertions:
```ts
for (const action of ['set_goal_expectation', 'expectedAppGroupId', 'expectedDomains'])
  expect(documentedText()).toContain(action);
expect(schema.properties.expectedAppGroupId.maxLength).toBe(GOAL_EXPECTED_APP_GROUP_MAX_LENGTH);
expect(schema.properties.expectedDomains.maxItems).toBe(GOAL_EXPECTED_MAX_DOMAINS);
expect(schema.properties.expectedDomains.items.maxLength).toBe(GOAL_EXPECTED_DOMAIN_MAX_LENGTH);
expect(schema.properties.items.description).toContain('expectedAppGroupId');
expect(companionTools[0].description).toContain('set_goal_expectation');
```
In `server/local-guardian.test.mjs` extend goal tests (or add next to existing goal test around line 731): create a `policy.appGroups` group by updating/signing or use existing policy group; call `/api/companion` with `add_goal` carrying expectation fields, then `list_goals` returns them; call `set_goal_expectation` with wrong peer/baseRevision rejected; disabling goals or revoking credential rejects (existing tests patterns). In `server/connection.test.mjs` or the stdio test near `local-guardian.test.mjs:686`, extend child-process stdio test to send `{"action":"set_goal_expectation", ...}` and assert forwarded request includes expectation fields (or add a focused new test that spawns `server/companion-mcp.mjs` with fake HTTP server, if existing fixture is reusable).

- [ ] **Step 2: Run and confirm failure**

Run: `npx vitest run server/prompt-contract.test.mjs server/local-guardian.test.mjs`
Expected: FAIL on new assertions/routes.

- [ ] **Step 3: Update all assistant surfaces**

Add action/fields consistently in every list (including `server/companion.mjs` invite prompt `- 今日小目标：...` line and action-touch wrapper, `server/companion-mcp.mjs` destructuring/forwarding, `server/mcp-rpc.mjs` schema/description/instructions, `server/local-guardian.mjs` `request` action list). Keep descriptions concise and generated from shared limit constants where strings include limits.

- [ ] **Step 4: Run tests**

Run: `npx vitest run server/prompt-contract.test.mjs server/local-guardian.test.mjs server/connection.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/mcp-rpc.mjs server/companion.mjs server/companion-mcp.mjs server/local-guardian.mjs server/prompt-contract.test.mjs server/local-guardian.test.mjs server/connection.test.mjs
git commit -m "feat: forward goal expectation actions across companion surfaces"
```

---

### Task 7: Goal sync prompt and assistant preview simulation

**Files:**
- Modify: `src/engine/exploration.ts`
- Modify: `src/engine/exploration.test.ts`
- Modify: `src/components/DevAssistantPreview.tsx`
- Test: `src/engine/exploration.test.ts`, `server/prompt-contract.test.mjs`

**Interfaces:**
- `goalSyncPrompt` explains `expectedAppGroupId`, `expectedDomains`, `set_goal_expectation`, `expectedAppGroups` catalog, ownership, and limits from `server/limits.js`; `sync` feature summary mentions assistant expectation writes.
- `DevAssistantPreview` goal tab adds buttons `模拟设置预期` (dispatches an assistant `set_goal_expectation` event with `{ expectedAppGroupId: 'study', expectedDomains: ['mooc.example'] }`) and `模拟清空预期`, disabled when not writable; task lines show expectation summary.

- [ ] **Step 1: Extend failing tests**

In `src/engine/exploration.test.ts` add tokens to the goal prompt test:
```ts
for (const token of ['expectedAppGroupId', 'expectedDomains', 'set_goal_expectation', 'expectedAppGroups'])
  expect(goalSyncPrompt).toContain(token);
expect(goalSyncPrompt).toContain(`${GOAL_EXPECTED_MAX_DOMAINS}`);
```
Import the new limits constants. In `server/prompt-contract.test.mjs` assert `goalSyncPrompt` includes `${GOAL_EXPECTED_MAX_DOMAINS}` and `${GOAL_EXPECTED_APP_GROUP_MAX_LENGTH}` (from shared constants).

- [ ] **Step 2: Run and confirm failure**

Run: `npx vitest run src/engine/exploration.test.ts server/prompt-contract.test.mjs`
Expected: FAIL.

- [ ] **Step 3: Update prompt and preview UI**

Update `goalSyncPrompt` string (keep existing tokens/instructions; add `set_goal_expectation` example with `baseRevision`, complete-replacement semantics and clearing with omission/empty; mention `list_goals` returns `expectedAppGroups`/`expectationsComplete`). In `DevAssistantPreview` import `Monitor`/`Globe` or similar and add buttons that call `dispatch({ type:'receive', batch:{ stream:'preview', events:[{ action:'set_goal_expectation', goalId: task.id, peerId:'demo', actor:'示例助手', at:Date.now(), seq:(state.received.preview??0)+1, baseRevision: state.goals.find(g=>g.id===task.id)?.revision, expectedAppGroupId:'study', expectedDomains:['mooc.example'] }]}})`; show expectation text beside task name so demo is visible. All audience copy must say 示例/模拟 data.

- [ ] **Step 4: Run tests**

Run: `npx vitest run src/engine/exploration.test.ts server/prompt-contract.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/engine/exploration.ts src/engine/exploration.test.ts src/components/DevAssistantPreview.tsx server/prompt-contract.test.mjs
git commit -m "feat: document expectation fields in goal sync prompt and assistant preview"
```

---

### Task 8: Electron focus monitor, IPC, preload and client interfaces

**Files:**
- Create: `electron/focusMonitor.ts`
- Modify: `electron/main.ts`
- Modify: `electron/preload.ts`
- Modify: `src/types.ts`
- Modify: `src/engine/client.ts`, `src/engine/desktopClient.ts`
- Test: `electron/focusMonitor.test.ts`

**Interfaces:**
- `electron/focusMonitor.ts`:
```ts
export interface FocusMonitorDeps {
  readForeground: () => { watcherReady: boolean; process: string; host: string | null; self: boolean };
  isPrivacy: () => boolean;
  onChange: (events: FocusPresenceEvent[]) => void;
  now?: () => number;
  graceMs?: number;
}
export function sanitizeFocusExpectation(input: unknown): FocusExpectationRequest | null; // validates arrays/caps/strings; null clears
export class FocusMonitor {
  constructor(deps: FocusMonitorDeps);
  setExpectation(input: unknown): FocusPresenceSnapshot; // register + tick current foreground; emits; returns snapshot
  getState(): FocusPresenceSnapshot;
  setSystemPaused(paused: boolean): void; // systemChanged + emits; when unpausing also ticks
  tick(at?: number): void; // sample current foreground, emits
  clear(): void; // unregister expectation; used on renderer destroy/reload
}
```
- `src/types.ts` `VigilDesktopApi`: add `setFocusExpectation(input: FocusExpectationRequest | null): Promise<FocusPresenceSnapshot>`, `getFocusState(): Promise<FocusPresenceSnapshot>`, `onFocusEvent(cb: (event: FocusPresenceEvent) => void): () => void`; remove `onDevicePause`.
- `src/engine/client.ts` `VigilClient`: add optional `setFocusExpectation?`, `getFocusState?`, `onFocusEvent?`; `desktopClient` wires them; `preload.ts` exposes them and removes `onDevicePause`; types align.
- `electron/main.ts`:
  - On `lock-screen`/`suspend` set the corresponding flag (`locked`/`suspended`) and call `focusMonitor.setSystemPaused(true)` (idempotent while already true); on `unlock-screen`/`resume` clear the matching flag, and only when both flags are false call `focusMonitor.setSystemPaused(false)` (otherwise keep paused). `setSystemPaused(false)` performs `systemChanged(false)` then ticks immediately so unlock recovers without waiting for the next second.
  - In the 1s `usageTimer` callback call `focusMonitor.tick(Date.now())`.
  - `handleAuthorized('vigil:set-focus-expectation', (_e, input) => focusMonitor.setExpectation(input))`, `handleAuthorized('vigil:get-focus-state', () => focusMonitor.getState())`; push each emitted event via `mainWindow.webContents.send('vigil:focus-event', event)`; `readForeground` uses `enforcer.watcherReady`, `enforcer.lastForeground`, `enforcer.getActiveHost()`, and self check (`pid === process.pid` plus registered own webContents pids). Emit onChange arrays → send each event.
  - `clearExpectation` on mainWindow `webContents` `destroyed` and main-frame navigation (`did-start-navigation` with `isMainFrame` once) so old pages cannot receive/inject stale expectation; keep power monitor active.
  - Remove old `vigil:device-pause` dispatch.

- [ ] **Step 1: Write failing tests in `electron/focusMonitor.test.ts`**

Cover:
- `sanitizeFocusExpectation` rejects non-object/non-array/too many processes (>300)/domains (>64)/non-string/too long; accepts null; normalizes process names and domains; strips duplicates; returns `{processes, domains}`.
- fake foreground starts `code`; register expected `code` returns snapshot match/neutral? (machine first sample state match), emits state; switch fake to `steam`; tick at 2000 → pending state; tick at 17000 → pause event at 17000; switch back `code`; tick at 18000 → resume event at 18000.
- `setSystemPaused(true)` emits pause reason device with token 0 when no expectation; `setSystemPaused(false)` emits resume; with expected active: lock → pause device; setSystemPaused(false) + fake foreground `steam` → state reason offTarget (paused), not resume; fake `code` next tick → resume.
- privacy true: emitted events have `current` absent and JSON does not include process/host; `getState` snapshot follows privacy.
- `clear()` resets expectation to null; stale token events cannot pause after re-register.
- self true foreground returns neutral (no pause).

- [ ] **Step 2: Run and confirm failure**

Run: `npx vitest run electron/focusMonitor.test.ts`
Expected: FAIL (module missing).

- [ ] **Step 3: Implement monitor, types, preload, client and main wiring**

Keep `FocusMonitor` free of Electron imports (dependency-injected) so Vitest runs under Node. In main collect own window pids via a helper (`ownPids` set updated when `createMainWindow`, launcher/overlay windows are created; at minimum add `mainWindow.webContents.getOSProcessId()` and `process.pid`). Ensure IPC input validation throws errors that renderer catches.

- [ ] **Step 4: Run tests and typecheck**

Run: `npx vitest run electron/focusMonitor.test.ts electron/launcher.test.ts` and `npx tsc --noEmit`
Expected: PASS and no type errors.

- [ ] **Step 5: Commit**

```bash
git add electron/focusMonitor.ts electron/focusMonitor.test.ts electron/main.ts electron/preload.ts src/types.ts src/engine/client.ts src/engine/desktopClient.ts
git commit -m "feat: sample focus presence in Electron main and expose focus IPC"
```

---

### Task 9: Pure focus status copy builder

**Files:**
- Create: `src/engine/focusStatus.ts`
- Test: `src/engine/focusStatus.test.ts`

**Interfaces:**
```ts
import type { AutoPauseReason, FocusPresenceCurrent, FocusPresenceState } from '../types';
import type { ResolvedExpectation } from './focusExpectation';
export interface RoundFocusView {
  active: boolean;
  summary: string;
  warning?: string;
  line?: string;
  paused?: AutoPauseReason;
  live: boolean;
}
export interface FocusUiStatus { state: FocusPresenceState; detail?: 'app' | 'browser' | 'browser-unknown'; pendingSince?: number; current?: FocusPresenceCurrent }
export function expectationTitle(expected: ResolvedExpectation): string;
export function expectationWarning(expected: ResolvedExpectation): string | undefined;
export function describeGoalExpectation(task: Pick<FocusTask,'expectedAppGroupId'|'expectedDomains'>, appGroups: PolicyConfig['appGroups']): { summary: string; missingGroup: boolean };
export function buildRoundFocusView(input: {
  expected: ResolvedExpectation | null; status: FocusUiStatus; privacy: boolean; watcherReady: boolean;
  timerActive: boolean; pausedReason?: AutoPauseReason; now: number;
}): RoundFocusView;
```

- [ ] **Step 1: Write failing tests in `src/engine/focusStatus.test.ts`**

Assert exact copy from the spec:
```ts
expect(expectationTitle(resolveExpectation([{ expectedAppGroupId: 'study' }, { expectedDomains: ['mooc.example'] }], { appGroups: [group] }))).toBe('学习工具 · mooc.example');
expect(expectationWarning(resolveExpectation([{ expectedAppGroupId: 'gone' }], { appGroups: [] }))).toBe('预期应用组已不存在，本轮不校验');
expect(expectationWarning(resolveExpectation([{ expectedAppGroupId: 'gone' }, { expectedDomains: ['mooc.example'] }], { appGroups: [] }))).toBe('预期应用组已不存在，仅按预期网站校验');
expect(expectationWarning(resolveExpectation([{ expectedAppGroupId: 'gone' }, { expectedAppGroupId: 'study' }], { appGroups: [group] }))).toBe('预期应用组已不存在，仅按其余预期应用校验');
expect(expectationWarning(resolveExpectation([{ expectedAppGroupId: 'gone' }, { expectedAppGroupId: 'study' }, { expectedDomains: ['mooc.example'] }], { appGroups: [group] }))).toBe('预期应用组已不存在，仅按其余预期应用与网站校验');
expect(expectationWarning({ ...baseExpected, tooLarge: true, active: false })).toBe('预期范围过大，本轮不校验');
expect(buildRoundFocusView({ ...viewInput, status: { state: 'match', current: { process: 'code' } } }).line).toBe('当前：VS Code ✓');
expect(buildRoundFocusView({ ...viewInput, status: { state: 'offTargetPending', detail: 'browser', pendingSince: 1000, current: { process: 'chrome', host: 'bilibili.com' } }, now: 7000 }).line).toBe('当前：Chrome · bilibili.com（偏离 6 秒）');
expect(buildRoundFocusView({ ...viewInput, status: { state: 'offTargetPaused', detail: 'browser', current: { process: 'chrome', host: 'bilibili.com' } }, pausedReason: 'offTarget' }).line).toBe('已暂停计时 · 当前：Chrome · bilibili.com（偏离） · 回到预期应用或网站后自动继续');
expect(buildRoundFocusView({ ...viewInput, privacy: true, pausedReason: 'offTarget' }).line).toBe('已暂停计时 · 当前不在预期范围 · 回到预期后自动继续');
expect(buildRoundFocusView({ ...viewInput, status: { state: 'neutral', current: { process: 'code' } } }).line).toBe('当前窗口不参与判定 · 计时继续');
expect(buildRoundFocusView({ ...viewInput, watcherReady: false, status: { state: 'unavailable' } }).line).toBe('检测未就绪，按原方式计时');
expect(buildRoundFocusView({ ...viewInput, pausedReason: 'device' }).line).toBe('已暂停计时 · 锁屏或休眠 · 解锁并回到预期应用或网站后自动继续');
```
Also test privacy match/offTarget generic strings, `describeGoalExpectation` summary/missingGroup, inactive expected returns no line, inactive timer hides line but keeps summary/warning. When `expected` is `null`/inactive and `pausedReason === 'device'` with `timerActive` true, return `{ active:false, summary:'', line:'已暂停计时 · 锁屏或休眠 · 解锁后自动继续', paused:'device', live:true }` so ordinary/free focus also shows the unified lock state.

- [ ] **Step 2: Run and confirm failure**

Run: `npx vitest run src/engine/focusStatus.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement helpers**

Use `formatAppLabel` from `./policy` for process/browser friendly labels (`code` → `VS Code`, `msedge` → `Edge`, `chrome` → `Chrome`, `firefox` → `Firefox`, `bilibili`→`bilibili`). Privacy strings never include process/host. Pending seconds = `Math.max(0, Math.floor((now - pendingSince) / 1000))`. Device paused copy: with active expectations use `解锁并回到预期应用或网站后自动继续`; without (if helper used for no-expectation timer maybe add `noExpectation` option or not needed) use `解锁后自动继续` only when `active === false`? Keep helper simple: `pausedReason === 'device'` returns `'已暂停计时 · 锁屏或休眠 · 解锁并回到预期应用或网站后自动继续'`; add `noExpected?: boolean` to return `'...解锁后自动继续'` for App only when needed.

- [ ] **Step 4: Run tests**

Run: `npx vitest run src/engine/focusStatus.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/engine/focusStatus.ts src/engine/focusStatus.test.ts
git commit -m "feat: format round expectation and focus pause status copy"
```

---

### Task 10: Goal expectation editor, goal history diff and TodayView focus display

**Files:**
- Create: `src/components/GoalExpectationForm.tsx`
- Modify: `src/components/GoalBoard.tsx`
- Modify: `src/components/GoalChanges.tsx`
- Modify: `src/components/TodayView.tsx`
- Modify: `src/styles/app.css`
- May modify: `src/components/GoalPopover.tsx` (only if styling needs)
- Test: browser/unit verification + typecheck (no React testing library)

**Interfaces:**
- `GoalExpectationForm` props:
```ts
{
  task: FocusTask;
  appGroups: PolicyConfig['appGroups'];
  onSave: (patch: { expectedAppGroupId?: string; expectedDomains?: string[] }) => Promise<boolean>;
  onClose: () => void;
}
```
Renders `<form data-tour="goal-expect-form">` with select labeled `预期应用组` (option `不设置` + groups labels), domain chips + input labeled `预期网站`, add/remove buttons, inline error `role="alert"`, save button `data-tour="goal-expect-save"` text `保存`, note copy from design. Uses `cleanExpectedDomains`/`normalizeDomainInput` and constants; does not close on error/unsaved changes; save patch always includes both keys (empty clears).
- `GoalBoard` props add `appGroups?: PolicyConfig['appGroups']` (default `[]`); `Action` includes `'expect'`; more menu adds button `预期应用与网站` with `data-tour="goal-expect-open"`; row shows clickable badge button when task has expectations with `aria-label={'预期设置 ' + t.name}` and `data-tour={first ? 'goal-expect' : undefined}` and title summary; popup title `预期应用与网站`.
- `TodayView` props add optional `roundFocus?: RoundFocusView`; render inside round-plan:
  - summary row `data-tour="focus-expect-summary"` when `roundFocus.active` with text `预期：{summary}` and warning if any;
  - live status `<div className="ag-focus-status" role="status" data-tour="focus-expect-status">{roundFocus.line}</div>` when line present;
  - when warning inactive show warning only.
  - primary button `disabled={expiredDraft || !!timer.autoPaused}`; label uses `timer.autoPaused === 'device' ? '解锁后自动继续' : timer.autoPaused === 'offTarget' ? '等待回到预期…' : ...`; onClick does nothing while autoPaused.
- `GoalChanges` `ItemDiff` includes difference when expected fields change (`预期设置已更新` line) and preserves existing diffs; history preview shows expectation summary; `PendingChange` shows `set_goal_expectation` events (expectation fields) when present.

- [ ] **Step 1: Add component/UI code with the exact labels/selectors above**

Update `GoalBoard` imports (add `Monitor`, `Globe` or `Target` from lucide; keep `GoalBoard` file unchanged structure), add prop threading from `TodayView`: `appGroups={config.appGroups}`. Update `TodayView` props/calls. Add CSS near `.ag-cycle-hint` for `.ag-focus-status`, `.ag-focus-summary`, `.round-expect-badge`, `.gt-expect` etc. Ensure narrow viewport wraps/truncates and no horizontal overflow (small font, max-width 100%, overflow-wrap:anywhere).

- [ ] **Step 2: Add form validation behavior**

Use `cleanExpectedDomains` on add input and on save; show `请输入有效域名，如 mooc.example` / `最多 16 个预期网站` errors via local state and `role="alert"`; selecting missing saved group shows warning `预期应用组已不存在`; if `appGroups` empty show hint `请先在「守护规则 → 应用管控」创建应用组`; clearing both select `不设置` and removing all domains saves removal of fields.

- [ ] **Step 3: Test pure helpers and typecheck**

Run: `npx vitest run src/engine/focusExpectation.test.ts src/engine/focusStatus.test.ts` and `npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 4: Run build and manual preview check later**

Run: `npm run build:web`
Expected: build passes with new props optional/defaulted. Commit:

```bash
git add src/components/GoalExpectationForm.tsx src/components/GoalBoard.tsx src/components/GoalChanges.tsx src/components/TodayView.tsx src/styles/app.css src/components/GoalPopover.tsx
git commit -m "feat: add goal expectation editor and focus status UI"
```

(Include only files actually changed; do not stage `GoalPopover.tsx` if untouched.)

---

### Task 11: Wire unified focus events into App, orb and remove old device pause

**Files:**
- Modify: `src/App.tsx`
- Modify: `src/components/TodayView.tsx` (only if additional props needed)
- Modify: `src/components/DesktopLauncher.tsx`
- Modify: `src/components/Workbench.tsx`
- Test: `npm test`, `npm run build:web` (pure logic already covered by Tasks 1-3, 8-9)

**Interfaces:**
- App state adds `roundExpected`/ref, `focusStatus`, `focusTokenRef`, `focusRegistrationRef`, `systemPausedRef`, `systemPausedAtRef`; uses `resolveExpectation`, `buildRoundFocusView`, `autoPauseTimer`, `autoResumeTimer`.
- App consumes `client.getFocusState`, `client.setFocusExpectation`, `client.onFocusEvent`.

- [ ] **Step 1: Implement snapshot resolution**

In `src/App.tsx`:
- Keep a `configRef` synced to current policy (use existing `config` variable from snapshot; find it near top of MainAppShell).
- After the existing focus start layout effect, add an effect on `[focusing, roundTasks]` that sets `roundExpected = focusing ? resolveExpectation(roundTasks, configRef.current.policy?appGroups)` : null using the same members as round panel; do not recompute on policy changes; use `roundTasks` changes only. When `roundTasks` is set by `useLayoutEffect` at focus start, this effect recomputes.
- Keep a ref to the latest `roundExpected` for event handlers.

- [ ] **Step 2: Implement focus registration and event handling**

- On mount subscribe `client.onFocusEvent` and call `client.getFocusState()` to initialize `systemPausedRef`/`systemPausedAtRef`/`focusStatus`; clean up on unmount. Event handler:
  - Always update `systemPausedRef`/`systemPausedAtRef` from `ev.systemPaused`/`ev.at`.
  - Device pause (`ev.kind==='pause' && ev.reason==='device'`): if `focusingRef.current && hasProgress(currentTimerRef.current, durations)` and timer is running or autoPaused, call `setTimer(prev => autoPauseTimer(prev, 'device', ev.at, durationsRef.current))` and set status `devicePaused`.
  - Off-target pause/resume and state events only when `ev.token === focusTokenRef.current`; ignore mismatched tokens except still update systemPaused. On pause call `autoPauseTimer(prev, 'offTarget', ev.at, durationsRef.current)`; on resume call `autoResumeTimer(prev, ev.at, durationsRef.current)` if prev.autoPaused; on state update `focusStatus` (state/detail/pendingSince/current). **Important unlock-downgrade case:** on a matching `state` event with `ev.systemPaused === false && ev.reason === 'offTarget'` (the machine emits this when unlocking into an off-target foreground instead of a new pause), if the current timer is `autoPaused === 'device'`, call `autoPauseTimer(prev, 'offTarget', ev.at, durationsRef.current)` to switch the timer hold reason from device to offTarget without resuming; do not leave it marked `device` while status says `offTargetPaused`.
  - Resume with `ev.systemPaused === false` and `token===0` or matching token while `prev.autoPaused==='device'` resumes device pause (handles no-expectation unlock and unlock-to-match).
- Registration effect keyed by `[client, focusing, roundExpected?.key, roundExpected?.active, !!timer.endsAt, !!timer.autoPaused]`:
  - If not focusing, or expected inactive, or timer not running/auto-paused: increment `focusTokenRef`, clear registration ref, call `setFocusExpectation?.(null)`; if expected inactive while auto-paused and focusing, resume timer at `Date.now()` via `autoResumeTimer`; set status inactive (except keep expected for warning display).
  - If active and watch wanted and registration key matches: do nothing.
  - Otherwise if previous registration existed and `timer.autoPaused`: resume timer at `Date.now()` before registering new set; call `setFocusExpectation({processes,domains})`; on result set `focusTokenRef = snapshot.token`, `focusRegistrationRef = {key}`, update `systemPausedRef`/status from snapshot; if snapshot.systemPaused and timer running/auto-paused, apply `autoPauseTimer(prev,'device', snapshot.at, ...)`.
  - If client lacks method: set `focusStatus` to `{state:'unavailable'}` and skip.
- Add effect watching `timer` and `systemPausedRef`: if focusing && systemPausedRef.current && (timer.endsAt || timer.autoPaused==='offTarget'), apply `autoPauseTimer(prev,'device', systemPausedAtRef.current || Date.now(), durationsRef.current)`; guards against loops once `autoPaused==='device'`.
- Remove old `devicePaused` state, `onDevicePause` effect/demo listener, and `gt-resume` aside. `actOnTimer` may keep calling `changeTimer`; `changeTimer` start already no-ops under autoPaused.
- Compute `roundFocus = buildRoundFocusView({ expected: roundExpected, status: focusStatus, privacy: !!runtime.privacyMode, watcherReady: runtime.watcherReady && !!client.setFocusExpectation, timerActive: focusing, pausedReason: timer.autoPaused, now: Date.now() })` (pass `null` expected for ordinary/自由专注 so device pause copy still renders), pass to `TodayView`. Also pass current `roundExpected` summary to orb? Orb receives timer only; okay.
- Completion toast: count auto pauses in a ref reset at focus start; increment when offTarget/device pause applied; when completing with pause count > 0 append `本轮自动暂停 N 次，偏离/锁屏时间未计入` to toast detail. Clear on reset/end. (Do not persist.)

- [ ] **Step 3: Update orb/launcher controls**

In `DesktopLauncher.tsx`: when `timer.autoPaused` show caption `'等待回到预期'` / `'锁屏暂停'` and disable primary `继续` action (`aria-disabled`/no run) instead of start; in `Workbench.tsx` quick actions replace timer start label when `p.autoPaused` with `等待回到预期应用或网站` or `锁屏暂停 · 解锁后自动继续` and make `run` no-op; keep other actions. `launcherSummary` already forwards autoPaused from Task 3.

- [ ] **Step 4: Verify**

Run: `npx tsc --noEmit`, `npx vitest run src/engine/focusTimer.test.ts src/engine/focusStatus.test.ts electron/focusMonitor.test.ts`
Expected: PASS. Run `npm run build:web`; expect success.
Commit:

```bash
git add src/App.tsx src/components/TodayView.tsx src/components/DesktopLauncher.tsx src/components/Workbench.tsx
git commit -m "feat: drive focus auto pause and auto resume in the app"
```

---

### Task 12: Dev web preview simulation and tour client support

**Files:**
- Modify: `src/engine/devDesktopSim.ts`
- Modify: `src/engine/devSimPresets.ts`, `src/engine/devSimSchema.ts` (only if task/injection expectations need schema)
- Modify: `src/engine/devDesktopBridge.ts` (task input type if extended)
- Modify: `src/components/DevDesktopStage.tsx`, `src/components/DevInjectPanel.tsx`
- Modify: `src/engine/tourClient.ts`
- Test: `src/engine/devDesktopSim.test.ts`, `src/engine/tourClient.test.ts`

**Interfaces:**
- `DevSimStore` adds simulated foreground/system state and `FocusPresenceMachine` instance:
  - `setSimulatedForeground(next: { process: string; host?: string | null; self?: boolean }, at?: number)` (samples immediately at `at ?? Date.now()`)
  - `setSimulatedSystemPaused(paused: boolean, at?: number)`
  - `setFocusExpectation(input: FocusExpectationRequest | null, at?: number)`, `tickFocus(at?: number)`, `getFocusState()`, `onFocusEvent(cb)`
  - reset in `reset()` and runtime watcherReady/privacy override read at sample time.
- `createDevSimClient` implements `getFocusState`, `setFocusExpectation`, `onFocusEvent` delegating to sim; uses same `FocusMonitor`-like wrapper machine (no Electron APIs).
- `DevDesktopStage`:
  - `MockApp` adds `'mooc'`; taskbar adds `网课` button with title `模拟访问预期网站 mooc.example`; maps mock apps to foreground: `vscode`→`{process:'code',host:null}`, `bilibili`→`{process:'chrome',host:'www.bilibili.com'}`, `mooc`→`{process:'chrome',host:'mooc.example'}`, `clean`→`{process:'explorer'}`; call `devSim.setSimulatedForeground` whenever mockApp/mock window changes.
  - Replace old `模拟锁屏暂停` button (which dispatched `demo-device-pause`) with `模拟锁屏/解锁` toggling `devSim.setSimulatedSystemPaused`; label states `模拟锁屏` / `模拟解锁` and tooltip explains dev-only simulated foreground/lock.
  - Extend `DevTaskInput` object with `expectedAppGroupId?`, `expectedDomains?`; App `addInjectedTasks` after `add` dispatches `tree.edit` patch when fields present; DevInjectPanel template includes `study` appGroup (`学习工具` with `code`, `obsidian`, `winword`) and a task `{name:'复习高数', expectedAppGroupId:'study', expectedDomains:['mooc.example']}`; update the JSON template text accordingly.
- `tourClient` implements focus methods using the same machine with simulated foreground `code`.

- [ ] **Step 1: Add failing dev sim tests**

In `src/engine/devDesktopSim.test.ts` add test (using existing `setup` helper / direct `DevSimStore`):
```ts
const events: FocusPresenceEvent[] = [];
store.onFocusEvent(e => events.push(e));
store.setSimulatedForeground({ process: 'code' }, 1000);
store.setFocusExpectation({ processes: ['code'], domains: ['mooc.example'] }, 1000);
store.setSimulatedForeground({ process: 'chrome', host: 'bilibili.com' }, 2000);
store.tickFocus(16999);
expect(events.some(e => e.kind === 'pause')).toBe(false);
store.tickFocus(17000);
expect(events.some(e => e.kind === 'pause' && e.reason === 'offTarget' && e.at === 17000)).toBe(true);
store.setSimulatedForeground({ process: 'code' }, 18000);
expect(events.some(e => e.kind === 'resume' && e.at === 18000)).toBe(true);
store.setSimulatedSystemPaused(true, 19000); // emits device pause
store.setSimulatedSystemPaused(false, 20000); // foreground is code → emits resume
```
Add test for `setSimulatedForeground` mapping in `DevDesktopStage`? Use pure mapping helper exported from a module if extracted; otherwise test devSim store only and manual browser check. Update `tourClient.test.ts` to assert `client.setFocusExpectation`/`getFocusState` exist and default state is match for expected `code`, and no real fetch happens.

- [ ] **Step 2: Run and confirm failure**

Run: `npx vitest run src/engine/devDesktopSim.test.ts src/engine/tourClient.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement simulated foreground, lock toggle, injection fields and tour client methods**

Expose deterministic time helper `tickFocus(at?)` / optional `now` injection on DevSimStore for tests; default internal 1s interval? Machine sampling must happen on simulated foreground changes and a 1s interval when a focus expectation is registered (or rely on `tickFocus` called by interval). In browser DevSim use `setInterval` guarded by `typeof window !== 'undefined'`; clear on reset; tests call tick directly. Ensure privacy mode override sets `privacy=true` in machine sampling; reset cleanup.

- [ ] **Step 4: Run tests and build check**

Run: `npx vitest run src/engine/devDesktopSim.test.ts src/engine/tourClient.test.ts && npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/engine/devDesktopSim.ts src/engine/devDesktopSim.test.ts src/engine/devSimPresets.ts src/engine/devSimSchema.ts src/engine/devDesktopBridge.ts src/components/DevDesktopStage.tsx src/components/DevInjectPanel.tsx src/engine/tourClient.ts src/engine/tourClient.test.ts src/App.tsx
git commit -m "feat: simulate focus foreground and lock state in dev preview"
```

(Include `src/App.tsx` only for `DevTaskInput` injection expectation handling.)

---

### Task 13: Exploration catalog entry, tour scenario and Ctrl+K

**Files:**
- Modify: `src/engine/exploration.ts`
- Modify: `src/engine/exploration.test.ts`
- Modify: `src/engine/tourLive.ts`
- Modify: `src/components/FeatureGuide.tsx` (icon map)
- Modify: `src/App.tsx` (tour seed effect; observed map)
- Modify: `src/engine/tourClient.ts` (policy `study` group + scenario; already touched Task 12, add here)
- Modify: `scripts/exploration-smoke.py` (if Playwright available/appropriate)
- Test: `src/engine/exploration.test.ts`, browser smoke/manual

**Interfaces:**
- Add `focusExpect: '专注预期校验'` to `features`, `introductions`, `featureSummary`, `guideFor`; summary includes search keywords `预期应用组`, `预期网站`, `自动暂停`, `锁屏`, `帮助助手设置预期`.
- `TourLiveEffect` adds `'focus-expect-demo'`; `App` observes it once to seed a demo task via `dispatchGoal` (`add` → `tree.edit` with `expectedAppGroupId:'study'`, `expectedDomains:['mooc.example']` → `tree.pick`), only in tour; `tourClient` scenario policy adds `study` app group (`学习工具`, apps `['code','obsidian']`).
- Observed map adds `focusExpect: tasks.some(t => t.expectedAppGroupId || t.expectedDomains?.length)`.

- [ ] **Step 1: Extend failing exploration tests**

In `src/engine/exploration.test.ts`:
```ts
expect(featureIds).toContain('focusExpect');
for (const query of ['预期应用组', '预期网站', '自动暂停', '锁屏'])
  expect(matchesFeature('focusExpect', query)).toBe(true);
const guide = guideFor('focusExpect', context);
expect(guide.tourSteps.map(s => s.selector)).toEqual(expect.arrayContaining(['[data-tour="goal-more"]', '[data-tour="goal-expect-open"]', '[data-tour="goal-expect-form"]', '[data-tour="timer-primary-btn"]']));
```
Update `introductions` length <=48; `guideFor` overall tests pass.

- [ ] **Step 2: Run and confirm failure**

Run: `npx vitest run src/engine/exploration.test.ts`
Expected: FAIL.

- [ ] **Step 3: Add feature, tour steps, live effect seed and catalog icon**

Add `focusExpect` to `FeatureGroupId` focus group; add icon import in `FeatureGuide.tsx`; add steps as follows:
1. `点击「今日专注」` target `{view:'orbit'}`, selector `[data-tour="orbit-action-0"]`, waitFor click.
2. `打开目标操作` target `{view:'today'}`, selector `[data-tour="goal-more"]`, waitFor click, `liveEffect:'focus-expect-demo'`, body tells click more on seeded goal.
3. `设置预期应用组与网站` selector `[data-tour="goal-expect-open"]`, waitFor click, body explains group from rule and websites.
4. `保存预期` selector `[data-tour="goal-expect-form"]`, body explains choose 学习工具 + mooc.example; (use save selector `goal-expect-save` click step if form closes; ensure feature works without requiring typing by seeded values: App seed sets a tagged task and form shows existing values; user can just click 保存; add step selector `[data-tour="goal-expect-save"]` waitFor click).
5. `开始专注观察校验` selector `[data-tour="timer-primary-btn"]`, waitFor click, body explains live status and dev preview simulated foreground/lock controls.
In `App.tsx` tour seed effect keyed by `tourEffect === 'focus-expect-demo'` and ref; dispatch sequentially; handle errors silently (tour demo only). Update `useExploration` observed map in App. Optionally extend `scripts/exploration-smoke.py`:
```python
demo('专注预期校验')
click('orbit-action-0')
click('goal-more')
click('goal-expect-open')
expect(frame.locator('[data-tour="goal-expect-form"]')).to_be_visible()
leave()
```
(run after build:web; skip if Playwright unavailable in environment, note in handoff).

- [ ] **Step 4: Run tests and build**

Run: `npx vitest run src/engine/exploration.test.ts src/engine/tourClient.test.ts && npm run build:web`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/engine/exploration.ts src/engine/exploration.test.ts src/engine/tourLive.ts src/components/FeatureGuide.tsx src/App.tsx src/engine/tourClient.ts scripts/exploration-smoke.py
git commit -m "feat: add focus expectation exploration and tour entry"
```

---

### Task 14: Documentation and final verification

**Files:**
- Modify: `docs/WORKBENCH.md`
- Modify: `docs/PRIVACY.md`
- Modify: `docs/goal-workflow.md`
- Modify: `docs/external-agent-today-goals.md`
- Modify: `docs/LOCAL_GUARDIAN.md`
- Modify: `README.md`, `README_EN.md`
- Maybe modify: `scripts/check-hygiene.mjs` only if a stable docs/copy drift check is needed
- Test: full commands + browser/desktop walkthrough instructions

- [ ] **Step 1: Update docs to match implementation**

Cover:
- `WORKBENCH.md`: goal editor entry `预期应用与网站`, fields/limits, 15s grace, timer auto-pause/resume, lock/suspend unified with auto-resume, three timer modes effective time, missing group/oversize/detection unavailable behavior, orb status, assistant read/write of own goals with app-group catalog.
- `PRIVACY.md`: expectation settings stored in local IndexedDB; assistant writes/projections via existing goal sync channel; privacy mode still classifies locally but hides process/host names; no new per-app focus history; `foreground-usage.json` unchanged.
- `goal-workflow.md`/`external-agent-today-goals.md`/`LOCAL_GUARDIAN.md`: `set_goal_expectation`, add/append fields, list_goals fields/catalog/expectationsComplete, ownership, examples, limits.
- `README.md`/`README_EN.md`: feature bullets and quick usage; ensure README/EN mirror feature descriptions.

- [ ] **Step 2: Run full automated checks**

Run:
```bash
npm test
npm run build:web
npm run check:hygiene
git diff --check
```
Expected: all pass with no type errors, no hygiene errors, no whitespace errors. If any check fails fix before final report.

- [ ] **Step 3: Browser walkthrough**

From the worktree, ensure port 4173 is free, run `npm run dev`, use a clean browser profile. Walk through:
- first open / onboarding, existing data, narrow window (~440px): create goal, open 更多 → 预期应用与网站, choose a rule group and domain, save (also test invalid domain/limit/clear); start focus; switch simulated taskbar foreground through expected app, expected website, off-domain app, `检测不可用` toggle; observe grace countdown → auto pause → return → auto resume → complete; simulate lock/unlock; simulate assistant setting expectation via DevAssistantPreview; check status text and primary button disabled while paused; confirm no old `gt-resume` banner.
- Run `npm run smoke:exploration` / `npm run smoke:goal-workflow` if Python Playwright/Chromium available; otherwise explicitly note unrun.
- Electron real check (if environment allows): real watcher foreground switching, minimize to orb/window throttling, real lock/suspend/unlock, privacy mode; otherwise explicitly say which behaviors were only simulated.

- [ ] **Step 4: Commit docs/final fixes**

```bash
git add docs/WORKBENCH.md docs/PRIVACY.md docs/goal-workflow.md docs/external-agent-today-goals.md docs/LOCAL_GUARDIAN.md README.md README_EN.md
git commit -m "docs: document focus expectation verification and assistant access"
```

---

## Self-Review Notes (checked before handoff)

- Spec coverage: all design sections map to Tasks 1–14: engine/validation (1–4), assistant server/client/protocol/prompt/docs (5–7, 14), Electron detection/IPC (8), UI and orb/app integration (9–11), dev preview/exploration/Ctrl+K (12–13), tests and delivery (each task + 14).
- Type consistency: `AutoPauseReason` and presence types are defined once in `src/types.ts`; `ResolvedExpectation`/`FocusExpectationRequest` flow from Task 1→2→8→9→10; `GoalVersionRow` builder is consumed by `useGoalDelivery`; action/field names (`set_goal_expectation`, `expectedAppGroupId`, `expectedDomains`) are identical on server, MCP, client events, and docs.
- Review Focus tests are owned: mid-round expectation changes and lock races by Tasks 2/3/9/11, missing/oversized/watcher loss by Tasks 1/2/5/9, assistant boundaries by Tasks 4/5/6/7, privacy/token cleanup by Tasks 2/8/9.
