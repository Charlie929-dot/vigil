import { expect, it } from 'vitest';
import { FocusPresenceMachine } from './focusPresence';

const expected = { processes: ['code'], domains: ['mooc.example'] };

it('accumulates only continuous off-target samples and pauses at offSince + grace', () => {
  const m = new FocusPresenceMachine({ graceMs: 15000 });
  m.register({ processes: ['code'], domains: ['mooc.example'] }, 1000);
  const first = m.sample({ watcherReady: true, process: 'chrome', host: 'bilibili.com', self: false, at: 2000, privacy: false });
  expect(first).toContainEqual(expect.objectContaining({ kind: 'state', state: 'offTargetPending', pendingSince: 2000, detail: 'browser', current: { process: 'chrome', host: 'bilibili.com' } }));
  expect(m.sample({ watcherReady: true, process: 'chrome', host: 'bilibili.com', self: false, at: 16999, privacy: false }).some(e => e.kind === 'pause')).toBe(false);
  const paused = m.sample({ watcherReady: true, process: 'chrome', host: 'bilibili.com', self: false, at: 17000, privacy: false });
  expect(paused).toEqual([expect.objectContaining({ kind: 'pause', reason: 'offTarget', at: 17000, state: 'offTargetPaused', detail: 'browser' })]);
});

it('neutral, unavailable and match break the streak and resume a paused round at sample time', () => {
  const m = new FocusPresenceMachine({ graceMs: 15000 });
  m.register({ processes: ['code'], domains: [] }, 0);
  m.sample({ watcherReady: true, process: 'steam', host: null, self: false, at: 1000, privacy: false });
  expect(m.sample({ watcherReady: true, process: 'code', host: null, self: false, at: 5000, privacy: false }).some(e => e.kind === 'state' && e.state === 'match')).toBe(true);
  m.sample({ watcherReady: true, process: 'steam', host: null, self: false, at: 6000, privacy: false });
  expect(m.sample({ watcherReady: true, process: 'steam', host: null, self: false, at: 21000, privacy: false }).some(e => e.kind === 'pause')).toBe(true);
  expect(m.sample({ watcherReady: true, process: 'code', host: null, self: false, at: 22000, privacy: false })).toContainEqual(expect.objectContaining({ kind: 'resume', at: 22000, state: 'match' }));
});

it('device pause suppresses off-target and unlock resumes or stays paused based on current foreground', () => {
  const m = new FocusPresenceMachine({ graceMs: 15000 });
  m.register({ processes: ['code'], domains: [] }, 0);
  expect(m.systemChanged(true, 1000, false)).toEqual([expect.objectContaining({ kind: 'pause', reason: 'device', systemPaused: true })]);
  expect(m.sample({ watcherReady: true, process: 'steam', host: null, self: false, at: 2000, privacy: false }).some(e => e.kind === 'pause' && e.reason === 'offTarget')).toBe(false);
  expect(m.systemChanged(false, 3000, false)).toEqual([]); // waiting for first sample
  const stay = m.sample({ watcherReady: true, process: 'steam', host: null, self: false, at: 4000, privacy: false });
  expect(stay).toContainEqual(expect.objectContaining({ kind: 'state', state: 'offTargetPaused', reason: 'offTarget', systemPaused: false }));
  expect(stay.some(e => e.kind === 'resume')).toBe(false);
  expect(m.sample({ watcherReady: true, process: 'code', host: null, self: false, at: 5000, privacy: false })).toContainEqual(expect.objectContaining({ kind: 'resume', at: 5000, state: 'match' }));
});

it('unlock without an active expectation emits resume immediately; privacy strips current; new register rotates token', () => {
  const m = new FocusPresenceMachine({ graceMs: 15000 });
  m.register(null, 0);
  m.systemChanged(true, 1000, false);
  expect(m.systemChanged(false, 2000, false)).toContainEqual(expect.objectContaining({ kind: 'resume', at: 2000, state: 'inactive' }));
  m.register({ processes: ['code'], domains: [] }, 3000);
  const hidden = m.sample({ watcherReady: true, process: 'code', host: null, self: false, at: 4000, privacy: true });
  expect(JSON.stringify(hidden)).not.toContain('code');
  const before = m.getSnapshot(4000, false).token;
  m.register({ processes: ['code'], domains: [] }, 5000);
  expect(m.getSnapshot(5000, false).token).toBeGreaterThan(before);
});

it('registration while system paused starts devicePaused and duplicate system pause is suppressed', () => {
  const m = new FocusPresenceMachine({ graceMs: 15000 });
  const initial = m.systemChanged(true, 1000, false);
  expect(initial).toEqual([expect.objectContaining({ kind: 'pause', reason: 'device', state: 'devicePaused', token: 0, systemPaused: true })]);
  expect(m.systemChanged(true, 1500, false)).toEqual([]);
  const snap = m.register({ processes: ['code'], domains: [] }, 2000);
  expect(snap).toMatchObject({ state: 'devicePaused', systemPaused: true, reason: 'device', at: 2000 });
  expect(m.systemChanged(true, 2500, false)).toEqual([]);
  expect(m.getSnapshot(2600, false)).toMatchObject({ state: 'devicePaused', systemPaused: true, reason: 'device' });
  expect(m.systemChanged(false, 3000, false)).toEqual([]);
  expect(m.getSnapshot(3100, false).systemPaused).toBe(false);
  const resumed = m.sample({ watcherReady: true, process: 'code', host: null, self: false, at: 4000, privacy: false });
  expect(resumed).toContainEqual(expect.objectContaining({ kind: 'resume', at: 4000, state: 'match', systemPaused: false }));
});

it('unavailable breaks a pending streak without pausing and resumes a paused round', () => {
  const m = new FocusPresenceMachine({ graceMs: 15000 });
  m.register(expected, 0);
  m.sample({ watcherReady: true, process: 'chrome', host: 'bilibili.com', self: false, at: 1000, privacy: false });
  const unavailable = m.sample({ watcherReady: false, process: 'chrome', host: 'bilibili.com', self: false, at: 5000, privacy: false });
  expect(unavailable).toContainEqual(expect.objectContaining({ kind: 'state', state: 'unavailable', at: 5000 }));
  expect(m.sample({ watcherReady: true, process: 'chrome', host: 'bilibili.com', self: false, at: 20000, privacy: false }).some(e => e.kind === 'pause')).toBe(false);
  expect(m.sample({ watcherReady: true, process: 'chrome', host: 'bilibili.com', self: false, at: 34999, privacy: false }).some(e => e.kind === 'pause')).toBe(false);
  expect(m.sample({ watcherReady: true, process: 'chrome', host: 'bilibili.com', self: false, at: 35000, privacy: false }))
    .toContainEqual(expect.objectContaining({ kind: 'pause', reason: 'offTarget', at: 35000 }));
  const resumed = m.sample({ watcherReady: false, process: 'unknown', host: null, self: false, at: 36000, privacy: false });
  expect(resumed).toContainEqual(expect.objectContaining({ kind: 'resume', at: 36000, state: 'unavailable' }));
});

it('neutral interrupts a pending streak and resumes a paused round with neutral state', () => {
  const m = new FocusPresenceMachine({ graceMs: 15000 });
  m.register(expected, 0);
  m.sample({ watcherReady: true, process: 'steam', host: null, self: false, at: 1000, privacy: false });
  expect(m.sample({ watcherReady: true, process: 'explorer', host: null, self: false, at: 16000, privacy: false }))
    .toContainEqual(expect.objectContaining({ kind: 'state', state: 'neutral', at: 16000 }));
  expect(m.sample({ watcherReady: true, process: 'steam', host: null, self: false, at: 20000, privacy: false }))
    .toContainEqual(expect.objectContaining({ kind: 'state', state: 'offTargetPending', pendingSince: 20000 }));
  expect(m.sample({ watcherReady: true, process: 'steam', host: null, self: false, at: 35000, privacy: false }))
    .toContainEqual(expect.objectContaining({ kind: 'pause', at: 35000 }));
  expect(m.sample({ watcherReady: true, process: 'explorer', host: null, self: false, at: 36000, privacy: false }))
    .toContainEqual(expect.objectContaining({ kind: 'resume', at: 36000, state: 'neutral' }));
});

it('device pause supersedes an off-target paused round and unlock to off-target switches back without new grace', () => {
  const m = new FocusPresenceMachine({ graceMs: 15000 });
  m.register(expected, 0);
  m.sample({ watcherReady: true, process: 'chrome', host: 'bilibili.com', self: false, at: 1000, privacy: false });
  expect(m.sample({ watcherReady: true, process: 'chrome', host: 'bilibili.com', self: false, at: 16000, privacy: false }))
    .toContainEqual(expect.objectContaining({ kind: 'pause', reason: 'offTarget', at: 16000 }));
  expect(m.systemChanged(true, 17000, false)).toEqual([
    expect.objectContaining({ kind: 'pause', reason: 'device', state: 'devicePaused', systemPaused: true, at: 17000, token: 1, current: { process: 'chrome', host: 'bilibili.com' } }),
  ]);
  expect(m.sample({ watcherReady: true, process: 'chrome', host: 'bilibili.com', self: false, at: 18000, privacy: false })).toEqual([]);
  expect(m.systemChanged(false, 19000, false)).toEqual([]);
  const stay = m.sample({ watcherReady: true, process: 'chrome', host: 'bilibili.com', self: false, at: 20000, privacy: false });
  expect(stay).toContainEqual(expect.objectContaining({ kind: 'state', state: 'offTargetPaused', reason: 'offTarget', at: 20000, systemPaused: false }));
  expect(stay.some(e => e.kind === 'resume')).toBe(false);
  expect(m.sample({ watcherReady: true, process: 'chrome', host: 'bilibili.com', self: false, at: 21000, privacy: false })).toEqual([]);
  expect(m.sample({ watcherReady: true, process: 'code', host: null, self: false, at: 22000, privacy: false }))
    .toContainEqual(expect.objectContaining({ kind: 'resume', at: 22000, state: 'match' }));
});

it('unlock resumes on neutral or unavailable foreground', () => {
  const m = new FocusPresenceMachine({ graceMs: 15000 });
  m.register(expected, 0);
  m.systemChanged(true, 1000, false);
  m.systemChanged(false, 2000, false);
  expect(m.sample({ watcherReady: true, process: 'explorer', host: null, self: false, at: 3000, privacy: false }))
    .toContainEqual(expect.objectContaining({ kind: 'resume', at: 3000, state: 'neutral', systemPaused: false }));
  m.systemChanged(true, 4000, false);
  m.systemChanged(false, 5000, false);
  expect(m.sample({ watcherReady: false, process: 'code', host: null, self: false, at: 6000, privacy: false }))
    .toContainEqual(expect.objectContaining({ kind: 'resume', at: 6000, state: 'unavailable', systemPaused: false }));
});

it('strips current from device events and snapshots under privacy', () => {
  const m = new FocusPresenceMachine({ graceMs: 15000 });
  m.register(expected, 0);
  m.sample({ watcherReady: true, process: 'chrome', host: 'bilibili.com', self: false, at: 1000, privacy: false });
  const device = m.systemChanged(true, 2000, true);
  expect(device).toEqual([expect.objectContaining({ kind: 'pause', reason: 'device', state: 'devicePaused' })]);
  expect(JSON.stringify(device)).not.toContain('chrome');
  expect(JSON.stringify(device)).not.toContain('bilibili');
  expect(m.getSnapshot(2000, true).current).toBeUndefined();
  expect(m.getSnapshot(2000, false).current).toEqual({ process: 'chrome', host: 'bilibili.com' });
});

it('does not re-emit identical state samples and ignores unpause when not paused', () => {
  const m = new FocusPresenceMachine({ graceMs: 15000 });
  expect(m.systemChanged(false, 500, false)).toEqual([]);
  const reg = m.register(expected, 0);
  expect(reg).toMatchObject({ state: 'inactive', token: 1, systemPaused: false, at: 0 });
  const first = m.sample({ watcherReady: true, process: 'code', host: null, self: false, at: 1000, privacy: false });
  expect(first).toEqual([expect.objectContaining({ kind: 'state', state: 'match', at: 1000, token: 1 })]);
  expect(m.sample({ watcherReady: true, process: 'code', host: null, self: false, at: 2000, privacy: false })).toEqual([]);
  const pending = m.sample({ watcherReady: true, process: 'steam', host: null, self: false, at: 3000, privacy: false });
  expect(pending).toEqual([expect.objectContaining({ kind: 'state', state: 'offTargetPending', pendingSince: 3000 })]);
  expect(m.sample({ watcherReady: true, process: 'steam', host: null, self: false, at: 4000, privacy: false })).toEqual([]);
  // switching off-target detail updates the state without resetting pendingSince
  expect(m.sample({ watcherReady: true, process: 'chrome', host: 'bilibili.com', self: false, at: 5000, privacy: false }))
    .toEqual([expect.objectContaining({ kind: 'state', state: 'offTargetPending', pendingSince: 3000, detail: 'browser' })]);
});

it('returns snapshots with pendingSince, current and reason, stripped under privacy', () => {
  const m = new FocusPresenceMachine({ graceMs: 15000 });
  m.register(expected, 0);
  m.sample({ watcherReady: true, process: 'chrome', host: 'bilibili.com', self: false, at: 1000, privacy: false });
  expect(m.getSnapshot(4000, false)).toEqual(expect.objectContaining({
    token: 1, at: 4000, systemPaused: false, state: 'offTargetPending', pendingSince: 1000,
    detail: 'browser', current: { process: 'chrome', host: 'bilibili.com' },
  }));
  expect(m.getSnapshot(4000, true).current).toBeUndefined();
  m.sample({ watcherReady: true, process: 'chrome', host: 'bilibili.com', self: false, at: 16000, privacy: false });
  expect(m.getSnapshot(17000, false)).toEqual(expect.objectContaining({
    state: 'offTargetPaused', reason: 'offTarget', detail: 'browser',
    current: { process: 'chrome', host: 'bilibili.com' },
  }));
  expect(m.getSnapshot(17000, true).current).toBeUndefined();
  m.register(null, 18000);
  expect(m.getSnapshot(18000, false)).toMatchObject({ state: 'inactive', token: 2 });
});

it('rotates tokens on register and tags every event with the current token', () => {
  const m = new FocusPresenceMachine({ graceMs: 15000 });
  const s1 = m.register(expected, 0);
  const off = m.sample({ watcherReady: true, process: 'steam', host: null, self: false, at: 1000, privacy: false });
  expect(off[0].token).toBe(s1.token);
  const s2 = m.register({ processes: ['steam'], domains: [] }, 2000);
  expect(s2.token).toBeGreaterThan(s1.token);
  expect(s2.state).toBe('inactive');
  const match = m.sample({ watcherReady: true, process: 'steam', host: null, self: false, at: 3000, privacy: false });
  expect(match).toEqual([expect.objectContaining({ kind: 'state', state: 'match', token: s2.token })]);
  const device = m.systemChanged(true, 4000, false);
  expect(device[0].token).toBe(s2.token);
  expect(m.sample({ watcherReady: true, process: 'code', host: null, self: false, at: 5000, privacy: false })).toEqual([]);
});
