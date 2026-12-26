import { expect, it, vi } from 'vitest';
import { createAssistantRequests } from './assistant-requests.mjs';

it('announces desktop transitions once, expires the renewed lease and cancels timers on stop', () => {
  vi.useFakeTimers();
  const changed = vi.fn();
  const requests = createAssistantRequests({state:{devices:{desktop:{}}}}, changed);
  try {
    requests.listen('unknown');
    expect(changed).not.toHaveBeenCalled();
    requests.listen('desktop');
    vi.advanceTimersByTime(1123);
    requests.listen('desktop');
    vi.advanceTimersByTime(89999);
    expect(changed).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(changed).toHaveBeenCalledTimes(2);
    requests.listen('desktop');
    requests.stop();
    vi.advanceTimersByTime(100000);
    expect(changed).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    requests.stop();
    vi.useRealTimers();
  }
});
