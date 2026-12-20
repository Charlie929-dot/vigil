import type { FocusTask, GoalBatch, GoalEvent } from '../types';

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
  versions: GoalVersion[];
}

export interface Removed {
  root: string;
  task: FocusTask;
  at: number;
  index: number;
}

export interface GoalState {
  goals: Goal[];
  selected: string | null;
  pending: GoalEvent[];
  trash: Removed[];
  received: Record<string, number>;
}

export type GoalAction =
  | { type: 'add'; id: string; name: string; parentId?: string }
  | { type: 'toggle' | 'remove' | 'restore' | 'purge' | 'select'; id: string }
  | { type: 'read'; id?: string }
  | { type: 'rollback'; id: string; version: number; full: boolean; expected: number }
  | { type: 'decide'; event: GoalEvent; accept: boolean; expected: number }
  | { type: 'receive'; batch: GoalBatch }
  | { type: 'expire' };

export const latest = (goal: Goal) => goal.versions[goal.versions.length - 1];
export const activeTasks = (state: GoalState) => state.goals.flatMap(g => latest(g).items);

function task(id: string, name: string, createdAt: number, parentId?: string): FocusTask {
  return { id, name, createdAt, parentId, done: false, estimatedRounds: 1, completedRounds: 0 };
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
  return { goals, selected: tasks.find(t => !t.done)?.id ?? null, pending: [], trash: [], received: {} };
}

function record(goal: Goal, items: FocusTask[], at: number, label: string, event?: GoalEvent) {
  goal.versions.push({
    items, at, label, actor: event?.actor ?? '我',
    ...(event && { submittedAt: event.at, unread: true }),
  });
}

function applyEvent(state: GoalState, event: GoalEvent, at: number, confirmed = false) {
  const { goalId, peerId, name } = event;
  if (event.action === 'add_goal') {
    const goal: Goal = { id: goalId, owner: peerId, versions: [] };
    record(goal, [task(goalId, name, event.at)], at, confirmed ? '已确认新增' : '新增目标', event);
    state.goals.unshift(goal);
  } else {
    const goal = state.goals.find(g => g.id === goalId);
    if (!goal || goal.owner !== peerId || !latest(goal).items.length) return;
    const [root, ...steps] = latest(goal).items;
    if (root.name !== name) record(goal, [{ ...root, name }, ...steps], at,
      confirmed ? '已确认改名' : '修改目标', event);
  }
}

function receive(state: GoalState, batch: GoalBatch, now: number) {
  for (const event of batch.events) {
    if (event.seq <= (state.received[batch.stream] ?? 0)) continue;
    // Advance in the same transaction as the task or pending decision, even
    // for a stale rename of a permanently deleted goal.
    state.received[batch.stream] = event.seq;
    const goal = state.goals.find(g => g.id === event.goalId);
    const queued = state.pending.some(p => p.goalId === event.goalId);
    if (event.action === 'add_goal') {
      if (goal || queued) continue;
    } else if (!queued && (!goal || goal.owner !== event.peerId || !latest(goal).items.length)) continue;
    if (queued || goal?.protected || new Date(event.at).toDateString() !== new Date(now).toDateString()) {
      state.pending.push(event);
    } else applyEvent(state, event, now);
  }
}

function purge(state: GoalState, item: Removed) {
  const id = item.task.id;
  if (item.root === id) {
    state.goals = state.goals.filter(g => g.id !== id);
    state.trash = state.trash.filter(t => t.root !== id);
    state.pending = state.pending.filter(e => e.goalId !== id);
  } else {
    state.trash = state.trash.filter(t => t.task.id !== id);
    // A purged step must not reappear via an earlier parent version.
    const goal = state.goals.find(g => g.id === item.root);
    for (const version of goal?.versions ?? []) version.items = version.items.filter(t => t.id !== id);
  }
}

export function rollbackItems(goal: Goal, version: number, full: boolean) {
  const old = goal.versions[version].items;
  const [root, ...steps] = latest(goal).items;
  return full ? old : [{ ...root, name: old[0].name }, ...steps];
}

// Mutate only the private copy read inside one IndexedDB transaction.
// Historical task objects are immutable, including after a restore.
export function updateGoals(state: GoalState, action: GoalAction, now: number) {
  for (const item of state.trash) {
    if (now - item.at >= retentionMs) purge(state, item);
  }
  switch (action.type) {
    case 'expire': return;
    case 'receive': return receive(state, action.batch, now);
    case 'read':
      for (const g of state.goals) if (!action.id || g.id === action.id) {
        for (const v of g.versions) v.unread = false;
      }
      return;
    case 'decide': {
      const { event, accept } = action;
      const first = state.pending.find(e => e.goalId === event.goalId);
      if (!first || first.seq !== event.seq) return;
      const goal = state.goals.find(g => g.id === first.goalId);
      if ((goal?.versions.length ?? 0) !== action.expected) throw new Error('目标已更新，请重新核对差异');
      state.pending = state.pending.filter(e => e !== first);
      if (accept) applyEvent(state, first, now, true);
      else if (first.action === 'add_goal') state.pending = state.pending.filter(e => e.goalId !== first.goalId);
      else if (goal) {
        record(goal, latest(goal).items, now, '拒绝了 ' + first.actor + ' 的改名');
        latest(goal).rejectedName = first.name;
      }
      return;
    }
    case 'add': {
      const next = task(action.id, action.name, now, action.parentId);
      if (action.parentId) {
        const parent = state.goals.find(g => g.id === action.parentId);
        if (!parent || !latest(parent).items.length) return;
        const [root, ...steps] = latest(parent).items;
        record(parent, [root, next, ...steps], now, '拆分微步骤');
      } else {
        const created: Goal = { id: next.id, versions: [] };
        record(created, [next], now, '新增目标');
        state.goals.unshift(created);
      }
      state.selected = next.id;
      return;
    }
    case 'purge':
    case 'restore': {
      const removed = state.trash.find(t => t.task.id === action.id);
      if (!removed) return;
      if (action.type === 'purge') return purge(state, removed);
      const goal = state.goals.find(g => g.id === removed.root)!;
      let items = [...latest(goal).items];
      if (removed.task.id === removed.root) {
        items = goal.versions[goal.versions.length - 2].items;
      } else {
        if (!items.length) throw new Error('请先恢复所属目标');
        items.splice(removed.index, 0, removed.task);
      }
      state.trash = state.trash.filter(t => t !== removed);
      record(goal, items, now, '从已删除中恢复');
      return;
    }
  }
  const goal = state.goals.find(g => latest(g).items.some(t => t.id === action.id));
  if (!goal) return;
  const items = latest(goal).items;
  const index = items.findIndex(t => t.id === action.id);
  const current = items[index];
  switch (action.type) {
    case 'select':
      state.selected = action.id;
      return;
    case 'toggle':
      record(goal, items.map(t => t === current ? { ...t, done: !t.done } : t), now,
        current.done ? '取消完成' : '标记完成');
      return;
    case 'remove':
      state.trash.unshift({ root: goal.id, task: current, at: now, index });
      if (!index) state.pending = state.pending.filter(e => e.goalId !== goal.id);
      record(goal, index ? items.filter(t => t !== current) : [], now, index ? '删除微步骤' : '删除目标');
      break;
    case 'rollback': {
      if (goal.versions.length !== action.expected) throw new Error('目标已更新，请重新预览');
      if (!goal.versions[action.version]?.items.length) return;
      const next = rollbackItems(goal, action.version, action.full);
      state.trash = state.trash.filter(t => !next.some(n => n.id === t.task.id));
      goal.protected = true;
      record(goal, next, now, (action.full ? '完整恢复' : '仅恢复文字') + ' · v' + (action.version + 1));
      break;
    }
  }
  if (!activeTasks(state).some(t => t.id === state.selected)) state.selected = null;
}
