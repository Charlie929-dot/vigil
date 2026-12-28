import { expect, it, vi } from 'vitest';
import { BrowserBridgeServer } from './browserBridge';
import { createEmptyPolicy } from '../server/policy.js';

function makeBridge() {
  return new BrowserBridgeServer({
    sync: { getSnapshot: () => null, serverOnline: true, recordBlockedAttempt: vi.fn(), requestGrace: vi.fn(), isPrivacyMode: () => true },
    enforcer: { isGraceActive: () => false, recordBrowserActivity: vi.fn(), activateGrace: vi.fn() },
    bridgeToken: 'paired', onFocusMain: vi.fn(), onOpenNegotiate: vi.fn(), onOpenEmergency: vi.fn(), onStatusChange: vi.fn(),
  });
}

it('tracks authenticated browser identities independently and expires them after sleep', async () => {
  const bridge = makeBridge();
  await bridge.start(0);
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  const poll = async (browser: string, token = 'paired') => {
    const response = await fetch(`http://127.0.0.1:${bridge.getPort()}/v1/browser/policy?browser=${browser}`,
      { headers: { 'X-Vigil-Bridge-Token': token } });
    await response.json();
    return response.status;
  };
  try {
    await poll('unknown');
    await poll('');
    expect(bridge.isBrowserConnected('chrome')).toBe(false);
    expect(await poll('chrome')).toBe(200);
    expect(bridge.isBrowserConnected('chrome.exe')).toBe(true);
    expect(await poll('edge', 'wrong')).toBe(403);
    expect(bridge.isBrowserConnected('msedge')).toBe(false);
    now += 44_999;
    await poll('edge');
    expect(bridge.isBrowserConnected('chrome')).toBe(true);
    now++;
    expect(bridge.isBrowserConnected('chrome')).toBe(false);
    expect(bridge.isBrowserConnected('msedge')).toBe(true);
  } finally {
    clock.mockRestore();
    bridge.stop();
  }
  expect(bridge.isBrowserConnected('msedge')).toBe(false);
});

it('recovers the same port after the previous instance exits and cancels retries on stop', async () => {
  const previous = makeBridge(), next = makeBridge(), cancelled = makeBridge();
  await previous.start(0);
  const port = previous.getPort();
  try {
    await next.start(port);
    await cancelled.start(port);
    expect(next.bindError).toContain('EADDRINUSE');
    cancelled.stop();
    previous.stop();
    await vi.waitFor(() => expect(next.getPort()).toBe(port), { timeout: 3000 });
    expect(next.bindError).toBe('');
    expect(cancelled.getPort()).toBe(0);
  } finally {
    previous.stop();
    next.stop();
    cancelled.stop();
  }
});

it('merges active goal expectation domains into tempAllow outside curfew only', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 16, 12, 0));
  const snap = {
    agentName: 'Test Guardian',
    onboardingDone: true,
    policy: {
      ...createEmptyPolicy('Test Guardian'),
      mode: 'whitelist',
      allowed: ['chrome', 'code'],
      assistantDomains: ['assistant.example'],
      blockedDomains: ['mooc.example', 'videos.assistant.example', '127.0.0.1'],
      curfew: { enabled: true, weekdayStart: '22:00', weekendStart: '22:00', end: '06:00' },
    },
    signedPolicy: { revision: 1, digest: 'digest' },
    activeGrant: null,
    bonusGrant: null,
    tempGrants: [] as any[],
    emergency: { phase: 'idle', releaseEndsAt: 0 },
  };
  const bridge = new BrowserBridgeServer({
    sync: {
      getSnapshot: () => snap as any,
      serverOnline: true,
      recordBlockedAttempt: vi.fn(),
      requestGrace: vi.fn(),
      isPrivacyMode: () => false,
    },
    enforcer: { isGraceActive: () => false, recordBrowserActivity: vi.fn(), activateGrace: vi.fn() },
    bridgeToken: 'paired',
    onFocusMain: vi.fn(),
    onOpenNegotiate: vi.fn(),
    onOpenEmergency: vi.fn(),
    onStatusChange: vi.fn(),
    getGoalExpectationAllowances: () => ({ apps: [], domains: ['mooc.example', 'videos.assistant.example', 'assistant.example', '127.0.0.1'] }),
  });
  await bridge.start(0);
  try {
    const base = `http://127.0.0.1:${bridge.getPort()}`;
    const headers = { 'X-Vigil-Bridge-Token': 'paired' };
    const nonCurfew = await fetch(`${base}/v1/browser/policy?browser=chrome`, { headers }).then(r => r.json()) as any;
    expect(nonCurfew.tempAllow).toContain('mooc.example');
    expect(nonCurfew.tempAllow).not.toContain('videos.assistant.example');
    expect(nonCurfew.tempAllow).not.toContain('assistant.example');
    expect(nonCurfew.tempAllow).not.toContain('127.0.0.1');
    const allowed = await fetch(`${base}/v1/browser/check`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ browser: 'chrome', url: 'https://mooc.example/lesson' }),
    }).then(r => r.json()) as any;
    expect(allowed).toMatchObject({ verdict: 'ALLOW', matchedRule: 'goal_expectation_domain' });

    vi.setSystemTime(new Date(2026, 11, 16, 23, 0));
    const curfew = await fetch(`${base}/v1/browser/policy?browser=chrome`, { headers }).then(r => r.json()) as any;
    expect(curfew.tempAllow).not.toContain('mooc.example');
    expect(curfew.access).toBe('curfew');
    const blocked = await fetch(`${base}/v1/browser/check`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ browser: 'chrome', url: 'https://mooc.example/lesson' }),
    }).then(r => r.json()) as any;
    expect(blocked.verdict).toBe('CURFEW');
  } finally {
    vi.useRealTimers();
    bridge.stop();
  }
});
