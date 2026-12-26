import type { FocusTask as Task } from '../types';
import { currentOccurrence } from './planAlerts';

export type TimePhase = 'past' | 'now' | 'upcoming';

export interface TaskTimeWindow {
  start: number;
  end: number;
  activeEnd: number;
  isPoint: boolean;
  phase: TimePhase;
  startLabel: string;
  endLabel: string;
  rangeLabel: string;
}

export interface TimelineEntry {
  task: Task;
  window: TaskTimeWindow;
}

export interface FocusSlot {
  kind: 'active' | 'next' | 'recent';
  task: Task;
  window: TaskTimeWindow;
  /** 0..1 progress when kind === 'active' */
  progress: number;
  /** Minutes remaining (active), minutes until start (next), or minutes since end (recent) */
  deltaMinutes: number;
}

export interface TodayTimeline {
  overdue: Task[];
  timed: TimelineEntry[];
  untimed: Task[];
  focusSlot: FocusSlot | null;
  /**
   * When `now` falls outside any active timed slot, insert the "现在 HH:mm" divider
   * before this index in `timed` (0..timed.length). Null when an active slot covers `now`
   * or when there are no timed goals.
   */
  nowDividerIndex: number | null;
}

const DEFAULT_POINT_WINDOW_MS = 30 * 60_000;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function formatClock(ms: number): string {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function taskTimeWindow(task: Task, now: number): TaskTimeWindow | null {
  if (typeof task.plan !== 'number' || !Number.isFinite(task.plan)) return null;
  const start = currentOccurrence(task, now) ?? task.plan;
  const duration =
    typeof task.planEnd === 'number' && Number.isFinite(task.planEnd) && task.planEnd > task.plan
      ? task.planEnd - task.plan
      : 0;
  const isPoint = duration <= 0;
  const end = isPoint ? start : start + duration;
  const activeEnd = isPoint ? start + DEFAULT_POINT_WINDOW_MS : end;
  const phase: TimePhase = now < start ? 'upcoming' : now < activeEnd ? 'now' : 'past';
  const startLabel = formatClock(start);
  const endLabel = isPoint ? '' : formatClock(end);
  const rangeLabel = isPoint ? startLabel : `${startLabel}–${endLabel}`;
  return { start, end, activeEnd, isPoint, phase, startLabel, endLabel, rangeLabel };
}

export function sortChronologically(tasks: Task[], now: number): Task[] {
  return tasks
    .map((task, index) => {
      const win = taskTimeWindow(task, now);
      return { task, index, start: win ? win.start : Infinity, end: win ? win.end : Infinity };
    })
    .sort((a, b) => a.start - b.start || a.end - b.end || a.index - b.index)
    .map((entry) => entry.task);
}

export function buildTodayTimeline(
  currentRoots: Task[],
  overdueIds: ReadonlySet<string>,
  now: number,
): TodayTimeline {
  const overdueRaw: Task[] = [];
  const timedWithIndex: Array<{ entry: TimelineEntry; index: number }> = [];
  const untimed: Task[] = [];

  currentRoots.forEach((task, index) => {
    if (overdueIds.has(task.id)) {
      overdueRaw.push(task);
      return;
    }
    const win = taskTimeWindow(task, now);
    if (win) {
      timedWithIndex.push({ entry: { task, window: win }, index });
    } else {
      untimed.push(task);
    }
  });

  const overdue = sortChronologically(overdueRaw, now);
  const timed = timedWithIndex
    .sort(
      (a, b) =>
        a.entry.window.start - b.entry.window.start ||
        a.entry.window.end - b.entry.window.end ||
        a.index - b.index,
    )
    .map((item) => item.entry);

  if (timed.length === 0) {
    return { overdue, timed, untimed, focusSlot: null, nowDividerIndex: null };
  }

  // 1. Active slot(s) covering `now` (prefer the first undone one if overlapping).
  const activeEntries = timed.filter((e) => e.window.phase === 'now');
  if (activeEntries.length > 0) {
    const picked = activeEntries.find((e) => !e.task.done) ?? activeEntries[0];
    const span = Math.max(1, picked.window.activeEnd - picked.window.start);
    const progress = Math.max(0, Math.min(1, (now - picked.window.start) / span));
    const deltaMinutes = Math.max(1, Math.ceil((picked.window.activeEnd - now) / 60_000));
    return {
      overdue,
      timed,
      untimed,
      focusSlot: {
        kind: 'active',
        task: picked.task,
        window: picked.window,
        progress,
        deltaMinutes,
      },
      nowDividerIndex: null,
    };
  }

  // 2. Otherwise `now` is in a gap: compute where the live "now" divider sits.
  const firstUpcomingIndex = timed.findIndex((e) => e.window.phase === 'upcoming');
  const nowDividerIndex = firstUpcomingIndex === -1 ? timed.length : firstUpcomingIndex;

  if (firstUpcomingIndex !== -1) {
    const picked = timed[firstUpcomingIndex];
    const deltaMinutes = Math.max(1, Math.ceil((picked.window.start - now) / 60_000));
    return {
      overdue,
      timed,
      untimed,
      focusSlot: {
        kind: 'next',
        task: picked.task,
        window: picked.window,
        progress: 0,
        deltaMinutes,
      },
      nowDividerIndex,
    };
  }

  // 3. All timed slots have elapsed: anchor on the most recent timed goal.
  const picked = timed[timed.length - 1];
  const deltaMinutes = Math.max(1, Math.floor((now - picked.window.activeEnd) / 60_000));
  return {
    overdue,
    timed,
    untimed,
    focusSlot: {
      kind: 'recent',
      task: picked.task,
      window: picked.window,
      progress: 1,
      deltaMinutes,
    },
    nowDividerIndex,
  };
}

export function formatSlotDelta(slot: FocusSlot): string {
  const mins = slot.deltaMinutes;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  const span = h > 0 ? (m > 0 ? `${h} 小时 ${m} 分` : `${h} 小时`) : `${mins} 分钟`;
  if (slot.kind === 'active') return `剩余 ${span}`;
  if (slot.kind === 'next') return `${span}后开始`;
  return `已结束 ${span}`;
}
