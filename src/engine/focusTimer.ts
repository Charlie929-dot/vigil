export const TIMER_MODE_META = {
  focus: { label: '专注', short: '专注', minutes: 25, phase: 'DEEP FOCUS' },
  short: { label: '短休', short: '短休', minutes: 5, phase: 'SHORT BREAK' },
  long: { label: '长休', short: '长休', minutes: 15, phase: 'LONG REST' },
};
export type TimerMode = keyof typeof TIMER_MODE_META;
export type TimerDurations = Record<TimerMode, number> & {
  roundsPerCycle?: number;
  autoStartNext?: boolean;
};
export type TimerAction = TimerMode | 'start' | 'pause' | 'reset';
export type Timer = { mode: TimerMode; seconds: number; endsAt: number; totalSeconds?: number };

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

export function loadTimerDurations(): Required<TimerDurations> {
  try {
    const raw = localStorage.getItem(DURATIONS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<TimerDurations>;
      return {
        focus: clampInt(parsed.focus, DEFAULT_TIMER_DURATIONS.focus, 5, 120),
        short: clampInt(parsed.short, DEFAULT_TIMER_DURATIONS.short, 1, 30),
        long: clampInt(parsed.long, DEFAULT_TIMER_DURATIONS.long, 5, 60),
        roundsPerCycle: clampInt(parsed.roundsPerCycle, DEFAULT_TIMER_DURATIONS.roundsPerCycle, 2, 6),
        autoStartNext: Boolean(parsed.autoStartNext),
      };
    }
  } catch {
    // ignore storage errors
  }
  return { ...DEFAULT_TIMER_DURATIONS };
}

export function saveTimerDurations(durations: TimerDurations): Required<TimerDurations> {
  const clean: Required<TimerDurations> = {
    focus: clampInt(durations.focus, DEFAULT_TIMER_DURATIONS.focus, 5, 120),
    short: clampInt(durations.short, DEFAULT_TIMER_DURATIONS.short, 1, 30),
    long: clampInt(durations.long, DEFAULT_TIMER_DURATIONS.long, 5, 60),
    roundsPerCycle: clampInt(durations.roundsPerCycle, DEFAULT_TIMER_DURATIONS.roundsPerCycle, 2, 6),
    autoStartNext: Boolean(durations.autoStartNext),
  };
  try {
    localStorage.setItem(DURATIONS_KEY, JSON.stringify(clean));
  } catch {
    // ignore storage errors
  }
  return clean;
}

export function timerTotalSeconds(timer: Timer, durations?: TimerDurations): number {
  if (timer.totalSeconds && timer.totalSeconds > 0) return timer.totalSeconds;
  const mins = durations?.[timer.mode] ?? TIMER_MODE_META[timer.mode].minutes;
  return mins * 60;
}

export function freshTimer(mode: TimerMode, durations?: TimerDurations): Timer {
  const totalSeconds = (durations?.[mode] ?? TIMER_MODE_META[mode].minutes) * 60;
  return { mode, seconds: totalSeconds, endsAt: 0, totalSeconds };
}

export function secondsLeft(timer: Timer, now: number) {
  if (!timer.endsAt) return timer.seconds;
  return Math.min(timer.seconds, Math.max(0, Math.ceil((timer.endsAt - now) / 1000)));
}

export function hasProgress(timer: Timer, durations?: TimerDurations) {
  return !!timer.endsAt || (timer.seconds > 0 && timer.seconds < timerTotalSeconds(timer, durations));
}

export function timerVerb(timer: Timer, durations?: TimerDurations) {
  if (timer.endsAt) return '暂停';
  return hasProgress(timer, durations) ? '继续' : '开始';
}

export function clockLabel(seconds: number) {
  return [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, '0')).join(':');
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
  // Leave an expired deadline intact until the owner has recorded the round.
  if (timer.endsAt && timer.endsAt <= now) return timer;
  switch (action) {
    case 'start': {
      if (timer.endsAt) return timer;
      const total = timerTotalSeconds(timer, durations);
      const seconds = timer.seconds || total;
      return { ...timer, seconds, totalSeconds: total, endsAt: now + seconds * 1000 };
    }
    case 'pause':
      return { ...timer, seconds: secondsLeft(timer, now), endsAt: 0 };
    case 'reset':
      return freshTimer(timer.mode, durations);
    default:
      return action === timer.mode ? timer : freshTimer(action, durations);
  }
}
