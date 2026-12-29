import { MAX_LAUNCHER_THOUGHTS, MAX_THOUGHT_ID_LENGTH, thoughtEvents, type LauncherThought } from './thoughts';

import { maxReminders } from './planAlerts';

// A recurring task can have multiple occurrences due at different offsets.
const MAX_PLAN_EVENTS = 3000 * maxReminders;
const MAX_HANDLED = MAX_PLAN_EVENTS + MAX_LAUNCHER_THOUGHTS;

function boundHandled(ids: string[]) {
  let plans = 0, others = 0;
  return ids.reverse().filter(id => id.startsWith('plan:')
    ? ++plans <= MAX_PLAN_EVENTS : ++others <= MAX_LAUNCHER_THOUGHTS).reverse();
}

// Keep only IDs in the main renderer. Overlay unmounts and privacy changes
// must neither replay handled reminders nor retain stale display text.
export const THOUGHT_MAX_VISIBLE = 4;
export type ThoughtQueue = { pending: string[]; handled: string[] };
export const emptyThoughtQueue: ThoughtQueue = { pending: [], handled: [] };

export function restoreThoughtQueue(raw: string | null): ThoughtQueue {
  if (!raw || raw.length > MAX_HANDLED * (MAX_THOUGHT_ID_LENGTH + 4)) return emptyThoughtQueue;
  try {
    const ids: unknown = JSON.parse(raw);
    if (!Array.isArray(ids) || ids.length > MAX_HANDLED ||
        ids.some(id => typeof id !== 'string' || id.length > MAX_THOUGHT_ID_LENGTH || !/^[a-zA-Z0-9_.:-]+$/.test(id)) ||
        ids.filter(id => !id.startsWith('plan:')).length > MAX_LAUNCHER_THOUGHTS) {
      return emptyThoughtQueue;
    }
    return { pending: [], handled: boundHandled([...new Set<string>(ids)]) };
  } catch {
    return emptyThoughtQueue;
  }
}

export function reconcileThoughts(
  state: ThoughtQueue, items: LauncherThought[], ready: (id: string) => boolean = () => true,
): ThoughtQueue {
  const active = items.slice(0, MAX_LAUNCHER_THOUGHTS);
  const events = new Set(active.flatMap(thoughtEvents));
  const previous = new Set(state.handled);
  const live = new Set<string>();
  for (const item of active) {
    // Older installations persisted group IDs. Expand them on first match.
    if (previous.has(item.id)) {
      for (const event of thoughtEvents(item)) previous.add(event);
    }
    if (thoughtEvents(item).some(event => !previous.has(event))) live.add(item.id);
  }
  const handled = boundHandled([...previous].filter(id => events.has(id) || !ready(id)));
  const pending = state.pending.filter(id => live.has(id));
  for (const id of live) {
    if (!pending.includes(id)) pending.push(id);
  }
  return handled.length === state.handled.length && handled.every((id, i) => id === state.handled[i])
    && pending.length === state.pending.length
    && pending.every((id, i) => id === state.pending[i]) ? state : { pending, handled };
}

export function consumeThought(state: ThoughtQueue, id: string, items: LauncherThought[] = []): ThoughtQueue {
  if (!state.pending.slice(0, THOUGHT_MAX_VISIBLE).includes(id)) return state;
  const item = items.find(entry => entry.id === id);
  const handled = new Set([...state.handled, ...(item ? thoughtEvents(item) : [id])]);
  return { pending: state.pending.filter(entry => entry !== id), handled: boundHandled([...handled]) };
}
