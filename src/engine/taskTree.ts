import {
  TASK_TREE_MAX_BATCHES_PER_TREE,
  TASK_TREE_MAX_BATCH_UNITS,
  TASK_TREE_MAX_TARGET_UNITS,
  TASK_TREE_NOTE_MAX_LENGTH,
} from '../../server/limits.js';
import type { FocusTask, GoalNoteAttachment, TaskProgressRecord, TreeMode } from '../types';
import { checkDay, localDay } from './goalDays';
import { latest, type Goal } from './goals';
import { needsTime, parseList } from './goalTree';
import { reminderMinutes, repeats } from './planAlerts';

export {
  TASK_TREE_MAX_BATCH_UNITS,
  TASK_TREE_MAX_BATCHES_PER_TREE,
  TASK_TREE_MAX_TARGET_UNITS,
  TASK_TREE_NOTE_MAX_LENGTH,
};

export interface ParsedTaskUnitTag {
  name: string;
  targetUnits?: number;
}

const UNIT_TAG_RE = /(?:\[|【)\s*(\d+)\s*[uU]\s*(?:\]|】)/g;

/**
 * Extract an inline unit cap tag such as `[8u]`, `[8U]`, or `【8u】` from a task title.
 * If multiple valid tags appear, the last valid tag wins and all valid tags are stripped.
 * If stripping would leave the title empty, the original trimmed text is preserved.
 */
export function parseTaskUnitTag(raw: string): ParsedTaskUnitTag {
  const trimmed = raw.trim();
  if (!trimmed) return { name: '' };
  let targetUnits: number | undefined;
  let stripped = trimmed;
  let matchedAny = false;
  stripped = trimmed.replace(UNIT_TAG_RE, (full, digits: string) => {
    const n = Number(digits);
    if (Number.isSafeInteger(n) && n >= 1 && n <= TASK_TREE_MAX_TARGET_UNITS) {
      targetUnits = n;
      matchedAny = true;
      return ' ';
    }
    return full;
  });
  if (!matchedAny) return { name: trimmed };
  const cleaned = stripped.replace(/\s+/g, ' ').trim();
  if (!cleaned) return { name: trimmed };
  return { name: cleaned, targetUnits };
}

export interface TaskTreeDraftNode {
  tempId: string;
  name: string;
  depth: number;
  parentIndex?: number;
  targetUnits?: number;
}

/**
 * Parse single-line or indented multi-line text into a flat parent-first list of
 * draft task units with pre-extracted `[8u]` unit caps.
 */
export function parseTaskTreeDraft(text: string, splitMultiple = true): TaskTreeDraftNode[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (!splitMultiple || !trimmed.includes('\n')) {
    const parsed = parseTaskUnitTag(trimmed);
    if (!parsed.name) return [];
    return [{
      tempId: crypto.randomUUID(),
      name: parsed.name,
      depth: 0,
      ...(parsed.targetUnits !== undefined ? { targetUnits: parsed.targetUnits } : {}),
    }];
  }
  const groups = parseList(text, 0);
  const flat = groups.flat();
  const idToIndex = new Map<string, number>();
  const depths = new Map<string, number>();
  const nodes: TaskTreeDraftNode[] = [];
  for (const item of flat) {
    const parsed = parseTaskUnitTag(item.name);
    const parentIndex = item.parentId ? idToIndex.get(item.parentId) : undefined;
    const depth = item.parentId ? (depths.get(item.parentId) ?? 0) + 1 : 0;
    const idx = nodes.length;
    idToIndex.set(item.id, idx);
    depths.set(item.id, depth);
    nodes.push({
      tempId: crypto.randomUUID(),
      name: parsed.name || item.name,
      depth,
      ...(parentIndex !== undefined ? { parentIndex } : {}),
      ...(parsed.targetUnits !== undefined ? { targetUnits: parsed.targetUnits } : {}),
    });
  }
  return nodes;
}

export function goalTreeMode(goal?: Pick<Goal, 'treeMode'> | null): TreeMode {
  return goal?.treeMode === 'task' ? 'task' : 'goal';
}

export function isTaskTreeGoal(goal?: Pick<Goal, 'treeMode'> | null): boolean {
  return goal?.treeMode === 'task';
}

export function validateTargetUnits(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isSafeInteger(n) || n < 1 || n > TASK_TREE_MAX_TARGET_UNITS) {
    throw new Error(`目标上限须为 1–${TASK_TREE_MAX_TARGET_UNITS} 的整数`);
  }
  return n;
}

export function validateDeadline(raw?: string | null): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  checkDay(trimmed);
  return trimmed;
}

export interface TaskTreeSwitchPreview {
  allowed: boolean;
  reason?: string;
  from: TreeMode;
  to: TreeMode;
  nodeCount: number;
  completedCount: number;
  pausedScheduleCount: number;
  pausedReminderCount: number;
  futureReminderCount: number;
  skippedPastReminderCount: number;
  existingRecordCount: number;
}

export function previewTreeModeSwitch(
  goal: Goal,
  targetMode: TreeMode,
  now = Date.now(),
): TaskTreeSwitchPreview {
  const from = goalTreeMode(goal);
  const items = latest(goal).items;
  const activeRecords = (goal.progressRecords ?? []).filter((r) => !r.undoneAt);
  const completedCount = items.filter((t) => t.done).length;
  const base: TaskTreeSwitchPreview = {
    allowed: true,
    from,
    to: targetMode,
    nodeCount: items.length,
    completedCount,
    pausedScheduleCount: 0,
    pausedReminderCount: 0,
    futureReminderCount: 0,
    skippedPastReminderCount: 0,
    existingRecordCount: activeRecords.length,
  };

  if (from === targetMode) {
    return { ...base, allowed: false, reason: targetMode === 'task' ? '当前已是任务树' : '当前已是目标树' };
  }
  if (!items.length) {
    return { ...base, allowed: false, reason: '目标已删除或为空' };
  }

  if (targetMode === 'task') {
    if (goal.owner || items.some((t) => !!t.ownerId)) {
      return { ...base, allowed: false, reason: '助手管理的目标树暂不支持切换为任务树' };
    }
    if (items.some((t) => repeats(t))) {
      return { ...base, allowed: false, reason: '包含重复日程的目标树暂不支持切换为任务树' };
    }
    if (items.some((t) => t.backlog || needsTime(t))) {
      return { ...base, allowed: false, reason: '包含待安排项的目标树暂不支持切换为任务树' };
    }
    for (const t of items) {
      if (typeof t.plan === 'number' || t.plannedDay) base.pausedScheduleCount++;
      if (reminderMinutes(t.remind).length > 0) base.pausedReminderCount++;
    }
    return base;
  }

  // Switching task -> goal
  for (const t of items) {
    if (typeof t.plan === 'number') {
      for (const m of reminderMinutes(t.remind)) {
        if (t.plan - m * 60_000 > now) base.futureReminderCount++;
        else base.skippedPastReminderCount++;
      }
    }
  }
  return base;
}

/**
 * When switching back from task tree to goal tree, strip reminders whose
 * trigger time has already passed so past reminders are never backfilled.
 */
export function filterFutureRemindersOnResume(items: FocusTask[], now: number): FocusTask[] {
  return items.map((t) => {
    const mins = reminderMinutes(t.remind);
    if (!mins.length) return { ...t };
    if (typeof t.plan !== 'number') {
      const next = { ...t };
      delete next.remind;
      return next;
    }
    const future = mins.filter((m) => t.plan as number - m * 60_000 > now);
    const next = { ...t };
    if (future.length === 0) delete next.remind;
    else if (future.length === 1) next.remind = future[0];
    else next.remind = future;
    return next;
  });
}

export interface NodeProgressStats {
  ownUnits: number;
  treeUnits: number;
  todayOwnUnits: number;
  todayTreeUnits: number;
  todayCompletions: number;
  recordCount: number;
  records: TaskProgressRecord[];
}

export interface TaskTreeStats {
  totalUnits: number;
  todayUnits: number;
  todayCompletions: number;
  byNode: Map<string, NodeProgressStats>;
  activeRecords: TaskProgressRecord[];
}

/**
 * Derive all task tree stats strictly from active (non-trash) items and active
 * (non-undone) progress records. History snapshots are never consulted.
 */
export function computeTaskTreeStats(goal: Goal, today: string): TaskTreeStats {
  const items = latest(goal).items;
  const activeIds = new Set(items.map((t) => t.id));
  const activeRecords = (goal.progressRecords ?? []).filter(
    (r) => !r.undoneAt && activeIds.has(r.nodeId),
  );

  const byNode = new Map<string, NodeProgressStats>();
  for (const t of items) {
    byNode.set(t.id, {
      ownUnits: 0,
      treeUnits: 0,
      todayOwnUnits: 0,
      todayTreeUnits: 0,
      todayCompletions: 0,
      recordCount: 0,
      records: [],
    });
  }

  for (const rec of activeRecords) {
    const slot = byNode.get(rec.nodeId);
    if (!slot) continue;
    slot.ownUnits += rec.units;
    slot.recordCount += 1;
    slot.records.push(rec);
    if (rec.localDate === today) {
      slot.todayOwnUnits += rec.units;
      if (rec.kind === 'complete' && rec.units === 0) {
        slot.todayCompletions += 1;
      }
    }
  }

  // Bottom-up aggregation (items are parent-first DFS order)
  for (let i = items.length - 1; i >= 0; i--) {
    const t = items[i];
    const slot = byNode.get(t.id)!;
    slot.treeUnits += slot.ownUnits;
    slot.todayTreeUnits += slot.todayOwnUnits;
    if (t.parentId) {
      const parentSlot = byNode.get(t.parentId);
      if (parentSlot) {
        parentSlot.treeUnits += slot.treeUnits;
        parentSlot.todayTreeUnits += slot.todayTreeUnits;
        parentSlot.todayCompletions += slot.todayCompletions;
      }
    }
  }

  const rootStats = items[0] ? byNode.get(items[0].id) : undefined;
  return {
    totalUnits: rootStats?.treeUnits ?? 0,
    todayUnits: rootStats?.todayTreeUnits ?? 0,
    todayCompletions: rootStats?.todayCompletions ?? 0,
    byNode,
    activeRecords,
  };
}

/**
 * Compute aggregate today contribution across all active task trees.
 */
export function computeAllTaskTreesTodaySummary(goals: Goal[], today: string) {
  let treeCount = 0;
  let activeTreeCount = 0;
  let todayUnits = 0;
  let todayCompletions = 0;
  let totalUnits = 0;
  for (const g of goals) {
    if (!isTaskTreeGoal(g)) continue;
    const items = latest(g).items;
    if (!items.length || items[0].abandoned) continue;
    treeCount++;
    if (!items[0].done) activeTreeCount++;
    const stats = computeTaskTreeStats(g, today);
    todayUnits += stats.todayUnits;
    todayCompletions += stats.todayCompletions;
    totalUnits += stats.totalUnits;
  }
  return { treeCount, activeTreeCount, todayUnits, todayCompletions, totalUnits };
}

/**
 * Reconcile completion states for a task tree after progress/undo/child changes:
 * - A quantitative node (targetUnits defined) auto-completes when ownUnits >= targetUnits
 *   AND all its children (hence descendants) are done.
 * - A node with unfinished children cannot remain done.
 * - Unlimited nodes never auto-complete, and manually completed nodes stay done unless
 *   explicitly reopened or invalidated by unfinished children.
 */
export function reconcileTaskTreeCompletion(
  items: FocusTask[],
  progressRecords: TaskProgressRecord[],
): FocusTask[] {
  const activeIds = new Set(items.map((t) => t.id));
  const ownUnits = new Map<string, number>();
  for (const rec of progressRecords) {
    if (!rec.undoneAt && activeIds.has(rec.nodeId)) {
      ownUnits.set(rec.nodeId, (ownUnits.get(rec.nodeId) ?? 0) + rec.units);
    }
  }
  const rows = items.map((t) => ({ ...t }));
  const childrenMap = new Map<string, FocusTask[]>();
  for (const t of rows) {
    if (t.parentId) {
      const list = childrenMap.get(t.parentId) ?? [];
      list.push(t);
      childrenMap.set(t.parentId, list);
    }
  }

  for (let i = rows.length - 1; i >= 0; i--) {
    const node = rows[i];
    const children = childrenMap.get(node.id) ?? [];
    const allChildrenDone = children.every((c) => c.done);
    const units = ownUnits.get(node.id) ?? 0;

    if (!allChildrenDone) {
      if (node.done) {
        node.done = false;
        delete node.autoCompleted;
      }
      continue;
    }

    if (node.targetUnits !== undefined) {
      if (units >= node.targetUnits) {
        if (!node.done) {
          node.done = true;
          node.autoCompleted = true;
        }
      } else if (node.done && node.autoCompleted) {
        node.done = false;
        delete node.autoCompleted;
      }
    }
  }
  return rows;
}

export function cleanUnitNotes(
  raw: Record<number, string> | undefined,
  units: number,
): Record<number, string> | undefined {
  if (!raw) return undefined;
  const out: Record<number, string> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    const idx = Number(k);
    if (!Number.isSafeInteger(idx) || idx < 1 || idx > units) continue;
    if (typeof v !== 'string') continue;
    const trimmed = v.trim();
    if (!trimmed) continue;
    if (trimmed.length > TASK_TREE_NOTE_MAX_LENGTH) {
      throw new Error(`单条备注不能超过 ${TASK_TREE_NOTE_MAX_LENGTH} 字`);
    }
    out[idx] = trimmed;
    count++;
  }
  return count > 0 ? out : undefined;
}

export function cleanProgressAttachments(raw?: GoalNoteAttachment[]): GoalNoteAttachment[] | undefined {
  if (!raw?.length) return undefined;
  const validKinds = new Set<GoalNoteAttachment['kind']>(['file', 'folder', 'url', 'screenshot']);
  const seen = new Set<string>();
  const out: GoalNoteAttachment[] = [];
  for (const item of raw) {
    if (!item || typeof item.id !== 'string' || !item.id.trim() || typeof item.name !== 'string' || !item.name.trim()) continue;
    if (!validKinds.has(item.kind) || seen.has(item.id)) continue;
    seen.add(item.id);
    out.push({ id: item.id, name: item.name, kind: item.kind });
  }
  return out.length ? out : undefined;
}

export function hasUnfinishedDescendants(items: FocusTask[], nodeId: string): boolean {
  const childrenMap = new Map<string, FocusTask[]>();
  for (const t of items) {
    if (t.parentId) {
      const list = childrenMap.get(t.parentId) ?? [];
      list.push(t);
      childrenMap.set(t.parentId, list);
    }
  }
  const stack = [...(childrenMap.get(nodeId) ?? [])];
  const seen = new Set<string>();
  while (stack.length) {
    const cur = stack.pop()!;
    if (seen.has(cur.id)) continue;
    seen.add(cur.id);
    if (!cur.done) return true;
    const kids = childrenMap.get(cur.id);
    if (kids?.length) stack.push(...kids);
  }
  return false;
}

export function isFullQuotaNode(goal: Goal, node: FocusTask): boolean {
  if (node.targetUnits === undefined) return false;
  const stats = computeTaskTreeStats(goal, localDay(Date.now()));
  const own = stats.byNode.get(node.id)?.ownUnits ?? 0;
  return own >= node.targetUnits;
}

export function ensureBatchCapacity(goal: Goal, extraBatches = 1): void {
  const current = (goal.progressRecords ?? []).length;
  if (current + extraBatches > TASK_TREE_MAX_BATCHES_PER_TREE) {
    throw new Error(`单棵任务树最多保留 ${TASK_TREE_MAX_BATCHES_PER_TREE} 条推进批次，已达上限`);
  }
}
