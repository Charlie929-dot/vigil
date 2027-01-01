import { useEffect, useState } from 'react';

const SHARED_CLOCK_INTERVAL_MS = 30_000;

type Listener = (nowMs: number) => void;

const listeners = new Set<Listener>();
let intervalId: number | undefined;
let listeningWindow = false;

function broadcastNow() {
  const nowMs = Date.now();
  for (const listener of listeners) {
    listener(nowMs);
  }
}

export function bumpSharedClock() {
  broadcastNow();
}

function onVisibilityChange() {
  if (typeof document !== 'undefined' && !document.hidden) {
    broadcastNow();
  }
}

function startSharedClock() {
  if (typeof window === 'undefined' || intervalId !== undefined) return;
  intervalId = window.setInterval(broadcastNow, SHARED_CLOCK_INTERVAL_MS);
  if (!listeningWindow) {
    window.addEventListener('focus', broadcastNow);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    listeningWindow = true;
  }
}

function stopSharedClock() {
  if (intervalId !== undefined && typeof window !== 'undefined') {
    window.clearInterval(intervalId);
    intervalId = undefined;
  }
  if (listeningWindow && typeof window !== 'undefined') {
    window.removeEventListener('focus', broadcastNow);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
    listeningWindow = false;
  }
}

export function subscribeSharedClock(listener: Listener): () => void {
  listeners.add(listener);
  startSharedClock();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      stopSharedClock();
    }
  };
}

/**
 * Subscribe to a single shared 30-second wall-clock ticker across the app.
 * Automatically starts when the first active subscriber mounts and cleans up
 * when the last subscriber unmounts.
 */
export function useSharedClock(enabled = true): number {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!enabled) return;
    setNowMs(Date.now());
    return subscribeSharedClock(setNowMs);
  }, [enabled]);

  return nowMs;
}
