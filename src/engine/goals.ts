import { checkDay, goalDays, localDay } from './goalDays';
import { currentOccurrence, repeats } from './planAlerts';
import { appendChildren, captureName, insertChildren, goalNoteLimit, selection, changeTree, branch, type TreeAction, normalizeTree, normalizeTaskTree } from './goalTree';
import {
  cleanProgressAttachments,
  cleanUnitNotes,
  computeTaskTreeStats,
  ensureBatchCapacity,
  filterFutureRemindersOnResume,
  hasUnfinishedDescendants,
  isTaskTreeGoal,
  parseTaskUnitTag,
  previewTreeModeSwitch,
  TASK_TREE_MAX_BATCH_UNITS,
  TASK_TREE_NOTE_MAX_LENGTH,
  validateDeadline,
  validateTargetUnits,
} from './taskTree';
import { cleanExpectedApps, cleanExpectedDomains } from '../../server/goal-expectation.js';
import type { FocusTask, GoalBatch, GoalEvent, GoalNoteAttachment, GoalSuggestion, OfflineGoalConflict, TaskProgressRecord, TreeMode } from '../types';

export const retentionMs = 30 * 86400000;

export interface GoalVersion {
  at: number;
  actor: string;
  actorId?: string;
  label: string;
  items: FocusTask[];
  treeMode?: TreeMode;
  unread?: boolean;
  submittedAt?: number;
  rejectedName?: string;
}

export interface Goal {
  id: string;
  owner?: string;
  protected?: boolean;
  revision?: number;
  treeMode?: TreeMode;
  deadline?: string; // YYYY-MM-DD overall deadline for task trees
  progressRecords?: TaskProgressRecord[];
  versions: GoalVersion[];
}

export interface Removed {
  descendants?: FocusTask[];
  root: string;
  task: FocusTask;
  at: number;
  index: number;
}

export interface GoalRound {
  id?: string;
  at: number;
  updatedAt?: number;
  seconds: number;
  name: string;
  note: string;
  ids: string[];
  credits?: Map<string, number>;
  inProgress?: boolean;
}

export interface GoalState {
  goals: Goal[];
  selected: string | null;
  more?: string[];
  captureUndo?: { token: string; parent?: string; rows: { id: string; revision: number }[] };
  autoDay?: string;
  dayUndo?: { id: string; revision: number }[];
  migratedTree?: boolean;
  totals?: Map<string, number>;
  rounds?: GoalRound[];
  dataRevision?: number;
  assistantReceipts?: Map<string, { fingerprint: string; goalIds: string[]; createdIds?: string[]; originalLease?: string; notes?: (string | null)[] }>;
  note?: string;
  pending: GoalEvent[];
  offlineConflicts?: OfflineGoalConflict[];
  trash: Removed[];
  received: Record<string, number>;
  lastAddition?: { stream: string; peerId: string; requestId: string; goalId: string; seq: number };
}

export type GoalAction =
  | TreeAction
  | { type: 'reschedule'; ids: string[]; destination: string; reason?: string }
  | { type: 'undoCapture'; token: string }
  | { type: 'autoDay' }
  | { type: 'undoDay'; expected?: GoalState['dayUndo'] }
  | { type: 'split'; requirePlan?: boolean; parentId: string; names: string[]; ordered: boolean; reopenParent?: boolean }
  | { type: 'add'; plannedDay?: string; plan?: 'none' | number; planEnd?: number; requirePlan?: boolean; id: string; name: string; parentId?: string; treeMode?: TreeMode; deadline?: string; targetUnits?: number; append?: boolean; reopenParent?: boolean }
  | { type: 'addTaskNodes'; parentId?: string; deadline?: string; ordered?: boolean; reopenParent?: boolean; nodes: { id?: string; name: string; parentIndex?: number; targetUnits?: number }[] }
  | { type: 'switchTreeMode'; id: string; mode: TreeMode }
  | { type: 'setTreeDeadline'; id: string; deadline?: string }
  | { type: 'setNodeTarget'; id: string; targetUnits?: number }
  | { type: 'recordProgress'; id: string; recordId?: string; clientRequestId?: string; units: number; note?: string; unitNotes?: Record<number, string>; attachments?: GoalNoteAttachment[] }
  | { type: 'editProgressNote'; id: string; recordId: string; note?: string; unitNotes?: Record<number, string> }
  | { type: 'undoProgress'; id: string; recordId: string }
  | { type: 'completeTaskNode'; id: string; confirmEarly?: boolean; note?: string }
  | { type: 'reopenTaskNode'; id: string; newTargetUnits?: number; removeCap?: boolean }
  | { type: 'toggle' | 'reopen' | 'remove' | 'restore' | 'purge' | 'select'; id: string }
  | { type: 'leaveRound'; id: string; complete: boolean }
  | { type: 'read'; id?: string }
  | { type: 'dismissConflict'; id?: string }
  | { type: 'rollback'; id: string; version: number; full: boolean; expected: number }
  | { type: 'decide'; event: GoalEvent; accept: boolean; expected: number }
  | { type: 'receive'; batch: GoalBatch }
  | { type: 'expire' };

export const latest = (goal: Goal) => goal.versions[goal.versions.length - 1];
export function unreadGoals(state?: GoalState) {
  return state?.goals.filter(g => latest(g).items.length && g.versions.some(v => v.unread)) ?? [];
}
export const activeTasks = (state: GoalState) => state.goals.flatMap((g) => latest(g).items);

// Derive archives from the latest version so older saves and rollbacks need no migration.
export function isArchivedGoal(goal: Goal) {
  const items = latest(goal).items;
  if (isTaskTreeGoal(goal)) return !!items[0]?.abandoned;
  return !!items[0]?.abandoned || items.length > 0 && items.every(t => t.done && !t.backlog && !repeats(t));
}

function task(id: string, name: string, createdAt: number, parentId?: string): FocusTask {
  return { id, name, createdAt, parentId, done: false };
}

function expectationFields(
  raw: Pick<GoalSuggestion, 'expectedApps' | 'expectedDomains'>,
): Pick<FocusTask, 'expectedApps' | 'expectedDomains'> {
  const expectedApps = cleanExpectedApps(raw.expectedApps);
  const expectedDomains = cleanExpectedDomains(raw.expectedDomains);
  const fields: Pick<FocusTask, 'expectedApps' | 'expectedDomains'> = {};
  if (expectedApps !== undefined) fields.expectedApps = expectedApps;
  if (expectedDomains !== undefined) fields.expectedDomains = expectedDomains;
  return fields;
}

export function migrateGoals(tasks: FocusTask[], at: number): GoalState {
  // Older versions allowed adding a step after its parent had disappeared.
  // Keep such steps as independent tasks during the one-time migration.
  const groups = new Map<string, FocusTask[]>();
  for (const t of tasks) if (!t.parentId) groups.set(t.id, [t]);
  for (const t of tasks) if (t.parentId) groups.get(t.parentId)?.push(t);
  const goals: Goal[] = [];
  for (const t of tasks) {
    if (t.parentId && groups.has(t.parentId)) continue;
    const items = groups.get(t.id) ?? [{ ...t, parentId: undefined }];
    goals.push({ id: t.id, versions: [{ at, actor: 'VIGIL', label: '升级时的状态', items }] });
  }
  return { goals, selected: tasks.find((t) => !t.done)?.id ?? null, pending: [], trash: [], received: {} };
}

// Steps without an independent recurrence follow their nearest recurring parent.
function occurrenceKeys(items: FocusTask[], now: number) {
  const keys = new Map<string, number>();
  for (const t of items) {
    const key = currentOccurrence(t, now) ??
      (t.parentId ? keys.get(t.parentId) : undefined);
    if (key !== undefined) keys.set(t.id, key);
  }
  return keys;
}

function saveProgress(items: FocusTask[], now: number) {
  const keys = occurrenceKeys(items, now);
  return items.map(t => {
    const key = keys.get(t.id);
    if (key === undefined) {
      if (!t.completedOccurrences) return t;
      return { ...t, completedOccurrences: undefined };
    }
    const dates = t.completedOccurrences ?? [];
    if (t.completedOccurrences && dates.includes(key) === t.done) return t;
    const next = t.done ? [...dates, key].slice(-366) : dates.filter(n => n !== key);
    return { ...t, completedOccurrences: next };
  });
}

function refreshProgress(goal: Goal, now: number) {
  const { items, at } = latest(goal);
  if (!items.some(repeats)) return;
  const keys = occurrenceKeys(items, now);
  let changed = false;
  const next = items.map(t => {
    const key = keys.get(t.id);
    if (key === undefined) return t;
    let dates = t.completedOccurrences;
    if (!Array.isArray(dates)) {
      // Older versions only saved a boolean. Use the start of its last completed run.
      let since = at;
      if (t.done) for (let i = goal.versions.length - 2; i >= 0; i--) {
        const v = goal.versions[i];
        if (!v.items.find(row => row.id === t.id)?.done) break;
        since = v.at;
      }
      const previous = t.done ? occurrenceKeys(items, since).get(t.id) : undefined;
      dates = previous === undefined ? [] : [previous];
    }
    const done = dates.includes(key);
    if (done === t.done && dates === t.completedOccurrences) return t;
    changed = true;
    return { ...t, completedOccurrences: dates, done, undo: done ? t.undo : undefined };
  });
  if (changed) record(goal, normalizeTree(next), now, '更新重复日程');
}

export function record(goal: Goal, items: FocusTask[], at: number, label: string, event?: GoalEvent) {
  goal.revision = (goal.revision ?? goal.versions.length) + 1;
  if (goal.versions.length >= 250) goal.versions.splice(0, goal.versions.length - 249);
  goal.versions.push({
    items: saveProgress(items, at),
    ...(goal.treeMode === 'task' ? { treeMode: 'task' as const } : {}),
    at,
    label,
    actor: event?.actor ?? '我',
    ...(event && { submittedAt: event.at, unread: true }),
  });
}

export function containingGoal(state: GoalState, id: string) {
  return state.goals.find((g) => latest(g).items.some((t) => t.id === id));
}
export function ownedPathIds(goal: Goal, peer: string) {
  const visible = new Set<string>();
  if (!peer || goal.owner !== peer) return visible;
  // Stored trees are parent-first. Broken or cyclic paths stay hidden.
  for (const item of latest(goal).items) {
    if (item.id === goal.id ? !item.parentId && (!item.ownerId || item.ownerId === peer)
      : item.ownerId === peer && item.parentId && visible.has(item.parentId)) visible.add(item.id);
  }
  return visible;
}
export function checkCapacity(state: GoalState, extra: number) {
  if (extra > 0 && activeTasks(state).length + extra > 3000)
    throw Error('目标总数不能超过 3000，请先整理目标再试');
}

export function validRange(start?: number, end?: number) {
  return start !== undefined && end !== undefined && Number.isSafeInteger(start) &&
    Number.isSafeInteger(end) && end > start && Number.isFinite(+new Date(start)) &&
    new Date(start).toDateString() === new Date(end).toDateString();
}

function applyEvent(state: GoalState, event: GoalEvent, at: number, confirmed = false, insertAt = 0) {
  const { goalId, peerId, name } = event;
  if (event.action === 'add_goal') {
    const rows = event.rows ?? [{ name }];
    checkCapacity(state, rows.length);
    const items: FocusTask[] = [];
    for (const row of rows) {
      const parent = row.parent === undefined ? undefined : items[row.parent];
      if (items.length && !parent) throw Error('助手目标层级异常');
      const id = parent ? goalId + ':' + items.length : goalId;
      items.push({
        ...task(id, row.name, event.at, parent?.id),
        ownerId: peerId,
        missingTime: row.missingTime, plan: row.plan ?? 'none', planEnd: row.planEnd, repeat: row.repeat,
        remind: row.remind, note: row.note, ordered: row.ordered,
        backlog: false,
        ...expectationFields(row),
      });
    }
    const goal: Goal = { id: goalId, owner: peerId, versions: [] };
    record(
      goal,
      normalizeTree(items),
      at,
      confirmed ? '已确认新增' : '新增目标',
      event,
    );
    state.goals.splice(insertAt, 0, goal);
    return;
  }
  const goal = containingGoal(state, goalId);
  if (!goal) return;
  const visible = ownedPathIds(goal, peerId);
  if (!visible.has(goalId)) return;
  if ((event.action === 'delete_goal' || event.action === 'move_goal') &&
      branch(latest(goal).items, goalId).some(item => !visible.has(item.id))) return;
  if (event.baseRevision !== (goal.revision ?? goal.versions.length)) return;
  const items = latest(goal).items;
  if (event.action === 'append_goal') {
    if (goalId !== goal.id) return;
    const root = items.find(t => t.id === goalId);
    if (!root) return;
    const rows = event.rows ?? [{ name }];
    checkCapacity(state, rows.length);
    const used = new Set(items.map(t => t.id));
    if (rows.some(row => row.id && used.has(row.id))) return;
    const created: FocusTask[] = [];
    for (const row of rows) {
      const parent = row.parent === undefined ? root : created[row.parent];
      if (!parent) throw Error('助手目标层级异常');
      let id = row.id;
      if (!id) {
        let index = items.length + created.length;
        while (used.has(goalId + ':' + index)) index++;
        id = goalId + ':' + index;
      }
      used.add(id);
      created.push({
        ...task(id, row.name, event.at, parent.id),
        ownerId: peerId,
        missingTime: row.missingTime, plan: row.plan ?? 'none', planEnd: row.planEnd, repeat: row.repeat,
        remind: row.remind, note: row.note, ordered: row.ordered,
        backlog: false,
        ...expectationFields(row),
      });
    }
    record(goal, normalizeTree([...items, ...created]), at, confirmed ? '已确认追加' : '追加条目', event);
    return;
  }
  if (event.action === 'delete_goal') {
    const index = items.findIndex(t => t.id === goalId);
    if (index < 0) return;
    const current = items[index];
    const group = branch(items, goalId);
    state.trash.unshift({ root: goal.id, task: current, descendants: group.slice(1), at, index });
    const groupIds = new Set(group.map(t => t.id));
    state.pending = state.pending.filter(e => !groupIds.has(e.goalId));
    record(goal, index ? normalizeTree(items.filter(t => !group.includes(t))) : [], at,
      index ? '删除微步骤' : '删除目标', event);
    if (state.selected && groupIds.has(state.selected)) state.selected = null;
    if (state.more) state.more = state.more.filter(id => !groupIds.has(id));
    return;
  }
  if (event.action === 'move_goal') {
    if (!event.targetGoalId) return;
    const dest = state.goals.find(g => g.id === event.targetGoalId);
    if (!dest || !ownedPathIds(dest, peerId).has(dest.id)) return;
    if (dest !== goal && event.targetRevision !== (dest.revision ?? dest.versions.length)) return;
    if (goalId === dest.id) return;
    const group = branch(items, goalId);
    if (!group.length) return;
    if (dest !== goal && !latest(dest).items.length) return;
    const moving = group.map(t => ({ ...t, undo: undefined }));
    if (dest === goal) {
      const rest = items.filter(t => !group.includes(t));
      const destRoot = rest.find(t => t.id === dest.id) ?? rest[0];
      if (!destRoot) return;
      moving[0].parentId = destRoot.id;
      record(goal, normalizeTree([
        ...rest.map(t => t === destRoot ? { ...t, folded: false } : t), ...moving,
      ]), at, '调整位置', event);
    } else {
      const rest = items.filter(t => !group.includes(t));
      const destItems = latest(dest).items;
      const destRoot = destItems.find(t => t.id === dest.id) ?? destItems[0];
      if (!destRoot) return;
      moving[0].parentId = destRoot.id;
      if (moving[0].id === goal.id && goal.owner) moving[0].ownerId = goal.owner;
      if (rest.length) record(goal, normalizeTree(rest), at, '移出子树', event);
      else record(goal, [], at, '移入其他目标', event);
      record(dest, normalizeTree([
        ...destItems.map(t => t === destRoot ? { ...t, folded: false } : t), ...moving,
      ]), at, '移入子树', event);
    }
    return;
  }
  if (event.action === 'set_goal_expectation') {
    const index = items.findIndex(t => t.id === goalId);
    if (index < 0) return;
    const current = items[index];
    const expectations = expectationFields(event);
    const next: FocusTask = { ...current };
    if (expectations.expectedApps !== undefined) next.expectedApps = expectations.expectedApps;
    else delete next.expectedApps;
    if (expectations.expectedDomains !== undefined) next.expectedDomains = expectations.expectedDomains;
    else delete next.expectedDomains;
    const sameDomains = (current.expectedDomains === undefined) === (next.expectedDomains === undefined)
      && (!current.expectedDomains || (
        current.expectedDomains.length === next.expectedDomains!.length &&
        current.expectedDomains.every((domain, i) => domain === next.expectedDomains![i])
      ));
    if (sameDomains && JSON.stringify(current.expectedApps) === JSON.stringify(next.expectedApps)) return;
    record(goal, normalizeTree(items.map((t, i) => (i === index ? next : t))), at, '设置预期应用与网站', event);
    return;
  }
  if (event.action === 'schedule_goal') {
    const { plan, planEnd } = event;
    if (!validRange(plan, planEnd)) return;
    record(goal, items.map(t => t.id === goalId
      ? { ...t, plan, planEnd, plannedDay: undefined, missingTime: undefined } : t), at, '更新时段', event);
    return;
  }
  if (event.action !== 'rename_goal') return;
  if (items.some((t) => t.id === goalId && t.name !== name)) {
    record(
      goal,
      items.map((t) => (t.id === goalId ? { ...t, name } : t)),
      at,
      confirmed ? '已确认改名' : '修改目标',
      event,
    );
  }
}

function receive(state: GoalState, batch: GoalBatch, now: number) {
  for (const event of batch.events) {
    if (event.seq <= (state.received[batch.stream] ?? 0)) continue;
    if (event.action !== 'add_goal') applyEvent(state, event, now);
    else if (!containingGoal(state, event.goalId) && !state.goals.some(g => g.id === event.goalId)) {
      // A single add_goal request can span several deliveries (64 events per page).
      const prev = state.lastAddition;
      const sameRequest = prev && prev.stream === batch.stream && prev.seq + 1 === event.seq &&
        prev.peerId === event.peerId && prev.requestId === event.requestId;
      const insertAt = sameRequest ? state.goals.findIndex(g => g.id === prev.goalId) + 1 : 0;
      applyEvent(state, event, now, false, insertAt);
      if (event.requestId) state.lastAddition = { stream: batch.stream, peerId: event.peerId,
        requestId: event.requestId, goalId: event.goalId, seq: event.seq };
    }
    // IndexedDB commits the cursor and content together.
    state.received[batch.stream] = event.seq;
  }
}

function purge(state: GoalState, item: Removed) {
  const ids = new Set([item.task.id, ...(item.descendants ?? []).map((t) => t.id)]);
  if (item.task.id === item.root) {
    for (const row of state.trash.filter((r) => r.root === item.root)) {
      ids.add(row.task.id);
      row.descendants?.forEach((t) => ids.add(t.id));
    }
  }
  for (const id of ids) state.totals?.delete(id);
  const strip = (items: FocusTask[]) => items.filter((t) => !ids.has(t.id));
  state.pending = state.pending.filter((e) => !ids.has(e.goalId));
  state.trash = state.trash.filter((r) => !ids.has(r.task.id) && !ids.has(r.root));
  for (const r of state.trash) if (r.descendants) r.descendants = strip(r.descendants);
  state.goals = state.goals.filter((g) => !ids.has(g.id));
  for (const g of state.goals) {
    if (g.progressRecords?.length) {
      g.progressRecords = g.progressRecords.filter((rec) => !ids.has(rec.nodeId));
    }
    for (const v of g.versions) {
      if (!v.items.some((t) => ids.has(t.id))) continue;
      const removed = new Set(ids);
      for (const t of v.items) if (t.parentId && removed.has(t.parentId)) removed.add(t.id);
      v.items = v.items.filter((t) => !removed.has(t.id));
      g.revision = (g.revision ?? g.versions.length) + 1;
    }
  }
}

export function rollbackItems(goal: Goal, version: number, full: boolean) {
  const old = goal.versions[version].items;
  const [root, ...steps] = latest(goal).items;
  if (!full) return [{ ...root, name: old[0].name }, ...steps];
  const current = new Map(latest(goal).items.map(t => [t.id, t]));
  return old.map(task => {
    const live = current.get(task.id);
    if (!live) return task;
    const restored = { ...task };
    delete restored.expectedApps;
    if (live.expectedApps) restored.expectedApps = [...live.expectedApps];
    delete restored.expectedDomains;
    if (live.expectedDomains) restored.expectedDomains = [...live.expectedDomains];
    return restored;
  });
}

// Mutate only the private copy read inside one IndexedDB transaction.
// Historical task objects are immutable, including after a restore.
export function updateGoals(state: GoalState, action: GoalAction, now: number, source: 'local' | 'assistant' = 'local') {
  if (source === 'local' && action.type === 'tree') {
    const edits = action.op === 'batchEdit' ? action.edits : action.op === 'edit' ? [action] : [];
    if (edits.some(({ patch }) => 'expectedApps' in patch || 'expectedDomains' in patch))
      throw Error('仅授权助手可修改预期');
  }
  applyAction(state, action, now, source);
  if (state.selected || state.more?.length) {
    const valid = new Set(selection(state, now).chosen.map(t => t.id));
    const [first, ...more] = [state.selected, ...(state.more ?? [])].filter((id): id is string => !!id && valid.has(id));
    state.selected = first ?? null;
    state.more = more;
  }
}

function applyRestoredTreeMode(goal: Goal, version: GoalVersion, items: FocusTask[]) {
  const restoringTask = version.treeMode === 'task';
  if (!restoringTask && !isTaskTreeGoal(goal)) return items;
  if (restoringTask) {
    goal.treeMode = 'task';
    return normalizeTaskTree(
      items.map((t) => ({ ...t, remindersPaused: true })),
      goal.progressRecords ?? [],
    );
  }
  delete goal.treeMode;
  return normalizeTree(items.map((t) => {
    const copy = { ...t };
    delete copy.remindersPaused;
    delete copy.autoCompleted;
    return copy;
  }));
}

function applyTaskTreeCheckbox(state: GoalState, id: string, now: number, source: 'local' | 'assistant') {
  const goal = containingGoal(state, id);
  if (!goal || !isTaskTreeGoal(goal)) return false;
  if (source === 'assistant') throw Error('任务树请在桌面通过推进、结束或重新打开操作');
  const node = latest(goal).items.find((t) => t.id === id);
  if (!node) return true;
  applyAction(
    state,
    node.done ? { type: 'reopenTaskNode', id } : { type: 'completeTaskNode', id, confirmEarly: true },
    now,
    source,
  );
  return true;
}

function applyAction(state: GoalState, action: GoalAction, now: number, source: 'local' | 'assistant' = 'local') {
  for (const item of state.trash) {
    if (now - item.at >= retentionMs) purge(state, item);
  }
  if (!state.migratedTree) {
    for (const g of state.goals)
      latest(g).items = latest(g).items.map((t) =>
        t.parentId && t.name.startsWith('↳ 第一步：') ? { ...t, name: t.name.slice('↳ 第一步：'.length) } : t,
      );
    state.migratedTree = true;
  }
  for (const g of state.goals) refreshProgress(g, now);
  if (action.type === 'tree') return changeTree(state, action, now);
  switch (action.type) {
    case 'undoCapture': {
      const undo = state.captureUndo;
      if (!undo || undo.token !== action.token) throw Error('目标已有变化，无法撤销');
      const targets = undo.rows.map(row => {
        const goal = state.goals.find(g => g.id === row.id);
        if (!goal || goal.revision !== row.revision) throw Error('目标已有变化，无法撤销');
        return goal;
      });
      if (undo.parent) {
        const goal = targets[0];
        record(goal, goal.versions.at(-2)!.items, now, '撤销拆解');
      } else {
        for (const goal of targets) applyAction(state, { type: 'remove', id: goal.id }, now);
      }
      delete state.captureUndo;
      return;
    }
    case 'autoDay': {
      const today = localDay(now);
      if (state.autoDay === today) return;
      const taskTreeIds = new Set(state.goals.filter(isTaskTreeGoal).flatMap(g => latest(g).items.map(t => t.id)));
      const { overdue } = goalDays(activeTasks(state), now, taskTreeIds);
      state.autoDay = today;
      if (!overdue.size) return;
      state.dayUndo = state.goals.filter(g => !isTaskTreeGoal(g) && overdue.has(g.id)).map(goal => {
        const [root, ...steps] = latest(goal).items;
        record(goal, [{ ...root, plannedDay: today, plan: 'none', planEnd: undefined, remind: undefined },
          ...steps], now, '自动顺延');
        return { id: goal.id, revision: goal.revision! };
      });
      return;
    }
    case 'undoDay': {
      if (!state.dayUndo?.length) return;
      if (action.expected && (action.expected.length !== state.dayUndo.length || action.expected.some(
        (item, i) => item.id !== state.dayUndo![i].id || item.revision !== state.dayUndo![i].revision)))
        throw Error('目标已有新变化，请到历史中查看');
      const goals = state.dayUndo.map(({ id, revision }) => {
        const goal = state.goals.find(g => g.id === id);
        if (!goal || goal.revision !== revision || goal.versions.length < 2)
          throw Error('目标已有新变化，请到历史中查看');
        return goal;
      });
      for (const goal of goals) record(goal, goal.versions.at(-2)!.items, now, '撤销跨日处理');
      delete state.dayUndo;
      return;
    }
    case 'reschedule': {
      const { destination, ids } = action;
      const reason = action.reason?.trim();
      if (destination === 'abandon') {
        if (!reason || reason.length > 500) throw Error('请填写放弃原因，最多 500 字');
      } else if (destination !== 'waiting' && destination !== 'complete') {
        checkDay(destination);
        if (destination < localDay(now)) throw Error('请选择今天或之后的日期');
      }
      const targets = new Set(ids);
      const goals = state.goals.filter(g => targets.has(g.id));
      if (!ids.length || goals.length !== ids.length || goals.some(g => {
        if (isTaskTreeGoal(g)) return true;
        const root = latest(g).items[0];
        return !root || root.done || root.backlog || root.abandoned || repeats(root);
      })) throw Error('目标状态已变化，请重新选择');
      state.dayUndo = goals.map(goal => {
        const rows = latest(goal).items;
        if (destination === 'complete') {
          changeTree(state, { type: 'tree', op: 'toggle', id: goal.id }, now);
        } else if (destination === 'waiting') {
          record(goal, rows.map(t => ({ ...t, backlog: true, linked: false })), now, '暂存到待安排');
        } else {
          const [root, ...steps] = rows;
          const next = { ...root };
          if (destination === 'abandon') next.abandoned = { reason: reason!, at: now };
          else if (typeof root.plan === 'number') {
            const day = new Date(destination + 'T12:00');
            const start = new Date(root.plan);
            start.setFullYear(day.getFullYear(), day.getMonth(), day.getDate());
            if (localDay(+start) !== destination) throw Error('该日期无法安排原时段');
            next.plan = +start;
            if (root.planEnd !== undefined) next.planEnd = +start + (root.planEnd - root.plan);
          } else next.plannedDay = destination;
          record(goal, [next, ...steps], now,
            next.abandoned ? '放弃目标' : destination === localDay(now) ? '今天继续' : '改期至 ' + destination);
        }
        return { id: goal.id, revision: goal.revision! };
      });
      return;
    }
    case 'expire':
      return;
    case 'receive':
      return receive(state, action.batch, now);
    case 'leaveRound': {
      const item = activeTasks(state).find(t => t.id === action.id);
      if (action.complete && item && !item.done && !item.backlog) {
        if (!applyTaskTreeCheckbox(state, action.id, now, source))
          changeTree(state, { type: 'tree', op: 'toggle', id: action.id }, now);
      }
      const ids = [state.selected, ...(state.more ?? [])].filter((id): id is string => !!id && id !== action.id);
      state.selected = ids.shift() ?? null;
      state.more = ids;
      return;
    }
    case 'read':
      for (const g of state.goals)
        if (!action.id || g.id === action.id) {
          for (const v of g.versions) v.unread = false;
        }
      return;
    case 'dismissConflict':
      if (!state.offlineConflicts?.length) return;
      state.offlineConflicts = action.id
        ? state.offlineConflicts.filter((c) => c.id !== action.id)
        : [];
      return;
    case 'decide': {
      const { event, accept } = action;
      const first = state.pending.find((e) => e.goalId === event.goalId);
      if (!first || first.seq !== event.seq) return;
      const goal = containingGoal(state, first.goalId);
      if ((goal?.revision ?? goal?.versions.length ?? 0) !== action.expected)
        throw new Error('目标已更新，请重新核对差异');
      if (accept) applyEvent(state, first, now, true);
      else if (first.action === 'add_goal')
        state.pending = state.pending.filter((e) => e.goalId !== first.goalId);
      else if (goal) {
        if (first.action === 'set_goal_expectation')
          record(goal, latest(goal).items, now, '拒绝了 ' + first.actor + ' 的预期设置');
        else {
          record(goal, latest(goal).items, now, '拒绝了 ' + first.actor + ' 的改名');
          latest(goal).rejectedName = first.name;
        }
      }
      state.pending = state.pending.filter((e) => e !== first);
      return;
    }
    case 'split': {
      const { parentId, names, ordered } = action;
      checkCapacity(state, names.length);
      if (names.length > 300)
        throw Error('每次最多拆解 300 项，目标总数不能超过 3000');
      if (names.some((name) => !name.trim() || name.length > goalNoteLimit)) throw Error('子任务需为 1–2000 字');
      const goal = state.goals.find((g) => latest(g).items.some((t) => t.id === parentId));
      if (!goal) throw Error('目标已移除');
      const items = latest(goal).items;
      const parent = items.find((t) => t.id === parentId)!;
      if (!names.length && !!parent.ordered === ordered) return;
      const inTaskTree = isTaskTreeGoal(goal);
      if (inTaskTree && parent.done && !action.reopenParent) {
        throw Error('该节点已封顶，新增子项前请先重新打开');
      }
      const children = names.map((name) => {
        const captured = captureName(name);
        const next = task(crypto.randomUUID(), captured.name, now, parentId);
        if (captured.note) next.note = captured.note;
        if (inTaskTree) {
          next.remindersPaused = true;
        } else if (parent.backlog || action.requirePlan) {
          Object.assign(next, { backlog: true, plan: 'pending' });
        }
        return next;
      });
      const updated = items.map((t) => {
        if (t !== parent) return t;
        const copy: FocusTask = { ...t, ordered, folded: children.length ? false : t.folded };
        if (inTaskTree && copy.done && action.reopenParent) {
          copy.done = false;
          delete copy.autoCompleted;
        }
        return copy;
      });
      const nextItems = inTaskTree
        ? appendChildren(updated, parentId, children, goal.progressRecords ?? [])
        : insertChildren(updated, parentId, children);
      record(
        goal,
        nextItems,
        now,
        children.length ? '拆分子任务' : '调整子任务顺序',
      );
      return;
    }
    case 'add': {
      checkCapacity(state, 1);
      if (!action.name.trim() || action.name.length > 500) throw Error('任务名称需为 1–500 字');
      const existingParentGoal = action.parentId
        ? state.goals.find((g) => latest(g).items.some((t) => t.id === action.parentId))
        : undefined;
      const inTaskContext = action.parentId ? isTaskTreeGoal(existingParentGoal) : action.treeMode === 'task';
      const parsedUnit = inTaskContext ? parseTaskUnitTag(action.name) : { name: action.name };
      const effectiveName = parsedUnit.name || action.name;
      const next = task(action.id, effectiveName, now, action.parentId);
      const targetUnits = validateTargetUnits(
        action.targetUnits !== undefined ? action.targetUnits : parsedUnit.targetUnits,
      );
      if (targetUnits !== undefined) next.targetUnits = targetUnits;
      if (typeof action.plan === 'number' && !validRange(action.plan, action.planEnd))
        throw Error('请填写同一天内的有效起止时间');
      if (action.plannedDay !== undefined) {
        checkDay(action.plannedDay);
        if (action.plan !== 'none') throw Error('日期和时段不能同时设置');
        next.plannedDay = action.plannedDay;
      }
      if (action.plan !== undefined) Object.assign(next, { plan: action.plan, planEnd: action.planEnd });
      if (action.requirePlan)
        Object.assign(next, { backlog: true, plan: 'pending', linked: !action.parentId });
      if (action.parentId) {
        const parent = state.goals.find((g) => latest(g).items.some((t) => t.id === action.parentId));
        if (!parent) return;
        const items = latest(parent).items;
        const target = items.find((t) => t.id === action.parentId)!;
        const inTaskTree = isTaskTreeGoal(parent);
        if (inTaskTree) {
          if (target.done && !action.reopenParent) {
            throw Error('该节点已封顶，新增子项前请先重新打开');
          }
          delete next.backlog;
          delete next.linked;
          delete next.plannedDay;
          delete next.plan;
          delete next.planEnd;
          next.remindersPaused = true;
        } else if (target.backlog) {
          Object.assign(next, { backlog: true, plan: 'pending' });
        }
        const prepared = items.map((t) => {
          if (t !== target) return t;
          const copy: FocusTask = { ...t, folded: false };
          if (inTaskTree && copy.done && action.reopenParent) {
            copy.done = false;
            delete copy.autoCompleted;
          }
          return copy;
        });
        const nextItems = action.append
          ? appendChildren(prepared, target.id, [next], inTaskTree ? (parent.progressRecords ?? []) : undefined)
          : inTaskTree
            ? normalizeTaskTree([
                ...prepared.slice(0, prepared.indexOf(prepared.find(t => t.id === target.id)!) + 1),
                next,
                ...prepared.slice(prepared.indexOf(prepared.find(t => t.id === target.id)!) + 1),
              ], parent.progressRecords ?? [])
            : insertChildren(prepared, target.id, [next]);
        record(
          parent,
          nextItems,
          now,
          action.append ? '追加同级子任务' : '拆分子任务',
        );
      } else {
        const mode: TreeMode = action.treeMode === 'task' ? 'task' : 'goal';
        const deadline = mode === 'task' ? validateDeadline(action.deadline) : undefined;
        if (mode === 'task') {
          delete next.backlog;
          delete next.linked;
          delete next.plannedDay;
          delete next.plan;
          delete next.planEnd;
          next.remindersPaused = true;
        }
        const created: Goal = {
          id: next.id,
          ...(mode === 'task' ? { treeMode: 'task' as const } : {}),
          ...(deadline ? { deadline } : {}),
          versions: [],
        };
        record(created, [next], now, mode === 'task' ? '新增任务树' : '新增目标');
        state.goals.unshift(created);
      }
      return;
    }
    case 'addTaskNodes': {
      const rawNodes = action.nodes;
      if (!rawNodes.length || rawNodes.length > 300) {
        throw Error('每次须添加 1–300 个任务单元');
      }
      checkCapacity(state, rawNodes.length);
      const createdIds: string[] = [];
      const built: FocusTask[] = rawNodes.map((raw, idx) => {
        const parsed = parseTaskUnitTag(raw.name);
        const name = (parsed.name || raw.name).trim();
        if (!name || name.length > 500) throw Error('任务名称需为 1–500 字');
        const id = raw.id || crypto.randomUUID();
        createdIds.push(id);
        let parentId: string | undefined;
        if (raw.parentIndex !== undefined) {
          if (!Number.isSafeInteger(raw.parentIndex) || raw.parentIndex < 0 || raw.parentIndex >= idx) {
            throw Error('任务层级异常');
          }
          parentId = createdIds[raw.parentIndex];
        } else if (action.parentId) {
          parentId = action.parentId;
        }
        const node = task(id, name, now, parentId);
        const cap = validateTargetUnits(raw.targetUnits !== undefined ? raw.targetUnits : parsed.targetUnits);
        if (cap !== undefined) node.targetUnits = cap;
        node.remindersPaused = true;
        return node;
      });
      if (action.parentId) {
        const goal = state.goals.find((g) => latest(g).items.some((t) => t.id === action.parentId));
        if (!goal || !isTaskTreeGoal(goal)) throw Error('目标不存在或不是任务树');
        const items = latest(goal).items;
        const target = items.find((t) => t.id === action.parentId)!;
        if (target.done && !action.reopenParent) {
          throw Error('该节点已封顶，新增子项前请先重新打开');
        }
        const prepared = items.map((t) => {
          if (t !== target) return t;
          const copy: FocusTask = {
            ...t,
            folded: false,
            ...(action.ordered !== undefined ? { ordered: action.ordered } : {}),
          };
          if (copy.done && action.reopenParent) {
            copy.done = false;
            delete copy.autoCompleted;
          }
          return copy;
        });
        const nextItems = appendChildren(prepared, target.id, built, goal.progressRecords ?? []);
        record(goal, nextItems, now, built.length > 1 ? '批量添加子任务' : '追加同级子任务');
      } else {
        // Group into one or more task trees (each root node without parentIndex starts a tree)
        const deadline = validateDeadline(action.deadline);
        const rootIndices: number[] = [];
        built.forEach((node, idx) => {
          if (!node.parentId) rootIndices.push(idx);
        });
        const createdGoals: Goal[] = [];
        for (let r = 0; r < rootIndices.length; r++) {
          const start = rootIndices[r];
          const end = r + 1 < rootIndices.length ? rootIndices[r + 1] : built.length;
          const slice = built.slice(start, end);
          const created: Goal = {
            id: slice[0].id,
            treeMode: 'task',
            ...(deadline ? { deadline } : {}),
            versions: [],
          };
          record(created, normalizeTaskTree(slice, []), now, '新增任务树');
          createdGoals.push(created);
        }
        state.goals.unshift(...createdGoals);
      }
      return;
    }
    case 'switchTreeMode': {
      const goal = state.goals.find((g) => g.id === action.id);
      if (!goal) throw Error('目标不存在');
      const preview = previewTreeModeSwitch(goal, action.mode, now);
      if (!preview.allowed) throw Error(preview.reason || '无法切换模式');
      const items = latest(goal).items;
      if (action.mode === 'task') {
        goal.treeMode = 'task';
        const next = items.map((t) => ({ ...t, remindersPaused: true }));
        record(goal, normalizeTaskTree(next, goal.progressRecords ?? []), now, '切换为任务树');
      } else {
        delete goal.treeMode;
        const resumed = filterFutureRemindersOnResume(items, now).map((t) => {
          const copy = { ...t };
          delete copy.remindersPaused;
          delete copy.autoCompleted;
          return copy;
        });
        record(goal, normalizeTree(resumed), now, '切换为目标树');
      }
      return;
    }
    case 'setTreeDeadline': {
      const goal = state.goals.find((g) => g.id === action.id);
      if (!goal || !isTaskTreeGoal(goal)) throw Error('仅任务树根项可设置整体截止日期');
      const deadline = validateDeadline(action.deadline);
      if (deadline) goal.deadline = deadline;
      else delete goal.deadline;
      record(goal, latest(goal).items, now, deadline ? '设置整体截止日期 ' + deadline : '清除整体截止日期');
      return;
    }
    case 'setNodeTarget': {
      const goal = containingGoal(state, action.id);
      if (!goal || !isTaskTreeGoal(goal)) throw Error('仅任务树节点可设置目标上限');
      const targetUnits = validateTargetUnits(action.targetUnits);
      const stats = computeTaskTreeStats(goal, localDay(now));
      const own = stats.byNode.get(action.id)?.ownUnits ?? 0;
      if (targetUnits !== undefined && targetUnits < own) {
        throw Error(`目标上限不能小于当前已投入量（${own}）`);
      }
      const next = latest(goal).items.map((t) => {
        if (t.id !== action.id) return t;
        const copy = { ...t };
        if (targetUnits !== undefined) copy.targetUnits = targetUnits;
        else delete copy.targetUnits;
        return copy;
      });
      record(goal, normalizeTaskTree(next, goal.progressRecords ?? []), now,
        targetUnits !== undefined ? `设置上限 ${targetUnits}` : '改为无上限');
      return;
    }
    case 'recordProgress': {
      const goal = containingGoal(state, action.id);
      if (!goal || !isTaskTreeGoal(goal)) throw Error('仅任务树可记录推进');
      const items = latest(goal).items;
      const node = items.find((t) => t.id === action.id);
      if (!node) throw Error('节点不存在');
      if (action.clientRequestId && goal.progressRecords?.some((r) => r.clientRequestId === action.clientRequestId)) {
        return; // Idempotent duplicate submission
      }
      if (!Number.isSafeInteger(action.units) || action.units < 1 || action.units > TASK_TREE_MAX_BATCH_UNITS) {
        throw Error(`单次推进须为 1–${TASK_TREE_MAX_BATCH_UNITS} 的整数`);
      }
      if (node.done) {
        throw Error('该节点已完成，如需继续推进请先重新打开');
      }
      const stats = computeTaskTreeStats(goal, localDay(now));
      const own = stats.byNode.get(node.id)?.ownUnits ?? 0;
      if (node.targetUnits !== undefined && own + action.units > node.targetUnits) {
        throw Error(`超出目标上限（剩余 ${Math.max(0, node.targetUnits - own)}），请调整数量或提高上限`);
      }
      const note = action.note?.trim();
      if (note && note.length > TASK_TREE_NOTE_MAX_LENGTH) {
        throw Error(`备注不能超过 ${TASK_TREE_NOTE_MAX_LENGTH} 字`);
      }
      const unitNotes = cleanUnitNotes(action.unitNotes, action.units);
      const attachments = cleanProgressAttachments(action.attachments);
      ensureBatchCapacity(goal, 1);
      const rec: TaskProgressRecord = {
        id: action.recordId || crypto.randomUUID(),
        ...(action.clientRequestId ? { clientRequestId: action.clientRequestId } : {}),
        nodeId: node.id,
        at: now,
        localDate: localDay(now),
        units: action.units,
        kind: 'progress',
        ...(note ? { note } : {}),
        ...(unitNotes ? { unitNotes } : {}),
        ...(attachments ? { attachments } : {}),
      };
      goal.progressRecords = [...(goal.progressRecords ?? []), rec];
      record(goal, normalizeTaskTree(items, goal.progressRecords), now, `推进「${node.name}」+${action.units}`);
      return;
    }
    case 'editProgressNote': {
      const goal = containingGoal(state, action.id);
      if (!goal) throw Error('目标不存在');
      const records = goal.progressRecords ?? [];
      const idx = records.findIndex((r) => r.id === action.recordId && r.nodeId === action.id && !r.undoneAt);
      if (idx < 0) throw Error('推进记录不存在或已撤销');
      const targetRec = records[idx];
      const note = action.note?.trim();
      if (note && note.length > TASK_TREE_NOTE_MAX_LENGTH) {
        throw Error(`备注不能超过 ${TASK_TREE_NOTE_MAX_LENGTH} 字`);
      }
      const unitNotes = 'unitNotes' in action ? cleanUnitNotes(action.unitNotes, targetRec.units) : targetRec.unitNotes;
      const updated: TaskProgressRecord = { ...targetRec };
      if (note) updated.note = note;
      else delete updated.note;
      if (unitNotes) updated.unitNotes = unitNotes;
      else delete updated.unitNotes;
      goal.progressRecords = records.map((r, i) => (i === idx ? updated : r));
      record(goal, latest(goal).items, now, '编辑推进备注');
      return;
    }
    case 'undoProgress': {
      const goal = containingGoal(state, action.id);
      if (!goal || !isTaskTreeGoal(goal)) throw Error('仅任务树可撤销推进');
      const records = goal.progressRecords ?? [];
      const idx = records.findIndex((r) => r.id === action.recordId && r.nodeId === action.id && !r.undoneAt);
      if (idx < 0) throw Error('推进记录不存在或已撤销');
      const targetRec = records[idx];
      goal.progressRecords = records.map((r, i) => (i === idx ? { ...r, undoneAt: now } : r));
      const items = latest(goal).items.map((t) => {
        if (t.id !== action.id) return t;
        // If undoing a completion record, reopen the node; quantitative shortfalls are handled by reconcileTaskTreeCompletion.
        if (targetRec.kind === 'complete') {
          const copy = { ...t, done: false };
          delete copy.autoCompleted;
          return copy;
        }
        return t;
      });
      record(goal, normalizeTaskTree(items, goal.progressRecords), now,
        targetRec.units > 0 ? `撤销推进 -${targetRec.units}` : '撤销完成封顶');
      return;
    }
    case 'completeTaskNode': {
      const goal = containingGoal(state, action.id);
      if (!goal || !isTaskTreeGoal(goal)) throw Error('仅任务树支持此操作');
      const items = latest(goal).items;
      const node = items.find((t) => t.id === action.id);
      if (!node) throw Error('节点不存在');
      if (node.done) return;
      if (hasUnfinishedDescendants(items, node.id)) {
        throw Error('存在未完成的子节点，请先完成或处理全部子项');
      }
      const stats = computeTaskTreeStats(goal, localDay(now));
      const own = stats.byNode.get(node.id)?.ownUnits ?? 0;
      const isEarlyQuantitative = node.targetUnits !== undefined && own < node.targetUnits;
      if (isEarlyQuantitative && !action.confirmEarly) {
        throw Error('定量任务尚未满额，提前结束需要确认');
      }
      ensureBatchCapacity(goal, 1);
      const addedUnits = own === 0 ? 1 : 0;
      const note = action.note?.trim();
      const rec: TaskProgressRecord = {
        id: crypto.randomUUID(),
        nodeId: node.id,
        at: now,
        localDate: localDay(now),
        units: addedUnits,
        kind: 'complete',
        ...(note ? { note: note.slice(0, TASK_TREE_NOTE_MAX_LENGTH) } : {}),
      };
      goal.progressRecords = [...(goal.progressRecords ?? []), rec];
      const next = items.map((t) =>
        t.id === node.id ? { ...t, done: true, autoCompleted: false } : t,
      );
      record(goal, normalizeTaskTree(next, goal.progressRecords), now,
        isEarlyQuantitative ? `提前结束「${node.name}」` : `完成「${node.name}」`);
      return;
    }
    case 'reopenTaskNode': {
      const goal = containingGoal(state, action.id);
      if (!goal || !isTaskTreeGoal(goal)) throw Error('仅任务树支持此操作');
      const items = latest(goal).items;
      const node = items.find((t) => t.id === action.id);
      if (!node) throw Error('节点不存在');
      if (!node.done) return;
      const stats = computeTaskTreeStats(goal, localDay(now));
      const own = stats.byNode.get(node.id)?.ownUnits ?? 0;
      let nextTarget = node.targetUnits;
      if (action.removeCap) {
        nextTarget = undefined;
      } else if (action.newTargetUnits !== undefined) {
        nextTarget = validateTargetUnits(action.newTargetUnits);
      }
      if (nextTarget !== undefined && own >= nextTarget) {
        throw Error('当前已达上限，重新打开前请提高上限、改为无上限或新增子项');
      }
      const next = items.map((t) => {
        if (t.id !== node.id) return t;
        const copy: FocusTask = { ...t, done: false };
        delete copy.autoCompleted;
        if (nextTarget !== undefined) copy.targetUnits = nextTarget;
        else delete copy.targetUnits;
        return copy;
      });
      record(goal, normalizeTaskTree(next, goal.progressRecords ?? []), now, `重新打开「${node.name}」`);
      return;
    }
    case 'purge':
    case 'restore': {
      const removed = state.trash.find((t) => t.task.id === action.id);
      if (!removed) return;
      if (action.type === 'purge') return purge(state, removed);
      const goal = state.goals.find((g) => g.id === removed.root)!;
      let items = [...latest(goal).items];
      if (removed.task.id === removed.root) {
        const previous = goal.versions[goal.versions.length - 2];
        items = applyRestoredTreeMode(goal, previous, previous.items);
      } else {
        if (!items.length) throw new Error('请先恢复所属目标');
        if (!items.some((t) => t.id === removed.task.parentId)) throw new Error('请先恢复上级任务');
        items.splice(removed.index, 0, removed.task, ...(removed.descendants ?? []));
        items = isTaskTreeGoal(goal) ? normalizeTaskTree(items, goal.progressRecords ?? []) : normalizeTree(items);
      }
      const elsewhere = new Set(
        state.goals.filter((g) => g !== goal).flatMap((g) => latest(g).items.map((t) => t.id)),
      );
      const ids = new Set(items.map((t) => t.id));
      if (ids.size !== items.length || items.some((t) => elsewhere.has(t.id)))
        throw Error('恢复冲突：目标已存在');
      checkCapacity(state, items.length - latest(goal).items.length);
      state.trash = state.trash.filter((t) => t !== removed);
      record(goal, items, now, '从已删除中恢复');
      return;
    }
  }
  const goal = state.goals.find((g) => latest(g).items.some((t) => t.id === action.id));
  if (!goal) return;
  const items = latest(goal).items;
  const index = items.findIndex((t) => t.id === action.id);
  const current = items[index];
  switch (action.type) {
    case 'select':
      state.more = [];
      state.selected = action.id;
      return;
    case 'reopen':
      if (goal.id !== action.id || !isArchivedGoal(goal)) return;
      if (current.abandoned) {
        record(goal, [{ ...current, abandoned: undefined }, ...items.slice(1)], now, '恢复放弃的目标');
        return;
      }
      if (current.undo || items.length === 1) {
        if (applyTaskTreeCheckbox(state, action.id, now, source)) return;
        return changeTree(state, { type: 'tree', op: 'toggle', id: action.id }, now);
      }
      record(goal, items.map(t => ({ ...t, done: false, undo: undefined })), now, '重新打开全部步骤');
      return;
    case 'toggle':
      if (applyTaskTreeCheckbox(state, action.id, now, source)) return;
      return changeTree(state, { type: 'tree', op: 'toggle', id: action.id }, now);
    case 'remove': {
      const group = branch(items, current.id);
      state.trash.unshift({ root: goal.id, task: current, descendants: group.slice(1), at: now, index });
      state.pending = state.pending.filter((e) => !group.some((t) => t.id === e.goalId));
      record(
        goal,
        index ? (isTaskTreeGoal(goal) ? normalizeTaskTree(items.filter((t) => !group.includes(t)), goal.progressRecords ?? []) : normalizeTree(items.filter((t) => !group.includes(t)))) : [],
        now,
        index ? '删除微步骤' : '删除目标',
      );
      break;
    }
    case 'rollback': {
      if ((goal.revision ?? goal.versions.length) !== action.expected)
        throw new Error('目标已更新，请重新预览');
      if (!goal.versions[action.version]?.items.length) return;
      const restored = rollbackItems(goal, action.version, action.full);
      const next = action.full
        ? applyRestoredTreeMode(goal, goal.versions[action.version], restored)
        : restored;
      if (
        next.some((t) =>
          state.trash.some(
            (r) => r.descendants?.some((d) => d.id === t.id) && !next.some((n) => n.id === r.task.id),
          ),
        )
      )
        throw Error('任务在其他已删除分支，请先恢复该分支');
      if (next.some((t) => state.goals.some((g) => g !== goal && latest(g).items.some((x) => x.id === t.id))))
        throw new Error('任务已移至其他目标，请先移回再恢复');
      state.trash = state.trash.filter((t) => !next.some((n) => n.id === t.task.id));
      checkCapacity(state, next.length - items.length);
      delete goal.protected;
      record(goal, next, now, (action.full ? '完整恢复' : '仅恢复文字') + ' · v' + (action.version + 1));
      break;
    }
  }
  if (!activeTasks(state).some((t) => t.id === state.selected)) state.selected = null;
}
