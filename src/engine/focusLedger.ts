import type { FocusSessionRecord, FocusTask } from '../types';
import { localDay } from './goalDays';
import { activeTasks, latest, type GoalRound, type GoalState } from './goals';
import { accrueCredits } from './goalTree';

export interface ActiveFocusLedger {
  roundId: string;
  startedAt: number;
  segments: Map<string, number>;
  directSegments: Map<string, number>;
  segmentStart: number;
  activeIds: string[];
  directIds: string[];
  memberNames: Map<string, string>;
  flushedSeconds: number;
  flushedCredits: Map<string, number>;
  serverSubmitted: boolean;
}

export interface LiveRoundSnapshot {
  roundId: string;
  startedAt: number;
  seconds: number;
  ids: string[];
  credits: Map<string, number>;
  directCredits: Map<string, number>;
}

export function createFocusLedger(
  roundId: string,
  startedAt: number,
  activeIds: string[],
  members: Array<Pick<FocusTask, 'id' | 'name'>>,
): ActiveFocusLedger {
  const memberNames = new Map<string, string>();
  const directIds: string[] = [];
  for (const m of members) {
    memberNames.set(m.id, m.name);
    directIds.push(m.id);
  }
  return {
    roundId,
    startedAt,
    segments: new Map(),
    directSegments: new Map(),
    segmentStart: 0,
    activeIds: [...activeIds],
    directIds,
    memberNames,
    flushedSeconds: 0,
    flushedCredits: new Map(),
    serverSubmitted: false,
  };
}

export function freezeLedgerSegment(
  ledger: ActiveFocusLedger,
  elapsedSeconds: number,
  nextActiveIds: string[],
  nextMembers: Array<Pick<FocusTask, 'id' | 'name'>>,
): void {
  const safeElapsed = Math.max(ledger.segmentStart, Math.floor(elapsedSeconds));
  const delta = safeElapsed - ledger.segmentStart;
  if (delta > 0) {
    accrueCredits(ledger.segments, ledger.activeIds, delta);
    accrueCredits(ledger.directSegments, ledger.directIds, delta);
  }
  ledger.segmentStart = safeElapsed;
  ledger.activeIds = [...nextActiveIds];
  ledger.directIds = nextMembers.map((m) => m.id);
  for (const m of nextMembers) ledger.memberNames.set(m.id, m.name);
}

export function snapshotLiveRound(
  ledger: ActiveFocusLedger,
  elapsedSeconds: number,
): LiveRoundSnapshot {
  const safeElapsed = Math.max(ledger.segmentStart, Math.floor(elapsedSeconds));
  const delta = safeElapsed - ledger.segmentStart;
  const credits = new Map(ledger.segments);
  const directCredits = new Map(ledger.directSegments);
  if (delta > 0) {
    accrueCredits(credits, ledger.activeIds, delta);
    accrueCredits(directCredits, ledger.directIds, delta);
  }
  return {
    roundId: ledger.roundId,
    startedAt: ledger.startedAt,
    seconds: safeElapsed,
    ids: [...credits.keys()],
    credits,
    directCredits,
  };
}

export function markLedgerFlushed(
  ledger: ActiveFocusLedger,
  snap: Pick<LiveRoundSnapshot, 'seconds' | 'credits'>,
): void {
  ledger.flushedSeconds = Math.max(ledger.flushedSeconds, snap.seconds);
  for (const [id, sec] of snap.credits) {
    const prev = ledger.flushedCredits.get(id) ?? 0;
    if (sec > prev) ledger.flushedCredits.set(id, sec);
  }
}

export function computeLiveGoalTotals(
  storedTotals: Map<string, number> | undefined,
  ledger: ActiveFocusLedger | null,
  elapsedSeconds: number,
): Map<string, number> {
  const merged = new Map<string, number>(storedTotals ?? []);
  if (!ledger) return merged;
  const snap = snapshotLiveRound(ledger, elapsedSeconds);
  for (const [id, liveSec] of snap.credits) {
    const flushed = ledger.flushedCredits.get(id) ?? 0;
    const unflushed = Math.max(0, liveSec - flushed);
    if (unflushed > 0) {
      merged.set(id, (merged.get(id) ?? 0) + unflushed);
    }
  }
  return merged;
}

export function deriveRoundTaskName(
  snap: Pick<LiveRoundSnapshot, 'credits' | 'directCredits'>,
  tasks: Array<Pick<FocusTask, 'id' | 'name'>>,
  memberNames: Map<string, string>,
  fallback = '自由专注',
): string {
  const byId = new Map(tasks.map((t) => [t.id, t.name]));
  const primary = [...snap.directCredits.entries()]
    .filter(([, sec]) => sec > 0)
    .sort((a, b) => b[1] - a[1]);
  const source = primary.length
    ? primary
    : [...snap.credits.entries()].filter(([, sec]) => sec > 0).sort((a, b) => b[1] - a[1]);
  const names: string[] = [];
  const seen = new Set<string>();
  for (const [id] of source) {
    const name = (byId.get(id) ?? memberNames.get(id) ?? '').trim();
    if (name && !seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
  }
  if (!names.length) return fallback;
  return names.join('、').slice(0, 500);
}

export function deriveRoundGoalIds(
  snap: Pick<LiveRoundSnapshot, 'credits' | 'directCredits'>,
  limit = 32,
): string[] {
  const primary = [...snap.directCredits.entries()]
    .filter(([, sec]) => sec > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([id]) => id);
  const ids = primary.length
    ? primary
    : [...snap.credits.entries()].filter(([, sec]) => sec > 0).sort((a, b) => b[1] - a[1]).map(([id]) => id);
  return ids.slice(0, limit);
}

export function formatFocusCompact(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s <= 0) return '';
  if (s < 60) return `${s}秒`;
  const totalMinutes = Math.floor(s / 60);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const hours = Math.floor(totalMinutes / 60);
  const rem = totalMinutes % 60;
  return rem > 0 ? `${hours}h ${rem}m` : `${hours}h`;
}

export function formatFocusVerbose(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s <= 0) return '0 分钟';
  if (s < 60) return `${s} 秒`;
  const totalMinutes = Math.floor(s / 60);
  if (totalMinutes < 60) return `${totalMinutes} 分钟`;
  const hours = Math.floor(totalMinutes / 60);
  const rem = totalMinutes % 60;
  return rem > 0 ? `${hours} 小时 ${rem} 分钟` : `${hours} 小时`;
}

export interface GoalFocusBreakdownItem {
  key: string;
  goalId?: string;
  name: string;
  seconds: number;
  rounds: number;
  isFree: boolean;
  archivedOrDeleted: boolean;
}

export interface DayFocusEntry {
  id: string;
  at: number;
  seconds: number;
  label: string;
  note?: string;
  inProgress?: boolean;
  goalBreakdown?: Array<{ id: string; name: string; seconds: number }>;
}

function buildTaskLookup(state: GoalState | undefined) {
  const taskNameById = new Map<string, string>();
  const rootByTaskId = new Map<string, { rootId: string; rootName: string; archived: boolean }>();
  if (!state) return { taskNameById, rootByTaskId };

  for (const g of state.goals) {
    const items = latest(g).items;
    if (!items.length) continue;
    const root = items[0];
    const archived = !!root.abandoned || items.every((t) => t.done && !t.backlog);
    for (const t of items) {
      taskNameById.set(t.id, t.name);
      rootByTaskId.set(t.id, { rootId: g.id, rootName: root.name, archived });
    }
  }
  for (const removed of state.trash ?? []) {
    if (!taskNameById.has(removed.task.id)) {
      taskNameById.set(removed.task.id, removed.task.name);
    }
  }
  return { taskNameById, rootByTaskId };
}

export function resolveSessionDisplayName(
  session: FocusSessionRecord,
  state: GoalState | undefined,
): string {
  if (!session.goalIds?.length || !state) return session.taskName || '自由专注';
  const { taskNameById } = buildTaskLookup(state);
  const names: string[] = [];
  const seen = new Set<string>();
  for (const id of session.goalIds) {
    const current = taskNameById.get(id)?.trim();
    if (current && !seen.has(current)) {
      seen.add(current);
      names.push(current);
    }
  }
  return names.length ? names.join('、') : (session.taskName || '自由专注');
}

export function aggregateGoalFocusBreakdown(
  state: GoalState | undefined,
  range: '7d' | '28d' | 'all',
  now = Date.now(),
): { items: GoalFocusBreakdownItem[]; totalSeconds: number } {
  const rounds = state?.rounds ?? [];
  if (!rounds.length) return { items: [], totalSeconds: 0 };
  const { taskNameById, rootByTaskId } = buildTaskLookup(state);

  let cutoffDay = '';
  if (range !== 'all') {
    const daysBack = range === '7d' ? 6 : 27;
    const d = new Date(now);
    d.setHours(12, 0, 0, 0);
    d.setDate(d.getDate() - daysBack);
    cutoffDay = localDay(+d);
  }

  const buckets = new Map<string, GoalFocusBreakdownItem>();
  let totalSeconds = 0;

  for (const r of rounds) {
    if (r.seconds <= 0) continue;
    if (cutoffDay && localDay(r.at) < cutoffDay) continue;
    totalSeconds += r.seconds;

    if (!r.ids.length) {
      const key = '__free__';
      const entry = buckets.get(key) ?? {
        key,
        name: '自由专注',
        seconds: 0,
        rounds: 0,
        isFree: true,
        archivedOrDeleted: false,
      };
      entry.seconds += r.seconds;
      entry.rounds += 1;
      buckets.set(key, entry);
      continue;
    }

    // Group credits by top-level root goal so parent + child in the same round do not double-count.
    const roundRootCredits = new Map<string, { goalId: string; name: string; seconds: number; archived: boolean }>();
    for (const id of r.ids) {
      const sec = r.credits?.get(id) ?? r.seconds;
      if (sec <= 0) continue;
      const rootInfo = rootByTaskId.get(id);
      const rootId = rootInfo?.rootId ?? id;
      const name = rootInfo?.rootName ?? taskNameById.get(id) ?? (r.name || '已删除目标');
      const archived = rootInfo ? rootInfo.archived : !taskNameById.has(id);
      const prev = roundRootCredits.get(rootId);
      if (!prev || sec > prev.seconds) {
        roundRootCredits.set(rootId, { goalId: rootId, name, seconds: sec, archived });
      }
    }

    for (const [rootId, info] of roundRootCredits) {
      const entry = buckets.get(rootId) ?? {
        key: rootId,
        goalId: rootId,
        name: info.name,
        seconds: 0,
        rounds: 0,
        isFree: false,
        archivedOrDeleted: info.archived,
      };
      entry.seconds += info.seconds;
      entry.rounds += 1;
      buckets.set(rootId, entry);
    }
  }

  const items = [...buckets.values()].sort((a, b) => b.seconds - a.seconds);
  return { items, totalSeconds };
}

export function buildDayFocusEntries(
  dateStr: string,
  state: GoalState | undefined,
  daySessions: FocusSessionRecord[],
): DayFocusEntry[] {
  const { taskNameById } = buildTaskLookup(state);
  const localRounds = (state?.rounds ?? []).filter((r) => r.seconds > 0 && localDay(r.at) === dateStr);

  if (localRounds.length > 0) {
    const allTasks = state ? activeTasks(state) : [];
    const parentSet = new Set(allTasks.map((t) => t.parentId).filter(Boolean));
    return localRounds.map((r, idx) => {
      const breakdown: Array<{ id: string; name: string; seconds: number }> = [];
      for (const id of r.ids) {
        const sec = r.credits?.get(id) ?? r.seconds;
        if (sec <= 0) continue;
        // Skip pure ancestor when one of its descendants is also in the same round.
        const hasChildInRound = parentSet.has(id) && r.ids.some((other) => {
          if (other === id) return false;
          const t = allTasks.find((x) => x.id === other);
          return t?.parentId === id;
        });
        if (hasChildInRound) continue;
        const name = taskNameById.get(id) ?? (r.name || '已删除目标');
        breakdown.push({ id, name, seconds: sec });
      }
      const names = [...new Set(breakdown.map((b) => b.name))];
      const label = names.length ? names.join('、') : (r.name || '自由专注');
      return {
        id: r.id ?? `round-${r.at}-${idx}`,
        at: r.at,
        seconds: r.seconds,
        label,
        note: r.note || undefined,
        inProgress: r.inProgress,
        goalBreakdown: breakdown.length > 1 ? breakdown : undefined,
      };
    });
  }

  return daySessions.map((s) => ({
    id: s.id,
    at: s.completedAt,
    seconds: s.minutes * 60,
    label: resolveSessionDisplayName(s, state),
  }));
}

export function goalRoundsForTask(
  state: GoalState | undefined,
  goalId: string,
): Array<{ id: string; at: number; goalSeconds: number; roundSeconds: number; note: string; inProgress?: boolean }> {
  const rounds = state?.rounds ?? [];
  const out: Array<{ id: string; at: number; goalSeconds: number; roundSeconds: number; note: string; inProgress?: boolean }> = [];
  for (let i = 0; i < rounds.length; i++) {
    const r: GoalRound = rounds[i];
    if (!r.ids.includes(goalId)) continue;
    const goalSeconds = r.credits?.get(goalId) ?? r.seconds;
    if (goalSeconds <= 0) continue;
    out.push({
      id: r.id ?? `round-${r.at}-${i}`,
      at: r.at,
      goalSeconds,
      roundSeconds: r.seconds,
      note: r.note ?? '',
      inProgress: r.inProgress,
    });
  }
  return out;
}
