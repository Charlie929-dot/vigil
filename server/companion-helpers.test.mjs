import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { commitOrRollback, createSseChannel } from './companion.mjs';

function makeMockRes() {
  const res = new EventEmitter();
  res.destroyed = false;
  res.writableEnded = false;
  res.writableLength = 0;
  res.chunks = [];
  res.write = vi.fn((chunk) => {
    res.chunks.push(chunk);
    return true;
  });
  res.end = vi.fn(() => {
    res.writableEnded = true;
  });
  return res;
}

describe('companion helpers: commitOrRollback & createSseChannel', () => {
  it('commits when save succeeds and rolls back via returned undo or explicit callback on failure', () => {
    const state = { count: 1 };
    expect(
      commitOrRollback(
        () => {},
        () => {
          const prev = state.count;
          state.count = 2;
          return () => { state.count = prev; };
        },
      ),
    ).toBe(true);
    expect(state.count).toBe(2);

    expect(() =>
      commitOrRollback(
        () => { throw new Error('disk full'); },
        () => {
          const prev = state.count;
          state.count = 3;
          return () => { state.count = prev; };
        },
      ),
    ).toThrow('disk full');
    expect(state.count).toBe(2);

    expect(
      commitOrRollback(
        () => { throw new Error('transient'); },
        () => { state.count = 99; },
        () => { state.count = 2; },
        { swallow: true },
      ),
    ).toBe(false);
    expect(state.count).toBe(2);
  });

  it('closes SSE channel on >32 KiB backpressure, runs heartbeat, and isolates separate channels', () => {
    vi.useFakeTimers();
    try {
      const resA = makeMockRes();
      const resB = makeMockRes();
      const setA = new Set();
      const setB = new Set();

      const chA = createSseChannel(resA, {
        onClose: () => setA.delete(chA),
        beforeEnd: () => {
          if (resA.writableLength <= 32 * 1024) resA.write('event: message\ndata: "end"\n\n');
        },
      });
      const chB = createSseChannel(resB, {
        onClose: () => setB.delete(chB),
      });
      setA.add(chA);
      setB.add(chB);

      expect(chA.send('message', { kind: 'ack' })).toBe(true);
      expect(chB.send('emergency', { requestId: 'e1' })).toBe(true);
      expect(resA.chunks.join('')).not.toContain('emergency');
      expect(resB.chunks.join('')).not.toContain('ack');

      chA.startHeartbeat(1000);
      vi.advanceTimersByTime(1000);
      expect(resA.chunks.at(-1)).toBe(': ping\n\n');

      // Backpressure > 32 KiB closes only chB without touching chA
      resB.writableLength = 32 * 1024 + 1;
      expect(chB.send('emergency', { requestId: 'e2' })).toBe(false);
      expect(chB.isClosed()).toBe(true);
      expect(setB.size).toBe(0);
      expect(chA.isClosed()).toBe(false);
      expect(setA.size).toBe(1);

      // Closing chA triggers beforeEnd once (idempotent)
      chA.close();
      chA.close();
      expect(setA.size).toBe(0);
      expect(resA.chunks.filter((c) => c.includes('"end"')).length).toBe(1);
      expect(resA.end).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
