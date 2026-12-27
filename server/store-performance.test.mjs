import { mergeReports } from './discipline-reports.mjs';
import { snapshotDevice, telemetryFreshness } from './telemetry.mjs';
import { expect, it, vi } from 'vitest';
import { VigilStore, formatAuditClock, todayIsoDate } from './store.mjs';
import { computeFocusStats } from './status.js';

it('switches zones across midnight and falls back locally after invalid input', () => {
  const ts = Date.parse('2026-01-01T16:30:00Z');
  for (const zone of ['Asia/Taipei', 'UTC', ' Asia/Taipei ']) {
    expect(todayIsoDate(ts, zone)).toBe(zone === 'UTC' ? '2026-01-01' : '2026-01-02');
    expect(formatAuditClock(ts, zone)).toBe(zone === 'UTC' ? '16:30' : '00:30');
  }
  expect(todayIsoDate(ts, 'bad/zone')).toBe(todayIsoDate(ts, ''));
  expect(formatAuditClock(ts, 'bad/zone')).toBe(formatAuditClock(ts, ''));
  expect(formatAuditClock(NaN, 'UTC')).toBe('--:--');
});

it('preserves original source names and moves normalized apps only once', () => {
  const source = { id: 'a', apps: ['Foo.exe', 'keep', 'BAR'] };
  const dest = { id: 'b', apps: ['bar.exe'] };
  const policy = { appGroups: [source, dest], allowed: ['foo', 'keep'] };
  const store = { state: { policy }, assertServerCanSign: vi.fn(), resignPolicy: vi.fn() };
  const move = apps => VigilStore.prototype.moveAppsToGroup.call(store, { apps, groupId: 'b' });
  expect(move(['foo', 'firefox']).ok).toBe(false);
  expect(move(['foo', 'FOO.exe', 'bar']).fromGroups).toEqual({ a: ['Foo.exe', 'BAR'] });
  expect(source.apps).toEqual(['keep']);
  expect(policy.allowed).toEqual(['keep']);
  expect(dest.apps).toEqual(['bar.exe', 'foo']);
  expect(move(['foo']).ok).toBe(false);
  expect(store.resignPolicy).toHaveBeenCalledTimes(1);
  expect(move(['demo.exe.exe', 'demo']).ok).toBe(true);
  expect(dest.apps).toEqual(['bar.exe', 'foo', 'demo.exe']);
});

it('counts repeated sessions once per streak day and keeps yesterday before the first round', () => {
  const sessions = [5, 15].map(minutes => ({ date: '2026-01-01', minutes }));
  expect(computeFocusStats(sessions, '2026-01-01')).toMatchObject({
    todayRounds: 2, todayFocusMinutes: 20, streakDays: 1,
  });
  expect(computeFocusStats(sessions, '2026-01-02')).toMatchObject({
    todayRounds: 0, todayFocusMinutes: 0, streakDays: 1,
  });
});

it('isolates reports by device and keeps batch, retention and history bounds', () => {
  const now = 1800000000000;
  const at = now - 120000;
  const report = { at, until: at + 60000, id: 'SELF-12345678-1234-1234-1234-123456789abc', target: 'docs.example.org' };
  const first = { ...report, deviceId: 'a' };
  const expired = { ...first, at: now - 30 * 86400000 };
  const { saved, ack } = mergeReports([expired, first], 'b', [
    report, { ...report, target: 'other.example.org' }, { ...report, until: at + 30000 },
    { ...report, until: at + 900001 }, { ...report, at: now + 1 },
  ], now);
  expect(ack).toEqual([report.id, report.id]);
  expect(saved).toEqual([first, { ...report, deviceId: 'b', until: at + 30000 }]);
  const history = Array.from({ length: 256 }, (_, i) => ({ ...first, deviceId: String(i) }));
  const batch = mergeReports(history, 'c', Array(33).fill(report), now);
  expect(batch.ack).toHaveLength(32);
  expect(batch.saved).toHaveLength(256);
  expect(batch.saved[0].deviceId).toBe('1');
});

it('uses the first latest device on ties, excludes tokens and checks freshness boundaries', () => {
  const devices = [
    { id: 'old', lastSeenAt: 500 },
    { id: 'first', lastSeenAt: 1000, enforcedPolicyDigest: 'current', token: 'private' },
    { id: 'second', lastSeenAt: 1000 },
  ].map(snapshotDevice);
  expect(devices[1]).not.toHaveProperty('token');
  expect(telemetryFreshness(devices, 'current', 31000)).toMatchObject({
    deviceId: 'first', policyMatches: true, isFresh: true, ageSeconds: 30,
  });
  expect(telemetryFreshness(devices, 'changed', 32000)).toMatchObject({ policyMatches: false, isFresh: false });
  expect(telemetryFreshness([], '', 0).hasDevice).toBe(false);
});

it('copies only changed usage groups and leaves the earlier group value intact', () => {
  const original = [{ id: 'a', usedMinutes: 0 }, { id: 'b', usedMinutes: 0 }];
  const policy = { appGroups: original };
  const usage = { groupUsed: {} };
  const sync = () => VigilStore.prototype.syncUsageIntoPolicy.call({ state: { usage, policy } });
  sync();
  expect(policy.appGroups).toBe(original);
  usage.groupUsed.b = 5;
  sync();
  expect(policy.appGroups[0]).toBe(original[0]);
  expect(policy.appGroups[1].usedMinutes).toBe(5);
  expect(original[1].usedMinutes).toBe(0);
});
