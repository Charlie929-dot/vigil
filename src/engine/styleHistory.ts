export type History<T> = { now: T; past: T[]; future: T[]; key: string; at: number };

export const historyLimit = 100;
/** Consecutive edits of the same property within this window (a drag, a scrub) undo as one step. */
export const historyMerge = 700;

export function startHistory<T>(now: T): History<T> {
  return { now, past: [], future: [], key: '', at: 0 };
}

export function record<T>(h: History<T>, now: T, key: string, at: number): History<T> {
  if (Object.is(now, h.now)) return h;
  const merge = !!key && key === h.key && at - h.at < historyMerge;
  return { now, past: merge ? h.past : [...h.past, h.now].slice(-historyLimit), future: [], key, at };
}

export function undo<T>(h: History<T>): History<T> {
  if (!h.past.length) return h;
  return { now: h.past[h.past.length - 1], past: h.past.slice(0, -1), future: [h.now, ...h.future], key: '', at: 0 };
}

export function redo<T>(h: History<T>): History<T> {
  if (!h.future.length) return h;
  return { now: h.future[0], past: [...h.past, h.now], future: h.future.slice(1), key: '', at: 0 };
}
