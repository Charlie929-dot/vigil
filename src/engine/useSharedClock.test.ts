import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bumpSharedClock, subscribeSharedClock } from './useSharedClock';

describe('useSharedClock', () => {
  const windowListeners = new Map<string, Set<() => void>>();
  const docListeners = new Map<string, Set<() => void>>();
  let hidden = false;
  let intervalCreates = 0;
  let intervalClears = 0;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-01T12:00:00Z'));
    windowListeners.clear();
    docListeners.clear();
    hidden = false;
    intervalCreates = 0;
    intervalClears = 0;

    vi.stubGlobal('window', {
      setInterval: (fn: () => void, ms: number) => {
        intervalCreates += 1;
        return setInterval(fn, ms) as unknown as number;
      },
      clearInterval: (id: number) => {
        intervalClears += 1;
        clearInterval(id as unknown as NodeJS.Timeout);
      },
      addEventListener: (ev: string, fn: () => void) => {
        const set = windowListeners.get(ev) ?? new Set();
        set.add(fn);
        windowListeners.set(ev, set);
      },
      removeEventListener: (ev: string, fn: () => void) => {
        windowListeners.get(ev)?.delete(fn);
      },
    });
    vi.stubGlobal('document', {
      get hidden() {
        return hidden;
      },
      addEventListener: (ev: string, fn: () => void) => {
        const set = docListeners.get(ev) ?? new Set();
        set.add(fn);
        docListeners.set(ev, set);
      },
      removeEventListener: (ev: string, fn: () => void) => {
        docListeners.get(ev)?.delete(fn);
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('shares a single 30s timer across multiple subscribers and cleans up when the last unsubscribes', () => {
    const a = vi.fn();
    const b = vi.fn();
    const unsubA = subscribeSharedClock(a);
    const unsubB = subscribeSharedClock(b);

    expect(intervalCreates).toBe(1);
    expect(intervalClears).toBe(0);

    vi.advanceTimersByTime(30_000);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    expect(a.mock.calls[0]?.[0]).toBe(b.mock.calls[0]?.[0]);

    unsubA();
    expect(intervalClears).toBe(0);
    vi.advanceTimersByTime(30_000);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(2);

    unsubB();
    expect(intervalClears).toBe(1);
    expect(windowListeners.get('focus')?.size ?? 0).toBe(0);
    expect(docListeners.get('visibilitychange')?.size ?? 0).toBe(0);
  });

  it('broadcasts immediately on bumpSharedClock, window focus, and visible visibilitychange', () => {
    const listener = vi.fn();
    const unsub = subscribeSharedClock(listener);

    bumpSharedClock();
    expect(listener).toHaveBeenCalledTimes(1);

    for (const fn of windowListeners.get('focus') ?? []) fn();
    expect(listener).toHaveBeenCalledTimes(2);

    hidden = true;
    for (const fn of docListeners.get('visibilitychange') ?? []) fn();
    expect(listener).toHaveBeenCalledTimes(2);

    hidden = false;
    for (const fn of docListeners.get('visibilitychange') ?? []) fn();
    expect(listener).toHaveBeenCalledTimes(3);

    unsub();
  });
});
