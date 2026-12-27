import { preferences } from './tourFrame';
import type { AutoPauseReason } from '../types';
export const TIMER_MODE_META = {
  focus: { label: '专注', short: '专注', minutes: 25, phase: 'DEEP FOCUS' },
  short: { label: '短休', short: '短休', minutes: 5, phase: 'SHORT BREAK' },
  long: { label: '长休', short: '长休', minutes: 15, phase: 'LONG REST' },
};
export const TIMER_MINUTES = {
  focus: { min: 5, max: 120 },
  short: { min: 1, max: 30 },
  long: { min: 5, max: 60 },
} as const;
export type TimerMode = keyof typeof TIMER_MODE_META;
export type TimerDurations = Record<TimerMode, number> & {
  roundsPerCycle?: number;
  autoStartNext?: boolean;
};
export const FOCUS_STYLES = { pomodoro: '轻量番茄', flow: '自由心流', deadline: '按时结束' } as const;
export type FocusStyle = keyof typeof FOCUS_STYLES;
export type TimerAction = TimerMode | FocusStyle | 'start' | 'pause' | 'reset' | 'finish';
export type Timer = {
  mode: TimerMode; seconds: number; endsAt: number; totalSeconds?: number;
  kind?: 'flow' | 'deadline';
  // Custom sessions separate wall time from time spent actively focusing.
  deadlineAt?: number;
  activeSince?: number;
  elapsedMs?: number;
  finished?: boolean;
  returnToFlow?: boolean;
  // Present only while paused automatically; manual pauses leave it unset.
  autoPaused?: AutoPauseReason;
  // A countdown paused before its first whole second still belongs to the running round.
  pausedAtStart?: true;
};

// The desktop focus history accepts at most 240 minutes per record.
export const MAX_SESSION_SECONDS = 240 * 60;
export function isCountUp(timer: Timer) {
  return timer.kind === 'flow' && timer.mode === 'focus';
}

export function flowRestMinutes(seconds: number) {
  return Math.max(3, Math.min(15, Math.floor(seconds / 300)));
}

export function deadlineLabel(at: number) {
  const date = new Date(at);
  return [date.getHours(), date.getMinutes()].map(n => String(n).padStart(2, '0')).join(':');
}

// Interpret HH:mm as the next occurrence in local time, including across midnight.
export function nextDeadline(hour: number, minute: number, now: number) {
  const target = new Date(now);
  target.setHours(hour, minute, 0, 0);
  if (+target <= now) target.setDate(target.getDate() + 1);
  return +target;
}

export function deadlineTimer(at: number, now: number, returnToFlow = false): Timer {
  const seconds = Math.ceil((at - now) / 1000);
  return { mode: 'focus', kind: 'deadline', seconds, endsAt: 0, totalSeconds: seconds, deadlineAt: at, returnToFlow };
}

export function freshFlow(): Timer {
  return { mode: 'focus', kind: 'flow', seconds: 0, endsAt: 0, totalSeconds: MAX_SESSION_SECONDS };
}

export function elapsedFocusMs(timer: Timer, now: number): number {
  const active = timer.activeSince === undefined ? 0 : Math.max(0, Math.min(now, timer.endsAt) - timer.activeSince);
  return Math.min(MAX_SESSION_SECONDS * 1000, (timer.elapsedMs ?? 0) + active);
}

export function timerDue(timer: Timer, now: number): boolean {
  if (timer.finished) return true;
  const end = timer.deadlineAt && timer.elapsedMs !== undefined ? timer.deadlineAt : timer.endsAt;
  return !!end && end <= now;
}

const DURATIONS_KEY = 'vigil-timer-durations-v1';

export const DEFAULT_TIMER_DURATIONS: Required<TimerDurations> = {
  focus: TIMER_MODE_META.focus.minutes,
  short: TIMER_MODE_META.short.minutes,
  long: TIMER_MODE_META.long.minutes,
  roundsPerCycle: 4,
  autoStartNext: false,
};

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

// Preferences keep the existing minute-based format. Round to whole seconds at the timer boundary.
function normalizeDurations(input: Partial<TimerDurations>): Required<TimerDurations> {
  const minutes = (mode: TimerMode) => {
    const { min, max } = TIMER_MINUTES[mode];
    return clampInt(Number(input[mode]) * 60, DEFAULT_TIMER_DURATIONS[mode] * 60, min * 60, max * 60) / 60;
  };
  return {
    focus: minutes('focus'),
    short: minutes('short'),
    long: minutes('long'),
    roundsPerCycle: clampInt(input.roundsPerCycle, DEFAULT_TIMER_DURATIONS.roundsPerCycle, 2, 6),
    autoStartNext: Boolean(input.autoStartNext),
  };
}

export function loadTimerDurations(): Required<TimerDurations> {
  try {
    const raw = preferences.getItem(DURATIONS_KEY);
    if (raw) return normalizeDurations(JSON.parse(raw));
  } catch {
    // Ignore unreadable preferences.
  }
  return { ...DEFAULT_TIMER_DURATIONS };
}

export function saveTimerDurations(durations: TimerDurations): Required<TimerDurations> {
  const clean = normalizeDurations(durations);
  try {
    preferences.setItem(DURATIONS_KEY, JSON.stringify(clean));
  } catch {
    // ignore storage errors
  }
  return clean;
}

export function timerTotalSeconds(timer: Timer, durations?: TimerDurations): number {
  if (timer.totalSeconds && timer.totalSeconds > 0) return timer.totalSeconds;
  const mins = durations?.[timer.mode] ?? TIMER_MODE_META[timer.mode].minutes;
  return Math.round(mins * 60);
}

export function freshTimer(mode: TimerMode, durations?: TimerDurations): Timer {
  const totalSeconds = Math.round((durations?.[mode] ?? TIMER_MODE_META[mode].minutes) * 60);
  return { mode, seconds: totalSeconds, endsAt: 0, totalSeconds };
}

export function secondsLeft(timer: Timer, now: number) {
  if (isCountUp(timer)) return Math.floor(elapsedFocusMs(timer, now) / 1000);
  if (timer.deadlineAt) return Math.max(0, Math.ceil((timer.deadlineAt - now) / 1000));
  if (!timer.endsAt) return timer.seconds;
  return Math.min(timer.seconds, Math.max(0, Math.ceil((timer.endsAt - now) / 1000)));
}

export function hasProgress(timer: Timer, durations?: TimerDurations) {
  if (timer.autoPaused || timer.pausedAtStart) return true;
  if (timer.kind && timer.mode === 'focus') return timer.elapsedMs !== undefined;
  return !!timer.endsAt || (timer.seconds > 0 && timer.seconds < timerTotalSeconds(timer, durations));
}

export function timerVerb(timer: Timer, durations?: TimerDurations) {
  if (timer.endsAt) return timer.kind === 'deadline' ? '暂停记录' : '暂停';
  return hasProgress(timer, durations) ? '继续' : '开始';
}

export function clockLabel(seconds: number) {
  return [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, '0')).join(':');
}

export function durationLabel(minutes: number) {
  return Number.isInteger(minutes) ? minutes + 'm' : clockLabel(Math.round(minutes * 60));
}

export function nextCycleStep(
  mode: TimerMode,
  completedInCycle: number,
  roundsPerCycle = 4,
): { nextMode: TimerMode; nextCompletedInCycle: number } {
  const cycleLen = Math.max(2, Math.min(6, roundsPerCycle));
  if (mode === 'focus') {
    const nextDone = completedInCycle + 1;
    if (nextDone >= cycleLen) {
      return { nextMode: 'long', nextCompletedInCycle: cycleLen };
    }
    return { nextMode: 'short', nextCompletedInCycle: nextDone };
  }
  if (mode === 'long') {
    return { nextMode: 'focus', nextCompletedInCycle: 0 };
  }
  return { nextMode: 'focus', nextCompletedInCycle: completedInCycle >= cycleLen ? 0 : completedInCycle };
}

export function playSoftChime(): void {
  try {
    const Ctor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return;
    const ctx = new Ctor();
    const now = ctx.currentTime;
    const notes = [523.25, 659.25, 783.99]; // C5 - E5 - G5 warm triad
    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + idx * 0.12);
      gain.gain.setValueAtTime(0.0001, now + idx * 0.12);
      gain.gain.exponentialRampToValueAtTime(0.08, now + idx * 0.12 + 0.04);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.12 + 0.65);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.12);
      osc.stop(now + idx * 0.12 + 0.7);
    });
    window.setTimeout(() => void ctx.close().catch(() => {}), 1400);
  } catch {
    // ignore audio errors
  }
}

export function changeTimer(timer: Timer, action: TimerAction, now: number, durations?: TimerDurations): Timer {
  if (timerDue(timer, now)) return timer;
  switch (action) {
    case 'pomodoro':
      return freshTimer('focus', durations);
    case 'flow':
      return freshFlow();
    case 'deadline':
      return deadlineTimer(Math.ceil(now / 60000) * 60000 + 30 * 60000, now, timer.kind === 'flow');
    case 'start': {
      if (timer.endsAt || timer.autoPaused) return timer;
      if (timer.kind && timer.mode === 'focus') {
        const elapsedMs = timer.elapsedMs ?? 0;
        const endsAt = timer.deadlineAt ?? now + MAX_SESSION_SECONDS * 1000 - elapsedMs;
        if (endsAt <= now || endsAt - now > MAX_SESSION_SECONDS * 1000) return timer;
        const totalSeconds = timer.totalSeconds;
        return { ...timer, elapsedMs, activeSince: now, endsAt,
          totalSeconds: timer.deadlineAt && timer.elapsedMs === undefined ? secondsLeft(timer, now) : totalSeconds };
      }
      const total = timerTotalSeconds(timer, durations);
      const seconds = timer.seconds || total;
      const { pausedAtStart: _paused, ...running } = timer;
      return { ...running, seconds, totalSeconds: total, endsAt: now + seconds * 1000 };
    }
    case 'finish':
    case 'pause': {
      const { autoPaused: _autoPaused, ...manual } = timer;
      if (timer.kind && timer.mode === 'focus') {
        if (!hasProgress(timer)) return timer;
        return { ...manual, elapsedMs: elapsedFocusMs(timer, now), activeSince: undefined, endsAt: 0,
          finished: action === 'finish' };
      }
      if (action === 'finish') return timer.autoPaused ? manual : timer;
      const seconds = secondsLeft(timer, now);
      if (timer.mode === 'focus' && hasProgress(timer, durations) && seconds === timerTotalSeconds(timer, durations)) {
        return { ...manual, seconds, endsAt: 0, pausedAtStart: true };
      }
      return { ...manual, seconds, endsAt: 0 };
    }
    case 'reset': {
      if (isCountUp(timer)) return freshFlow();
      if (timer.deadlineAt) return deadlineTimer(timer.deadlineAt, now, timer.returnToFlow);
      const { autoPaused: _autoPaused, ...manual } = timer;
      if (timer.kind === 'flow') return { ...manual, seconds: timerTotalSeconds(timer), endsAt: 0 };
      return freshTimer(timer.mode, durations);
    }
    default:
      return action === timer.mode && !timer.kind ? timer : freshTimer(action, durations);
  }
}

// Auto pause reuses the manual pause math, then records why the timer is held.
// Manual pauses (no running end or active anchor) and timers without progress are ignored.
export function autoPauseTimer(timer: Timer, reason: AutoPauseReason, at: number, durations?: TimerDurations): Timer {
  if (timer.autoPaused) return { ...timer, autoPaused: reason };
  if (timerDue(timer, at) || !hasProgress(timer, durations)) return timer;
  if (!timer.endsAt && timer.activeSince === undefined) return timer;
  return { ...changeTimer(timer, 'pause', at, durations), autoPaused: reason };
}

export function autoResumeTimer(timer: Timer, at: number, durations?: TimerDurations): Timer {
  if (!timer.autoPaused) return timer;
  if (timerDue(timer, at)) return { ...timer, autoPaused: undefined };
  const { autoPaused: _autoPaused, ...rest } = timer;
  if (isCountUp(timer) && (timer.elapsedMs ?? 0) >= MAX_SESSION_SECONDS * 1000) {
    return { ...rest, finished: true };
  }
  return changeTimer(rest, 'start', at, durations);
}

// Shared by expiry, explicit finish and skip. A skipped focus never earns a cycle credit.
export function advanceTimer(timer: Timer, completed: number, cfg: Required<TimerDurations>, now: number, skip = false) {
  let next: Timer;
  let cycle = completed;
  const focusSeconds = skip || timer.mode !== 'focus' ? 0
    : timer.kind ? Math.floor(elapsedFocusMs(timer, now) / 1000) : timerTotalSeconds(timer, cfg);
  if (timer.kind === 'deadline') {
    next = timer.returnToFlow ? freshFlow() : freshTimer('focus', cfg);
  } else if (timer.kind === 'flow') {
    next = focusSeconds >= 60
      ? { ...freshTimer('short', { ...cfg, short: flowRestMinutes(focusSeconds) }), kind: 'flow' }
      : freshFlow();
  } else if (skip && timer.mode === 'focus') {
    next = freshTimer('short', cfg);
  } else {
    const step = nextCycleStep(timer.mode, completed, cfg.roundsPerCycle);
    cycle = step.nextCompletedInCycle;
    next = freshTimer(step.nextMode, cfg);
    if (cfg.autoStartNext && !skip) next = changeTimer(next, 'start', now, cfg);
  }
  return { next, cycle, focusSeconds };
}
