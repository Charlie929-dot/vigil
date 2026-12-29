import { checkDay, goalDay, goalDays, localDay } from './goalDays';
import { currentOccurrence, repeats } from './planAlerts';
import { captureName, goalNoteLimit, selection, changeTree, branch, type TreeAction, normalizeTree } from './goalTree';
import { cleanExpectedAppGroupId, cleanExpectedApps, cleanExpectedDomains } from '../../server/goal-expectation.js';
import type { FocusTask, GoalBatch, GoalEvent, GoalSuggestion } from '../types';

export const retentionMs = 30 * 86400000;

export interface GoalVersion {
  at: number;
  actor: string;
  label: string;
  items: FocusTask[];
  unread?: boolean;
  submittedAt?: number;
  rejectedName?: string;
}

export interface Goal {
  id: string;
  owner?: string;
  protected?: boolean;
  revision?: number;
  versions: GoalVersion[];
}

export interface Removed {
  descendants?: FocusTask[];
  root: string;
  task: FocusTask;
  at: number;
  index: number;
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
  rounds?: { at: number; seconds: number; name: string; note: string; ids: string[]; credits?: Map<string, number> }[];
  dataRevision?: number;
  assistantReceipts?: Map<string, { fingerprint: string; goalIds: string[]; notes?: (string | null)[] }>;
  note?: string;
  pending: GoalEvent[];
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
  | { type: 'split'; requirePlan?: boolean; parentId: string; names: string[]; ordered: boolean }
  | { type: 'add'; plannedDay?: string; plan?: 'none' | number; planEnd?: number; requirePlan?: boolean; id: string; name: string; parentId?: string }
  | { type: 'toggle' | 'reopen' | 'remove' | 'restore' | 'purge' | 'select'; id: string }
  | { type: 'leaveRound'; id: string; complete: boolean }
  | { type: 'read'; id?: string }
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
  return !!items[0]?.abandoned || items.length > 0 && items.every(t => t.done && !t.backlog && !repeats(t));
}

function task(id: string, name: string, createdAt: number, parentId?: string): FocusTask {
  return { id, name, createdAt, parentId, done: false, estimatedRounds: 1, completedRounds: 0 };
}

function expectationFields(
  raw: Pick<GoalSuggestion, 'expectedAppGroupId' | 'expectedApps' | 'expectedDomains'>,
): Pick<FocusTask, 'expectedAppGroupId' | 'expectedApps' | 'expectedDomains'> {
  const expectedAppGroupId = cleanExpectedAppGroupId(raw.expectedAppGroupId);
  const expectedApps = cleanExpectedApps(raw.expectedApps);
  const expectedDomains = cleanExpectedDomains(raw.expectedDomains);
  const fields: Pick<FocusTask, 'expectedAppGroupId' | 'expectedApps' | 'expectedDomains'> = {};
  if (expectedAppGroupId !== undefined) fields.expectedAppGroupId = expectedAppGroupId;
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
    at,
    label,
    actor: event?.actor ?? '我',
    ...(event && { submittedAt: event.at, unread: true }),
  });
}

// Only explicit changes affect position. Keep history, manual moves and derived parent progress intact.
export function prioritizeGoals(state: GoalState, goals: Goal[], ids: Set<string>, createdBatch = false) {
  const front = new Set<Goal>();
  for (const goal of goals) {
    const version = latest(goal);
    const previous = new Map(goal.versions.at(-2)?.items.map(t => [t.id, t]));
    const ordered = new Set(version.items.filter(t => t.ordered).map(t => t.id));
    const promoted = new Set<FocusTask>();
    for (const t of version.items) {
      if (!ids.has(t.id) || typeof t.plan === 'number' || (t.parentId && ordered.has(t.parentId))) continue;
      const old = previous.get(t.id);
      if (!createdBatch && old && JSON.stringify({ ...old, folded: undefined, linked: !!old.linked, backlog: !!old.backlog }) ===
        JSON.stringify({ ...t, folded: undefined, linked: !!t.linked, backlog: !!t.backlog })) continue;
      if (t.parentId) promoted.add(t);
      else front.add(goal);
    }
    if (promoted.size) {
      const [root, ...rest] = version.items;
      // normalizeTree traverses siblings in input order and keeps their descendants together.
      version.items = normalizeTree([root, ...promoted, ...rest.filter(t => !promoted.has(t))]);
    }
  }
  if (front.size) state.goals = [...front, ...state.goals.filter(g => !front.has(g))];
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
    prioritizeGoals(state, [goal], new Set(created.map(t => t.id)));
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
    if (expectations.expectedAppGroupId !== undefined) next.expectedAppGroupId = expectations.expectedAppGroupId;
    else delete next.expectedAppGroupId;
    if (expectations.expectedApps !== undefined) next.expectedApps = expectations.expectedApps;
    else delete next.expectedApps;
    if (expectations.expectedDomains !== undefined) next.expectedDomains = expectations.expectedDomains;
    else delete next.expectedDomains;
    const sameDomains = (current.expectedDomains === undefined) === (next.expectedDomains === undefined)
      && (!current.expectedDomains || (
        current.expectedDomains.length === next.expectedDomains!.length &&
        current.expectedDomains.every((domain, i) => domain === next.expectedDomains![i])
      ));
    if (current.expectedAppGroupId === next.expectedAppGroupId && sameDomains && JSON.stringify(current.expectedApps) === JSON.stringify(next.expectedApps)) return;
    record(goal, normalizeTree(items.map((t, i) => (i === index ? next : t))), at, '设置预期应用与网站', event);
    prioritizeGoals(state, [goal], new Set([goalId]));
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
    prioritizeGoals(state, [goal], new Set([goalId]));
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
    delete restored.expectedAppGroupId;
    delete restored.expectedDomains;
    if (live.expectedAppGroupId) restored.expectedAppGroupId = live.expectedAppGroupId;
    if (live.expectedDomains) restored.expectedDomains = [...live.expectedDomains];
    return restored;
  });
}

// Mutate only the private copy read inside one IndexedDB transaction.
// Historical task objects are immutable, including after a restore.
export function updateGoals(state: GoalState, action: GoalAction, now: number, source: 'local' | 'assistant' = 'local') {
  if (source === 'local' && action.type === 'tree') {
    const edits = action.op === 'batchEdit' ? action.edits : action.op === 'edit' ? [action] : [];
    if (edits.some(({ patch }) => 'expectedApps' in patch || 'expectedAppGroupId' in patch || 'expectedDomains' in patch))
      throw Error('仅授权助手可修改预期');
  }
  applyAction(state, action, now);
  if (state.selected || state.more?.length) {
    const valid = new Set(selection(state, now).chosen.map(t => t.id));
    const [first, ...more] = [state.selected, ...(state.more ?? [])].filter((id): id is string => !!id && valid.has(id));
    state.selected = first ?? null;
    state.more = more;
  }
}

function applyAction(state: GoalState, action: GoalAction, now: number) {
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
      const { overdue } = goalDays(activeTasks(state), now);
      state.autoDay = today;
      if (!overdue.size) return;
      state.dayUndo = state.goals.filter(g => overdue.has(g.id)).map(goal => {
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
      prioritizeGoals(state, goals, targets);
      return;
    }
    case 'expire':
      return;
    case 'receive':
      return receive(state, action.batch, now);
    case 'leaveRound': {
      const item = activeTasks(state).find(t => t.id === action.id);
      if (action.complete && item && !item.done && !item.backlog)
        changeTree(state, { type: 'tree', op: 'toggle', id: action.id }, now);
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
      const children = names.map((name) => {
        const captured = captureName(name);
        const next = task(crypto.randomUUID(), captured.name, now, parentId);
        if (captured.note) next.note = captured.note;
        if (parent.backlog || action.requirePlan) Object.assign(next, { backlog: true, plan: 'pending' });
        return next;
      });
      const updated = items.map((t) =>
        t === parent ? { ...t, ordered, folded: children.length ? false : t.folded } : t,
      );
      record(
        goal,
        normalizeTree([...updated, ...children]),
        now,
        children.length ? '拆分子任务' : '调整子任务顺序',
      );
      prioritizeGoals(state, [goal], new Set(children.length ? children.map(t => t.id) : [parentId]));
      return;
    }
    case 'add': {
      checkCapacity(state, 1);
      if (!action.name.trim() || action.name.length > 500) throw Error('任务名称需为 1–500 字');
      const next = task(action.id, action.name, now, action.parentId);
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
        if (target.backlog) Object.assign(next, { backlog: true, plan: 'pending' });
        record(
          parent,
          normalizeTree([...items.map((t) => (t === target ? { ...t, folded: false } : t)), next]),
          now,
          '拆分子任务',
        );
        prioritizeGoals(state, [parent], new Set([next.id]));
      } else {
        const created: Goal = { id: next.id, versions: [] };
        record(created, [next], now, '新增目标');
        state.goals.unshift(created);
      }
      if (!state.selected && !next.backlog && (goalDay(next, now) ?? '') <= localDay(now)) {
        state.selected = next.id;
        state.more = [];
      }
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
        items = goal.versions[goal.versions.length - 2].items;
      } else {
        if (!items.length) throw new Error('请先恢复所属目标');
        if (!items.some((t) => t.id === removed.task.parentId)) throw new Error('请先恢复上级任务');
        items.splice(removed.index, 0, removed.task, ...(removed.descendants ?? []));
        items = normalizeTree(items);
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
        prioritizeGoals(state, [goal], new Set([goal.id]));
        return;
      }
      if (current.undo || items.length === 1)
        return changeTree(state, { type: 'tree', op: 'toggle', id: action.id }, now);
      record(goal, items.map(t => ({ ...t, done: false, undo: undefined })), now, '重新打开全部步骤');
      prioritizeGoals(state, [goal], new Set([goal.id]));
      return;
    case 'toggle':
      return changeTree(state, { type: 'tree', op: 'toggle', id: action.id }, now);
    case 'remove': {
      const group = branch(items, current.id);
      state.trash.unshift({ root: goal.id, task: current, descendants: group.slice(1), at: now, index });
      state.pending = state.pending.filter((e) => !group.some((t) => t.id === e.goalId));
      record(
        goal,
        index ? normalizeTree(items.filter((t) => !group.includes(t))) : [],
        now,
        index ? '删除微步骤' : '删除目标',
      );
      break;
    }
    case 'rollback': {
      if ((goal.revision ?? goal.versions.length) !== action.expected)
        throw new Error('目标已更新，请重新预览');
      if (!goal.versions[action.version]?.items.length) return;
      const next = rollbackItems(goal, action.version, action.full);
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
