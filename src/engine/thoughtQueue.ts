import type { LauncherThought } from './thoughts';

export const THOUGHT_LIFETIME_MS = 9_000;
export const THOUGHT_STAGGER_MS = 700;
export const THOUGHT_LEAVE_MS = 220;
export const THOUGHT_RESUME_MS = 2_800;
export const THOUGHT_MAX_VISIBLE = 4;
export const THOUGHT_MAX_QUEUE = 12;

export type ThoughtBubble = LauncherThought & {
  uid: number;
  bornAt: number;
  expiresAt: number;
  paused: boolean;
  leavingAt?: number;
};

export type ThoughtQueueState = {
  bubbles: ThoughtBubble[];
  queue: LauncherThought[];
  seen: string[];
  nextUid: number;
  nextSpawnAt: number;
};

export function emptyThoughtQueue(): ThoughtQueueState {
  return { bubbles: [], queue: [], seen: [], nextUid: 1, nextSpawnAt: 0 };
}

function isIdle(state: ThoughtQueueState): boolean {
  return state.bubbles.length === 0 && state.queue.length === 0 && state.seen.length === 0;
}

/**
 * Reconcile the candidate thoughts from the main renderer with the current
 * hidden-ball session. `undefined` means the main window is visible: clear the
 * session so outstanding reminders surface again on the next fold.
 */
export function syncThoughtQueue(
  state: ThoughtQueueState,
  thoughts: LauncherThought[] | undefined,
  now: number,
): ThoughtQueueState {
  if (thoughts === undefined) return isIdle(state) ? state : emptyThoughtQueue();

  const unique: LauncherThought[] = [];
  const ids = new Set<string>();
  for (const thought of thoughts) {
    if (ids.has(thought.id)) continue;
    ids.add(thought.id);
    unique.push(thought);
  }

  const seen = state.seen.filter((id) => ids.has(id));
  const seenSet = new Set(seen);
  const latest = new Map(unique.map((item) => [item.id, item]));
  const refresh = <T extends LauncherThought>(item: T): T => {
    const next = latest.get(item.id);
    if (!next || (item.text === next.text && item.kind === next.kind && item.action === next.action)) return item;
    return { ...item, text: next.text, kind: next.kind, action: next.action };
  };
  const queue = state.queue.filter((thought) => ids.has(thought.id)).map(refresh);
  let bubblesChanged = false;
  const bubbles = state.bubbles.map((bubble) => {
    if (ids.has(bubble.id)) {
      const next = refresh(bubble);
      if (next !== bubble) bubblesChanged = true;
      return next;
    }
    if (bubble.leavingAt !== undefined) return bubble;
    bubblesChanged = true;
    return { ...bubble, paused: false, leavingAt: now };
  });

  let changed = bubblesChanged || queue.length !== state.queue.length || seen.length !== state.seen.length
    || queue.some((item, index) => item !== state.queue[index]);
  const liveCount = bubbles.filter(bubble => bubble.leavingAt === undefined).length;
  for (const thought of unique) {
    if (seenSet.has(thought.id)) continue;
    if (queue.length + liveCount >= THOUGHT_MAX_QUEUE) break;
    seenSet.add(thought.id);
    seen.push(thought.id);
    queue.push(thought);
    changed = true;
  }

  if (!changed) return state;
  return { ...state, bubbles: bubblesChanged ? bubbles : state.bubbles, queue, seen };
}

/** Spawn queued bubbles, stagger them upward, and retire expired ones. */
export function advanceThoughtQueue(state: ThoughtQueueState, now: number, active = true, capacity = THOUGHT_MAX_VISIBLE): ThoughtQueueState {
  if (!active) return state;

  let changed = false;
  const kept: ThoughtBubble[] = [];
  for (const bubble of state.bubbles) {
    if (bubble.leavingAt !== undefined) {
      if (now >= bubble.leavingAt + THOUGHT_LEAVE_MS) {
        changed = true;
        continue;
      }
      kept.push(bubble);
      continue;
    }
    if (!bubble.paused && now >= bubble.expiresAt) {
      changed = true;
      kept.push({ ...bubble, leavingAt: now });
      continue;
    }
    kept.push(bubble);
  }
  let bubbles = changed ? kept : state.bubbles;

  const queue = state.queue;
  let nextUid = state.nextUid;
  let nextSpawnAt = state.nextSpawnAt;
  let remainingQueue = queue;
  const limit = Math.min(capacity, THOUGHT_MAX_VISIBLE);
  if (bubbles.length > limit) {
    // A drag or resize can shrink the overlay. Replay displaced live reminders in order.
    const displaced = bubbles.slice(limit).filter(item => item.leavingAt === undefined)
      .map(({ id, kind, text, action }) => ({ id, kind, text, action }));
    bubbles = bubbles.slice(0, limit);
    remainingQueue = [...displaced, ...queue];
    changed = true;
  }
  if (remainingQueue.length && now >= nextSpawnAt) {
    if (bubbles.length < limit) {
      const [next, ...rest] = remainingQueue;
      remainingQueue = rest;
      bubbles = [
        ...bubbles,
        { ...next, uid: nextUid, bornAt: now, expiresAt: now + THOUGHT_LIFETIME_MS, paused: false },
      ];
      nextUid += 1;
      nextSpawnAt = now + THOUGHT_STAGGER_MS;
      changed = true;
    }
  }

  if (!changed) return state;
  return { ...state, bubbles, queue: remainingQueue, nextUid, nextSpawnAt };
}

/** Hovering or focusing a bubble pauses its lifetime and grants a short grace period on leave. */
export function hoverThoughtQueue(state: ThoughtQueueState, uid: number, hovered: boolean, now: number): ThoughtQueueState {
  let changed = false;
  const bubbles = state.bubbles.map((bubble) => {
    if (bubble.uid !== uid || bubble.leavingAt !== undefined) return bubble;
    if (hovered) {
      if (bubble.paused) return bubble;
      changed = true;
      return { ...bubble, paused: true };
    }
    if (!bubble.paused) return bubble;
    changed = true;
    return { ...bubble, paused: false, expiresAt: now + THOUGHT_RESUME_MS };
  });
  if (!changed) return state;
  return { ...state, bubbles };
}
