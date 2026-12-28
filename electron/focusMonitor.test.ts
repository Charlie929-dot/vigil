import { describe, expect, it } from 'vitest';
import { FocusMonitor, sanitizeFocusExpectation } from './focusMonitor';
import type { FocusPresenceEvent } from '../src/types';
import { resolveExpectation } from '../src/engine/focusExpectation';

it('registers explicit expectation targets and retains usable targets', () => {
  const targets = resolveExpectation([{ expectedApps: ['Code.exe'], expectedDomains: ['mooc.example'] }]);
  const h = createHarness();
  expect(h.monitor.setExpectation(targets).state).toBe('match');
  expect(targets.processes).toEqual(['code']);
  h.setForeground({ process: 'chrome', host: 'mooc.example' });
  h.monitor.tick();
  expect(h.monitor.getState().state).toBe('match');
  h.setForeground({ process: 'steam', host: null });
  h.monitor.tick(2000);
  h.monitor.tick(17000);
  expect(h.monitor.getState().state).toBe('offTargetPaused');
  expect(resolveExpectation([{ expectedApps: ['chrome', 'explorer'] }])).toMatchObject({ active: false, processes: [] });
  expect(() => sanitizeFocusExpectation({ processes: ['vigil'], domains: [] })).toThrow();
});

interface FakeForeground {
  watcherReady: boolean;
  process: string;
  host: string | null;
  self: boolean;
  title?: string;
}

function createHarness(opts?: { graceMs?: number; fg?: Partial<FakeForeground> }) {
  let foreground: FakeForeground = {
    watcherReady: true,
    process: 'code',
    host: null,
    self: false,
    ...opts?.fg,
  };
  let privacy = false;
  let time = 1000;
  const events: FocusPresenceEvent[] = [];
  const changes: FocusPresenceEvent[][] = [];
  const monitor = new FocusMonitor({
    readForeground: () => ({ ...foreground }),
    isPrivacy: () => privacy,
    onChange: (batch) => {
      changes.push(batch);
      events.push(...batch);
    },
    now: () => time,
    graceMs: opts?.graceMs ?? 15000,
  });
  return {
    monitor,
    events,
    changes,
    at: (value: number) => {
      time = value;
    },
    setForeground: (next: Partial<FakeForeground>) => {
      foreground = { ...foreground, ...next };
    },
    setPrivacy: (value: boolean) => {
      privacy = value;
    },
  };
}

describe('sanitizeFocusExpectation', () => {
  it('accepts null to clear and rejects malformed payloads', () => {
    expect(sanitizeFocusExpectation(null)).toBeNull();
    const malformed: unknown[] = [
      undefined,
      'code',
      1,
      true,
      [],
      {},
      { processes: ['code'] },
      { domains: ['mooc.example'] },
      { processes: 'code', domains: [] },
      { processes: [], domains: 'mooc.example' },
      { processes: null, domains: [] },
      { processes: [], domains: null },
    ];
    for (const bad of malformed) {
      expect(() => sanitizeFocusExpectation(bad)).toThrow(/预期/);
    }
  });

  it('validates item types, lengths and caps from shared limits', () => {
    expect(() => sanitizeFocusExpectation({ processes: [1], domains: [] })).toThrow(/应用/);
    expect(() => sanitizeFocusExpectation({ processes: [''], domains: [] })).toThrow(/应用/);
    expect(() => sanitizeFocusExpectation({ processes: ['a'.repeat(129)], domains: [] })).toThrow(/应用/);
    expect(() => sanitizeFocusExpectation({ processes: ['bad\nname'], domains: [] })).toThrow(/应用/);
    expect(() =>
      sanitizeFocusExpectation({ processes: Array.from({ length: 301 }, (_, i) => `p${i}`), domains: [] }),
    ).toThrow(/300/);
    expect(() => sanitizeFocusExpectation({ processes: [], domains: [1] })).toThrow(/网站/);
    expect(() => sanitizeFocusExpectation({ processes: [], domains: ['not a domain'] })).toThrow(/网站/);
    expect(() =>
      sanitizeFocusExpectation({
        processes: [],
        domains: [
          `${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.${'e'.repeat(20)}`,
        ],
      }),
    ).toThrow(/网站/);
    expect(() =>
      sanitizeFocusExpectation({ processes: [], domains: Array.from({ length: 65 }, (_, i) => `site${i}.example`) }),
    ).toThrow(/64/);
    expect(() => sanitizeFocusExpectation({ processes: [], domains: ['javascript:alert(1)'] })).toThrow(/网站/);
    expect(() => sanitizeFocusExpectation({ processes: [], domains: ['ftp://mooc.example'] })).toThrow(/网站/);
    expect(() => sanitizeFocusExpectation({ processes: [], domains: ['https://'] })).toThrow(/网站/);
    expect(
      sanitizeFocusExpectation({
        processes: Array.from({ length: 300 }, (_, i) => `p${i}`),
        domains: Array.from({ length: 64 }, (_, i) => `site${i}.example`),
      }),
    ).toMatchObject({ processes: expect.any(Array), domains: expect.any(Array) });
    expect(sanitizeFocusExpectation({ processes: ['p0'], domains: [] })?.processes).toEqual(['p0']);
  });

  it('normalizes process names and domains, strips duplicates and sorts', () => {
    expect(
      sanitizeFocusExpectation({
        processes: ['C:\\Apps\\Code.exe', ' code ', 'CODE', 'Chrome.exe'],
        domains: ['https://www.Mooc.example/learn?x=1', 'docs.example', 'MOOC.example', 'www.docs.example'],
      }),
    ).toEqual({
      processes: ['chrome', 'code'],
      domains: ['docs.example', 'mooc.example'],
      goalIds: [],
    });
  });

  it('validates goalIds from shared limits and normalizes them', () => {
    expect(sanitizeFocusExpectation({ processes: ['code'], domains: [] })).toEqual({
      processes: ['code'],
      domains: [],
      goalIds: [],
    });
    expect(sanitizeFocusExpectation({
      processes: ['code'],
      domains: [],
      goalIds: ['b', 'a', 'b', 'uuid:abcd_1-2'],
    })?.goalIds).toEqual(['a', 'b', 'uuid:abcd_1-2']);
    expect(() => sanitizeFocusExpectation({ processes: [], domains: [], goalIds: 'g1' })).toThrow(/预期/);
    expect(() => sanitizeFocusExpectation({ processes: [], domains: [], goalIds: null })).toThrow(/预期/);
    expect(() => sanitizeFocusExpectation({ processes: [], domains: [], goalIds: [1] })).toThrow(/预期目标编号无效/);
    expect(() => sanitizeFocusExpectation({ processes: [], domains: [], goalIds: [''] })).toThrow(/预期目标编号无效/);
    expect(() => sanitizeFocusExpectation({ processes: [], domains: [], goalIds: ['a'.repeat(81)] })).toThrow(/预期目标编号无效/);
    expect(() => sanitizeFocusExpectation({ processes: [], domains: [], goalIds: ['bad id'] })).toThrow(/预期目标编号无效/);
    expect(() => sanitizeFocusExpectation({ processes: [], domains: [], goalIds: ['a/b'] })).toThrow(/预期目标编号无效/);
    expect(() => sanitizeFocusExpectation({
      processes: [],
      domains: [],
      goalIds: Array.from({ length: 65 }, (_, i) => `g${i}`),
    })).toThrow(/预期/);
    expect(sanitizeFocusExpectation({
      processes: [],
      domains: [],
      goalIds: Array.from({ length: 64 }, (_, i) => `g${i}`),
    })?.goalIds).toHaveLength(64);
  });
});

describe('FocusMonitor', () => {
  it('samples on registration, pauses only after continuous off-target grace, and resumes on match', () => {
    const h = createHarness();
    const snapshot = h.monitor.setExpectation({ processes: ['code'], domains: ['mooc.example'] });
    expect(snapshot).toMatchObject({ token: 1, at: 1000, systemPaused: false, state: 'match' });
    expect(h.events).toEqual([
      expect.objectContaining({ kind: 'state', state: 'match', at: 1000, token: 1, systemPaused: false }),
    ]);

    h.setForeground({ process: 'steam' });
    h.at(2000);
    h.monitor.tick();
    expect(h.events.at(-1)).toMatchObject({
      kind: 'state',
      state: 'offTargetPending',
      detail: 'app',
      pendingSince: 2000,
      token: 1,
    });

    h.at(16999);
    h.monitor.tick();
    expect(h.events.some((e) => e.kind === 'pause')).toBe(false);

    h.at(17000);
    h.monitor.tick();
    expect(h.events.at(-1)).toMatchObject({
      kind: 'pause',
      reason: 'offTarget',
      at: 17000,
      state: 'offTargetPaused',
      detail: 'app',
      token: 1,
    });

    h.setForeground({ process: 'code' });
    h.at(18000);
    h.monitor.tick();
    expect(h.events.at(-1)).toMatchObject({
      kind: 'resume',
      at: 18000,
      state: 'match',
      token: 1,
      systemPaused: false,
    });
  });

  it('treats VIGIL self foreground, system shells and neutral windows as neutral and breaks the off-target streak', () => {
    const h = createHarness();
    h.monitor.setExpectation({ processes: ['code'], domains: [] });
    h.setForeground({ process: 'steam' });
    h.at(2000);
    h.monitor.tick();
    expect(h.monitor.getState()).toMatchObject({ state: 'offTargetPending', pendingSince: 2000 });

    h.setForeground({ process: 'steam', self: true });
    h.at(3000);
    h.monitor.tick();
    expect(h.events.at(-1)).toMatchObject({ kind: 'state', state: 'neutral' });
    expect(h.monitor.getState()).not.toHaveProperty('pendingSince');

    h.at(20000);
    h.monitor.tick();
    expect(h.events.some((e) => e.kind === 'pause')).toBe(false);

    h.setForeground({ process: 'explorer', self: false });
    h.at(21000);
    h.monitor.tick();
    expect(h.events.at(-1)).toMatchObject({ kind: 'state', state: 'neutral' });
  });

  it('never pauses when the foreground belongs to VIGIL itself', () => {
    const h = createHarness({ fg: { process: 'code', self: true } });
    const snap = h.monitor.setExpectation({ processes: ['code'], domains: [] });
    expect(snap.state).toBe('neutral');
    h.at(50000);
    h.monitor.tick();
    expect(h.events.some((e) => e.kind === 'pause')).toBe(false);
  });

  it('classifies browsers by domain, unknown hosts, unavailable watcher and resumes when unavailable', () => {
    const h = createHarness({ fg: { process: 'chrome', host: 'sub.mooc.example' } });
    const snap = h.monitor.setExpectation({ processes: ['code'], domains: ['mooc.example'] });
    expect(snap).toMatchObject({ state: 'match' });

    h.setForeground({ host: null });
    h.at(2000);
    h.monitor.tick();
    expect(h.events.at(-1)).toMatchObject({
      kind: 'state',
      state: 'offTargetPending',
      detail: 'browser-unknown',
    });

    h.setForeground({ watcherReady: false });
    h.at(3000);
    h.monitor.tick();
    expect(h.events.at(-1)).toMatchObject({ kind: 'state', state: 'unavailable' });
    expect(h.monitor.getState()).toMatchObject({ state: 'unavailable' });
  });

  it('resumes an auto-paused round when the watcher becomes unavailable', () => {
    const h = createHarness({ fg: { process: 'steam' } });
    h.at(1000);
    h.monitor.setExpectation({ processes: ['code'], domains: [] });
    h.at(16000);
    h.monitor.tick();
    expect(h.events.at(-1)).toMatchObject({ kind: 'pause', reason: 'offTarget', at: 16000 });

    h.setForeground({ watcherReady: false });
    h.at(17000);
    h.monitor.tick();
    expect(h.events.at(-1)).toMatchObject({ kind: 'resume', at: 17000, state: 'unavailable' });
  });

  it('reports unavailable when the watcher is not ready instead of pausing', () => {
    const h = createHarness({ fg: { watcherReady: false } });
    const snapshot = h.monitor.setExpectation({ processes: ['code'], domains: [] });
    expect(snapshot).toMatchObject({ state: 'unavailable' });
    h.at(60000);
    h.monitor.tick();
    expect(h.events.some((e) => e.kind === 'pause')).toBe(false);
  });

  it('emits device pause/resume with token 0 and no expectation, idempotently', () => {
    const h = createHarness();
    h.at(1000);
    h.monitor.setSystemPaused(true);
    expect(h.events).toEqual([
      expect.objectContaining({
        kind: 'pause',
        reason: 'device',
        at: 1000,
        token: 0,
        systemPaused: true,
        state: 'devicePaused',
      }),
    ]);
    expect(h.monitor.getState()).toMatchObject({
      systemPaused: true,
      state: 'devicePaused',
      reason: 'device',
      at: 1000,
    });

    const count = h.events.length;
    h.at(1500);
    h.monitor.setSystemPaused(true);
    expect(h.events).toHaveLength(count);

    h.at(2000);
    h.monitor.setSystemPaused(false);
    expect(h.events).toHaveLength(count + 1);
    expect(h.events.at(-1)).toEqual(
      expect.objectContaining({
        kind: 'resume',
        at: 2000,
        token: 0,
        systemPaused: false,
        state: 'inactive',
      }),
    );
    expect(h.monitor.getState()).toMatchObject({ systemPaused: false, state: 'inactive', at: 2000 });
  });

  it('suppresses off-target while locked and keeps paused when unlocking into off-target, resuming on match', () => {
    const h = createHarness();
    h.monitor.setExpectation({ processes: ['code'], domains: [] });
    h.at(2000);
    h.monitor.setSystemPaused(true);
    expect(h.events.at(-1)).toMatchObject({
      kind: 'pause',
      reason: 'device',
      at: 2000,
      token: 1,
      systemPaused: true,
      state: 'devicePaused',
      current: { process: 'code' },
    });

    h.setForeground({ process: 'steam' });
    h.at(3000);
    h.monitor.tick();
    h.at(18000);
    h.monitor.tick();
    expect(h.events.some((e) => e.kind === 'pause' && e.reason === 'offTarget')).toBe(false);

    h.at(20000);
    h.monitor.setSystemPaused(false);
    h.monitor.tick();
    expect(h.events.at(-1)).toMatchObject({
      kind: 'state',
      state: 'offTargetPaused',
      reason: 'offTarget',
      at: 20000,
      token: 1,
      systemPaused: false,
      detail: 'app',
      current: { process: 'steam' },
    });
    expect(h.events.at(-1)?.kind).not.toBe('resume');
    expect(h.monitor.getState()).toMatchObject({ state: 'offTargetPaused', systemPaused: false });

    h.at(40000);
    h.monitor.tick();
    expect(h.events.at(-1)?.kind).not.toBe('pause');
    expect(h.monitor.getState()).toMatchObject({ state: 'offTargetPaused', systemPaused: false });

    h.setForeground({ process: 'code' });
    h.at(41000);
    h.monitor.tick();
    expect(h.events.at(-1)).toMatchObject({
      kind: 'resume',
      at: 41000,
      state: 'match',
      token: 1,
      systemPaused: false,
    });
  });

  it('waits for the next sample after unlock and ignores stale locked foreground', () => {
    const h = createHarness();
    h.monitor.setExpectation({ processes: ['code'], domains: [] });
    h.at(2000);
    h.monitor.setSystemPaused(true);
    // The watcher can lag behind the power event and still report a neutral lock/shell window.
    h.setForeground({ process: 'explorer' });
    h.at(2500);
    h.monitor.tick();
    const count = h.events.length;

    h.at(3000);
    h.monitor.setSystemPaused(false);
    expect(h.events).toHaveLength(count);

    // By the next sample the user is already on an off-target app.
    h.setForeground({ process: 'steam' });
    h.at(3500);
    h.monitor.tick();
    expect(h.events.at(-1)).toMatchObject({
      kind: 'state',
      state: 'offTargetPaused',
      reason: 'offTarget',
      at: 3500,
      token: 1,
      systemPaused: false,
    });
    expect(h.events.at(-1)?.kind).not.toBe('resume');

    h.setForeground({ process: 'code' });
    h.at(4000);
    h.monitor.tick();
    expect(h.events.at(-1)).toMatchObject({
      kind: 'resume',
      at: 4000,
      state: 'match',
      token: 1,
      systemPaused: false,
    });
  });

  it('upgrades an off-target pause to device and downgrades back to offTargetPaused on unlock', () => {
    const h = createHarness({ fg: { process: 'steam' } });
    h.at(1000);
    h.monitor.setExpectation({ processes: ['code'], domains: [] });
    h.at(16000);
    h.monitor.tick();
    expect(h.events.at(-1)).toMatchObject({ kind: 'pause', reason: 'offTarget', at: 16000, token: 1 });

    h.at(20000);
    h.monitor.setSystemPaused(true);
    expect(h.events.at(-1)).toMatchObject({
      kind: 'pause',
      reason: 'device',
      at: 20000,
      token: 1,
      systemPaused: true,
    });

    h.at(30000);
    h.monitor.setSystemPaused(false);
    h.monitor.tick();
    expect(h.events.at(-1)).toMatchObject({
      kind: 'state',
      state: 'offTargetPaused',
      reason: 'offTarget',
      at: 30000,
      token: 1,
      systemPaused: false,
    });
  });

  it('keeps a new expectation system-paused until unlock samples the foreground', () => {
    const h = createHarness();
    h.at(1000);
    h.monitor.setSystemPaused(true);
    const snapshot = h.monitor.setExpectation({ processes: ['code'], domains: [] });
    expect(snapshot).toMatchObject({ systemPaused: true, state: 'devicePaused', reason: 'device' });
    h.at(2000);
    h.monitor.tick();
    expect(h.monitor.getState()).toMatchObject({ systemPaused: true, state: 'devicePaused' });

    h.at(3000);
    h.monitor.setSystemPaused(false);
    expect(h.events.at(-1)?.kind).not.toBe('resume');
    h.at(4000);
    h.monitor.tick();
    expect(h.events.at(-1)).toMatchObject({
      kind: 'resume',
      at: 4000,
      state: 'match',
      systemPaused: false,
    });
  });

  it('redacts process and host names when privacy mode is on, in events and snapshots', () => {
    const h = createHarness({ fg: { process: 'chrome', host: 'bilibili.com' } });
    h.setPrivacy(true);
    const snapshot = h.monitor.setExpectation({ processes: ['code'], domains: ['mooc.example'] });
    expect(snapshot).toMatchObject({ state: 'offTargetPending', detail: 'browser' });
    expect(snapshot).not.toHaveProperty('current');
    expect(h.events.every((e) => !('current' in e))).toBe(true);
    expect(JSON.stringify({ snapshot, events: h.events })).not.toContain('chrome');
    expect(JSON.stringify({ snapshot, events: h.events })).not.toContain('bilibili');

    h.at(16000);
    h.monitor.tick();
    expect(JSON.stringify(h.events)).not.toContain('chrome');
    expect(JSON.stringify(h.events)).not.toContain('bilibili');
    expect(h.events.at(-1)).toMatchObject({
      kind: 'pause',
      reason: 'offTarget',
      detail: 'browser',
      at: 16000,
    });
    expect(h.monitor.getState()).not.toHaveProperty('current');

    h.setPrivacy(false);
    expect(h.monitor.getState()).toMatchObject({
      current: { process: 'chrome', host: 'bilibili.com' },
    });
  });

  it('clear unregisters with a fresh token and stale-token events cannot affect the next registration', () => {
    const h = createHarness();
    const first = h.monitor.setExpectation({ processes: ['code'], domains: [] });
    expect(first.token).toBe(1);
    h.monitor.clear();
    const cleared = h.monitor.getState();
    expect(cleared).toMatchObject({ state: 'inactive', systemPaused: false });
    expect(cleared.token).toBeGreaterThan(1);

    const before = h.events.length;
    h.setForeground({ process: 'steam' });
    h.at(2000);
    h.monitor.tick();
    expect(h.events).toHaveLength(before);

    const second = h.monitor.setExpectation({ processes: ['code'], domains: [] });
    expect(second.token).toBeGreaterThan(cleared.token);
    expect(second).toMatchObject({ state: 'offTargetPending' });
    h.at(17000);
    h.monitor.tick();
    const pauses = h.events.filter((e) => e.kind === 'pause');
    expect(pauses).toHaveLength(1);
    expect(pauses[0]).toMatchObject({ reason: 'offTarget', token: second.token, at: 17000 });
    expect(pauses.every((e) => e.token !== first.token)).toBe(true);
  });

  it('setExpectation(null) clears and invalid input leaves the registration untouched', () => {
    const h = createHarness();
    h.monitor.setExpectation({ processes: ['code'], domains: ['mooc.example'] });
    const before = h.monitor.getState();
    expect(() => h.monitor.setExpectation({ processes: ['code'], domains: ['bad domain'] })).toThrow();
    expect(h.monitor.getState()).toEqual(before);

    h.at(2000);
    const cleared = h.monitor.setExpectation(null);
    expect(cleared).toMatchObject({ state: 'inactive', at: 2000, systemPaused: false });
    h.setForeground({ process: 'steam' });
    h.at(3000);
    h.monitor.tick();
    expect(h.events.some((e) => e.kind === 'pause')).toBe(false);
  });

  it('emits only non-empty event batches', () => {
    const h = createHarness();
    h.monitor.setSystemPaused(true);
    h.monitor.setSystemPaused(true);
    h.at(1500);
    h.monitor.setSystemPaused(false);
    h.monitor.tick();
    expect(h.changes).toHaveLength(2);
    expect(h.changes[0]).toHaveLength(1);
    expect(h.changes[1]).toHaveLength(1);
  });

  it('uses injected policy classifier instead of membership and exposes goalIds', () => {
    const seen: Array<{ process: string; title?: string }> = [];
    const expectedSeen: Array<{ processes: string[]; domains: string[] }> = [];
    const monitor = new FocusMonitor({
      readForeground: () => ({ watcherReady: true, process: 'winword', host: null, self: false, title: '报告' }),
      isPrivacy: () => false,
      classify: (input, expected) => {
        seen.push({ process: input.process, title: input.title });
        expectedSeen.push({ processes: expected.processes, domains: expected.domains });
        return input.process === 'winword' ? { kind: 'match' } : { kind: 'offTarget', reason: 'app' };
      },
      onChange: () => {},
      now: () => 1000,
      graceMs: 15000,
    });
    const snap = monitor.setExpectation({ processes: ['code'], domains: [], goalIds: ['b', 'a', 'b'] });
    expect(snap.state).toBe('match');
    expect(monitor.getGoalIds()).toEqual(['a', 'b']);
    expect(seen).toContainEqual({ process: 'winword', title: '报告' });
    expect(expectedSeen).toContainEqual({ processes: ['code'], domains: [] });

    const beforeIds = monitor.getState();
    const rego = monitor.setExpectation({ processes: ['code'], domains: [], goalIds: ['c'] });
    expect(rego.token).toBe(beforeIds.token);
    expect(monitor.getGoalIds()).toEqual(['c']);
    expect(() => monitor.setExpectation({ processes: ['code'], domains: [], goalIds: ['bad id'] })).toThrow();
    expect(monitor.getGoalIds()).toEqual(['c']);
    monitor.setExpectation({ processes: [], domains: [], goalIds: ['c'] });
    expect(monitor.getGoalIds()).toEqual([]);
    monitor.setExpectation({ processes: ['code'], domains: [], goalIds: ['c'] });
    expect(monitor.setExpectation(null)).toMatchObject({ state: 'inactive' });
    expect(monitor.getGoalIds()).toEqual([]);
    monitor.clear();
    expect(monitor.getGoalIds()).toEqual([]);

    expect(() => sanitizeFocusExpectation({ processes: ['code'], domains: [], goalIds: [1] })).toThrow();
    expect(() => sanitizeFocusExpectation({ processes: ['code'], domains: [], goalIds: ['bad id'] })).toThrow();
  });
});
