import { checkDay, localDay, goalDays } from './goalDays';
import { validRange, isArchivedGoal, checkCapacity, activeTasks, latest, record, type GoalState, type Goal } from './goals';
import { ensureBatchCapacity, goalTreeMode, isTaskTreeGoal, reconcileTaskTreeCompletion } from './taskTree';
import { cleanExpectedApps, cleanExpectedDomains } from '../../server/goal-expectation.js';
import { GOAL_COLLAB_NOTES_MAX_PER_TASK } from '../../server/limits.js';
import type { FocusTask as Task, GoalCollabNote, GoalNoteAttachment, TaskProgressRecord } from '../types';

export function revealGoal(tasks: Task[], id: string, folds: Map<string, boolean>) {
  const parents = new Map(tasks.map(task => [task.id, task.parentId]));
  const next = new Map(folds);
  const seen = new Set<string>();
  for (let parent = parents.get(id); parent && !seen.has(parent); parent = parents.get(parent)) {
    seen.add(parent);
    next.set(parent, false);
  }
  return next;
}

// Only branches under visible roots participate. Never mutate versioned tasks for a view change.
export function goalBranches(roots: Task[], children: Map<string, Task[]>) {
  const branches = new Set<string>();
  const progress = new Map<string, string>();
  for (const root of roots) {
    const stack = [root];
    let total = 0, done = 0;
    while (stack.length) {
      const node = stack.pop()!;
      if (node !== root) {
        total++;
        if (node.done) done++;
      }
      const nested = children.get(node.id);
      if (!nested?.length || branches.has(node.id)) continue;
      branches.add(node.id);
      stack.push(...nested);
    }
    if (total) progress.set(root.id, done + '/' + total);
  }
  return { branches, progress };
}

export type Patch = Partial<Pick<Task, 'name' | 'plannedDay' | 'plan' | 'planEnd' | 'repeat' | 'repeatRule' | 'repeatUntil' | 'repeatLimit' | 'note' | 'remind' | 'ordered' | 'folded' | 'expectedApps' | 'expectedDomains'>>;
export type TreeAction = { type: 'tree' } & (
  | { op: 'edit'; ids: string[]; patch: Patch }
  | { op: 'batchEdit'; edits: { ids: string[]; patch: Patch }[] }
  | { op: 'import'; text: string; token?: string; preceding?: string[]; parentId?: string; ordered?: boolean; single?: boolean; plan?: number; planEnd?: number; destination?: 'today' | 'waiting'; plannedDay?: string }
  | { op: 'toggle' | 'pick'; id: string }
  | { op: 'move'; id: string; target?: string; place: 'before' | 'after' | 'inside' | 'active' | 'backlog' }
  | { op: 'round'; roundId?: string; startedAt?: number; inProgress?: boolean; credits?: Map<string, number>; seconds: number; ids: string[]; name: string }
  | { op: 'note'; at?: number; note: string }
  | { op: 'collabNote'; id: string; text: string; actor?: string; actorId?: string; attachments?: GoalNoteAttachment[]; clearLegacyNote?: boolean }
  | { op: 'editCollabNote'; id: string; noteId: string; text: string; attachments?: GoalNoteAttachment[] }
  | { op: 'deleteCollabNote'; id: string; noteId: string }
);
export function needsTime(t: Task) {
  return t.plan === 'pending' || t.plan === 'unscheduled';
}
export function branch(items: Task[], id: string): Task[] {
  const result: Task[] = [];
  const visit = (key: string, depth: number) => {
    if (depth > 32) throw Error('目标层级不能超过 32 层');
    const root = items.find((t) => t.id === key);
    if (root) result.push(root);
    for (const t of items) if (t.parentId === key) visit(t.id, depth + 1);
  };
  visit(id, 1);
  return result;
}
// Insert the whole batch together so pasted siblings keep their input order.
export function insertChildren(rows: Task[], parentId: string, added: Task[]) {
  const parent = rows.find(t => t.id === parentId)!;
  const index = parent.ordered || typeof added[0]?.plan === 'number'
    ? rows.length : rows.indexOf(parent) + 1;
  return normalizeTree([...rows.slice(0, index), ...added, ...rows.slice(index)]);
}

// Explicit sibling append: always inserts after the complete subtree of the last sibling under parentId.
export function appendChildren(rows: Task[], parentId: string, added: Task[], progressRecords?: TaskProgressRecord[]) {
  const parent = rows.find(t => t.id === parentId);
  if (!parent) throw Error('父级目标不存在');
  const directChildren = rows.filter(t => t.parentId === parentId);
  let insertAt = rows.indexOf(parent) + 1;
  if (directChildren.length) {
    const lastSibling = directChildren[directChildren.length - 1];
    const lastSubtree = branch(rows, lastSibling.id);
    const tail = lastSubtree[lastSubtree.length - 1];
    insertAt = rows.indexOf(tail) + 1;
  }
  const next = [...rows.slice(0, insertAt), ...added, ...rows.slice(insertAt)];
  return progressRecords !== undefined ? normalizeTaskTree(next, progressRecords) : normalizeTree(next);
}

export function normalizeTaskTree(items: Task[], progressRecords: TaskProgressRecord[] = []) {
  if (!items.length) return [];
  const rows = branch(items, items[0].id).map((t) => ({ ...t }));
  if (rows.length !== items.length) throw Error('目标层级异常');
  return reconcileTaskTreeCompletion(rows, progressRecords);
}

export function normalizeTree(items: Task[]) {
  if (!items.length) return [];
  const rows = branch(items, items[0].id).map((t) => ({ ...t }));
  if (rows.length !== items.length) throw Error('目标层级异常');
  for (const node of [...rows].reverse()) {
    const children = rows.filter((t) => t.parentId === node.id && !t.backlog);
    if (children.length) {
      node.done = children.every((t) => t.done);
      if (!node.done) delete node.undo;
    }
  }
  return rows;
}
export const longGoalThreshold = 80;
export const goalNoteLimit = 2000;

export function captureName(text: string) {
  const name = text.trim();
  if (text.length > goalNoteLimit) throw Error('备注最多 2000 字，请分段输入');
  if (name.length <= longGoalThreshold) return { name };
  const prefix = Array.from(name.replace(/\s+/g, ' ')).slice(0, 12).join('');
  return { name: prefix + '…', note: text };
}

function draftTask(name: string, now: number, parentId?: string, done = false): Task {
  return { id: crypto.randomUUID(), ...captureName(name), createdAt: now, parentId, done,
    backlog: true, plan: 'pending' };
}
export function parseList(text: string, now: number) {
  if (text.length > 64000) throw Error('文本过长，请分批导入');
  const stack: { indent: number; t: Task }[] = [],
    groups: Task[][] = [];
  let count = 0;
  for (const line of text.replace(/\t/g, '    ').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [, spaces, marker, checked, value] = /^(\s*)(?:(\d+[.)]|[-*+])\s+)?(?:\[([xX ])\]\s*)?(.*)$/.exec(
      line,
    )!;
    if (!value.trim() || value.length > goalNoteLimit || ++count > 300)
      throw Error('每次最多 300 项，每项需有名称且不超过 2000 字');
    while (stack.length && stack.at(-1)!.indent >= spaces.length) stack.pop();
    if (stack.length >= 32) throw Error('目标层级不能超过 32 层');
    const p = stack.at(-1)?.t;
    if (!p) groups.push([]);
    else if (marker && /^\d/.test(marker)) p.ordered = true;
    const t = draftTask(value.trim(), now, p?.id, checked?.toLowerCase() === 'x');
    groups.at(-1)!.push(t);
    stack.push({ indent: spaces.length, t });
  }
  if (!count) throw Error('请粘贴任务列表');
  return groups;
}
export function markdown(items: Task[], root: Task, details?: (task: Task) => string[]) {
  const lines: string[] = [];
  function visit(t: Task, indent: string, mark: string) {
    lines.push(indent + mark + ' [' + (t.done ? 'x' : ' ') + '] ' + t.name);
    for (const line of details?.(t) ?? []) lines.push(indent + '    ' + line);
    items
      .filter((c) => c.parentId === t.id)
      .forEach((c, i) => visit(c, indent + '    ', t.ordered ? i + 1 + '.' : '-'));
  }
  visit(root, '', '-');
  return lines.join('\n');
}
export function selection(s: GoalState, now = Date.now()) {
  const items = s.goals.filter(g => !isArchivedGoal(g)).flatMap(g => latest(g).items);
  const taskTreeIds = new Set(s.goals.filter(isTaskTreeGoal).flatMap(g => latest(g).items.map(t => t.id)));
  const { eligible } = goalDays(items, now, taskTreeIds);
  const chosen = items.filter((t) => eligible.has(t.id) && (t.id === s.selected || s.more?.includes(t.id)));
  return { chosen, ids: creditIds(items, chosen), name: chosen.map(t => t.name).join('、') || '自由专注' };
}
export function creditIds(items: Task[], chosen: Task[]) {
  const ids = new Set<string>();
  for (const t of chosen) {
    let node: Task | undefined = t;
    while (node && !ids.has(node.id)) {
      ids.add(node.id);
      const parent: string | undefined = node.parentId;
      node = items.find((x) => x.id === parent);
    }
  }
  return [...ids];
}
// Each segment credits a shared ancestor once, even if multiple children are selected.
export function accrueCredits(credits: Map<string, number>, ids: string[], seconds: number) {
  if (seconds <= 0) return;
  for (const id of new Set(ids)) {
    if (credits.has(id) || credits.size < 3000) credits.set(id, (credits.get(id) ?? 0) + seconds);
  }
}

const validNoteAttachmentKinds = new Set<GoalNoteAttachment['kind']>(['file', 'folder', 'url', 'screenshot']);

function cleanNoteAttachments(raw?: GoalNoteAttachment[]): GoalNoteAttachment[] | undefined {
  if (!raw?.length) return undefined;
  const seen = new Set<string>();
  const list: GoalNoteAttachment[] = [];
  for (const item of raw) {
    if (!item || typeof item.id !== 'string' || !item.id.trim() || typeof item.name !== 'string' || !item.name.trim()) continue;
    if (!validNoteAttachmentKinds.has(item.kind)) continue;
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    const offsets = Array.isArray(item.offsets)
      ? item.offsets.slice(0, 1024).filter(n => Number.isSafeInteger(n) && n >= 0)
      : [];
    list.push({ id: item.id, name: item.name, kind: item.kind, ...(offsets.length ? { offsets } : {}) });
  }
  return list.length ? list : undefined;
}

function sameNoteAttachments(a?: GoalNoteAttachment[], b?: GoalNoteAttachment[]) {
  if (!a?.length && !b?.length) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((item, i) => item.id === b[i].id && item.name === b[i].name && item.kind === b[i].kind &&
    item.offsets?.join() === b[i].offsets?.join());
}

export function changeTree(s: GoalState, a: TreeAction, now: number) {
  const all = activeTasks(s);
  function create(rows: Task[]) {
    const g: Goal = { id: rows[0].id, owner: rows[0].ownerId, versions: [] };
    record(g, rows, now, '加入目标');
    return g;
  }
  if (a.op === 'note') {
    const dest = a.at ? s.rounds?.find((r) => r.at === a.at) : s;
    if (dest) {
      dest.note = a.note.slice(0, 2000);
      s.dataRevision = (s.dataRevision ?? 0) + 1;
    }
    return;
  }
  if (a.op === 'collabNote') {
    const text = a.text.trim();
    const attachments = cleanNoteAttachments(a.attachments);
    if ((!text && !attachments?.length) || text.length > goalNoteLimit)
      throw Error(`备注需为 1–${goalNoteLimit} 字`);
    const g = s.goals.find((x) => latest(x).items.some((t) => t.id === a.id));
    if (!g) throw Error('目标已移除');
    const entry: GoalCollabNote = {
      id: crypto.randomUUID(),
      at: now,
      actor: a.actor?.trim() || '我',
      ...(a.actorId ? { actorId: a.actorId } : {}),
      text,
      ...(attachments ? { attachments } : {}),
    };
    const next = latest(g).items.map((t) => {
      if (t.id !== a.id) return t;
      const list = a.clearLegacyNote
        ? [entry, ...(t.collabNotes ?? [])].slice(0, GOAL_COLLAB_NOTES_MAX_PER_TASK)
        : [...(t.collabNotes ?? []), entry].slice(-GOAL_COLLAB_NOTES_MAX_PER_TASK);
      const copy: Task = { ...t, collabNotes: list };
      if (a.clearLegacyNote) delete copy.note;
      return copy;
    });
    record(g, isTaskTreeGoal(g) ? normalizeTaskTree(next, g.progressRecords) : normalizeTree(next), now, a.clearLegacyNote ? '编辑备注' : '添加备注');
    return;
  }
  if (a.op === 'editCollabNote') {
    const text = a.text.trim();
    const hasAttachmentsField = 'attachments' in a;
    const nextAttachments = hasAttachmentsField ? cleanNoteAttachments(a.attachments) : undefined;
    if (text.length > goalNoteLimit)
      throw Error(`备注需为 1–${goalNoteLimit} 字`);
    const g = s.goals.find((x) => latest(x).items.some((t) => t.id === a.id));
    if (!g) throw Error('目标已移除');
    if (!text) {
      const targetEntry = latest(g).items.find((t) => t.id === a.id)?.collabNotes?.find((e) => e.id === a.noteId);
      const effectiveAttachments = hasAttachmentsField ? nextAttachments : targetEntry?.attachments;
      if (!effectiveAttachments?.length)
        throw Error(`备注需为 1–${goalNoteLimit} 字`);
    }
    let changed = false;
    const next = latest(g).items.map((t) => {
      if (t.id !== a.id || !t.collabNotes?.length) return t;
      const list = t.collabNotes.map((entry) => {
        if (entry.id !== a.noteId) return entry;
        const resolvedAttachments = hasAttachmentsField ? nextAttachments : entry.attachments;
        if (entry.text === text && sameNoteAttachments(entry.attachments, resolvedAttachments)) return entry;
        changed = true;
        const updated: GoalCollabNote = { ...entry, text };
        if (resolvedAttachments?.length) updated.attachments = resolvedAttachments;
        else delete updated.attachments;
        return updated;
      });
      return { ...t, collabNotes: list };
    });
    if (changed) record(g, isTaskTreeGoal(g) ? normalizeTaskTree(next, g.progressRecords) : normalizeTree(next), now, '编辑备注');
    return;
  }
  if (a.op === 'deleteCollabNote') {
    const g = s.goals.find((x) => latest(x).items.some((t) => t.id === a.id));
    if (!g) throw Error('目标已移除');
    let changed = false;
    const next = latest(g).items.map((t) => {
      if (t.id !== a.id || !t.collabNotes?.length) return t;
      const list = t.collabNotes.filter((entry) => entry.id !== a.noteId);
      if (list.length === t.collabNotes.length) return t;
      changed = true;
      const copy = { ...t };
      if (list.length) copy.collabNotes = list;
      else delete copy.collabNotes;
      return copy;
    });
    if (changed) record(g, isTaskTreeGoal(g) ? normalizeTaskTree(next, g.progressRecords) : normalizeTree(next), now, '删除备注');
    return;
  }
  if (a.op === 'round') {
    s.dataRevision = (s.dataRevision ?? 0) + 1;
    const totals = (s.totals ??= new Map());
    const nextCredits = new Map(a.ids.map(id => [id, a.credits?.get(id) ?? a.seconds]));
    const existing = a.roundId ? s.rounds?.find((r) => r.id === a.roundId) : undefined;
    if (existing) {
      const prevCredits = existing.credits ?? new Map(existing.ids.map(id => [id, existing.seconds]));
      const allIds = new Set([...prevCredits.keys(), ...nextCredits.keys()]);
      for (const id of allIds) {
        const delta = (nextCredits.get(id) ?? 0) - (prevCredits.get(id) ?? 0);
        if (delta > 0) totals.set(id, (totals.get(id) ?? 0) + delta);
      }
      existing.seconds = Math.max(existing.seconds, a.seconds);
      existing.ids = [...new Set([...existing.ids, ...a.ids])];
      existing.name = a.name || existing.name;
      existing.updatedAt = now;
      existing.inProgress = a.inProgress === true ? true : undefined;
      for (const [id, sec] of nextCredits) {
        prevCredits.set(id, Math.max(prevCredits.get(id) ?? 0, sec));
      }
      existing.credits = prevCredits;
      if (!a.inProgress && s.note) {
        existing.note = existing.note ? `${existing.note}\n${s.note}`.slice(0, 2000) : s.note;
        s.note = '';
      }
      return;
    }
    for (const id of new Set(a.ids)) totals.set(id, (totals.get(id) ?? 0) + (nextCredits.get(id) ?? a.seconds));
    const entry = {
      ...(a.roundId ? { id: a.roundId } : {}),
      at: a.startedAt ?? now,
      ...(a.roundId ? { updatedAt: now } : {}),
      name: a.name,
      ids: [...new Set(a.ids)],
      seconds: a.seconds,
      note: a.inProgress ? '' : (s.note ?? ''),
      credits: nextCredits,
      ...(a.inProgress ? { inProgress: true } : {}),
    };
    s.rounds = [entry, ...(s.rounds ?? [])].slice(0, 2000);
    if (!a.inProgress) s.note = '';
    return;
  }
  if (a.op === 'import') {
    if (a.single && (!a.text.trim() || a.text.length > goalNoteLimit)) throw Error('单项目标需有内容且不超过 2000 字');
    const groups = a.single ? [[draftTask(a.text, now)]] : parseList(a.text, now);
    if ((a.plan !== undefined || a.planEnd !== undefined) &&
        (a.plannedDay || !validRange(a.plan, a.planEnd))) throw Error('请填写同一天内的有效起止时间');
    if (a.preceding?.length) {
      if (a.preceding.length + groups.flat().length > 300 ||
          a.preceding.some(name => !name.trim() || name.length > goalNoteLimit) ||
          a.preceding.join('\n').length + 1 + a.text.length > 64000) throw Error('请分批拆解任务');
      groups.unshift(...a.preceding.map(name => [draftTask(name, now)]));
    }
    checkCapacity(s, groups.flat().length);
    const remember = (goals: Goal[]) => {
      if (a.token) s.captureUndo = { token: a.token, parent: a.parentId,
        rows: goals.map(g => ({ id: g.id, revision: g.revision! })) };
    };
    if (a.parentId) {
      const goal = s.goals.find(g => !isArchivedGoal(g) && latest(g).items.some(t => t.id === a.parentId));
      if (!goal) throw Error('目标已移除');
      const rows = latest(goal).items;
      const parent = rows.find(t => t.id === a.parentId)!;
      if (isTaskTreeGoal(goal) && parent.done) throw Error('该节点已封顶，新增子项前请先重新打开');
      const added = groups.flat().map(t => ({
        ...t, parentId: t.parentId ?? parent.id, backlog: isTaskTreeGoal(goal) ? false : !!parent.backlog,
        plan: isTaskTreeGoal(goal) ? 'none' as const : (parent.backlog ? 'pending' as const : 'none' as const),
      }));
      const updated = rows.map(t => t === parent
        ? { ...t, folded: false, ordered: a.ordered ?? t.ordered } : t);
      const inserted = isTaskTreeGoal(goal)
        ? appendChildren(updated, parent.id, added, goal.progressRecords ?? [])
        : insertChildren(updated, parent.id, added);
      record(goal, inserted, now, '拆分子任务');
      remember([goal]);
      return;
    }
    if (a.destination === 'today') {
      if (a.plannedDay !== undefined) checkDay(a.plannedDay);
      const ready = groups.map(group => normalizeTree(group.map(task => ({
        ...task, backlog: false, plan: task.parentId ? 'none' as const : a.plan ?? 'none' as const,
        planEnd: task.parentId ? undefined : a.planEnd, plannedDay: task.parentId ? undefined : a.plannedDay,
      }))));
      const created = ready.map(create);
      s.goals.unshift(...created);
      remember(created);
    } else {
      const created = groups.map(create);
      s.goals.unshift(...created);
      remember(created);
    }
    return;
  }
  if (a.op === 'pick') {
    const taskTreeIds = new Set(s.goals.filter(isTaskTreeGoal).flatMap(g => latest(g).items.map(t => t.id)));
    if (!goalDays(all, now, taskTreeIds).eligible.has(a.id)) return;
    const ids = new Set(selection(s, now).chosen.map((t) => t.id));
    if (ids.has(a.id)) ids.delete(a.id);
    else ids.add(a.id);
    if (ids.size > 32) throw Error('最多同时选择 32 项');
    const [first, ...more] = ids;
    s.selected = first ?? null;
    s.more = more;
    return;
  }
  if (a.op === 'edit' || a.op === 'batchEdit') {
    const edits = a.op === 'batchEdit' ? a.edits : [{ ids: a.ids, patch: a.patch }];
    const prepared = edits
      .filter((item) => item.ids.length > 0)
      .map((item) => {
        if (item.patch.plannedDay !== undefined) checkDay(item.patch.plannedDay);
        if (item.patch.name !== undefined && (!item.patch.name.trim() || item.patch.name.length > 500))
          throw Error('任务名称需为 1–500 字');
        const hasDomains = 'expectedDomains' in item.patch;
        const domains = hasDomains ? cleanExpectedDomains(item.patch.expectedDomains) : undefined;
        const patch: Patch = { ...item.patch };
        // Legacy group ids are never written back into stored goals.
        delete (patch as Record<string, unknown>).expectedAppGroupId;
        if ('expectedApps' in patch) patch.expectedApps = cleanExpectedApps(patch.expectedApps);
        delete patch.expectedDomains;
        return { ids: item.ids, raw: item.patch, patch, hasDomains, domains };
      });
    if (!prepared.length) return;
    for (const g of s.goals) {
      const rows = latest(g).items;
      const matching = prepared.filter((item) => rows.some((t) => item.ids.includes(t.id)));
      if (!matching.length) continue;
      let next = rows.map((t) => ({ ...t }));
      for (const item of matching) {
        const before = next;
        next = before.map((t) => {
          if (!item.ids.includes(t.id)) return { ...t };
          const row: Task = { ...t, ...item.patch };
          if ('expectedApps' in item.patch && !item.patch.expectedApps) delete row.expectedApps;
          if (item.hasDomains) {
            if (item.domains !== undefined) row.expectedDomains = [...item.domains];
            else delete row.expectedDomains;
          }
          return row;
        });
        if ('plan' in item.raw) {
          for (const t of next) {
            if (item.ids.includes(t.id)) {
              delete t.missingTime;
              const old = before.find((prev) => prev.id === t.id);
              if (
                item.raw.plan === 'none' &&
                !('plannedDay' in item.raw) &&
                typeof old?.plan === 'number' &&
                (!old.repeat || old.repeat === 'none')
              ) {
                t.plannedDay = localDay(old.plan);
              } else if (item.raw.plan !== 'none') {
                delete t.plannedDay;
              }
            }
          }
        }
      }
      const active = new Set<string>();
      for (const t of next) {
        if (!isTaskTreeGoal(g) && (needsTime(t) || (t.parentId && !active.has(t.parentId)))) {
          if (!t.parentId && !t.backlog) t.linked = true;
          t.backlog = true;
        } else if (t.parentId || t.linked) {
          t.backlog = false;
          t.linked = false;
        }
        if (!t.backlog) active.add(t.id);
      }
      record(g, isTaskTreeGoal(g) ? normalizeTaskTree(next, g.progressRecords) : normalizeTree(next), now, '编辑目标');
    }
    return;
  }
  const g = s.goals.find((x) => latest(x).items.some((t) => t.id === a.id));
  if (!g) return;
  const rows = latest(g).items;
  const group = branch(rows, a.id),
    node = group[0];
  if (a.op === 'toggle') {
    if (isTaskTreeGoal(g)) throw Error('任务树请通过推进、结束或重新打开操作');
    if (node.backlog) return;
    const children = group.filter((t) => !t.backlog);
    if (node.done && children.length > 1 && !node.undo) return;
    const changed = node.done ? (node.undo ?? [a.id]) : children.filter((t) => !t.done).map((t) => t.id);
    const next = rows.map((t) =>
      children.includes(t) && changed.includes(t.id)
        ? {
            ...t,
            done: !node.done,
            undo: t === node && !node.done && children.length > 1 ? changed : undefined,
          }
        : t,
    );
    record(g, normalizeTree(next), now, '更新完成进度');
    return;
  }
  if (a.op !== 'move') return;
  if (group.some((t) => t.id === a.target)) throw Error('不能移入自身或后代');
  const dest = s.goals.find((x) => latest(x).items.some((t) => t.id === a.target));
  const target = all.find((t) => t.id === a.target);
  const relative = a.place === 'inside' || a.place === 'before' || a.place === 'after';
  if (relative ? !target : a.target !== undefined) throw Error('位置已变化');
  const parentId = a.place === 'inside' ? target?.id : target?.parentId;
  const parent = all.find((t) => t.id === parentId);
  const pool = a.place === 'backlog' || !!parent?.backlog || (!parent && target?.backlog && !target.linked);
  const sourceMode = goalTreeMode(g);
  if (sourceMode === 'task' && pool) {
    throw Error('任务树不支持移入待安排区');
  }
  if (dest && parentId && goalTreeMode(dest) !== sourceMode) {
    throw Error('不能在目标树与任务树之间直接拖动，请先在根项更多菜单中切换整树模式');
  }
  if (sourceMode === 'task' && parent && parent.done) {
    throw Error('目标父节点已封顶，请先重新打开后再移入');
  }
  // Dropping back into the same sibling slot must preserve undo and version history.
  if (target && node.parentId === parentId && !!pool === !!node.backlog && !node.linked && !parent?.folded) {
    const siblings = all.filter((t) => t.parentId === parentId && !!t.backlog === !!pool);
    const origin = siblings.indexOf(node);
    const index =
      a.place === 'inside' ? siblings.length : siblings.indexOf(target) + Number(a.place === 'after');
    if (
      origin >= 0 &&
      (a.place === 'inside' || siblings.includes(target)) &&
      (index === origin || index === origin + 1)
    )
      return;
  }
  const moving = group.map((t) => ({ ...t, undo: undefined }));
  const movingIds = new Set(moving.map((t) => t.id));
  moving[0].parentId = parentId;
  if (node.id === g.id && g.owner) moving[0].ownerId = g.owner;
  const live = new Set<string>();
  for (const t of moving) {
    t.backlog = sourceMode === 'task' ? false : (!!pool || needsTime(t) || (t !== moving[0] && !live.has(t.parentId!)));
    if (!t.backlog) live.add(t.id);
  }
  moving[0].linked = sourceMode === 'task' ? false : (!parentId && !pool && moving[0].backlog);
  const rest = rows.filter((t) => !group.includes(t));
  const normalizeFor = (goalObj: Goal, list: Task[]) =>
    isTaskTreeGoal(goalObj) ? normalizeTaskTree(list, goalObj.progressRecords) : normalizeTree(list);

  // Transfer progress records without duplicating when moving across distinct task trees.
  const transferRecords = (fromGoal: Goal, toGoal: Goal) => {
    if (fromGoal === toGoal || !fromGoal.progressRecords?.length) return;
    const moved = fromGoal.progressRecords.filter((r) => movingIds.has(r.nodeId));
    if (!moved.length) return;
    ensureBatchCapacity(toGoal, moved.length);
    toGoal.progressRecords = [...(toGoal.progressRecords ?? []), ...moved];
    fromGoal.progressRecords = fromGoal.progressRecords.filter((r) => !movingIds.has(r.nodeId));
  };

  if (parentId && dest && target) {
    if (sourceMode === 'task' && dest !== g) transferRecords(g, dest);
    const into = dest === g ? rest : [...latest(dest).items];
    const index = into.indexOf(target);
    into.splice(a.place === 'inside' ? into.length : index + Number(a.place === 'after'), 0, ...moving);
    // Moved roots must not reuse an earlier version.
    dest.revision = Math.max(dest.revision ?? dest.versions.length, g.revision ?? g.versions.length);
    record(
      dest,
      normalizeFor(dest, into.map((t) => (t === parent ? { ...t, folded: false } : t))),
      now,
      '移入子树',
    );
  } else {
    const old = s.goals.find((x) => x.id === node.id && !latest(x).items.length);
    let root: Goal;
    if (node.id === g.id) {
      root = g;
    } else if (old) {
      root = old;
      if (sourceMode === 'task') {
        root.treeMode = 'task';
        transferRecords(g, root);
      }
      old.revision = Math.max(old.revision ?? old.versions.length, g.revision ?? g.versions.length);
      record(old, normalizeFor(old, moving), now, '恢复顶层');
      s.goals = s.goals.filter((x) => x !== old);
    } else {
      root = { id: moving[0].id, owner: moving[0].ownerId, ...(sourceMode === 'task' ? { treeMode: 'task' as const } : {}), versions: [] };
      if (sourceMode === 'task') transferRecords(g, root);
      record(root, normalizeFor(root, moving), now, '加入目标');
    }
    if (root === g) {
      record(g, normalizeFor(g, moving), now, '调整位置');
      s.goals = s.goals.filter((x) => x !== g);
    }
    s.goals.splice(dest ? s.goals.indexOf(dest) + Number(a.place === 'after') : 0, 0, root);
  }
  if (g !== dest || !parentId) {
    if (rest.length) record(g, normalizeFor(g, rest), now, '移出子树');
    else if (parentId) record(g, [], now, '移入其他目标');
  }
}
