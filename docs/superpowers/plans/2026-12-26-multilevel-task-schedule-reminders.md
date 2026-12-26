# Multilevel Task Schedule & Reminders Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Redesign multi-level task scheduling and reminders around Approach A ("parent manages time, children act as steps") with nested subtask calendar cards, full-view batch scheduling, aggregated non-bombarding reminders, and complete reminder card actions.

**Architecture:** Extend `src/engine/planAlerts.ts` with multi-alert deduplication and parent-child tree grouping, add an atomic `batchEdit` operation in `src/engine/goalTree.ts`, upgrade `GoalSchedule` to nest scheduled subtasks inside their scheduled parent card and support parent-subtask/sequential batch scheduling, add multi-select batch scheduling and external locate/schedule commands in `GoalBoard`, and upgrade `PlanReminder` (wired through `App.tsx` and `TodayView.tsx`) to display aggregated groups with locate, reschedule, mute, add-to-round, and batch snooze/ignore actions.

**Tech Stack:** TypeScript, React 18, Vitest, Vite, CSS.

**Spec:** `docs/superpowers/specs/2026-12-26-multilevel-task-schedule-reminders-design.md`

## Global Constraints

- Preserve backward compatibility for `FocusTask` fields (`plan`, `planEnd`, `remind`, `repeat`, `repeatRule`, `repeatUntil`, `repeatLimit`) and external assistant contracts/fingerprints.
- Keep `vigil-alerts-v1` persistence capped at 3000 entries and clean up timers/listeners on unmount.
- Keep `PlanReminder` hidden whenever modals, drawers, zen mode, tours, or status popovers are open (`suppressed` + CSS `:has()`).
- Keep `npm test`, `npm run build:web`, `npm run check:hygiene`, and `git diff --check` green.
- Update `src/engine/exploration.ts` and `docs/goal-workflow.md` to match the new user-visible controls.

## Review Focus

- A task with multiple overdue reminder offsets (e.g. 15 min + 0 min) firing together must collapse into one item and clear all its due offset IDs when dismissed, snoozed, completed, or muted.
- A parent task and its nested child/grandchild both due simultaneously must group under the ancestor without triggering multiple OS notifications or re-popping after group dismissal.
- A subtask whose parent is scheduled on the same day must nest inside the parent's calendar card without stealing a parallel lane, while an independently scheduled subtask (parent unscheduled that day) must still render with its parent breadcrumb.
- Sequential batch scheduling near midnight must clamp cleanly to `1440` (24:00) without producing invalid `end < start` ranges or crossing days.
- Clicking "定位" or "改时间" from `PlanReminder` while on another tab (e.g. Rules or Settings) or with collapsed/later/waiting views must switch to Today, switch to the right sub-view, expand collapsed ancestors, and focus/open the schedule for that task.

---

### Task 1: Reminder Aggregation & Tree Grouping Engine

**Files:**
- Modify: `src/engine/planAlerts.ts`
- Test: `src/engine/planAlerts.test.ts`

**Interfaces:**
- Produces in `src/engine/planAlerts.ts`:
  - `export type DueAlert = { task: FocusTask; id: string; minutes: number; at: number; dismissIds: string[] }`
  - `export type DueAlertGroup = { rootId: string; primary: DueAlert; children: DueAlert[]; ancestorNames: string[]; dismissIds: string[] }`
  - `export function dueAlerts(tasks: FocusTask[], alerts: Record<string, number>, now: number): DueAlert[]`
  - `export function groupDueAlerts(tasks: FocusTask[], list: DueAlert[]): DueAlertGroup[]`
  - Existing `dueAlert(tasks, alerts, now)` returns `dueAlerts(tasks, alerts, now)[0]`

- [ ] **Step 1: Write failing unit tests in `src/engine/planAlerts.test.ts`**

Add tests asserting:
1. `dueAlerts` collapses multiple due offsets for the same `(task.id, plan)` into the latest due offset (`minutes: 0`), while `dismissIds` contains all due offset IDs (`['a:3600000:15', 'a:3600000:5', 'a:3600000:0']`).
2. `dueAlerts` returns multiple distinct tasks sorted by `at` ascending.
3. `groupDueAlerts` merges a due parent and its due child/grandchild into one `DueAlertGroup` with `primary` = parent, `children` = descendants, and `dismissIds` = union of all IDs.
4. `groupDueAlerts` keeps an independently due subtask (whose parent is not due) as its own group with `ancestorNames: ['父任务']`.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/engine/planAlerts.test.ts`
Expected: FAIL (`dueAlerts` and `groupDueAlerts` not exported).

- [ ] **Step 3: Implement `dueAlerts` and `groupDueAlerts` in `src/engine/planAlerts.ts`**

- For each eligible task, collect all due `(id, minutes, at)` entries for its current due `plan`; if multiple are due for the same `(task.id, plan)`, emit one `DueAlert` with the latest `at` (tie-break smallest `minutes`) and `dismissIds` containing all due IDs for that `(task.id, plan)`.
- Sort returned `DueAlert[]` by `at` ascending.
- In `groupDueAlerts`, index tasks by `id` and due alerts by `task.id`; walk `parentId` up to 32 levels to find the highest ancestor present in `dueList` (for grouping) and collect ancestor names (for breadcrumb). Merge `dismissIds` per group.
- Keep `dueAlert` returning `dueAlerts(tasks, alerts, now)[0]`.

- [ ] **Step 4: Run tests to verify pass**

Run: `npx vitest run src/engine/planAlerts.test.ts`
Expected: PASS (all existing + new tests green).

- [ ] **Step 5: Commit**

```bash
git add src/engine/planAlerts.ts src/engine/planAlerts.test.ts
git commit -m "feat(alerts): deduplicate due offsets and group parent-child reminders"
```

---

### Task 2: Atomic `batchEdit` Tree Op & Schedule Helpers + Nested Subtask Calendar

**Files:**
- Modify: `src/engine/goalTree.ts`
- Modify: `src/components/GoalSchedule.tsx`
- Modify: `src/components/goalSchedule.css`
- Test: `src/engine/goalTree.test.ts`, `src/components/GoalSchedule.test.ts`

**Interfaces:**
- Produces in `src/engine/goalTree.ts`:
  - `TreeAction` adds `{ op: 'batchEdit'; edits: { ids: string[]; patch: Patch }[] }` applying multiple patches atomically across affected goals.
- Produces in `src/components/GoalSchedule.tsx`:
  - `export function nestDayEvents<T extends { t: Task; start: number; end: number }>(dayEvents: T[], tasks: Task[]): { cards: (T & { nested: T[]; parentPath?: string })[] }`
  - `export function sequentialRanges(startRange: Range, count: number, defaultDuration?: number): Range[]`
  - `export function subtaskSlices(parentRange: Range, count: number): Range[]`
  - `GoalSchedule` accepts `saveBatch?: (edits: { ids: string[]; patch: Patch }[]) => Promise<boolean>` alongside `save`.

- [ ] **Step 1: Write failing tests in `src/engine/goalTree.test.ts` and `src/components/GoalSchedule.test.ts`**

Add tests asserting:
1. `changeTree` with `op: 'batchEdit'` updates parent and child tasks with distinct `plan`/`planEnd`/`remind` in one call.
2. `nestDayEvents` nests a scheduled child/grandchild inside its scheduled parent card on the same day (not in top-level `cards`), while keeping an independently scheduled child in `cards` with `parentPath: '父任务'`.
3. `sequentialRanges` spaces 3 tasks back-to-back starting at `startRange.start` and clamps cleanly at `1440` near midnight without `end < start`.
4. `subtaskSlices` splits a 90-minute parent slot evenly into 3 × 30-minute child slots and clamps safely when parent slot is short.

- [ ] **Step 2: Run tests to verify failure**

Run: `npx vitest run src/engine/goalTree.test.ts src/components/GoalSchedule.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `batchEdit` in `src/engine/goalTree.ts` and calendar nesting + parent/batch scheduling in `src/components/GoalSchedule.tsx` + `src/components/goalSchedule.css`**

- In `goalTree.ts`: extract the single-edit helper and implement `op: 'batchEdit'` applying each `{ ids, patch }` in order across `s.goals`.
- In `GoalSchedule.tsx`:
  - Use `nestDayEvents` per day column so nested subtasks render inside their parent `.sc-event` card (`.sc-nested-list` / `.sc-nested-item` clickable to select the subtask) instead of parallel `lanes()`.
  - Add `只看主任务` toggle in the header when any scheduled subtask exists.
  - When single-selecting a parent with descendants, show compact `子任务联动` controls: `仅父任务` (with default-checked `同时关闭 N 个子任务提醒` when descendants have reminders) vs `子任务依次顺排`, plus `清空子树时间` when clearing time.
  - When multi-selecting (`selected.length > 1`), show `同一时段` vs `依次顺排` toggle; on save, call `saveBatch` with computed sequential or unified patches.
- In `goalSchedule.css`: style `.sc-nested-list`, `.sc-nested-item`, `.sc-event.is-subtask`, `.sc-parent-crumb`, `.sc-subtask-bar`, `.sc-filter-btn`.

- [ ] **Step 4: Run tests to verify pass**

Run: `npx vitest run src/engine/goalTree.test.ts src/components/GoalSchedule.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/engine/goalTree.ts src/engine/goalTree.test.ts src/components/GoalSchedule.tsx src/components/goalSchedule.css src/components/GoalSchedule.test.ts
git commit -m "feat(schedule): nest subtasks inside parent cards and add batch/parent-sync scheduling"
```

---

### Task 3: Full-View Batch Scheduling & Cross-View Goal Navigation in `GoalBoard`

**Files:**
- Modify: `src/components/GoalBoard.tsx`
- Modify: `src/components/goalBoard.css`
- Test: `src/components/GoalBoard.test.ts` (or existing `TodayView.test.tsx` / new test)

**Interfaces:**
- Consumes: `op: 'batchEdit'` from `goalTree.ts`, `saveBatch` on `GoalSchedule`.
- Produces on `GoalBoard`:
  - `export type GoalCommand = { id: string; mode: 'locate' | 'schedule'; seq: number }`
  - `GoalBoard` accepts `command?: GoalCommand`.

- [ ] **Step 1: Implement full-view batch mode & `command` handling in `GoalBoard.tsx` + `goalBoard.css`**

- Add `batchSchedule` toggle button (`批量排期`) in `today` and `later` toolbar. When active, render checkboxes on rows (including subtasks) and a batch action bar: `已选 N 项`、`全选 / 取消`、`批量设置时间`、`关闭提醒` (dispatches `remind: []`).
- In `waiting` view, add `关闭提醒` button alongside `批量设置时间`.
- Wire `saveBatch` into `GoalSchedule` via `dispatch({ type: 'tree', op: 'batchEdit', edits })`.
- Handle `command`: switch `view` to `later` / `waiting` / `today` based on where `command.id` lives, expand ancestor folds via `revealGoal`, scroll & focus the target row with a brief `.is-highlighted` pulse, and if `command.mode === 'schedule'`, call `arrange([command.id])`.

- [ ] **Step 2: Run existing GoalBoard / TodayView tests**

Run: `npx vitest run src/components/TodayView.test.tsx src/components/uiContracts.test.ts`
Expected: PASS.

- [ ] **Step 3: Commit**

```bash
git add src/components/GoalBoard.tsx src/components/goalBoard.css
git commit -m "feat(goals): add batch scheduling in today/later views and locate/schedule command"
```

---

### Task 4: Aggregated `PlanReminder` Card & Cross-Tab Wiring

**Files:**
- Modify: `src/components/PlanReminder.tsx`
- Modify: `src/components/PlanReminder.css`
- Modify: `src/App.tsx`
- Modify: `src/components/TodayView.tsx`
- Test: `src/components/PlanReminder.test.tsx`

**Interfaces:**
- Consumes: `dueAlerts`, `groupDueAlerts` from `src/engine/planAlerts.ts`; `GoalCommand` from `GoalBoard.tsx`.
- Produces on `PlanReminder`:
  - Optional props `onLocate?: (id: string) => void`, `onSchedule?: (id: string) => void`, `onAddToRound?: (task: FocusTask) => Promise<void>`, `canAddToRound?: (id: string) => boolean`.

- [ ] **Step 1: Write failing tests in `src/components/PlanReminder.test.tsx`**

Add tests asserting:
1. Multiple due tasks render together in one aggregated card with batch buttons `全部稍后` and `全部忽略`.
2. Parent and due subtask render grouped together under the parent rather than as two separate unrelated cards.
3. Busy mode (`busy: true`) renders `加入本轮` when `onAddToRound` and `canAddToRound` allow it.
4. Card renders `定位`、`改时间`、`关提醒` actions alongside `完成`、`稍后提醒`、`忽略`.

- [ ] **Step 2: Run test to verify failure**

Run: `npx vitest run src/components/PlanReminder.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Implement upgraded `PlanReminder.tsx`, `PlanReminder.css`, and wire `App.tsx` + `TodayView.tsx`**

- Use `dueAlerts` + `groupDueAlerts` in `PlanReminder`.
- Throttle OS `Notification` so each batch of newly-due IDs sends at most 1 notification (`task.name` for single, `task.name 等 N 项已到计划时间` for multiple).
- Render single-group and multi-group layouts cleanly with `定位`、`改时间`、`关提醒`、`完成`、`开始专注 / 加入本轮`、`稍后`、`忽略`, plus batch `全部稍后` / `全部忽略` when `groups.length > 1`.
- Dismissing/snoozing/completing/muting updates all `dismissIds` for that item or group.
- In `App.tsx` & `TodayView.tsx`: add `goalCommand` state, pass `onLocate`, `onSchedule`, `onAddToRound`, `canAddToRound` to `PlanReminder`, and pass `goalCommand` to `TodayView` → `GoalBoard`.

- [ ] **Step 4: Run tests to verify pass**

Run: `npx vitest run src/components/PlanReminder.test.tsx`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/components/PlanReminder.tsx src/components/PlanReminder.css src/components/PlanReminder.test.tsx src/App.tsx src/components/TodayView.tsx
git commit -m "feat(reminder): aggregate due alerts and add locate, reschedule, mute, and batch actions"
```

---

### Task 5: Exploration Catalog, Docs & Full Verification

**Files:**
- Modify: `src/engine/exploration.ts`
- Modify: `docs/goal-workflow.md`

- [ ] **Step 1: Update `src/engine/exploration.ts` and `docs/goal-workflow.md`**

Update the `goals` feature guide summary/steps/search keywords and `docs/goal-workflow.md` to accurately describe nested subtask calendar cards, parent-subtask time sync, full-view batch scheduling, and aggregated reminder card actions.

- [ ] **Step 2: Run full test suite, build, hygiene, and git diff check**

Run: `npm test; npm run build:web; npm run check:hygiene; git diff --check`
Expected: All pass with 0 errors.

- [ ] **Step 3: Commit docs & catalog updates**

```bash
git add src/engine/exploration.ts docs/goal-workflow.md
git commit -m "docs(goals): document multilevel scheduling and aggregated reminder actions"
```
