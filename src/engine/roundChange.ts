import type { FocusTask } from '../types';
import type { GoalAction } from './goals';
import { elapsedFocusMs, secondsLeft, timerDue, timerTotalSeconds, type Timer } from './focusTimer';

export function roundSeconds(timer: Timer, at: number) {
  return timer.kind ? Math.floor(elapsedFocusMs(timer, at) / 1000)
    : timerTotalSeconds(timer) - secondsLeft(timer, at);
}

// Persistence can finish after the original round has ended, even with the same goal selected again.
export async function leaveRound(
  id: string,
  action: 'remove' | 'complete' | 'reminder',
  read: () => { token: symbol | null; members: FocusTask[]; timer: Timer },
  save: (action: GoalAction) => Promise<boolean>,
  apply: (members: FocusTask[], timer: Timer, at: number) => void,
) {
  const before = read();
  const member = before.members.find(task => task.id === id);
  if (!before.token || !member || timerDue(before.timer, Date.now())) {
    return action === 'reminder' && save({ type: 'toggle', id });
  }
  if (!await save({ type: 'leaveRound', id, complete: action !== 'remove' })) return false;
  const current = read();
  const at = Date.now();
  if (current.token === before.token && current.members.includes(member) && !timerDue(current.timer, at)) {
    apply(current.members.filter(task => task.id !== id), current.timer, at);
  }
  return true;
}
