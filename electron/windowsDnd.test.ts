import { describe, expect, it, vi } from 'vitest';
import { createWindowsDnd } from './windowsDnd';

describe('Windows Quiet Hours ownership', () => {
  it('shares one helper and waits for restoration before restarting', async () => {
    let release!: () => void;
    const start = vi.fn(() => ({
      active: Promise.resolve(true), stop: vi.fn(),
      closed: new Promise<void>(resolve => { release = resolve; }),
    }));
    const set = createWindowsDnd(start);
    expect(await set(true)).toBe(true);
    expect(await set(true)).toBe(true);
    await set(false);
    const next = set(true);
    expect(start).toHaveBeenCalledTimes(1);
    expect(start.mock.results[0].value.stop).toHaveBeenCalledOnce();
    release();
    expect(await next).toBe(true);
    expect(start).toHaveBeenCalledTimes(2);
    await set(false);
    release();
  });

  it('cancels stale requests and reports an unsupported system', async () => {
    const start = vi.fn(() => ({ active: Promise.resolve(false), closed: Promise.resolve(), stop: vi.fn() }));
    const set = createWindowsDnd(start);
    const stale = set(true);
    await set(false);
    expect(await stale).toBe(false);
    expect(start).not.toHaveBeenCalled();
    expect(await set(true)).toBe(false);
  });
});
