import { expect, test } from 'vitest';
import { UsageHistory } from './usageHistory';

test('counts consecutive foreground samples only, excluding pauses and gaps', () => {
  const h = new UsageHistory();
  const start = new Date(2026, 1, 1, 12).getTime();
  ['Code.exe', 'code', undefined, 'code', 'chrome', 'chrome'].forEach((app, i) =>
    h.sample(app, start + i * 1000));
  h.sample('chrome', start + 60000);
  h.sample('chrome', start + 86400000);
  expect(Object.values(h.days)).toEqual([{ code: 1, chrome: 1 }]);
});

test('expires sparse history even when sampling is paused', () => {
  const h = new UsageHistory();
  h.days = { '2026-02-01': { code: 12 } };
  h.sample(undefined, new Date(2026, 1, 8, 12).getTime());
  expect(h.days).toEqual({});
});
