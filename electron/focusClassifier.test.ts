import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFocusClassifier, activeGoalAllowanceFor } from './focusClassifier';
import { createFocusStudyPolicy } from '../server/policy.js';
import type { VerifiedServerSnapshot } from './sync';

const domainCred = (goalId: string, domains: string[]) => ({
  id: `cred-${goalId}`, goalId, apps: [], domains, token: 't', signature: 's',
});

function makeBasePolicy() {
  const cfg = createFocusStudyPolicy('PA');
  cfg.allowed = ['code', 'winword'];
  cfg.allowedDomains = [];
  cfg.blockedDomains = ['bilibili.com'];
  cfg.blockedApps = ['steam'];
  cfg.curfew = { enabled: false, weekdayStart: '00:00', weekendStart: '00:00', end: '06:00' };
  return cfg;
}

function makeSnapshot(overrides: Record<string, unknown> = {}) {
  return {
    onboardingDone: true,
    policy: makeBasePolicy(),
    activeGrant: null,
    bonusGrant: null,
    tempGrants: [],
    goalExpectationCredentials: [],
    emergency: { phase: 'idle' },
    signedPolicy: { digest: 'digest' },
    ...overrides,
  } as unknown as VerifiedServerSnapshot;
}

function makeClassifier(
  snapshot: VerifiedServerSnapshot | null,
  goalIds: string[] = [],
  overrides: Partial<Parameters<typeof createFocusClassifier>[0]> = {},
) {
  let snap = snapshot;
  const deps = {
    getSnapshot: () => snap,
    getGoalIds: () => goalIds,
    serverOnline: () => true,
    isGraceActive: () => false,
    isBrowserConnected: () => true,
    ...overrides,
  };
  return {
    classify: createFocusClassifier(deps),
    setSnapshot: (next: VerifiedServerSnapshot | null) => { snap = next; },
  };
}

const fg = (processName: string, extra: Record<string, unknown> = {}) => ({
  watcherReady: true,
  process: processName,
  host: null,
  self: false,
  ...extra,
});

describe('createFocusClassifier', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns unavailable/neutral for watcher, unknown, self, protected, and missing/degraded snapshots', () => {
    const { classify } = makeClassifier(makeSnapshot());
    expect(classify({ ...fg('code'), watcherReady: false }, { processes: [], domains: [] })).toEqual({ kind: 'unavailable' });
    expect(classify(fg(''), { processes: [], domains: [] })).toEqual({ kind: 'unavailable' });
    expect(classify(fg('unknown'), { processes: [], domains: [] })).toEqual({ kind: 'unavailable' });
    expect(classify(fg('code', { self: true }), { processes: [], domains: [] })).toEqual({ kind: 'neutral' });
    expect(classify(fg('explorer'), { processes: [], domains: [] })).toEqual({ kind: 'neutral' });
    expect(makeClassifier(null).classify(fg('code'), { processes: [], domains: [] })).toEqual({ kind: 'unavailable' });
    expect(makeClassifier(makeSnapshot({ onboardingDone: false })).classify(fg('code'), { processes: [], domains: [] }))
      .toEqual({ kind: 'unavailable' });
    expect(makeClassifier(makeSnapshot(), [], { isOutageDegraded: () => true }).classify(fg('code'), { processes: [], domains: [] }))
      .toEqual({ kind: 'unavailable' });
    expect(makeClassifier(makeSnapshot(), [], { isAssistantContactVerified: () => false }).classify(fg('code'), { processes: [], domains: [] }))
      .toEqual({ kind: 'unavailable' });
  });

  it('treats only ALLOW as in range and ignores renderer-supplied expectation content', () => {
    const { classify } = makeClassifier(makeSnapshot());
    expect(classify(fg('winword'), { processes: ['steam'], domains: ['bilibili.com'] })).toEqual({ kind: 'match' });
    expect(classify(fg('steam'), { processes: ['steam'], domains: [] })).toEqual({ kind: 'offTarget', reason: 'app' });
    expect(classify(fg('chrome', { host: 'www.bilibili.com' }), { processes: [], domains: ['bilibili.com'] }))
      .toEqual({ kind: 'offTarget', reason: 'browser' });
  });

  it('allows verified goal credentials for active round goals and drops them immediately when revoked', () => {
    const snap = makeSnapshot({
      goalExpectationCredentials: [
        domainCred('g1', ['mooc.example']),
        { ...domainCred('g1', []), apps: ['steam'] },
        domainCred('g2', ['other.example']),
      ],
    });
    const { classify, setSnapshot } = makeClassifier(snap, ['g1']);
    expect(classify(fg('steam'), { processes: [], domains: [] })).toEqual({ kind: 'match' });
    expect(classify(fg('chrome', { host: 'mooc.example' }), { processes: [], domains: [] })).toEqual({ kind: 'match' });
    expect(classify(fg('chrome', { host: 'bilibili.com' }), { processes: [], domains: [] }))
      .toEqual({ kind: 'offTarget', reason: 'browser' });
    setSnapshot(makeSnapshot({ goalExpectationCredentials: [] }));
    expect(classify(fg('steam'), { processes: [], domains: [] })).toEqual({ kind: 'offTarget', reason: 'app' });
  });

  it('never lets goal credentials bypass curfew and stops checking when the union is too large', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 16, 2, 0, 0));
    const snap = makeSnapshot({
      policy: { ...makeBasePolicy(), curfew: { enabled: true, weekdayStart: '00:00', weekendStart: '00:00', end: '06:00' } },
      goalExpectationCredentials: [{ ...domainCred('g1', []), apps: ['steam'] }],
    });
    const { classify } = makeClassifier(snap, ['g1']);
    expect(classify(fg('steam'), { processes: [], domains: [] }))
      .toEqual({ kind: 'offTarget', reason: 'app' });

    vi.useRealTimers();
    const many = (n: number, prefix: string) => Array.from({ length: n }, (_, i) => `${prefix}${i}.example`);
    const tooLargeSnap = makeSnapshot({
      goalExpectationCredentials: [domainCred('g1', many(40, 'a')), domainCred('g2', many(40, 'b'))],
    });
    const big = makeClassifier(tooLargeSnap, ['g1', 'g2']);
    expect(big.classify(fg('winword'), { processes: [], domains: [] })).toEqual({ kind: 'unavailable' });
  });
});

describe('activeGoalAllowanceFor', () => {
  it('returns allowance only for active goals and null for over-limit unions', () => {
    const snap = makeSnapshot({ goalExpectationCredentials: [domainCred('g1', ['mooc.example'])] });
    expect(activeGoalAllowanceFor(snap, ['g1'])).toEqual({ apps: [], domains: ['mooc.example'] });
    expect(activeGoalAllowanceFor(snap, ['other'])).toBeNull();
    const many = (n: number, prefix: string) => Array.from({ length: n }, (_, i) => `${prefix}${i}.example`);
    const tooLarge = makeSnapshot({
      goalExpectationCredentials: [domainCred('g1', many(40, 'a')), domainCred('g2', many(40, 'b'))],
    });
    expect(activeGoalAllowanceFor(tooLarge, ['g1', 'g2'])).toBeNull();
  });
});
