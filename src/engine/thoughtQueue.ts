import { MAX_LAUNCHER_THOUGHTS, MAX_THOUGHT_ID_LENGTH, type LauncherThought } from './thoughts';

// Keep only IDs in the main renderer. Overlay unmounts and privacy changes
// must neither replay handled reminders nor retain stale display text.
export const THOUGHT_MAX_VISIBLE = 4;
export type ThoughtQueue = { pending: string[]; handled: string[] };
export const emptyThoughtQueue: ThoughtQueue = { pending: [], handled: [] };

export function restoreThoughtQueue(raw: string | null): ThoughtQueue {
  if (!raw || raw.length > MAX_LAUNCHER_THOUGHTS * (MAX_THOUGHT_ID_LENGTH + 4)) return emptyThoughtQueue;
  try {
    const ids: unknown = JSON.parse(raw);
    if (!Array.isArray(ids) || ids.length > MAX_LAUNCHER_THOUGHTS ||
        ids.some(id => typeof id !== 'string' || id.length > MAX_THOUGHT_ID_LENGTH || !/^[a-zA-Z0-9_.:-]+$/.test(id))) {
      return emptyThoughtQueue;
    }
    return { pending: [], handled: [...new Set<string>(ids)] };
  } catch {
    return emptyThoughtQueue;
  }
}

export function reconcileThoughts(
  state: ThoughtQueue, items: LauncherThought[], ready: (id: string) => boolean = () => true,
): ThoughtQueue {
  const live = new Set(items.slice(0, MAX_LAUNCHER_THOUGHTS).map(item => item.id));
  const handled = state.handled.filter(id => live.has(id) || !ready(id));
  const pending = state.pending.filter(id => live.has(id));
  for (const id of live) {
    if (!handled.includes(id) && !pending.includes(id)) pending.push(id);
  }
  return handled.length === state.handled.length && pending.length === state.pending.length
    && pending.every((id, i) => id === state.pending[i]) ? state : { pending, handled };
}

export function consumeThought(state: ThoughtQueue, id: string): ThoughtQueue {
  if (!state.pending.slice(0, THOUGHT_MAX_VISIBLE).includes(id)) return state;
  return { pending: state.pending.filter(item => item !== id), handled: [...state.handled, id].slice(-MAX_LAUNCHER_THOUGHTS) };
}
