export const TIMER_MODE_META = {
  focus: { label: '深度专注', short: '专注', minutes: 25, phase: 'DEEP FOCUS' },
  short: { label: '短休片刻', short: '短休', minutes: 5, phase: 'SHORT BREAK' },
  long: { label: '长休复原', short: '长休', minutes: 15, phase: 'LONG REST' },
};
export type TimerMode = keyof typeof TIMER_MODE_META;
export type TimerAction = TimerMode | 'start' | 'pause' | 'reset';
export type Timer = { mode: TimerMode; seconds: number; endsAt: number };

export function freshTimer(mode: TimerMode): Timer {
  return { mode, seconds: TIMER_MODE_META[mode].minutes * 60, endsAt: 0 };
}

export function secondsLeft(timer: Timer, now: number) {
  if (!timer.endsAt) return timer.seconds;
  return Math.min(timer.seconds, Math.max(0, Math.ceil((timer.endsAt - now) / 1000)));
}

export function hasProgress(timer: Timer) {
  return !!timer.endsAt || (timer.seconds > 0 && timer.seconds < freshTimer(timer.mode).seconds);
}

export function timerVerb(timer: Timer) {
  if (timer.endsAt) return '暂停';
  return hasProgress(timer) ? '继续' : '开始';
}

export function clockLabel(seconds: number) {
  return [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, '0')).join(':');
}

export function changeTimer(timer: Timer, action: TimerAction, now: number): Timer {
  // Leave an expired deadline intact until the owner has recorded the round.
  if (timer.endsAt && timer.endsAt <= now) return timer;
  switch (action) {
    case 'start': {
      if (timer.endsAt) return timer;
      const seconds = timer.seconds || freshTimer(timer.mode).seconds;
      return { ...timer, seconds, endsAt: now + seconds * 1000 };
    }
    case 'pause':
      return { ...timer, seconds: secondsLeft(timer, now), endsAt: 0 };
    case 'reset':
      return freshTimer(timer.mode);
    default:
      return action === timer.mode ? timer : freshTimer(action);
  }
}
