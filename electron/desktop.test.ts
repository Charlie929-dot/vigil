import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserBridgeServer } from './browserBridge';
import {
  computeWarningBounds,
  DesktopEnforcer,
  estimateWarningRestWidth,
  getTrayAssistantStatus,
  getTrayQuitPolicy,
} from './enforcer';
import { isUnsafePresetPath, loadExternalLocalPreset } from './externalPreset';
import { extractExeStem, parseRawInstalledApps } from './installedApps';
import {
  DEFAULT_LOCAL_GUARDIAN_CONFIG,
  readLocalGuardianConfigFromFile,
  validateLocalGuardianConfig,
  writeLocalGuardianConfigToFile,
} from './localServer';
import { evaluatePolicyDesktop, matchesAllowedProcess, matchesBlockedPattern, runtimePolicyInput } from './policyEval';
import {
  extractRegistrableHost,
  sanitizeOutboundPayload,
  sanitizeTelemetryForPrivacy,
  stripUrlsInText,
} from './privacy';
import { DesktopRelayClient } from './relayClient';
import { resolveSafeDevUrl } from './securityHelpers';
import { COMPANION_ONLINE_WINDOW_MS } from '../server/limits';
import {
  ALLOWED_RECOVERY_ACTIONS,
  HttpRequestError,
  insertMessageInOrder,
  SyncEngine,
  type VerifiedServerSnapshot,
} from './sync';
import { computePublicKeyFingerprint, TrustStore, type SafeStorageLike } from './trustStore';

// @ts-ignore - extension/policy.js is plain ESM without .d.ts
import { compileDnrPolicy, compileTemporaryDnrRules } from '../extension/policy.js';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createMockSafeStorage(): SafeStorageLike {
  // Simple reversible XOR+base64 mock to verify encryption-at-rest without Electron runtime
  const key = 0x5a;
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plainText: string) => {
      const buf = Buffer.from(plainText, 'utf8');
      const out = Buffer.alloc(buf.length);
      for (let i = 0; i < buf.length; i++) out[i] = buf[i] ^ key;
      return out;
    },
    decryptString: (encrypted: Buffer) => {
      const out = Buffer.alloc(encrypted.length);
      for (let i = 0; i < encrypted.length; i++) out[i] = encrypted[i] ^ key;
      return out.toString('utf8');
    },
  };
}

function makeMockPolicy(overrides: Record<string, unknown> = {}) {
  return {
    presetName: 'Test Focus',
    agentName: 'Vigil Helper',
    mode: 'whitelist' as const,
    patterns: [],
    allowed: ['code', 'terminal'],
    allowedTitles: ['Linear Algebra Lecture Notes'],
    allowedDomains: ['docs.example.org'],
    assistantDomains: ['assistant.example'],
    blockedDomains: ['bad.assistant.example', 'assistant.example', 'distract.example'],
    allowedFrameDomains: [],
    dailyLimitMinutes: 30,
    legacyUsedMinutes: 0,
    graceMinutes: 1,
    gracePerDay: 3,
    graceUsedToday: 0,
    warnSeconds: 10,
    alertMinutes: 5,
    curfew: {
      enabled: false,
      weekdayStart: '23:00',
      weekendStart: '23:30',
      end: '07:00',
    },
    appGroups: [],
    title: 'Focus',
    message: 'Stay focused',
    ...overrides,
  };
}

describe('P0.2 & P0.1 BrowserBridge auth & dynamic assistantDomains', () => {
  const servers: BrowserBridgeServer[] = [];

  afterEach(() => {
    while (servers.length > 0) {
      servers.pop()?.stop();
    }
  });

  function createBridge(opts?: {
    token?: string;
    privacyMode?: boolean;
    policyOverrides?: Record<string, unknown>;
    tempGrants?: any[];
    contactVerified?: boolean;
  }) {
    const token = opts?.token ?? 'a'.repeat(64);
    const privacyMode = opts?.privacyMode ?? false;
    const blockedKeys: string[] = [];
    const negotiatePrefills: string[] = [];
    const browserActivities: Array<{ browser: string; host: string }> = [];
    const policy = makeMockPolicy(opts?.policyOverrides);

    const mockSnap = {
      agentName: 'Vigil Helper',
      onboardingDone: true,
      policy,
      signedPolicy: { revision: 3, digest: 'abc123' },
      activeGrant: null,
      bonusGrant: null,
      tempGrants: opts?.tempGrants ?? [],
      emergency: { phase: 'idle', releaseEndsAt: 0 },
    };

    const bridge = new BrowserBridgeServer({
      sync: {
        getSnapshot: () => mockSnap as any,
        serverOnline: true,
        recordBlockedAttempt: (key: string) => blockedKeys.push(key),
        requestGrace: async () => ({ granted: true, graceEndsAt: Date.now() + 60_000, graceRemaining: 2, snapshot: null }),
        isPrivacyMode: () => privacyMode,
        isAssistantContactVerified: () => opts?.contactVerified !== false,
      },
      enforcer: {
        isGraceActive: () => false,
        recordBrowserActivity: (browser: string, host: string) => browserActivities.push({ browser, host }),
        activateGrace: () => {},
      },
      bridgeToken: token,
      onFocusMain: () => {},
      onOpenNegotiate: (prefill) => negotiatePrefills.push(prefill),
      onOpenEmergency: () => {},
      onStatusChange: () => {},
    });
    servers.push(bridge);
    return { bridge, token, blockedKeys, negotiatePrefills, browserActivities };
  }

  it('GET /v1/health returns strictly { ok, connected } without leaking policy/agent metadata', async () => {
    const { bridge } = createBridge();
    await bridge.start(0);
    const port = bridge.getPort();

    const res = await fetch(`http://127.0.0.1:${port}/v1/health`);
    expect(res.status).toBe(200);
    const json = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(json).sort()).toEqual(['connected', 'ok']);
    expect(json).toEqual({ ok: true, connected: false });
  });

  it('retries listen(0) when the OS allocates a Fetch-restricted port', async () => {
    const { EventEmitter } = await import('node:events');
    const http = await import('node:http');
    const ports = [6666, 10080, 32805];
    let currentPort = 0;
    const fakeServer = Object.assign(new EventEmitter(), {
      listen: vi.fn((_port: number, _host: string, cb?: () => void) => {
        currentPort = ports.shift() ?? 32805;
        queueMicrotask(() => cb?.());
      }),
      address: () => ({ port: currentPort }),
      close: vi.fn((cb?: () => void) => {
        queueMicrotask(() => cb?.());
      }),
      closeAllConnections: vi.fn(),
    });
    const spy = vi.spyOn(http.default, 'createServer').mockReturnValueOnce(fakeServer as unknown as ReturnType<typeof http.default.createServer>);
    try {
      const { bridge } = createBridge();
      await bridge.start(0);
      expect(bridge.getPort()).toBe(32805);
      expect(fakeServer.listen).toHaveBeenCalledTimes(3);
      expect(fakeServer.close).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
    }
  });

  it('returns 403 on all protected /v1/* endpoints when missing both Origin and Token', async () => {
    const { bridge } = createBridge();
    await bridge.start(0);
    const port = bridge.getPort();
    const base = `http://127.0.0.1:${port}`;

    const checks = [
      fetch(`${base}/v1/browser/policy?browser=chrome`),
      fetch(`${base}/v1/browser/check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://distract.example/feed', browser: 'chrome' }),
      }),
      fetch(`${base}/v1/browser/foreground`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ host: 'docs.example.org', browser: 'chrome' }),
      }),
      fetch(`${base}/v1/browser/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'negotiate', url: 'https://distract.example/feed' }),
      }),
      fetch(`${base}/v1/focus-app`, { method: 'POST' }),
    ];

    const responses = await Promise.all(checks);
    for (const r of responses) {
      expect(r.status).toBe(403);
    }

    // Wrong token also gets 403
    const badTokRes = await fetch(`${base}/v1/browser/policy?browser=chrome`, {
      headers: { 'X-Vigil-Bridge-Token': 'wrong-token' },
    });
    expect(badTokRes.status).toBe(403);

    // Arbitrary web Origin gets 403 even with valid token
    const webOriginRes = await fetch(`${base}/v1/browser/policy?browser=chrome`, {
      headers: {
        Origin: 'https://evil.example',
        'X-Vigil-Bridge-Token': 'a'.repeat(64),
      },
    });
    expect(webOriginRes.status).toBe(403);
  });

  it('delivers the manager request once to the selected authenticated browser and cancels on stop', async () => {
    const { bridge, token } = createBridge();
    await bridge.start(0);
    const poll = async (browser: string, auth = token) => {
      const res = await fetch('http://127.0.0.1:' + bridge.getPort() + '/v1/browser/policy?manager=1', {
        method: 'POST', headers: { 'X-Vigil-Bridge-Token': auth }, body: JSON.stringify({ browser }),
      });
      return await res.json() as { openManager?: boolean };
    };
    const request = bridge.requestExtensionManager('msedge');
    expect(await bridge.requestExtensionManager('msedge')).toBe(false);
    expect((await poll('msedge', 'invalid')).openManager).toBeUndefined();
    expect((await poll('chrome')).openManager).toBeUndefined();
    expect((await poll('msedge')).openManager).toBe(true);
    expect(await request).toBe(true);
    expect((await poll('msedge')).openManager).toBeUndefined();
    const pending = bridge.requestExtensionManager('chrome');
    bridge.stop();
    expect(await pending).toBe(false);
  });

  it('only a curfew-capable app grant opens Firefox during curfew', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 16, 12, 0));
    try {
      for (const bypassCurfew of [false, true]) {
        const { bridge, token } = createBridge({
          policyOverrides: { curfew: { enabled: true, weekdayStart: '00:00', weekendStart: '00:00', end: '23:59' } },
          tempGrants: [{ kind: 'app', targets: ['firefox'], expiresAt: Date.now() + 60000, bypassCurfew }],
        });
        await bridge.start(0);
        const policy = await fetch('http://127.0.0.1:' + bridge.getPort() + '/v1/browser/policy?browser=firefox', {
          headers: { 'X-Vigil-Bridge-Token': token },
        });
        expect(await policy.json()).toMatchObject({ access: bypassCurfew ? 'open' : 'curfew' });
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('downgrades browser policy and checks to open self-discipline mode when assistant contact is unverified', async () => {
    const { bridge, token, blockedKeys } = createBridge({ contactVerified: false });
    await bridge.start(0);
    const base = `http://127.0.0.1:${bridge.getPort()}`;
    const polRes = await fetch(`${base}/v1/browser/policy?browser=chrome`, {
      headers: { 'X-Vigil-Bridge-Token': token },
    });
    const pol = (await polRes.json()) as any;
    expect(pol).toMatchObject({ ok: true, access: 'open', deny: [], allow: [], browserFree: true });
    const check = await fetch(`${base}/v1/browser/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Vigil-Bridge-Token': token },
      body: JSON.stringify({ url: 'https://distract.example/feed', browser: 'chrome' }),
    }).then(r => r.json()) as any;
    expect(check.verdict).toBe('ALLOW');
    expect(check.matchedRule).toBe('assistant_unavailable');
    expect(blockedKeys).toEqual([]);
  });

  it('requires valid X-Vigil-Bridge-Token even with extension Origin, rejects spoofed Origin alone, and serves dynamic assistantDomains & tempAllow', async () => {
    const { bridge, token, blockedKeys, browserActivities } = createBridge({
      tempGrants: [
        {
          id: 'tg01',
          kind: 'domain',
          targets: ['music.distract.example'],
          expiresAt: Date.now() + 10 * 60_000,
          token: 't',
          signature: 's',
        },
      ],
    });
    await bridge.start(0);
    const port = bridge.getPort();
    const base = `http://127.0.0.1:${port}`;

    // Spoofed chrome-extension:// or moz-extension:// Origin WITHOUT bridge token MUST be rejected (403)
    const spoofedChrome = await fetch(`${base}/v1/browser/policy?browser=chrome`, {
      headers: { Origin: 'chrome-extension://abcdefghijklmnop' },
    });
    expect(spoofedChrome.status).toBe(403);

    const spoofedFirefox = await fetch(`${base}/v1/focus-app`, {
      method: 'POST',
      headers: { Origin: 'moz-extension://12345678-abcd-ef00' },
    });
    expect(spoofedFirefox.status).toBe(403);

    // Valid Bridge Token without Origin (GET & POST /v1/browser/policy both supported)
    const byToken = await fetch(`${base}/v1/browser/policy?browser=chrome`, {
      headers: { 'X-Vigil-Bridge-Token': token },
    });
    expect(byToken.status).toBe(200);
    const pol = (await byToken.json()) as any;
    expect(pol.ok).toBe(true);
    expect(pol.assistant).toEqual(['assistant.example']);
    expect(pol.tempAllow).toEqual(['music.distract.example']);
    expect(pol.allow).toContain('assistant.example');
    expect(pol.allow).not.toContain('music.distract.example');
    expect(pol.allow).toContain('docs.example.org');
    // Assistant root is never in deny; blocked parent remains in deny even when subdomain is in tempAllow
    expect(pol.deny).not.toContain('assistant.example');
    expect(pol.deny).toContain('bad.assistant.example');
    expect(pol.deny).toContain('distract.example');

    const postPol = await fetch(`${base}/v1/browser/policy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Vigil-Bridge-Token': token },
      body: JSON.stringify({ browser: 'vivaldi' }),
    });
    expect(postPol.status).toBe(200);

    // Valid chrome-extension:// Origin WITH valid Bridge Token succeeds and reflects CORS header
    const byChromeOrigin = await fetch(`${base}/v1/browser/policy?browser=chrome`, {
      headers: {
        Origin: 'chrome-extension://abcdefghijklmnop',
        'X-Vigil-Bridge-Token': token,
      },
    });
    expect(byChromeOrigin.status).toBe(200);
    expect(byChromeOrigin.headers.get('access-control-allow-origin')).toBe(
      'chrome-extension://abcdefghijklmnop',
    );

    // Valid moz-extension:// Origin WITH valid Bridge Token succeeds
    const byFirefoxOrigin = await fetch(`${base}/v1/focus-app`, {
      method: 'POST',
      headers: {
        Origin: 'moz-extension://12345678-abcd-ef00',
        'X-Vigil-Bridge-Token': token,
      },
    });
    expect(byFirefoxOrigin.status).toBe(200);

    // All RECOGNIZED_BROWSERS (including vivaldi/arc/chromium/edge->msedge) accepted on foreground
    for (const [input, expected] of [
      ['vivaldi', 'vivaldi'],
      ['arc', 'arc'],
      ['edge', 'msedge'],
    ]) {
      const fgRes = await fetch(`${base}/v1/browser/foreground`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Vigil-Bridge-Token': token },
        body: JSON.stringify({ browser: input, host: 'docs.example.org' }),
      });
      expect(fgRes.status).toBe(200);
      expect(browserActivities[browserActivities.length - 1]).toEqual({
        browser: expected,
        host: 'docs.example.org',
      });
    }

    // probe: true on /v1/browser/check must not record blocked attempts
    const probeRes = await fetch(`${base}/v1/browser/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Vigil-Bridge-Token': token },
      body: JSON.stringify({ url: 'https://distract.example/feed', browser: 'chrome', probe: true }),
    });
    expect(probeRes.status).toBe(200);
    expect(blockedKeys).toHaveLength(0);

    // Health now reflects connected: true after authorized extension call
    const health = await fetch(`${base}/v1/health`);
    expect(await health.json()).toEqual({ ok: true, connected: true });
  });

  it('rejects /v1/browser/action grace gracefully during curfew with { ok: false, reason: "curfew_active" }', async () => {
    const now = new Date();
    const startMin = (now.getHours() * 60 + now.getMinutes() + 1440 - 60) % 1440;
    const endMin = (now.getHours() * 60 + now.getMinutes() + 60) % 1440;
    const fmt = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
    const { bridge, token } = createBridge({
      policyOverrides: {
        curfew: {
          enabled: true,
          weekdayStart: fmt(startMin),
          weekendStart: fmt(startMin),
          end: fmt(endMin),
        },
      },
    });
    await bridge.start(0);
    const port = bridge.getPort();
    const res = await fetch(`http://127.0.0.1:${port}/v1/browser/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Vigil-Bridge-Token': token },
      body: JSON.stringify({ action: 'grace', url: 'https://distract.example/' }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    expect(json.ok).toBe(false);
    expect(json.granted).toBe(false);
    expect(json.reason).toBe('curfew_active');
  });

  it('compiles persistent assistantDomains and session-only tempAllow into extension DNR rules with zero hardcoded personal domains', () => {
    const emptyCompiled = compileDnrPolicy({
      v: 1,
      onboardingDone: true,
      mode: 'blacklist',
      sharedPool: false,
      browserFree: false,
      assistant: [],
      tempAllow: [],
      allow: [],
      deny: ['distract.example'],
      frames: [],
    });
    const emptyAllowRules = emptyCompiled.rules.filter((r: any) => r.action.type === 'allow');
    expect(emptyAllowRules).toHaveLength(0);

    const withAssistant = compileDnrPolicy({
      v: 1,
      onboardingDone: true,
      mode: 'blacklist',
      sharedPool: false,
      browserFree: false,
      assistant: ['assistant.example'],
      tempAllow: ['music.distract.example'],
      allow: [],
      deny: ['bad.assistant.example', 'distract.example'],
      frames: [],
    });
    const allowRule = withAssistant.rules.find(
      (r: any) => r.priority === 2 && r.action.type === 'allow',
    );
    const tempAllowRule = withAssistant.sessionRules.find(
      (r: any) => r.priority === 4 && r.action.type === 'allow',
    );
    const denyRule = withAssistant.rules.find(
      (r: any) => r.priority === 3 && r.action.type === 'redirect' && r.condition.regexFilter.includes('bad'),
    );
    expect(allowRule).toBeTruthy();
    expect(new RegExp(allowRule.condition.regexFilter).test('https://chat.assistant.example/room')).toBe(true);
    expect(new RegExp(allowRule.condition.regexFilter).test('https://evilassistant.example/')).toBe(false);
    expect(tempAllowRule).toBeTruthy();
    expect(new RegExp(tempAllowRule.condition.regexFilter).test('https://music.distract.example/watch')).toBe(true);
    expect(denyRule).toBeTruthy();
    expect(new RegExp(denyRule.condition.regexFilter).test('https://bad.assistant.example/')).toBe(true);

    // Curfew alignment: curfewAllow (7) & curfewBypass (9) sit above curfew (6),
    // while denied subdomains of curfewAllow stay blocked at priority 8 and exact assistant roots stay open at 9.
    const withCurfew = compileDnrPolicy({
      v: 1,
      onboardingDone: true,
      mode: 'whitelist',
      sharedPool: true,
      browserFree: false,
      access: 'curfew',
      assistant: ['assistant.example'],
      tempAllow: ['bypass.example'],
      curfewAllow: ['docs.rs', 'assistant.example'],
      curfewBypass: ['bypass.example'],
      allow: ['docs.rs', 'bypass.example', 'assistant.example'],
      deny: ['bad.assistant.example'],
      frames: [],
    });
    const curfewAllowRule = withCurfew.sessionRules.find(
      (r: any) => r.priority === 7 && r.action.type === 'allow' && r.condition.regexFilter.includes('docs'),
    );
    const deniedSubdomainCurfewRule = withCurfew.sessionRules.find(
      (r: any) => r.priority === 8 && r.action.type === 'redirect' && r.condition.regexFilter.includes('bad'),
    );
    const curfewBypassRule = withCurfew.sessionRules.find(
      (r: any) => r.priority === 9 && r.action.type === 'allow' && r.condition.regexFilter.includes('bypass'),
    );
    const exactAssistantRule = withCurfew.rules.find(
      (r: any) => r.priority === 9 && r.action.type === 'allow' && r.condition.regexFilter.includes('assistant'),
    );
    expect(curfewAllowRule).toBeTruthy();
    expect(deniedSubdomainCurfewRule).toBeTruthy();
    expect(curfewBypassRule).toBeTruthy();
    expect(exactAssistantRule).toBeTruthy();
  });

  it('matches DNR rule resolution against evaluatePolicyDesktop across normal and curfew priority truth tables', () => {
    const resolveDnrMainFrame = (rules: any[], url: string): 'allow' | 'block' => {
      let bestPriority = -1;
      let bestAction: 'allow' | 'block' = 'allow';
      for (const r of rules) {
        if (!r.condition?.resourceTypes?.includes('main_frame')) continue;
        if (!new RegExp(r.condition.regexFilter, 'i').test(url)) continue;
        const kind: 'allow' | 'block' = r.action.type === 'allow' ? 'allow' : 'block';
        if (r.priority > bestPriority || (r.priority === bestPriority && kind === 'block')) {
          bestPriority = r.priority;
          bestAction = kind;
        }
      }
      return bestAction;
    };

    const nowMs = Date.now();
    const policy = makeMockPolicy({
      mode: 'whitelist',
      allowed: [],
      allowedDomains: ['example.com', 'docs.rs'],
      blockedDomains: ['x.example.com', 'parent.example', 'bad.assistant.example', 'bilibili.com'],
      assistantDomains: ['assistant.example', 'chat.parent.example'],
      dailyLimitMinutes: 30,
      legacyUsedMinutes: 30,
      curfew: { enabled: true, weekdayStart: '23:00', weekendStart: '23:00', end: '07:00' },
    });
    const tempGrants = [
      { id: 'tg-sub', kind: 'domain' as const, targets: ['a.x.example.com'], expiresAt: nowMs + 600_000, bypassCurfew: false },
      { id: 'tg-bypass', kind: 'domain' as const, targets: ['bilibili.com'], expiresAt: nowMs + 600_000, bypassCurfew: true },
    ];

    // 1. Non-curfew mode: tempAllow (a.x.example.com) must override denied parent (x.example.com under allowed example.com),
    //    and assistant root under blocked parent must NOT leak subdomains.
    const normal = compileDnrPolicy({
      v: 1,
      onboardingDone: true,
      mode: 'whitelist',
      sharedPool: true,
      browserFree: false,
      access: 'normal',
      assistant: policy.assistantDomains,
      tempAllow: ['a.x.example.com', 'bilibili.com'],
      curfewAllow: ['example.com', 'docs.rs', 'assistant.example', 'chat.parent.example'],
      curfewBypass: ['bilibili.com'],
      allow: [...policy.allowedDomains, ...policy.assistantDomains],
      deny: policy.blockedDomains,
      frames: [],
    });
    const normalDnr = [...normal.rules, ...normal.sessionRules, ...compileTemporaryDnrRules('exhausted')];
    // Verify no priority 7/8 curfew rules were emitted in non-curfew mode
    expect(normalDnr.some((r: any) => r.priority === 7 || r.priority === 8)).toBe(false);

    // A restart drops the entire session set, including the scoped exception.
    expect(resolveDnrMainFrame(normal.rules, 'https://a.x.example.com/')).toBe('block');
    expect(resolveDnrMainFrame(normal.rules, 'https://bilibili.com/')).toBe('block');
    const normalCases: Array<[string, 'allow' | 'block']> = [
      ['https://a.x.example.com/page', 'allow'],
      ['https://b.x.example.com/page', 'block'],
      ['https://ok.example.com/page', 'allow'],
      ['https://chat.parent.example/', 'allow'],
      ['https://sub.chat.parent.example/', 'block'],
      ['https://assistant.example/', 'allow'],
      ['https://chat.assistant.example/', 'allow'],
      ['https://bad.assistant.example/', 'block'],
      ['https://bilibili.com/video', 'allow'],
      ['https://random.example/', 'block'],
    ];
    for (const [url, expected] of normalCases) {
      expect(resolveDnrMainFrame(normalDnr, url), `normal DNR for ${url}`).toBe(expected);
      const evalRes = evaluatePolicyDesktop(policy as any, {
        processName: 'chrome',
        url,
        minuteOfDay: 14 * 60,
        dayOfWeek: 3,
        nowMs,
        tempGrants,
      } as any);
      expect(evalRes.verdict === 'ALLOW' ? 'allow' : 'block', `normal policy for ${url}`).toBe(expected);
    }

    // 2. Curfew mode: allowedDomains, non-denied assistant subdomains, exact assistant roots, and bypassCurfew grants stay ALLOW;
    //    normal temp grants, denied subdomains, and blocked-parent assistant subdomains stay blocked.
    const curfew = compileDnrPolicy({
      v: 1,
      onboardingDone: true,
      mode: 'whitelist',
      sharedPool: true,
      browserFree: false,
      access: 'curfew',
      assistant: policy.assistantDomains,
      tempAllow: ['bilibili.com'],
      curfewAllow: [...policy.allowedDomains, ...policy.assistantDomains],
      curfewBypass: ['bilibili.com'],
      allow: [...policy.allowedDomains, ...policy.assistantDomains],
      deny: policy.blockedDomains,
      frames: [],
    });
    const curfewDnr = [...curfew.rules, ...curfew.sessionRules, ...compileTemporaryDnrRules('curfew')];

    const curfewCases: Array<[string, 'allow' | 'block']> = [
      ['https://docs.rs/tokio', 'allow'],
      ['https://ok.example.com/page', 'allow'],
      ['https://x.example.com/page', 'block'],
      ['https://a.x.example.com/page', 'block'],
      ['https://assistant.example/', 'allow'],
      ['https://chat.assistant.example/', 'allow'],
      ['https://bad.assistant.example/', 'block'],
      ['https://chat.parent.example/', 'allow'],
      ['https://sub.chat.parent.example/', 'block'],
      ['https://bilibili.com/video', 'allow'],
      ['https://random.example/', 'block'],
    ];
    for (const [url, expected] of curfewCases) {
      expect(resolveDnrMainFrame(curfewDnr, url), `curfew DNR for ${url}`).toBe(expected);
      const evalRes = evaluatePolicyDesktop(policy as any, {
        processName: 'chrome',
        url,
        minuteOfDay: 23 * 60 + 30,
        dayOfWeek: 3,
        nowMs,
        tempGrants,
      } as any);
      expect(evalRes.verdict === 'ALLOW' ? 'allow' : 'block', `curfew policy for ${url}`).toBe(expected);
    }
  });
});

describe('P0.1 External local preset loader', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('loads VIGIL_PRESET_FILE and merges VIGIL_ASSISTANT_DOMAINS', () => {
    const dir = createTempDir('vigil-preset-');
    dirs.push(dir);
    const presetFile = path.join(dir, 'custom.json');
    fs.writeFileSync(
      presetFile,
      JSON.stringify({
        name: 'My Study Setup',
        assistantDomains: ['assistant.example'],
        allowedDomains: ['study.example'],
        blockedDomains: ['video.example'],
        agentApps: ['Claude.exe', 'codex'],
        dailyLimitMinutes: 45,
      }),
      'utf8',
    );

    const loaded = loadExternalLocalPreset(
      {
        VIGIL_PRESET_FILE: presetFile,
        VIGIL_ASSISTANT_DOMAINS: 'helper.example, assistant.example',
      },
      path.join(dir, 'nonexistent.json'),
    );

    expect(loaded.available).toBe(true);
    expect(loaded.name).toBe('My Study Setup');
    expect(loaded.assistantDomains).toEqual(['assistant.example', 'helper.example']);
    expect(loaded.allowedDomains).toEqual(['study.example']);
    expect(loaded.blockedDomains).toEqual(['video.example']);
    expect(loaded.agentApps).toEqual(['claude', 'codex']);
    expect(loaded.dailyLimitMinutes).toBe(45);
  });

  it('returns available=false when neither file nor env var exists', () => {
    const dir = createTempDir('vigil-preset-empty-');
    dirs.push(dir);
    const loaded = loadExternalLocalPreset({}, path.join(dir, 'missing.json'));
    expect(loaded.available).toBe(false);
    expect(loaded.assistantDomains).toEqual([]);
  });

  it('strips ports from domain URLs and does not turn null/empty dailyLimitMinutes into 0', () => {
    const dir = createTempDir('vigil-preset-edge-');
    dirs.push(dir);
    const presetFile = path.join(dir, 'edge.json');
    fs.writeFileSync(
      presetFile,
      JSON.stringify({
        assistantDomains: ['https://chat.example.org:8443/room'],
        allowedDomains: ['http://docs.example.org:3000/guide'],
        dailyLimitMinutes: null,
        curfew: { enabled: true, weekdayStart: 'not-a-time', end: '07:00' },
      }),
      'utf8',
    );

    const loaded = loadExternalLocalPreset({ VIGIL_PRESET_FILE: presetFile }, path.join(dir, 'missing.json'));
    expect(loaded.available).toBe(true);
    expect(loaded.assistantDomains).toEqual(['chat.example.org']);
    expect(loaded.allowedDomains).toEqual(['docs.example.org']);
    expect(loaded.dailyLimitMinutes).toBeUndefined();
    expect(loaded.curfew).toEqual({ enabled: true, end: '07:00' });
  });
});

describe('P0.2 & P1.1 TrustStore DPAPI bridgeToken and offline discipline verification', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('offline discipline needs a valid pulse, both clocks, one exact target and a matching revocation', () => {
    const dir = createTempDir('vigil-discipline-');
    dirs.push(dir);
    const file = path.join(dir,'vault');
    const safe = createMockSafeStorage();
    const store = new TrustStore(file,safe);
    const keys = crypto.generateKeyPairSync('ec',{namedCurve:'prime256v1'});
    store.pinAuthority(keys.publicKey.export({type:'spki',format:'pem'}).toString(),'external_pa');
    const start = Date.now();
    const mono = Number(process.hrtime.bigint()/1000000n);
    const pulse = (at:number,revoke='',target='docs.example.org') => {
      const body = ['discipline1',at,'digest',target,10,revoke].join(':');
      return body + ':' + crypto.sign('sha256',Buffer.from(body),{key:keys.privateKey,dsaEncoding:'ieee-p1363'}).toString('base64');
    };
    expect(store.disciplineStatus('digest')).toBeUndefined();
    const token = pulse(start);
    store.receivePulse(token,'digest',[],start);
    expect(store.disciplineStatus('other')).toBeUndefined();
    const window = COMPANION_ONLINE_WINDOW_MS;
    expect(window).toBe(30_000);
    expect(store.disciplineStatus('digest',start+120000,mono+1000)?.offline).toBe(false);
    expect(store.disciplineStatus('digest',start+window-1,mono+window*2)?.offline).toBe(false);
    store.receivePulse(token,'digest',[],start+window+1);
    expect(store.disciplineStatus('digest',start+window,mono+window*2)?.offline).toBe(true);
    expect(()=>store.confirmDiscipline('other.org','digest',start+window,mono+window*2)).toThrow();
    store.confirmDiscipline('docs.example.org','digest',start+window,mono+window*2);
    const id = store.data.emergency.requestId;
    const restored = new TrustStore(file,safe);
    expect(restored.data.disciplineReports).toHaveLength(1);
    expect(restored.disciplineStatus('digest',start+61000)?.target).toBe('');
    restored.receivePulse(pulse(start+62000),'digest',[],start+62000);
    expect(restored.data.emergency.phase).toBe('approved');
    restored.receivePulse(pulse(start+63000,'SELF-'+crypto.randomUUID()),'digest',[],start+63000);
    expect(restored.data.emergency.phase).toBe('approved');
    restored.receivePulse(pulse(start+64000,id),'digest',[],start+64000);
    expect(restored.data.emergency.phase).toBe('denied');
    restored.receivePulse('invalid','digest',[],start+65000);
    expect(restored.disciplineStatus('digest',start+150000,mono+150000)).toBeUndefined();
  });

  it('encrypts bridgeToken with DPAPI vault and survives reload', () => {
    const dir = createTempDir('vigil-vault-');
    dirs.push(dir);
    const vaultPath = path.join(dir, 'trust-vault.dat');
    const mockSafe = createMockSafeStorage();
    const store = new TrustStore(vaultPath, mockSafe);
    const token1 = store.getOrCreateBridgeToken();
    expect(token1).toMatch(/^[a-f0-9]{64}$/);
    expect(store.getOrCreateBridgeToken()).toBe(token1);
    const rawDisk = fs.readFileSync(vaultPath);
    expect(rawDisk.subarray(0, 4).toString('ascii')).toBe('DPV1');
    expect(rawDisk.toString('utf8')).not.toContain(token1);
    const reloaded = new TrustStore(vaultPath, mockSafe);
    expect(reloaded.getOrCreateBridgeToken()).toBe(token1);
  });

  it('preserves DPAPI vault on transient safeStorage outage, enforces recovery & revoke integrity', () => {
    const dir = createTempDir('vigil-vault-lock-');
    dirs.push(dir);
    const vaultPath = path.join(dir, 'trust-vault.dat');
    const mockSafe = createMockSafeStorage();

    const store = new TrustStore(vaultPath, mockSafe);
    const token = store.getOrCreateBridgeToken();
    const { publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    store.pinAuthority(pubPem, 'server');
    const diskBefore = fs.readFileSync(vaultPath);

    // Reload when safeStorage is temporarily unavailable -> vaultLocked prevents overwriting disk file
    const lockedStore = new TrustStore(vaultPath, {
      isEncryptionAvailable: () => false,
      encryptString: () => Buffer.alloc(0),
      decryptString: () => '',
    });
    expect(lockedStore.isVaultLocked()).toBe(true);
    lockedStore.save();
    expect(fs.readFileSync(vaultPath).equals(diskBefore)).toBe(true);

    // Reload normally and verify recovery challenge sync, non-leaking confirm error, and guardian revoke
    const normal = new TrustStore(vaultPath, mockSafe);
    expect(normal.getOrCreateBridgeToken()).toBe(token);
    const srvChallenge = `aabbccdd1122334455667788:${computePublicKeyFingerprint(pubPem)}`;
    normal.setLocalRecoveryChallenge(srvChallenge, 'digest123');
    expect(normal.data.recovery.challenge).toBe(srvChallenge);

    // confirmLocalRecovery72h must not leak expectedTail
    const candidatePair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const candDer = candidatePair.publicKey.export({ type: 'spki', format: 'der' });
    const candPem = candidatePair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const candFp = computePublicKeyFingerprint(candPem);
    const body = `handover1:${srvChallenge}:${candDer.toString('base64')}`;
    const sig = crypto
      .sign('sha256', Buffer.from(body, 'utf8'), { key: candidatePair.privateKey, dsaEncoding: 'ieee-p1363' })
      .toString('base64');
    const inspected = normal.inspectLocalHandover(`${body}:${sig}`);
    expect(inspected?.step).toBe('review');
    const badConfirm = normal.confirmLocalRecovery72h('00000000');
    expect(badConfirm.ok).toBe(false);
    expect(badConfirm.error).not.toContain(candFp.slice(-8));

    // Confirm with valid tail -> invalid veto1 token at/after unlocksAt must return false and NEVER promote key
    expect(normal.confirmLocalRecovery72h(candFp.slice(-8), 1_000_000).ok).toBe(true);
    const pastUnlock = normal.data.recovery.unlocksAt + 60_000;
    expect(normal.vetoLocalRecovery(`veto1:${srvChallenge}:${candFp}:invalidSig`, pastUnlock)).toBe(false);
    expect(normal.data.recovery.step).toBe('pending_72h');
    expect(normal.data.activeFingerprint).toBe(computePublicKeyFingerprint(pubPem));

    // Guardian revoke1:all clears emergency with decidedBy='guardian' and does NOT queue user-cancel alert
    normal.startLocalEmergency('urgent', undefined, 'steam.exe');
    const noticesBefore = normal.data.pendingNotices.length;
    expect(normal.applyLocalRevoke('all', 1700000100, 'revoke1:all:1700000100:sig')).toBe(true);
    expect(normal.data.emergency.phase).toBe('idle');
    expect(normal.data.emergency.decidedBy).toBe('guardian');
    expect(normal.data.pendingNotices.length).toBe(noticesBefore);
    // Replaying exact same revoke token returns false
    expect(normal.applyLocalRevoke('all', 1700000100, 'revoke1:all:1700000100:sig')).toBe(false);
  });


  it('clears DesktopRelayClient outbox on server/token change and stop()', () => {
    const relay = new DesktopRelayClient();
    relay.sendAlert('a1', 'hello');
    expect((relay as any).outbox).toHaveLength(1);
    relay.configure('', '');
    expect((relay as any).outbox).toHaveLength(0);
    relay.sendAlert('a2', 'hello2');
    expect((relay as any).outbox).toHaveLength(1);
    relay.stop();
    expect((relay as any).outbox).toHaveLength(0);
  });
});

describe('P1.3 Privacy Protection Mode', () => {
  it('extracts registrable top-level hostname and strips paths, queries, and deep subdomains', () => {
    expect(extractRegistrableHost('https://sub.docs.github.com/org/private-repo?token=secret#line10')).toBe(
      'github.com',
    );
    expect(extractRegistrableHost('https://portal.uni.edu.cn/grades/2026?sid=999')).toBe('uni.edu.cn');
    expect(extractRegistrableHost('https://news.bbc.co.uk/world/story?id=42')).toBe('bbc.co.uk');
    expect(extractRegistrableHost('http://127.0.0.1:47820/api/state?debug=1')).toBe('127.0.0.1');
  });

  it('strips window titles, URL paths, and query strings from heartbeats and relay payloads', () => {
    const sensitiveTitle = 'Confidential Salary Spreadsheet - Q4.xlsx';
    const sensitiveUrl = 'https://mail.internal.example.com/inbox/msg/999?token=topsecret';

    const sanitizedHeartbeat = sanitizeTelemetryForPrivacy(
      {
        activeProcess: 'C:\\Program Files\\Chrome\\chrome.exe',
        activeUrl: sensitiveUrl,
        activeWindowTitle: sensitiveTitle,
        windowTitle: sensitiveTitle,
        extensionConnected: true,
        desktopWatcherReady: true,
      },
      true,
    );

    expect(sanitizedHeartbeat.activeProcess).toBe('chrome');
    expect(sanitizedHeartbeat.activeUrl).toBe('example.com');
    const serializedHeartbeat = JSON.stringify(sanitizedHeartbeat);
    expect(serializedHeartbeat).not.toContain(sensitiveTitle);
    expect(serializedHeartbeat).not.toContain('/inbox');
    expect(serializedHeartbeat).not.toContain('topsecret');

    // Relay client sanitizes outbound frames when privacyMode is enabled
    const relay = new DesktopRelayClient();
    relay.setPrivacyMode(true);
    relay.sendAlert('a1', `Blocked ${sensitiveUrl}`, {
      windowTitle: sensitiveTitle,
      url: sensitiveUrl,
      path: '/inbox/msg/999',
      query: 'token=topsecret',
    });
    relay.sendChat('c1', `Need access to ${sensitiveUrl}`, 'chrome.exe', {
      windowTitle: sensitiveTitle,
      url: sensitiveUrl,
    });

    const outbox = (relay as any).outbox as string[];
    expect(outbox).toHaveLength(2);
    for (const rawFrame of outbox) {
      expect(rawFrame).not.toContain(sensitiveTitle);
      expect(rawFrame).not.toContain('/inbox');
      expect(rawFrame).not.toContain('topsecret');
      expect(rawFrame).toContain('example.com');
    }

    const directPayload = sanitizeOutboundPayload(
      {
        type: 'event',
        title: sensitiveTitle,
        activeUrl: sensitiveUrl,
        app: 'Code.exe',
      },
      true,
    );
    expect(directPayload.title).toBeUndefined();
    expect(directPayload.activeUrl).toBe('example.com');
    expect(directPayload.app).toBe('code');
  });

  it('keeps local DesktopEnforcer allowedTitles evaluation working with full local window title', () => {
    const policy = makeMockPolicy({
      dailyLimitMinutes: 0,
      allowedTitles: ['Linear Algebra Lecture Notes'],
    });
    const localTitle = 'Linear Algebra Lecture Notes - Chapter 3.pdf - Google Chrome';

    // Local evaluation receives full local windowTitle and matches allowed_titles
    const allowedResult = evaluatePolicyDesktop(policy as any, {
      processName: 'chrome',
      windowTitle: localTitle,
      minuteOfDay: 14 * 60,
      dayOfWeek: 2,
      nowMs: Date.now(),
    });
    expect(allowedResult.verdict).toBe('ALLOW');
    expect(allowedResult.matchedRule).toBe('allowed_titles:Linear Algebra Lecture Notes');

    // Outbound telemetry for the exact same foreground window strips the title when privacyMode is on
    const outbound = sanitizeTelemetryForPrivacy(
      {
        activeProcess: 'chrome',
        activeUrl: 'https://docs.study.example/linear-algebra/ch3?token=abc',
        activeWindowTitle: localTitle,
        extensionConnected: true,
        desktopWatcherReady: true,
      },
      true,
    );
    expect(JSON.stringify(outbound)).not.toContain('Linear Algebra');
    expect(JSON.stringify(outbound)).not.toContain('token=abc');
    expect(outbound.activeUrl).toBe('study.example');

    const blockedResult = evaluatePolicyDesktop(policy as any, {
      processName: 'chrome',
      windowTitle: 'Random Entertainment Stream',
      url: 'distract.example',
      minuteOfDay: 14 * 60,
      dayOfWeek: 2,
      nowMs: Date.now(),
    });
    expect(blockedResult.verdict).toBe('SHIELD');
  });
});

describe('Hush-inspired process matching & OS recovery exemptions', () => {
  it('normalizes .exe and paths in both allowed and blacklist patterns without empty-string wildcard bugs', () => {
    expect(matchesAllowedProcess('code', 'Code.exe')).toBe(true);
    expect(matchesAllowedProcess('antigravity.exe', 'C:\\Apps\\Antigravity.exe')).toBe(true);
    expect(matchesAllowedProcess('python3', 'python*')).toBe(true);
    expect(matchesAllowedProcess('steam', '')).toBe(false);

    expect(matchesBlockedPattern('steam', 'Steam.exe')).toBe(true);
    expect(matchesBlockedPattern('discord', '  ')).toBe(false);
    expect(matchesBlockedPattern('notepad', '')).toBe(false);

    const blacklistPolicy = makeMockPolicy({
      mode: 'blacklist',
      patterns: ['Steam.exe', '', '  '],
      dailyLimitMinutes: 0,
    });
    const steamRes = evaluatePolicyDesktop(blacklistPolicy as any, {
      processName: 'steam',
      minuteOfDay: 14 * 60,
      dayOfWeek: 2,
      nowMs: Date.now(),
    });
    expect(steamRes.verdict).toBe('SHIELD');
    expect(steamRes.matchedRule).toBe('blacklist_hit');

    const notepadRes = evaluatePolicyDesktop(blacklistPolicy as any, {
      processName: 'notepad',
      minuteOfDay: 14 * 60,
      dayOfWeek: 2,
      nowMs: Date.now(),
    });
    expect(notepadRes.verdict).toBe('ALLOW');
  });

  it('always exempts Task Manager and System Settings even during strict curfew', () => {
    const curfewPolicy = makeMockPolicy({
      mode: 'whitelist',
      allowed: [],
      dailyLimitMinutes: 0,
      curfew: { enabled: true, weekdayStart: '22:00', weekendStart: '22:00', end: '07:00' },
    });

    for (const proc of ['taskmgr', 'TaskMgr.exe', 'systemsettings', 'explorer', 'snippingtool', 'screenclippinghost']) {
      const res = evaluatePolicyDesktop(curfewPolicy as any, {
        processName: proc,
        minuteOfDay: 23 * 60 + 30,
        dayOfWeek: 3,
        nowMs: Date.now(),
      });
      expect(res.verdict).toBe('ALLOW');
      expect(res.matchedRule).toBe('system_protected');
    }
  });
});

function createSignedSnapshot(
  keyPair: crypto.KeyPairKeyObjectResult,
  opts?: {
    revision?: number;
    onboardingDone?: boolean;
    emergency?: any;
    emergencyDecisionToken?: string;
    authorityMode?: 'server' | 'external_pa';
    policyOverrides?: Record<string, unknown>;
  },
): VerifiedServerSnapshot {
  const policy = makeMockPolicy(opts?.policyOverrides);
  const revision = opts?.revision ?? 1;
  const payload = JSON.stringify({ revision, policy });
  const digest = crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
  const signature = crypto
    .sign('sha256', Buffer.from(payload, 'utf8'), { key: keyPair.privateKey, dsaEncoding: 'ieee-p1363' })
    .toString('base64');
  const pubPem = keyPair.publicKey.export({ type: 'spki', format: 'pem' }).toString().trim();
  const fp = computePublicKeyFingerprint(pubPem);
  return {
    serverFingerprint: fp,
    serverPublicKeyPem: pubPem,
    authorityMode: opts?.authorityMode ?? 'server',
    agentName: 'Vigil Helper',
    onboardingDone: opts?.onboardingDone ?? true,
    policy: policy as any,
    signedPolicy: {
      payload,
      digest,
      signature,
      fingerprint: fp,
      signedAt: Date.now(),
      revision,
      verified: true,
    },
    activeGrant: null,
    bonusGrant: null,
    tempGrants: [],
    curfewPassActive: false,
    curfewPassUntil: 0,
    emergency: opts?.emergency ?? {
      phase: 'idle',
      requestId: '',
      startedAt: 0,
      waitEndsAt: 0,
      releaseEndsAt: 0,
      reason: '',
    },
    emergencyDecisionToken: opts?.emergencyDecisionToken,
    messages: [],
    auditLog: [],
    recovery: {
      step: 'idle',
      challenge: '',
      candidateFingerprint: '',
      candidatePublicKeyPem: '',
      packageText: '',
      policyDigest: '',
      unlocksAt: 0,
      history: [],
    },
    sessions: [],
    stats: {
      todayFocusMinutes: 0,
      todayRounds: 0,
      streakDays: 0,
      trustScore: 100,
      blockedAttemptsToday: 0,
    },
    devices: [],
  };
}

function createFakeLocalServer() {
  return {
    wipeData: async () => {},
    stop: () => {},
    ensureStarted: async () => ({ url: 'http://127.0.0.1:47820' }),
    getServerUrl: () => 'http://127.0.0.1:47820',
    getPairingCodeFromDisk: () => undefined,
    getAdminTokenFromDisk: () => undefined,
  } as any;
}

describe('Round 2 Security & Reliability Fixes (C7, C3, C9, H10, M8, M11, M12, M14)', () => {
  const dirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    while (dirs.length > 0) {
      const dir = dirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('C7: resolveSafeDevUrl disables VIGIL_DEV_URL in packaged apps and enforces loopback HTTP(S) in dev', () => {
    expect(resolveSafeDevUrl(true, 'http://127.0.0.1:4173')).toBeNull();
    expect(resolveSafeDevUrl(true, 'http://localhost:4173')).toBeNull();
    expect(resolveSafeDevUrl(true, 'https://evil.example')).toBeNull();

    expect(resolveSafeDevUrl(false, 'http://127.0.0.1:4173/')).toBe('http://127.0.0.1:4173');
    expect(resolveSafeDevUrl(false, 'http://localhost:4173')).toBe('http://localhost:4173');
    expect(resolveSafeDevUrl(false, 'http://[::1]:4173')).toBe('http://[::1]:4173');
    expect(resolveSafeDevUrl(false, 'https://evil.example')).toBeNull();
    expect(resolveSafeDevUrl(false, 'file:///C:/evil.html')).toBeNull();
    expect(resolveSafeDevUrl(false, 'javascript:alert(1)')).toBeNull();
    expect(resolveSafeDevUrl(false, '')).toBeNull();
  });

  it('C3: rejects unsigned server emergency approval, blocks onboardingDone downgrade, and rejects unpinned snapshots', async () => {
    const dir = createTempDir('vigil-c3-');
    dirs.push(dir);
    const keyPair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pubPem = keyPair.publicKey.export({ type: 'spki', format: 'pem' }).toString().trim();

    const sync = new SyncEngine(createFakeLocalServer(), {
      userDataDir: dir,
      safeStorage: createMockSafeStorage(),
    });

    // Without a pinned key, verifyAndSanitizeSnapshot MUST NOT fall back to snap.serverPublicKeyPem
    const unpinnedSnap = createSignedSnapshot(keyPair, { revision: 1 });
    expect((sync as any).applyVerifiedSnapshot(unpinnedSnap)).toBe(false);

    // Pin authority and apply a valid onboarded snapshot
    sync.trustStore.pinAuthority(pubPem, 'external_pa');
    const validSnap = createSignedSnapshot(keyPair, { revision: 2, onboardingDone: true });
    expect((sync as any).applyVerifiedSnapshot(validSnap)).toBe(true);
    expect(sync.getSnapshot()?.onboardingDone).toBe(true);
    expect(sync.trustStore.data.onboardingDone).toBe(true);

    // Malicious server injects unsigned emergency.phase = 'approved', authorityMode = 'server', onboardingDone = false
    const forgedSnap = createSignedSnapshot(keyPair, {
      revision: 3,
      onboardingDone: false,
      authorityMode: 'server',
      emergency: {
        phase: 'approved',
        requestId: 'EMG-FORGED',
        startedAt: Date.now() - 1000,
        waitEndsAt: Date.now(),
        releaseEndsAt: Date.now() + 30 * 60_000,
        reason: 'forged bypass',
        decidedBy: 'guardian',
      },
    });
    expect((sync as any).applyVerifiedSnapshot(forgedSnap)).toBe(true);
    const merged = sync.getSnapshot()!;
    expect(merged.emergency.phase).toBe('idle');
    expect(merged.authorityMode).toBe('external_pa');
    expect(merged.onboardingDone).toBe(true);

    // Legitimate local emergency + signed emergency2: approve verdict works cleanly
    const em = sync.trustStore.startLocalEmergency('real emergency', undefined, '*');
    const endSec = Math.floor(Date.now() / 1000) + 1200;
    const body = ['emergency2',em.requestId,em.target,'approve',Date.now(),endSec*1000].join(':');
    const sig = crypto
      .sign('sha256', Buffer.from(body, 'utf8'), { key: keyPair.privateKey, dsaEncoding: 'ieee-p1363' })
      .toString('base64');
    const signedApproveSnap = createSignedSnapshot(keyPair, {
      revision: 4,
      onboardingDone: true,
      emergencyDecisionToken: `${body}:${sig}`,
    });
    expect((sync as any).applyVerifiedSnapshot(signedApproveSnap)).toBe(true);
    expect(sync.getSnapshot()?.emergency.phase).toBe('approved');
    expect(sync.getSnapshot()?.emergency.decidedBy).toBe('guardian');

    // Explicit reset is blocked while protected unless a valid signed quit1 token is provided
    (sync as any).snapshot.agentBrain = { localGuardian: true };
    (sync as any).snapshot.discipline = { at: Date.now(), offline: false, target: '', minutes: 15, pending: 0 };
    await expect(sync.resetToCleanInitial()).rejects.toThrow(/退出令/);
    const quitEndSec = Math.floor((Date.now() + 10 * 60_000) / 1000);
    const quitBody = `quit1:${quitEndSec}`;
    const quitSig = crypto
      .sign('sha256', Buffer.from(quitBody, 'utf8'), { key: keyPair.privateKey, dsaEncoding: 'ieee-p1363' })
      .toString('base64');
    await sync.resetToCleanInitial({ quitToken: `${quitBody}:${quitSig}` });
    expect(sync.getSettings().onboardingDone).toBe(false);
    expect(sync.trustStore.data.onboardingDone).toBe(false);
    sync.stop();
  });

  it('C9: enforces monotonic date guard, rejects DPAPI plaintext replacement, guards countdown clock jumps, and verifies cold-start retainedRulesSnapshot', () => {
    const dir = createTempDir('vigil-c9-');
    dirs.push(dir);
    const vaultPath = path.join(dir, 'trust-vault.dat');
    const mockSafe = createMockSafeStorage();

    // 1. Monotonic date guard: rolling clock backward must NEVER reset graceUsedToday or daily usage
    const store = new TrustStore(vaultPath, mockSafe);
    store.ensureUsageDate('2099-04-10');
    expect(store.data.dailyUsage.date).toBe('2099-04-10');
    store.data.dailyUsage.graceUsedToday = 2;
    store.data.dailyUsage.legacySeconds = 900;
    store.ensureUsageDate('2099-04-09');
    expect(store.data.dailyUsage.date).toBe('2099-04-10');
    expect(store.data.dailyUsage.graceUsedToday).toBe(2);
    expect(store.data.dailyUsage.legacySeconds).toBe(900);
    // Advancing to a strictly newer ISO date resets cleanly
    store.ensureUsageDate('2099-04-11');
    expect(store.data.dailyUsage.date).toBe('2099-04-11');
    expect(store.data.dailyUsage.graceUsedToday).toBe(0);
    expect(store.data.dailyUsage.legacySeconds).toBe(0);

    // 2. DPAPI plaintext replacement rejection once .dpapi-enforced marker exists
    const token = store.getOrCreateBridgeToken();
    expect(fs.existsSync(`${vaultPath}.dpapi-enforced`)).toBe(true);
    fs.writeFileSync(
      vaultPath,
      JSON.stringify({
        version: 1,
        bridgeToken: 'f'.repeat(64),
        dailyUsage: { date: '2026-04-11', graceUsedToday: 0, groupSeconds: {}, legacySeconds: 0 },
      }),
      'utf8',
    );
    const tamperedReload = new TrustStore(vaultPath, mockSafe);
    expect(tamperedReload.isVaultLocked()).toBe(true);
    expect(tamperedReload.data.bridgeToken).toBe('');
    expect(tamperedReload.data.bridgeToken).not.toBe('f'.repeat(64));

    // Legacy plaintext migration (when no .dpapi-enforced marker exists) still works cleanly
    const legacyDir = createTempDir('vigil-c9-legacy-');
    dirs.push(legacyDir);
    const legacyVault = path.join(legacyDir, 'trust-vault.dat');
    fs.writeFileSync(legacyVault, JSON.stringify({ version: 1, bridgeToken: token }), 'utf8');
    const migrated = new TrustStore(legacyVault, mockSafe);
    expect(migrated.isVaultLocked()).toBe(false);
    expect(migrated.data.bridgeToken).toBe(token);
    migrated.save();
    expect(fs.readFileSync(legacyVault).subarray(0, 4).toString('ascii')).toBe('DPV1');
    expect(fs.existsSync(`${legacyVault}.dpapi-enforced`)).toBe(true);

    // 3. Monotonic countdown protection against forward Date.now() jumps (while explicit nowMs still works)
    const clockDir = createTempDir('vigil-c9-clock-');
    dirs.push(clockDir);
    const clockStore = new TrustStore(path.join(clockDir, 'trust-vault.dat'), mockSafe);
    const realNow = Date.now();
    const dateSpy = vi.spyOn(Date, 'now').mockReturnValue(realNow);
    clockStore.startLocalEmergency('clock jump test', undefined, 'steam.exe');
    // Jump wall clock +120s without advancing hrtime
    dateSpy.mockReturnValue(realNow + 120_000);
    expect(clockStore.advanceLocalEmergency()).toBe(false);
    expect(clockStore.data.emergency.phase).toBe('waiting');
    // No signed receipt means no deadline, including on a simulated clock.
    expect(clockStore.advanceLocalEmergency(realNow + 61_000)).toBe(false);
    expect(clockStore.data.emergency.phase).toBe('waiting');

    const signer = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    clockStore.pinAuthority(signer.publicKey.export({type:'spki',format:'pem'}).toString(),'external_pa');
    const emg = clockStore.data.emergency;
    const signed = (decision:string, at:number, target='steam.exe') => {
      const text = ['emergency2',emg.requestId,target,decision,at,0].join(':');
      return text + ':' + crypto.sign('sha256',Buffer.from(text),{key:signer.privateKey,dsaEncoding:'ieee-p1363'}).toString('base64');
    };
    const start = realNow + 62000;
    expect(clockStore.applySignedEmergencyVerdict(signed('receive',start,'other.exe'),start)).toBe(false);
    expect(clockStore.applySignedEmergencyVerdict(signed('receive',start),start)).toBe(true);
    expect(clockStore.applySignedEmergencyVerdict(signed('receive',start+500),start+500)).toBe(false);
    expect(clockStore.advanceLocalEmergency(start+59999)).toBe(false);
    expect(clockStore.advanceLocalEmergency(start+60000)).toBe(true);
    expect(emg.phase).toBe('auto_released');
    expect(clockStore.applySignedEmergencyVerdict(signed('deny',start+61000),start+63000)).toBe(false);
    expect(clockStore.applySignedEmergencyVerdict(signed('deny',start+58000),start+63000)).toBe(true);
    expect(emg.phase).toBe('denied');

    // 72h recovery forward clock jump is also blocked without monotonic elapsed time
    const origRecKey = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const candRecKey = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    clockStore.pinAuthority(origRecKey.publicKey.export({ type: 'spki', format: 'pem' }).toString(), 'external_pa');
    const recChal = clockStore.beginLocalRecoveryChallenge().challenge;
    const candDer = candRecKey.publicKey.export({ type: 'spki', format: 'der' });
    const candPem = candRecKey.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const candFp = computePublicKeyFingerprint(candPem);
    const pkgBody = `handover1:${recChal}:${candDer.toString('base64')}`;
    const pkgSig = crypto
      .sign('sha256', Buffer.from(pkgBody, 'utf8'), { key: candRecKey.privateKey, dsaEncoding: 'ieee-p1363' })
      .toString('base64');
    expect(clockStore.inspectLocalHandover(`${pkgBody}:${pkgSig}`)?.step).toBe('review');
    dateSpy.mockReturnValue(realNow);
    expect(clockStore.confirmLocalRecovery72h(candFp.slice(-8)).ok).toBe(true);
    // Jump Date.now() +80 hours without advancing hrtime -> must NOT promote
    dateSpy.mockReturnValue(realNow + 80 * 3600 * 1000);
    expect(clockStore.advanceLocalRecovery()).toBe(false);
    expect(clockStore.data.recovery.step).toBe('pending_72h');
    // Explicit simulated nowMs past 72h promotes cleanly
    expect(clockStore.advanceLocalRecovery(realNow + 73 * 3600 * 1000)).toBe(true);
    expect(clockStore.data.recovery.step).toBe('completed');
    expect(clockStore.data.activeFingerprint).toBe(candFp);
    dateSpy.mockRestore();

    // 4. Cold-start retainedRulesSnapshot validation
    const coldDir = createTempDir('vigil-c9-cold-');
    dirs.push(coldDir);
    const oldKey = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const newKey = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const oldPubPem = oldKey.publicKey.export({ type: 'spki', format: 'pem' }).toString().trim();
    const newPubPem = newKey.publicKey.export({ type: 'spki', format: 'pem' }).toString().trim();
    fs.writeFileSync(
      path.join(coldDir, 'device-config.json'),
      JSON.stringify({
        connectionMode: 'remote',
        serverUrl: 'http://127.0.0.1:47820',
        deviceId: 'dev1',
        deviceToken: 'tok1',
        serverPublicKeyPem: newPubPem,
        serverFingerprint: computePublicKeyFingerprint(newPubPem),
        onboardingDone: true,
      }),
      'utf8',
    );
    const coldVault = new TrustStore(path.join(coldDir, 'trust-vault.dat'), mockSafe);
    coldVault.pinAuthority(oldPubPem, 'external_pa');
    const tamperedRetained = createSignedSnapshot(oldKey, { revision: 5 });
    tamperedRetained.signedPolicy.signature = Buffer.from('bad-sig').toString('base64');
    coldVault.data.retainedRulesSnapshot = tamperedRetained;
    coldVault.data.retainedRulesPublicKeyPem = oldPubPem;
    coldVault.save();

    const rejectedSync = new SyncEngine(createFakeLocalServer(), {
      userDataDir: coldDir,
      safeStorage: mockSafe,
    });
    expect(rejectedSync.getSnapshot()).toBeNull();
    expect(rejectedSync.signatureValid).toBe(false);
    rejectedSync.stop();

    // Validly signed retainedRulesSnapshot is hydrated, with old temporary unlocks stripped
    const validRetained = createSignedSnapshot(oldKey, { revision: 5 });
    validRetained.curfewPassActive = true;
    validRetained.curfewPassUntil = Date.now() + 60_000;
    coldVault.data.retainedRulesSnapshot = validRetained;
    coldVault.save();

    const okSync = new SyncEngine(createFakeLocalServer(), {
      userDataDir: coldDir,
      safeStorage: mockSafe,
    });
    expect(okSync.getSnapshot()).not.toBeNull();
    expect(okSync.signatureValid).toBe(true);
    expect(okSync.getSnapshot()?.curfewPassActive).toBe(false);
    expect(okSync.getSnapshot()).not.toHaveProperty('legacyUnlocked');
    okSync.stop();
  });

  it('H10: recoveryAction strictly allowlists actions and rejects path traversal & missing veto1 tokens', async () => {
    const dir = createTempDir('vigil-h10-');
    dirs.push(dir);
    const sync = new SyncEngine(createFakeLocalServer(), {
      userDataDir: dir,
      safeStorage: createMockSafeStorage(),
    });

    expect(ALLOWED_RECOVERY_ACTIONS.has('challenge')).toBe(true);
    expect(ALLOWED_RECOVERY_ACTIONS.has('../policy/update' as any)).toBe(false);

    await expect(sync.recoveryAction('../policy/update')).rejects.toThrow(/非法接续操作/);
    await expect(sync.recoveryAction('../../admin/owner-recovery')).rejects.toThrow(/非法接续操作/);
    await expect(sync.recoveryAction('')).rejects.toThrow(/非法接续操作/);
    await expect(sync.recoveryAction('unknown')).rejects.toThrow(/非法接续操作/);

    // Veto without signed veto1: token is rejected immediately
    await expect(sync.recoveryAction('veto', {})).rejects.toThrow(/veto1/);
    await expect(sync.recoveryAction('veto', { token: 'not-a-veto-token' })).rejects.toThrow(/veto1/);
    sync.stop();
  });

  it('M8: TrustStore.save() skips redundant DPAPI disk writes when payload is identical and throttles sub-5s ticks', () => {
    const dir = createTempDir('vigil-m8-');
    dirs.push(dir);
    const vaultPath = path.join(dir, 'trust-vault.dat');
    const baseSafe = createMockSafeStorage();
    let encryptCalls = 0;
    const countedSafe: SafeStorageLike = {
      isEncryptionAvailable: () => true,
      encryptString: (plainText: string) => {
        encryptCalls += 1;
        return baseSafe.encryptString(plainText);
      },
      decryptString: (encrypted: Buffer) => baseSafe.decryptString(encrypted),
    };

    const store = new TrustStore(vaultPath, countedSafe);
    store.getOrCreateBridgeToken();
    expect(encryptCalls).toBe(1);

    // Calling save() repeatedly with unchanged data performs zero additional DPAPI encrypts/writes
    store.save();
    store.save();
    store.save();
    expect(encryptCalls).toBe(1);

    // Calling setVerifiedTempGrants / setVerifiedBonusGrant with identical empty values skips disk writes
    store.setVerifiedTempGrants([]);
    store.setVerifiedBonusGrant(null);
    expect(encryptCalls).toBe(1);

    // Sub-5s grant ticks do NOT write on every 1s tick
    store.spendGrant('gr-1', 1);
    store.spendGrant('gr-1', 1);
    store.spendGrant('gr-1', 1);
    expect(encryptCalls).toBe(1);

    // Explicit flush on expiry/stop writes immediately
    store.spendGrant('gr-1', 1, true);
    expect(encryptCalls).toBe(2);
  });

  it('M11: privacy.ts redacts file/ftp/mailto, CJK-adjacent bare domains, arrays, reason, taskName, and hostname', async () => {
    expect(stripUrlsInText('访问github.com/secret/repo时请小心')).toBe('访问github.com时请小心');
    expect(stripUrlsInText('查看https://sub.docs.example.com/private/doc?token=xyz时')).toBe(
      '查看example.com时',
    );
    expect(stripUrlsInText('本地文件 file:///C:/Users/Alice/salary.xlsx 勿发')).toBe(
      '本地文件 [redacted-url] 勿发',
    );
    expect(stripUrlsInText('下载 ftp://user:pass@files.corp.example.com/db.zip')).toBe(
      '下载 [redacted-url]',
    );
    expect(stripUrlsInText('联系 mailto:ceo@corp.example.com?subject=secret')).toBe(
      '联系 [redacted-email]',
    );
    expect(stripUrlsInText('路径 C:\\Users\\Alice\\secret.docx 已保存')).toBe(
      '路径 [redacted-path] 已保存',
    );

    const sanitized = sanitizeOutboundPayload(
      {
        type: 'event',
        hostname: 'ALICE-WORKSTATION-99',
        deviceName: 'Alice-Laptop',
        reason: '急需打开github.com/org/private-repo和file:///C:/secret.txt',
        taskName: '整理 https://docs.corp.example.com/q4/payroll?k=1',
        items: [
          '访问sub.internal.example.com/admin/panel时',
          {
            windowTitle: 'Secret Title',
            url: 'https://mail.internal.example.com/inbox/1',
            reason: '联系 mailto:alice@example.com',
          },
        ],
      },
      true,
    );

    expect(sanitized.hostname).toBe('VIGIL Desktop');
    expect(sanitized.deviceName).toBe('VIGIL Desktop');
    expect(sanitized.reason).toBe('急需打开github.com和[redacted-url]');
    expect(sanitized.taskName).toBe('整理 example.com');
    expect((sanitized.items as any[])[0]).toBe('访问example.com时');
    expect((sanitized.items as any[])[1]).toEqual({
      url: 'example.com',
      reason: '联系 [redacted-email]',
    });

    const helloSanitized = sanitizeOutboundPayload(
      { type: 'hello', name: 'ALICE-SECRET-PC', client: 'vigil-desktop' },
      true,
    );
    expect(helloSanitized.name).toBe('VIGIL Desktop');

    // SyncEngine sanitizes startEmergency.reason and completeFocusRound.taskName when privacyMode is on
    const dir = createTempDir('vigil-m11-');
    dirs.push(dir);
    const keyPair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pubPem = keyPair.publicKey.export({ type: 'spki', format: 'pem' }).toString().trim();
    const sync = new SyncEngine(createFakeLocalServer(), {
      userDataDir: dir,
      safeStorage: createMockSafeStorage(),
    });
    sync.trustStore.pinAuthority(pubPem, 'server');
    sync.saveSettings({
      connectionMode: 'remote',
      serverUrl: 'http://127.0.0.1:47820',
      deviceToken: 'tok1',
      privacyMode: true,
    });
    const sentBodies: any[] = [];
    vi.spyOn(sync as any, 'requestJson').mockImplementation(async (apiPath: unknown, _method: unknown, body: unknown) => {
      sentBodies.push({ apiPath, body });
      return { ok: true, snapshot: createSignedSnapshot(keyPair, { revision: sentBodies.length + 1 }) };
    });

    (sync as any).relayClient.connected = true;
    await sync.startEmergency('急需访问github.com/org/secret-repo处理故障','github.com');
    expect((sync as any).fastPollTimer).not.toBeNull();
    await sync.completeFocusRound(25, '审阅 file:///C:/Users/Alice/payroll.xlsx');

    expect(sentBodies[0].apiPath).toBe('/api/emergency/start');
    expect(sentBodies[0].body.reason).toBe('急需访问github.com处理故障');
    expect(sentBodies[0].body.reason).not.toContain('secret-repo');
    expect(sentBodies[1].apiPath).toBe('/api/focus/complete');
    expect(sentBodies[1].body.taskName).toBe('审阅 [redacted-url]');
    expect(sentBodies[1].body.taskName).not.toContain('payroll');
    sync.stop();
  });

  it('M12: externalPreset rejects UNC and non-local paths before touching filesystem', () => {
    const uncPaths = [
      '\\\\attacker.example\\share\\preset.json',
      '//attacker.example/share/preset.json',
      '\\\\?\\UNC\\attacker.example\\share\\preset.json',
      '\\\\.\\pipe\\vigil',
      'file://attacker.example/share/preset.json',
    ];
    for (const p of uncPaths) {
      expect(isUnsafePresetPath(p)).toBe(true);
    }

    const existsSpy = vi.spyOn(fs, 'existsSync');
    for (const p of uncPaths) {
      const res = loadExternalLocalPreset({ VIGIL_PRESET_FILE: p }, '');
      expect(res.available).toBe(false);
    }
    expect(existsSpy).not.toHaveBeenCalled();
  });

  it('M14: requestGrace() is idempotent while a grace window is active and does not double-charge graceUsedToday', async () => {
    const dir = createTempDir('vigil-m14-');
    dirs.push(dir);
    const keyPair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pubPem = keyPair.publicKey.export({ type: 'spki', format: 'pem' }).toString().trim();
    const sync = new SyncEngine(createFakeLocalServer(), {
      userDataDir: dir,
      safeStorage: createMockSafeStorage(),
    });
    sync.trustStore.pinAuthority(pubPem, 'server');
    const snap = createSignedSnapshot(keyPair, {
      revision: 1,
      onboardingDone: true,
      policyOverrides: { gracePerDay: 3, graceMinutes: 2 },
    });
    expect((sync as any).applyVerifiedSnapshot(snap)).toBe(true);

    const first = await sync.requestGrace();
    expect(first.granted).toBe(true);
    expect(first.graceRemaining).toBe(2);
    expect(sync.trustStore.data.dailyUsage.graceUsedToday).toBe(1);

    // Second call during active grace window returns identical graceEndsAt without incrementing graceUsedToday
    const second = await sync.requestGrace();
    expect(second.granted).toBe(true);
    expect(second.graceEndsAt).toBe(first.graceEndsAt);
    expect(second.graceRemaining).toBe(2);
    expect(sync.trustStore.data.dailyUsage.graceUsedToday).toBe(1);
    sync.stop();
  });
});

describe('Dialogue Audit Fixes (Electron Sync, Relay, Enforcer)', () => {
  const dirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    while (dirs.length > 0) {
      const dir = dirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function setupSyncWithKey() {
    const dir = createTempDir('vigil-dialogue-');
    dirs.push(dir);
    const keyPair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pubPem = keyPair.publicKey.export({ type: 'spki', format: 'pem' }).toString().trim();
    const localServer = createFakeLocalServer();
    const sync = new SyncEngine(localServer, {
      userDataDir: dir,
      safeStorage: createMockSafeStorage(),
    });
    sync.trustStore.pinAuthority(pubPem, 'server');
    return { sync, keyPair, pubPem, localServer };
  }


  it('distinguishes local MCP heartbeats from relay presence in the tray', () => {
    const { sync } = setupSyncWithKey();
    const agentBrain = { localGuardian: true, mode: 'mcp_inbox' };
    Object.assign(sync, {
      serverOnline: true,
      snapshot: { onboardingDone: true, agentBrain, discipline: { offline: false } },
    });
    expect(sync.isAssistantContactVerified()).toBe(true);
    expect(getTrayAssistantStatus(sync, 'Test')).toBe('Test · 外部助手');
    agentBrain.localGuardian = false;
    expect(getTrayAssistantStatus(sync, 'Test')).toBe('外部助手离线 · 仅自律模式');
    sync.stop();
  });

  it('treats localGuardian as contact-verified only with a fresh signed heartbeat and online server', () => {
    const { sync } = setupSyncWithKey();
    Object.assign(sync, {
      serverOnline: true,
      snapshot: { onboardingDone: true, agentBrain: { localGuardian: true } },
    });
    expect(sync.isAssistantContactVerified()).toBe(false);
    (sync as any).snapshot.discipline = { at: Date.now(), offline: false, target: '', minutes: 15, pending: 0 };
    expect(sync.isAssistantContactVerified()).toBe(true);
    (sync as any).snapshot.discipline = { at: Date.now() - 120_000, offline: true, target: '', minutes: 15, pending: 0 };
    expect(sync.isAssistantContactVerified()).toBe(false);
    (sync as any).snapshot.discipline = { at: Date.now(), offline: false, target: '', minutes: 15, pending: 0 };
    sync.serverOnline = false;
    expect(sync.isAssistantContactVerified()).toBe(false);
    sync.serverOnline = true;
    (sync as any).snapshot.agentBrain = { mode: 'unconfigured' };
    (sync as any).snapshot.discipline = undefined;
    expect(sync.isAssistantContactVerified()).toBe(false);
    (sync as any).snapshot.agentBrain = { mode: 'relay', relayOnline: false };
    (sync as any).snapshot.relayPresence = { agentOnline: true };
    expect(sync.isAssistantContactVerified()).toBe(true);
    sync.stop();
  });

  it('does not count an unverified assistant transport as healthy', () => {
    const { sync } = setupSyncWithKey();
    Object.assign(sync, {
      settings: { connectionMode: 'local', deviceToken: 'test' },
      serverOnline: true,
      snapshot: { onboardingDone: true, agentBrain: { localGuardian: true } },
    });
    expect(sync.isServiceHealthy()).toBe(false);
    (sync as any).snapshot.discipline = { at: Date.now(), offline: false, target: '', minutes: 15, pending: 0 };
    expect(sync.isServiceHealthy()).toBe(true);
    sync.stop();
  });

  it('refreshes the local Guardian contact pulse outside the 4-second device heartbeat', async () => {
    const { sync, keyPair } = setupSyncWithKey();
    const at = Date.now();
    const body = ['discipline1', at, 'digest', '', 15, ''].join(':');
    const token = body + ':' + crypto.sign('sha256', Buffer.from(body), { key: keyPair.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64');
    Object.assign(sync, {
      settings: { connectionMode: 'local', deviceToken: 'test' },
      serverOnline: true,
      snapshot: {
        onboardingDone: true,
        agentBrain: { localGuardian: true },
        signedPolicy: { digest: 'digest' },
        policy: { graceUsedToday: 0, legacyUsedMinutes: 0, appGroups: [] },
      },
    });
    (sync as any).requestJson = async (apiPath: string) => {
      expect(apiPath).toBe('/api/guardian/contact');
      return { ok: true, disciplineToken: token, disciplineRevocations: [] };
    };
    await (sync as any).refreshGuardianContact();
    expect(sync.getSnapshot()?.discipline).toMatchObject({ offline: false, at });
    expect(sync.isAssistantContactVerified()).toBe(true);
    sync.stop();
  });


  it('1c. installedApps parses Start Menu, Registry, and UWP entries cleanly', () => {
    expect(extractExeStem('"C:\\Program Files\\Steam\\steam.exe",0')).toBe('steam');
    expect(extractExeStem('C:\\Windows\\System32\\notepad.exe')).toBe('notepad');

    const parsed = parseRawInstalledApps([
      { name: 'Uninstall Steam', exe: 'C:\\Steam\\uninstall.exe', source: 'installed' },
      { name: 'Steam', exe: 'C:\\Steam\\steam.exe', source: 'installed' },
      { name: 'steam', exe: 'C:\\Steam\\steam.exe', source: 'installed' },
      { name: 'Calculator', exe: '', appId: 'Microsoft.WindowsCalculator_8wekyb3d8bbwe!App', source: 'system' },
      { name: 'Windows Terminal', exe: '', appId: 'Microsoft.WindowsTerminal_8wekyb3d8bbwe!App', source: 'system' },
      { name: 'VIGIL', exe: 'C:\\Apps\\VIGIL.exe', source: 'installed' },
    ]);
    expect(parsed.map((a) => a.process)).toEqual(['calculatorapp', 'steam', 'windowsterminal']);
    expect(parsed.find((a) => a.process === 'steam')?.label).toBe('Steam');
    expect(parsed.find((a) => a.process === 'calculatorapp')?.source).toBe('system');

    // Deduplicate identical display labels across different stems (e.g. Tailscale shortcut vs registry icon)
    const dedupedTailscale = parseRawInstalledApps([
      { name: 'Tailscale', exe: 'C:\\Program Files\\Tailscale\\tailscale.exe', source: 'installed', origin: 'registry' },
      { name: 'Tailscale', exe: 'C:\\Program Files\\Tailscale\\tailscale-ipn.exe', source: 'installed', origin: 'shortcut' },
    ]);
    expect(dedupedTailscale).toHaveLength(1);
    expect(dedupedTailscale[0]?.process).toBe('tailscale-ipn');
    expect(dedupedTailscale[0]?.label).toBe('Tailscale');
  });

  it('2. eliminates cross-clock comparisons for pendingChat and streamingReply under desktop/server clock skew', () => {
    const { sync, keyPair } = setupSyncWithKey();
    const initial = createSignedSnapshot(keyPair, { revision: 1 });
    initial.messages = [{ id: 'u-prev', role: 'user', text: 'first', timestamp: Date.now() - 120_000, receipt: 'delivered' }];
    initial.pendingChat = {
      id: 'chat-u-prev',
      userMessageId: 'u-prev',
      text: 'first',
      createdAt: Date.now() - 120_000,
      status: 'waiting',
      delivery: 'delivered',
    };
    expect((sync as any).applyVerifiedSnapshot(initial)).toBe(true);

    // Receive WS reply for u-prev (desktop clock is NOW)
    sync.relayClient.emit('reply', {
      id: 'g-prev',
      text: 'first reply',
      replyTo: 'u-prev',
      ts: Date.now() - 119_000,
    });
    expect(sync.getSnapshot()?.pendingChat).toBeNull();

    // Now a brand-new pendingChat arrives from a remote server whose clock is 60s BEHIND desktop
    const remoteBehindSnap = createSignedSnapshot(keyPair, { revision: 2 });
    remoteBehindSnap.messages = [
      { id: 'u-prev', role: 'user', text: 'first', timestamp: Date.now() - 120_000, receipt: 'seen' },
      { id: 'g-prev', role: 'guardian', text: 'first reply', replyTo: 'u-prev', timestamp: Date.now() - 119_000 },
      { id: 'u-new', role: 'user', text: 'second', timestamp: Date.now() - 60_000, receipt: 'delivered' },
    ];
    remoteBehindSnap.pendingChat = {
      id: 'chat-u-new',
      userMessageId: 'u-new',
      text: 'second',
      createdAt: Date.now() - 60_000, // remote clock is 60s behind local Date.now()
      status: 'waiting',
      delivery: 'delivered',
    };
    expect((sync as any).applyVerifiedSnapshot(remoteBehindSnap)).toBe(true);
    // Must NOT be prematurely cleared despite desktop clock > pendingChat.createdAt!
    expect(sync.getSnapshot()?.pendingChat?.userMessageId).toBe('u-new');

    // Now simulate remote server clock 60s AHEAD of desktop while streamingReply is active
    const aheadSnap = createSignedSnapshot(keyPair, { revision: 3 });
    aheadSnap.messages = [
      { id: 'g-old-ahead', role: 'guardian', text: 'older message with ahead clock', timestamp: Date.now() + 60_000 },
      { id: 'u-stream', role: 'user', text: 'need stream', timestamp: Date.now() + 61_000, receipt: 'delivered' },
    ];
    aheadSnap.pendingChat = {
      id: 'chat-u-stream',
      userMessageId: 'u-stream',
      text: 'need stream',
      createdAt: Date.now() + 61_000,
      status: 'waiting',
      delivery: 'delivered',
    };
    expect((sync as any).applyVerifiedSnapshot(aheadSnap)).toBe(true);

    // Stream chunk arrives for u-stream
    sync.relayClient.emit('reply_chunk', { id: 'stream-1', delta: 'Thinking...' });
    expect(sync.getSnapshot()?.streamingReply?.text).toBe('Thinking...');

    // Next 4s heartbeat snapshot arrives carrying g-old-ahead (timestamp > local updatedAt)
    const heartbeatSnap = createSignedSnapshot(keyPair, { revision: 3 });
    heartbeatSnap.messages = [...aheadSnap.messages];
    heartbeatSnap.pendingChat = { ...aheadSnap.pendingChat! };
    expect((sync as any).applyVerifiedSnapshot(heartbeatSnap)).toBe(true);
    // streamingReply must survive the heartbeat despite server clock being +60s ahead!
    expect(sync.getSnapshot()?.streamingReply?.id).toBe('stream-1');
    expect(sync.getSnapshot()?.streamingReply?.text).toBe('Thinking...');
    sync.stop();
  });

  it('3. handles reply_chunk done: true cleanly and preserves finalized text even if final reply frame is lost', async () => {
    const { sync, keyPair } = setupSyncWithKey();
    const snap = createSignedSnapshot(keyPair, { revision: 1 });
    snap.messages = [{ id: 'u-1', role: 'user', text: 'hello', timestamp: 1000, receipt: 'delivered' }];
    snap.pendingChat = {
      id: 'chat-u-1',
      userMessageId: 'u-1',
      text: 'hello',
      createdAt: 1000,
      status: 'waiting',
      delivery: 'delivered',
    };
    expect((sync as any).applyVerifiedSnapshot(snap)).toBe(true);

    sync.relayClient.emit('reply_chunk', { id: 's-1', delta: 'Part 1 ' });
    sync.relayClient.emit('reply_chunk', { id: 's-1', delta: 'Part 2' });
    // Empty text with done: true must preserve accumulated text and mark done: true
    sync.relayClient.emit('reply_chunk', { id: 's-1', text: '', done: true });

    expect(sync.getSnapshot()?.streamingReply).toMatchObject({
      id: 's-1',
      text: 'Part 1 Part 2',
      done: true,
    });

    // Heartbeat does NOT drop a finalized streamingReply even after 30s if no reply arrived yet
    sync.getSnapshot()!.streamingReply!.updatedAt = Date.now() - 45_000;
    const hb = createSignedSnapshot(keyPair, { revision: 1 });
    hb.messages = [...snap.messages];
    expect((sync as any).applyVerifiedSnapshot(hb)).toBe(true);
    expect(sync.getSnapshot()?.streamingReply?.done).toBe(true);
    expect(sync.getSnapshot()?.streamingReply?.text).toBe('Part 1 Part 2');

    // When user sends a new chat turn and final reply frame was lost, finalized stream is preserved in messages
    sync.relayClient.connected = true;
    sync.relayClient.agentOnline = true;
    await sync.sendChat('next question', { messageId: 'u-2' });
    const msgs = sync.getSnapshot()!.messages;
    expect(msgs.some((m) => m.id === 's-1' && m.role === 'guardian' && m.text === 'Part 1 Part 2')).toBe(true);
    expect(sync.getSnapshot()?.streamingReply).toBeNull();
    sync.stop();
  });

  it('4. drained late: true replies do not corrupt newer pendingChat/streamingReply and insert in chronological order', () => {
    const { sync, keyPair } = setupSyncWithKey();
    const snap = createSignedSnapshot(keyPair, { revision: 1 });
    snap.messages = [
      { id: 'u-1', role: 'user', text: 'old msg', timestamp: 1000, receipt: 'delivered' },
      { id: 'u-2', role: 'user', text: 'new msg', timestamp: 5000, receipt: 'delivered' },
    ];
    snap.pendingChat = {
      id: 'chat-u-2',
      userMessageId: 'u-2',
      text: 'new msg',
      createdAt: 5000,
      status: 'waiting',
      delivery: 'delivered',
    };
    expect((sync as any).applyVerifiedSnapshot(snap)).toBe(true);

    // Active stream for u-2
    sync.relayClient.emit('reply_chunk', { id: 'stream-u2', delta: 'Answering u2...' });

    // Drained late: true reply from earlier turn (no replyTo, older ts)
    sync.relayClient.emit('reply', {
      id: 'g-old',
      text: 'late reply to old msg',
      ts: 1500,
      late: true,
    });

    const cur = sync.getSnapshot()!;
    // Must NOT mark newer u-2 as seen or clear u-2's pendingChat or wipe u-2's active stream
    expect(cur.messages.find((m) => m.id === 'u-2')?.receipt).toBe('delivered');
    expect(cur.pendingChat?.userMessageId).toBe('u-2');
    expect(cur.streamingReply?.id).toBe('stream-u2');
    // Must be inserted chronologically between u-1 (1000) and u-2 (5000), NOT appended after u-2
    expect(cur.messages.map((m) => m.id)).toEqual(['u-1', 'g-old', 'u-2']);

    // Next heartbeat must ALSO keep stream-u2 alive (g-old was added to baselineGuardianIds)
    const hb = createSignedSnapshot(keyPair, { revision: 1 });
    hb.messages = [...cur.messages];
    hb.pendingChat = { ...cur.pendingChat! };
    expect((sync as any).applyVerifiedSnapshot(hb)).toBe(true);
    expect(sync.getSnapshot()?.streamingReply?.id).toBe('stream-u2');

    // Drained late: true reply WITH explicit replyTo: 'u-1' marks u-1 seen without touching u-2
    sync.relayClient.emit('reply', {
      id: 'g-old-2',
      text: 'second late reply for u1',
      replyTo: 'u-1',
      ts: 1800,
      late: true,
    });
    expect(sync.getSnapshot()!.messages.find((m) => m.id === 'u-1')?.receipt).toBe('seen');
    expect(sync.getSnapshot()!.messages.find((m) => m.id === 'u-2')?.receipt).toBe('delivered');
    expect(sync.getSnapshot()!.pendingChat?.userMessageId).toBe('u-2');
    expect(sync.getSnapshot()!.messages.map((m) => m.id)).toEqual(['u-1', 'g-old', 'g-old-2', 'u-2']);

    // Direct insertMessageInOrder test
    expect(
      insertMessageInOrder(
        [
          { id: 'a', timestamp: 100 },
          { id: 'c', timestamp: 300 },
        ],
        { id: 'b', timestamp: 200 },
      ).map((m) => m.id),
    ).toEqual(['a', 'b', 'c']);
    sync.stop();
  });

  it('5. non-clearing notices and replies to earlier messages do not clear newer pendingChat (including stalled)', () => {
    const { sync, keyPair } = setupSyncWithKey();
    const snap = createSignedSnapshot(keyPair, { revision: 1 });
    snap.messages = [
      { id: 'u-1', role: 'user', text: 'first', timestamp: 1000, receipt: 'delivered' },
      { id: 'u-2', role: 'user', text: 'second', timestamp: 2000, receipt: 'delivered' },
    ];
    snap.pendingChat = {
      id: 'chat-u-2',
      userMessageId: 'u-2',
      text: 'second',
      createdAt: 2000,
      status: 'stalled',
      stalledAt: 92_000,
      delivery: 'delivered',
    };
    expect((sync as any).applyVerifiedSnapshot(snap)).toBe(true);

    // Proactive notice via WS with clearPending: false must not clear pendingChat or mark u-2 seen
    sync.relayClient.emit('reply', {
      id: 'g-notice',
      text: 'Automated notice',
      ts: 3000,
      clearPending: false,
    });
    expect(sync.getSnapshot()?.pendingChat?.userMessageId).toBe('u-2');
    expect(sync.getSnapshot()?.pendingChat?.status).toBe('stalled');
    expect(sync.getSnapshot()?.messages.find((m) => m.id === 'u-2')?.receipt).toBe('delivered');

    // Reply targeting u-1 must not clear u-2's pendingChat
    sync.relayClient.emit('reply', {
      id: 'g-r1',
      text: 'Reply to first',
      replyTo: 'u-1',
      ts: 3100,
    });
    expect(sync.getSnapshot()?.pendingChat?.userMessageId).toBe('u-2');
    expect(sync.getSnapshot()?.messages.find((m) => m.id === 'u-1')?.receipt).toBe('seen');

    // Heartbeat snapshot containing arbitrary systemNotice guardian msg >= createdAt must keep stalled pendingChat
    const hb = createSignedSnapshot(keyPair, { revision: 1 });
    hb.messages = [
      ...sync.getSnapshot()!.messages,
      { id: 'g-sys', role: 'guardian', text: 'Grant expired', timestamp: 4000, systemNotice: true },
    ];
    hb.pendingChat = { ...snap.pendingChat! };
    expect((sync as any).applyVerifiedSnapshot(hb)).toBe(true);
    expect(sync.getSnapshot()?.pendingChat?.userMessageId).toBe('u-2');
    expect(sync.getSnapshot()?.pendingChat?.status).toBe('stalled');

    // Explicit reply targeting u-2 DOES clear pendingChat
    sync.relayClient.emit('reply', {
      id: 'g-r2',
      text: 'Reply to second',
      replyTo: 'u-2',
      ts: 4500,
    });
    expect(sync.getSnapshot()?.pendingChat).toBeNull();
    expect(sync.getSnapshot()?.messages.find((m) => m.id === 'u-2')?.receipt).toBe('seen');
    sync.stop();
  });

  it('6. passes client messageId and retryMessageId through WS & HTTP without duplicating messages, and applies error snapshots', async () => {
    const { sync, keyPair } = setupSyncWithKey();
    sync.saveSettings({ connectionMode: 'remote', serverUrl: 'http://127.0.0.1:47820', deviceToken: 'tok1' });
    const snap = createSignedSnapshot(keyPair, { revision: 1 });
    snap.agentBrain = {
      mode: 'relay',
      relayOnline: true,
    };
    expect((sync as any).applyVerifiedSnapshot(snap)).toBe(true);

    // WS fast-path with client messageId
    sync.relayClient.connected = true;
    sync.relayClient.agentOnline = true;
    const sendSpy = vi.spyOn(sync.relayClient, 'sendChat');
    await sync.sendChat('hello world', { messageId: 'client-msg-1' });
    expect(sendSpy).toHaveBeenCalledWith(
      'client-msg-1',
      'hello world',
      '',
      expect.objectContaining({ messageId: 'client-msg-1' }),
    );
    expect(sync.getSnapshot()!.messages.filter((m) => m.id === 'client-msg-1')).toHaveLength(1);

    // Retry same stalled messageId over WS: no duplicate user message, sends retryMessageId + retry: true
    sync.getSnapshot()!.pendingChat!.status = 'stalled';
    await sync.sendChat('hello world', { retryMessageId: 'client-msg-1' });
    expect(sync.getSnapshot()!.messages.filter((m) => m.id === 'client-msg-1')).toHaveLength(1);
    expect(sync.getSnapshot()!.pendingChat?.status).toBe('waiting');
    expect(sendSpy).toHaveBeenLastCalledWith(
      'client-msg-1',
      'hello world',
      '',
      expect.objectContaining({ messageId: 'client-msg-1', retryMessageId: 'client-msg-1', retry: true }),
    );

    // WS ack with error marks pendingChat error and cancels inflight fallback
    sync.relayClient.emit('ack', { id: 'client-msg-1', error: 'MESSAGE_TOO_LONG' });
    expect(sync.getSnapshot()!.pendingChat?.status).toBe('error');
    expect(sync.getSnapshot()!.pendingChat?.error).toBe('MESSAGE_TOO_LONG');

    // HTTP /api/chat path forwards messageId and retryMessageId
    sync.relayClient.connected = false;
    sync.relayClient.agentOnline = false;
    const reqSpy = vi.spyOn(sync as any, 'requestJson').mockResolvedValueOnce({
      ok: true,
      snapshot: createSignedSnapshot(keyPair, { revision: 2 }),
    });
    await sync.sendChat('retry over http', { messageId: 'm-http', retryMessageId: 'u-retry-9' });
    expect(reqSpy).toHaveBeenCalledWith(
      '/api/chat',
      'POST',
      expect.objectContaining({
        text: 'retry over http',
        id: 'u-retry-9',
        messageId: 'u-retry-9',
        retryMessageId: 'u-retry-9',
      }),
      70000,
    );

    // applyProposal applies snapshot from HTTP 410 error before rethrowing
    const expiredSnap = createSignedSnapshot(keyPair, { revision: 3 });
    expiredSnap.messages = [
      {
        id: 'g-prop',
        role: 'guardian',
        text: 'proposal',
        timestamp: 1000,
        proposal: { id: 'p-1', status: 'expired' },
      },
    ];
    reqSpy.mockRejectedValueOnce(
      new HttpRequestError('提案已过期', 410, { ok: false, code: 'PROPOSAL_EXPIRED', snapshot: expiredSnap }),
    );
    await expect(sync.applyProposal('p-1')).rejects.toThrow('提案已过期');
    expect(sync.getSnapshot()!.messages.find((m) => m.id === 'g-prop')?.proposal?.status).toBe('expired');
    sync.stop();
  });

  it('7. DesktopEnforcer.handleShieldAction("report") surfaces sendChat errors instead of swallowing them', async () => {
    const { sync } = setupSyncWithKey();
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const sendSpy = vi.spyOn(sync, 'sendChat').mockRejectedValueOnce(new Error('助手服务不可用 (502)'));
    const statusSpy = vi.fn();
    sync.on('status-changed', statusSpy);
    const openedDrafts: string[] = [];

    const enforcer = new DesktopEnforcer({
      sync,
      preloadPath: '',
      getMainWindow: () => null,
      loadWindowRoute: () => {},
      onOpenNegotiate: (prefill) => openedDrafts.push(prefill),
      onOpenEmergency: () => {},
    });

    await expect(enforcer.handleShieldAction('report', '完成英语阅读')).rejects.toThrow('助手服务不可用 (502)');
    expect(sendSpy).toHaveBeenCalledWith('【已完成】完成英语阅读');
    expect(errSpy).toHaveBeenCalled();
    expect(sync.lastError).toBe('助手服务不可用 (502)');
    expect(statusSpy).toHaveBeenCalled();
    expect(openedDrafts).toEqual(['【已完成】完成英语阅读']);

    // On success, resolves cleanly and opens negotiate with empty draft
    sendSpy.mockResolvedValueOnce({} as any);
    await expect(enforcer.handleShieldAction('report', '完成数学作业')).resolves.toBeUndefined();
    expect(openedDrafts).toEqual(['【已完成】完成英语阅读', '']);
    enforcer.stop();
    sync.stop();
  });

  it('8. clears relayClient.agentName across disconnect, target change, and offline switches', () => {
    const relay = new DesktopRelayClient();
    (relay as any).handleTextMessage(
      JSON.stringify({ type: 'welcome', peer_online: true, agent_name: 'RemotePA' }),
    );
    expect(relay.agentName).toBe('RemotePA');

    // Disconnect clears agentName
    (relay as any).disconnectSocket();
    expect(relay.agentName).toBe('');

    // Re-set agentName then switch target URL/token via configure()
    relay.agentName = 'OldRemotePA';
    relay.configure('', '');
    expect(relay.agentName).toBe('');

    // Welcome with no custom agent name clears stale agentName
    relay.agentName = 'StalePA';
    (relay as any).handleTextMessage(JSON.stringify({ type: 'welcome', peer_online: false }));
    expect(relay.agentName).toBe('');

    // Presence going offline without name clears agentName
    relay.agentName = 'OnlinePA';
    (relay as any).handleTextMessage(JSON.stringify({ type: 'presence', online: false }));
    expect(relay.agentName).toBe('');

    // SyncEngine does not overwrite snap.agentName with relayClient.agentName when PA is offline
    const { sync, keyPair } = setupSyncWithKey();
    sync.relayClient.connected = true;
    sync.relayClient.agentOnline = false;
    sync.relayClient.agentName = 'GhostPA';
    const localSnap = createSignedSnapshot(keyPair, { revision: 1 });
    localSnap.agentName = 'Local Coach';
    expect((sync as any).applyVerifiedSnapshot(localSnap)).toBe(true);
    expect(sync.getSnapshot()?.agentName).toBe('Local Coach');
    sync.stop();
  });
});

describe('Desktop UX guards: tray quit policy, warning resize clamping, and blockedAttempts deduplication', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function setupTestSync() {
    const dir = createTempDir('vigil-desktop-ux-');
    dirs.push(dir);
    const keyPair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pubPem = keyPair.publicKey.export({ type: 'spki', format: 'pem' }).toString().trim();
    const sync = new SyncEngine(
      {
        start: async () => 'http://127.0.0.1:47820',
        stop: () => {},
        isRunning: () => false,
        getUrl: () => 'http://127.0.0.1:47820',
        getAdminTokenFromDisk: () => '',
        restartWithUpdatedEnv: async () => {},
      } as any,
      {
        userDataDir: dir,
        safeStorage: createMockSafeStorage(),
      },
    );
    sync.trustStore.pinAuthority(pubPem, 'server');
    return { sync, keyPair };
  }

  it('evaluates getTrayQuitPolicy accurately across onboarding, emergency, guarding, shield, and curfew states', () => {
    const keyPair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const daytimeMs = new Date(2026, 4, 6, 14, 0, 0).getTime(); // Wednesday 14:00
    const curfewMs = new Date(2026, 4, 6, 23, 30, 0).getTime(); // Wednesday 23:30

    // 1. Null or not onboarded -> allow immediate quit
    expect(getTrayQuitPolicy(null, daytimeMs)).toMatchObject({
      allowImmediateQuit: true,
      requireSignature: false,
      hasSignedQuitPass: false,
      requireConfirm: false,
      requireDoubleConfirm: false,
      notifyParentOnQuit: false,
      reason: 'not_onboarded',
    });

    const preOnboarding = createSignedSnapshot(keyPair, { onboardingDone: false });
    expect(getTrayQuitPolicy(preOnboarding, daytimeMs).allowImmediateQuit).toBe(true);

    // 2. Active emergency release -> STILL requires signed quit pass (emergency is temporary break, NOT permanent exit!)
    const emergencyApproved = createSignedSnapshot(keyPair, {
      onboardingDone: true,
      emergency: {
        phase: 'approved',
        releaseEndsAt: daytimeMs + 10 * 60_000,
        waitEndsAt: 0,
        reason: 'urgent',
      },
    });
    expect(getTrayQuitPolicy(emergencyApproved, daytimeMs)).toMatchObject({
      allowImmediateQuit: false,
      requireSignature: true,
      hasSignedQuitPass: false,
      emergencyActive: true,
      notifyParentOnQuit: true,
      reason: 'emergency_active',
    });

    // 2b. Valid signed quit1 pass -> allows confirmed exit without re-entering signature, still notifies Digital Parent
    const signedQuitSnap = createSignedSnapshot(keyPair, { onboardingDone: true });
    signedQuitSnap.quitPassActive = true;
    signedQuitSnap.quitPassUntil = daytimeMs + 10 * 60_000;
    expect(getTrayQuitPolicy(signedQuitSnap, daytimeMs)).toMatchObject({
      allowImmediateQuit: false,
      requireSignature: false,
      hasSignedQuitPass: true,
      requireConfirm: true,
      notifyParentOnQuit: true,
      reason: 'signed_quit_pass',
    });

    // Expired or merely waiting emergency does NOT bypass quit protection
    const emergencyWaiting = createSignedSnapshot(keyPair, {
      onboardingDone: true,
      emergency: {
        phase: 'waiting',
        releaseEndsAt: 0,
        waitEndsAt: daytimeMs + 30_000,
        reason: 'waiting',
      },
    });
    expect(getTrayQuitPolicy(emergencyWaiting, daytimeMs)).toMatchObject({
      allowImmediateQuit: false,
      requireSignature: true,
      requireConfirm: true,
      requireDoubleConfirm: false,
      notifyParentOnQuit: true,
      reason: 'guarding',
    });

    // 3. Normal guarding -> requires Digital Parent signature + notifies Digital Parent
    const normalSnap = createSignedSnapshot(keyPair, { onboardingDone: true });
    expect(getTrayQuitPolicy(normalSnap, daytimeMs)).toMatchObject({
      allowImmediateQuit: false,
      requireSignature: true,
      requireConfirm: true,
      requireDoubleConfirm: false,
      notifyParentOnQuit: true,
      inCurfew: false,
      shieldActive: false,
      reason: 'guarding',
    });

    // 4. Active shield -> requires Digital Parent signature + notifies Digital Parent
    expect(getTrayQuitPolicy(normalSnap, daytimeMs, { shieldActive: true })).toMatchObject({
      allowImmediateQuit: false,
      requireSignature: true,
      requireConfirm: true,
      requireDoubleConfirm: true,
      notifyParentOnQuit: true,
      shieldActive: true,
      reason: 'shield_active',
    });

    // 5. Active curfew -> requires Digital Parent signature + notifies Digital Parent
    const curfewSnap = createSignedSnapshot(keyPair, {
      onboardingDone: true,
      policyOverrides: {
        curfew: { enabled: true, weekdayStart: '23:00', weekendStart: '23:30', end: '07:00' },
      },
    });
    const curfewPolicy = getTrayQuitPolicy(curfewSnap, curfewMs);
    expect(curfewPolicy).toMatchObject({
      allowImmediateQuit: false,
      requireSignature: true,
      requireConfirm: true,
      requireDoubleConfirm: true,
      notifyParentOnQuit: true,
      inCurfew: true,
      reason: 'curfew',
    });
    expect(curfewPolicy.headline).toContain('07:00');

    // Curfew with valid curfewPass -> drops back to normal guarding (still requires signed quit pass!)
    curfewSnap.curfewPassActive = true;
    curfewSnap.curfewPassUntil = curfewMs + 30 * 60_000;
    expect(getTrayQuitPolicy(curfewSnap, curfewMs)).toMatchObject({
      allowImmediateQuit: false,
      requireSignature: true,
      requireConfirm: true,
      requireDoubleConfirm: false,
      inCurfew: false,
      reason: 'guarding',
    });
  });

  it('attaches native masks for blocked background windows without touching foreground usage or actions', () => {
    const snap = { onboardingDone: true, policy: makeMockPolicy({ blockedApps: ['video'] }), tempGrants: [] as any[] };
    const sync = { on: vi.fn(), serverOnline: true, getSnapshot: () => snap };
    const enforcer = new DesktopEnforcer({
      sync: sync as any, preloadPath: '', getMainWindow: () => null, loadWindowRoute: vi.fn(),
      onOpenNegotiate: vi.fn(), onOpenEmergency: vi.fn(),
    });
    const state = enforcer as any;
    state.lastForeground = { hwnd: 1, process: 'code' };
    const rect = { x: 0, y: 0, width: 800, height: 600 };
    state.layers = [{ hwnd: 1, process: 'code', rect }, { hwnd: 2, process: 'video', rect },
      { hwnd: 3, process: 'explorer', rect }, { hwnd: 4, process: 'video', pid: process.pid, rect }];
    state.layoutAt = state.nowMonoMs();
    const sent: unknown[] = [];
    state.sendWatcherCommand = (cmd: unknown) => {
      sent.push(cmd);
      return true;
    };
    state.refreshBackground();
    expect(sent).toEqual([{ cmd: 'set_masks', hwnds: [2] }]);
    snap.tempGrants.push({ kind: 'app', targets: ['video'], expiresAt: Date.now() + 60000 });
    state.refreshBackground();
    expect(sent).toEqual([
      { cmd: 'set_masks', hwnds: [2] },
      { cmd: 'set_masks', hwnds: [] },
    ]);
    expect(state.lastForeground.hwnd).toBe(1);
    expect(state.lastEvaluation).toBeNull();
    enforcer.stop();
  });

  it('does not attach masks or shield apps while assistant contact is unverified', () => {
    const snap = {
      onboardingDone: true,
      policy: makeMockPolicy({ blockedApps: ['video'], warnSeconds: 0 }),
      tempGrants: [] as any[],
      emergency: { phase: 'idle', releaseEndsAt: 0 },
    };
    const recordBlockedAttempt = vi.fn();
    const sync = {
      on: vi.fn(),
      serverOnline: true,
      getSnapshot: () => snap,
      isAssistantContactVerified: () => false,
      recordBlockedAttempt,
    };
    const enforcer = new DesktopEnforcer({
      sync: sync as any, preloadPath: '', getMainWindow: () => null, loadWindowRoute: vi.fn(),
      onOpenNegotiate: vi.fn(), onOpenEmergency: vi.fn(),
    });
    const state = enforcer as any;
    const sent: unknown[] = [];
    state.sendWatcherCommand = (cmd: unknown) => {
      sent.push(cmd);
      return true;
    };
    state.lastForeground = {
      hwnd: 1, pid: 9999, process: 'steam', title: 'Steam',
      rect: { x: 0, y: 0, width: 800, height: 600 }, minimized: false,
    };
    state.layers = [{ hwnd: 2, process: 'video', rect: { x: 0, y: 0, width: 800, height: 600 } }];
    state.layoutAt = state.nowMonoMs();
    state.refreshBackground();
    enforcer.evaluateCurrent();
    expect(state.lastEvaluation).toBeNull();
    expect(recordBlockedAttempt).not.toHaveBeenCalled();
    expect(sent).toEqual([{ cmd: 'set_masks', hwnds: [] }]);
    enforcer.stop();
  });

  it('clears attached background masks when layout is stale or unavailable', () => {
    const snap = { onboardingDone: true, policy: makeMockPolicy({ blockedApps: ['video'] }), tempGrants: [] as any[] };
    const sync = { on: vi.fn(), serverOnline: true, getSnapshot: () => snap };
    const enforcer = new DesktopEnforcer({
      sync: sync as any, preloadPath: '', getMainWindow: () => null, loadWindowRoute: vi.fn(),
      onOpenNegotiate: vi.fn(), onOpenEmergency: vi.fn(),
    });
    const state = enforcer as any;
    const sent: unknown[] = [];
    state.sendWatcherCommand = (cmd: unknown) => {
      sent.push(cmd);
      return true;
    };
    state.lastForeground = { hwnd: 1, process: 'code' };
    state.layers = [{ hwnd: 2, process: 'video', rect: { x: 0, y: 0, width: 800, height: 600 } }];
    state.layoutAt = state.nowMonoMs();
    state.refreshBackground();
    state.layoutAt = state.nowMonoMs() - 4000;
    state.refreshBackground();
    expect(sent).toEqual([
      { cmd: 'set_masks', hwnds: [2] },
      { cmd: 'set_masks', hwnds: [] },
    ]);
    state.lastMaskKey = '';
    state.layers = [];
    state.refreshBackground();
    expect(sent).toHaveLength(3);
    expect(sent[2]).toEqual({ cmd: 'set_masks', hwnds: [] });
    enforcer.stop();
  });

  it('clamps warning pill resize bounds safely inside display workArea across edges and updates DesktopEnforcer window', () => {
    const workArea = { x: 1920, y: 40, width: 1280, height: 720 };

    // Center placement
    expect(computeWarningBounds({ workArea, width: 460, height: 56, edge: 'center' })).toEqual({
      x: 1920 + Math.round((1280 - 460) / 2),
      y: workArea.y,
      width: 460,
      height: 56,
    });

    // Left and right edge slips
    expect(computeWarningBounds({ workArea, width: 420, height: 148, edge: 'left' })).toEqual({
      x: 1936,
      y: workArea.y,
      width: 420,
      height: 148,
    });
    expect(computeWarningBounds({ workArea, width: 420, height: 148, edge: 'right' })).toEqual({
      x: 1920 + 1280 - 420 - 16,
      y: workArea.y,
      width: 420,
      height: 148,
    });

    // Oversized requests clamp strictly inside workArea
    const clampedBig = computeWarningBounds({ workArea, width: 4000, height: 3000, edge: 'right' });
    expect(clampedBig.width).toBe(1280 - 32);
    expect(clampedBig.height).toBe(720 - 16);
    expect(clampedBig.x).toBeGreaterThanOrEqual(workArea.x);
    expect(clampedBig.x + clampedBig.width).toBeLessThanOrEqual(workArea.x + workArea.width);
    expect(clampedBig.y).toBeGreaterThanOrEqual(workArea.y);
    expect(clampedBig.y + clampedBig.height).toBeLessThanOrEqual(workArea.y + workArea.height);

    // NaN / negative inputs fall back safely
    const fallback = computeWarningBounds({ workArea, width: Number.NaN, height: -20 });
    expect(fallback.width).toBe(440);
    expect(fallback.height).toBe(56);

    // Dynamic resting width scales with text and respects min(580, workArea.width - 32)
    const shortW = estimateWarningRestWidth(
      { kind: 'warning', targetName: 'steam', secondsLeft: 10, detail: '提醒' },
      1920,
    );
    const longW = estimateWarningRestWidth(
      {
        kind: 'warning',
        targetName: 'very-long-application-name.example.com',
        secondsLeft: 10,
        detail: '切回工作窗口即可取消，倒计时结束后将显示温和遮罩并通知数字家长',
      },
      1920,
    );
    expect(longW).toBeGreaterThan(shortW);
    expect(longW).toBeLessThanOrEqual(580);
    expect(
      estimateWarningRestWidth(
        { kind: 'warning', targetName: 'long', secondsLeft: 10, detail: '非常长的提示信息'.repeat(10) },
        420,
      ),
    ).toBeLessThanOrEqual(420 - 32);

    // DesktopEnforcer.resizeWarning preserves focusable: false, clamps bounds, and persists edge
    const { sync } = setupTestSync();
    const boundsHistory: Array<{ x: number; y: number; width: number; height: number }> = [];
    const focusableCalls: boolean[] = [];
    const resizableCalls: boolean[] = [];
    const fakeWarningWin = {
      isDestroyed: () => false,
      isVisible: () => true,
      getBounds: () => ({ x: 2000, y: workArea.y, width: 440, height: 56 }),
      setBounds: (b: { x: number; y: number; width: number; height: number }) => boundsHistory.push(b),
      setFocusable: (f: boolean) => focusableCalls.push(f),
      setResizable: (r: boolean) => resizableCalls.push(r),
      showInactive: () => {},
      hide: () => {},
      webContents: { id: 99, send: () => {} },
    };

    const enforcer = new DesktopEnforcer({
      sync,
      preloadPath: '',
      getMainWindow: () => null,
      loadWindowRoute: () => {},
      onOpenNegotiate: () => {},
      onOpenEmergency: () => {},
      screenApi: {
        getPrimaryDisplay: () => ({ workArea }),
        getDisplayMatching: () => ({ workArea }),
        screenToDipRect: (_w, rect) => rect,
      },
    });
    (enforcer as any).warningWindow = fakeWarningWin;
    (enforcer as any).warningReady = true;

    const resized = enforcer.resizeWarning({ width: 520, height: 180, edge: 'right' });
    expect(resized).toEqual({
      x: 1920 + 1280 - 520 - 16,
      y: workArea.y,
      width: 520,
      height: 180,
    });
    expect(focusableCalls).toEqual([false]);
    expect(resizableCalls).toEqual([true, false]);
    expect(boundsHistory).toEqual([{ ...resized, y: 16, height: 204 }]);
    expect(enforcer.isWarningSender(99)).toBe(true);
    expect(enforcer.isWarningSender(100)).toBe(false);

    enforcer.stop();
    sync.stop();
  });

  it('folds and unfolds warning pill smoothly in two phases with click-through during slide-up', () => {
    vi.useFakeTimers();
    try {
      const workArea = { x: 0, y: 0, width: 1280, height: 720 };
      let cursor = { x: 20, y: 400 };
      const boundsHistory: Array<{ x: number; y: number; width: number; height: number }> = [];
      const ignoreMouseHistory: boolean[] = [];
      const invalidate = vi.fn();
      const sentEvents: Array<{ channel: string; payload: unknown }> = [];
      let visible = true;

      const fakeWarningWin = {
        isDestroyed: () => false,
        isVisible: () => visible,
        getBounds: () => ({ x: 420, y: -24, width: 440, height: 80 }),
        setBounds: (b: { x: number; y: number; width: number; height: number }) => boundsHistory.push(b),
        setFocusable: () => {},
        setResizable: () => {},
        setIgnoreMouseEvents: (ignore: boolean) => ignoreMouseHistory.push(ignore),
        showInactive: () => {
          visible = true;
        },
        hide: () => {
          visible = false;
        },
        webContents: {
          id: 101,
          invalidate,
          send: (channel: string, payload: unknown) => sentEvents.push({ channel, payload }),
        },
      };

      const { sync } = setupTestSync();
      const enforcer = new DesktopEnforcer({
        sync,
        preloadPath: '',
        getMainWindow: () => null,
        loadWindowRoute: () => {},
        onOpenNegotiate: () => {},
        onOpenEmergency: () => {},
        screenApi: {
          getCursorScreenPoint: () => cursor,
          getPrimaryDisplay: () => ({ workArea }),
          getDisplayMatching: () => ({ workArea }),
          screenToDipRect: (_w, rect) => rect,
        },
      });
      (enforcer as any).warningWindow = fakeWarningWin;
      (enforcer as any).warningReady = true;

      // Initial resting placement at top center
      const home = enforcer.resizeWarning({ width: 440, height: 56, edge: 'center' });
      expect(home).toEqual({ x: 420, y: 0, width: 440, height: 56 });
      expect(sentEvents).toEqual([{ channel: 'warning:fold', payload: false }]);
      expect(boundsHistory.at(-1)?.height).toBe(80); // 56 + captionInset(24)

      enforcer.resizeWarning({ width: 440, height: 56, edge: 'center' });
      expect(ignoreMouseHistory).toEqual([]);

      // Move cursor into top warning band -> Phase 1: notify fold & pass clicks through, keep full height
      cursor = { x: 640, y: 20 };
      const duringSlide = enforcer.resizeWarning({ width: 440, height: 56, edge: 'center' });
      expect(duringSlide?.height).toBe(56);
      expect(sentEvents.at(-1)).toEqual({ channel: 'warning:fold', payload: true });
      expect(ignoreMouseHistory.at(-1)).toBe(true);
      expect(boundsHistory.at(-1)?.height).toBe(80);

      // Phase 2: after 240ms slide-up finishes, shrink window to 5px line and restore mouse hit-testing
      vi.advanceTimersByTime(240);
      expect(boundsHistory.at(-1)?.height).toBe(29); // 5 + captionInset(24)
      expect(ignoreMouseHistory).toEqual([true, false]);
      if (process.platform === 'win32') expect(invalidate).toHaveBeenCalledTimes(1);

      // Move cursor away -> expand window first, then send warning:fold=false
      const order: string[] = [];
      fakeWarningWin.setBounds = (b) => {
        boundsHistory.push(b);
        order.push(`bounds:${b.height}`);
      };
      fakeWarningWin.webContents.send = (channel, payload) => {
        sentEvents.push({ channel, payload });
        order.push(`${channel}:${String(payload)}`);
      };
      cursor = { x: 640, y: 200 };
      enforcer.resizeWarning({ width: 440, height: 56, edge: 'center' });
      expect(order).toEqual(['bounds:80', 'warning:fold:false']);

      // Re-enter and leave mid-animation -> shrink timer must be cancelled
      cursor = { x: 640, y: 20 };
      enforcer.resizeWarning({ width: 440, height: 56, edge: 'center' });
      vi.advanceTimersByTime(100);
      cursor = { x: 640, y: 200 };
      enforcer.resizeWarning({ width: 440, height: 56, edge: 'center' });
      const countBeforeAdvance = boundsHistory.length;
      vi.advanceTimersByTime(300);
      expect(boundsHistory.length).toBe(countBeforeAdvance);
      expect(ignoreMouseHistory).toEqual([true, false, true, false]);

      enforcer.stop();
      sync.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('only records blockedAttemptsToday when shield genuinely transitions to visible for a new block', () => {
    const { sync, keyPair } = setupTestSync();
    const snap = createSignedSnapshot(keyPair, {
      onboardingDone: true,
      policyOverrides: {
        mode: 'whitelist',
        allowed: ['code'],
        dailyLimitMinutes: 0,
        warnSeconds: 0,
      },
    });
    expect((sync as any).applyVerifiedSnapshot(snap)).toBe(true);
    (sync as any).snapshot.agentBrain = { localGuardian: true };
    (sync as any).snapshot.discipline = { at: Date.now(), offline: false, target: '', minutes: 15, pending: 0 };
    const recordSpy = vi.spyOn(sync, 'recordBlockedAttempt').mockImplementation(() => {});

    let shieldVisible = false;
    let showSucceeds = false;
    const sentPayloads: any[] = [];
    const fakeShieldWin = {
      isDestroyed: () => false,
      isVisible: () => shieldVisible,
      setResizable: () => {},
      setBounds: () => {},
      setAlwaysOnTop: () => {},
      show: () => {
        if (showSucceeds) shieldVisible = true;
      },
      moveTop: () => {},
      hide: () => {
        shieldVisible = false;
      },
      webContents: {
        id: 77,
        send: (_ch: string, payload: any) => sentPayloads.push(payload),
      },
    };

    const workArea = { x: 0, y: 0, width: 1920, height: 1080 };
    const enforcer = new DesktopEnforcer({
      sync,
      preloadPath: '',
      getMainWindow: () => null,
      loadWindowRoute: () => {},
      onOpenNegotiate: () => {},
      onOpenEmergency: () => {},
      screenApi: {
        getPrimaryDisplay: () => ({ workArea }),
        getDisplayMatching: () => ({ workArea }),
        screenToDipRect: (_w, rect) => rect,
      },
    });
    (enforcer as any).shieldWindow = fakeShieldWin;
    (enforcer as any).createOverlayWindow = () => {};

    const makeFg = (processName: string, hwnd: number) => ({
      hwnd,
      pid: 4242,
      process: processName,
      title: `${processName} window`,
      rect: { x: 100, y: 100, width: 800, height: 600 },
      minimized: false,
    });

    // 1. shieldReady === false -> repeated ticks must NEVER increment blockedAttemptsToday
    (enforcer as any).shieldReady = false;
    enforcer.lastForeground = makeFg('steam', 1001);
    for (let i = 0; i < 5; i++) {
      enforcer.evaluateCurrent();
    }
    expect(recordSpy).not.toHaveBeenCalled();

    // 2. shieldReady === true, but show() fails to make window visible -> still must NOT record
    (enforcer as any).shieldReady = true;
    showSucceeds = false;
    enforcer.evaluateCurrent();
    expect(recordSpy).not.toHaveBeenCalled();

    // 3. show() succeeds -> records ONCE on hidden->visible transition, NOT on subsequent ticks
    showSucceeds = true;
    enforcer.evaluateCurrent();
    expect(recordSpy).toHaveBeenCalledTimes(1);
    expect(recordSpy).toHaveBeenLastCalledWith('app:steam');

    for (let i = 0; i < 8; i++) {
      enforcer.evaluateCurrent();
    }
    expect(recordSpy).toHaveBeenCalledTimes(1);
    expect(enforcer.isShieldActive()).toBe(true);

    // 4. Direct switch to another blocked process while shield stays visible -> records once for new target
    enforcer.lastForeground = makeFg('discord', 1002);
    enforcer.evaluateCurrent();
    enforcer.evaluateCurrent();
    expect(recordSpy).toHaveBeenCalledTimes(2);
    expect(recordSpy).toHaveBeenLastCalledWith('app:discord');

    // 5. Switch to allowed app (hides shield) then reopen steam -> genuinely new transition records once
    enforcer.lastForeground = makeFg('code', 1003);
    enforcer.evaluateCurrent();
    expect(enforcer.isShieldActive()).toBe(false);

    enforcer.lastForeground = makeFg('steam', 1001);
    enforcer.evaluateCurrent();
    enforcer.evaluateCurrent();
    expect(recordSpy).toHaveBeenCalledTimes(3);
    expect(recordSpy).toHaveBeenLastCalledWith('app:steam');

    enforcer.stop();
    sync.stop();
  });

  it('passes goal expectation allowances into runtime policy input and DesktopEnforcer evaluation', () => {
    const snap = { onboardingDone: true, policy: makeMockPolicy() };
    expect(runtimePolicyInput(snap as any, true, false)).not.toHaveProperty('goalExpectationAllowances');
    expect(runtimePolicyInput(snap as any, true, false, { apps: ['steam'], domains: ['mooc.example'] }).goalExpectationAllowances)
      .toEqual({ apps: ['steam'], domains: ['mooc.example'] });

    const goalSnap = {
      onboardingDone: true,
      policy: makeMockPolicy({ blockedApps: ['video', 'steam'], warnSeconds: 0 }),
      tempGrants: [] as any[],
      emergency: { phase: 'idle', releaseEndsAt: 0 },
    };
    let allowance: { apps: string[]; domains: string[] } | null = null;
    const workArea = { x: 0, y: 0, width: 1920, height: 1080 };
    const enforcer = new DesktopEnforcer({
      sync: { on: vi.fn(), serverOnline: true, getSnapshot: () => goalSnap } as any,
      preloadPath: '',
      getMainWindow: () => null,
      loadWindowRoute: vi.fn(),
      onOpenNegotiate: vi.fn(),
      onOpenEmergency: vi.fn(),
      isBrowserConnected: () => false,
      getGoalExpectationAllowances: () => allowance,
      screenApi: {
        getPrimaryDisplay: () => ({ workArea }),
        getDisplayMatching: () => ({ workArea }),
        screenToDipRect: (_win, rect) => rect,
      },
    });
    const state = enforcer as any;
    const sent: unknown[] = [];
    state.createOverlayWindow = () => {};
    state.sendWatcherCommand = (cmd: unknown) => {
      sent.push(cmd);
      return true;
    };
    state.lastForeground = {
      hwnd: 1, pid: 9999, process: 'steam', title: 'Steam',
      rect: { x: 0, y: 0, width: 800, height: 600 }, minimized: false,
    };
    state.layers = [{ hwnd: 2, process: 'video', rect: { x: 0, y: 0, width: 800, height: 600 } }];
    state.layoutAt = state.nowMonoMs();

    enforcer.evaluateCurrent();
    expect(state.lastEvaluation).toMatchObject({ verdict: 'SHIELD', matchedRule: 'blocked_apps:steam' });
    state.refreshBackground();
    expect(sent.at(-1)).toEqual({ cmd: 'set_masks', hwnds: [2] });

    allowance = { apps: ['steam', 'video'], domains: [] };
    enforcer.evaluateCurrent();
    expect(state.lastEvaluation).toMatchObject({ verdict: 'ALLOW', matchedRule: 'goal_expectation_app' });
    state.refreshBackground();
    expect(sent.at(-1)).toEqual({ cmd: 'set_masks', hwnds: [] });
    enforcer.stop();
  });
});

describe('Merged main audit fixes (localGuardian, shield labels, browserBridge targetApp)', () => {
  const servers: BrowserBridgeServer[] = [];

  afterEach(() => {
    while (servers.length > 0) {
      servers.pop()?.stop();
    }
  });

  it.each([
    [false, 'msedge'],
    [true, 'web:distract.example'],
  ] as const)('routes browser applications to the right Guardian target (local=%s)', async (local, target) => {
    const token = 'b'.repeat(64);
    const negotiated: Array<{ prefill: string; targetApp?: string }> = [];
    const bridge = new BrowserBridgeServer({
      sync: {
        getSnapshot: () => local ? ({
          policy: makeMockPolicy({ blockedDomains: ['distract.example'] }),
          agentBrain: { localGuardian: true },
        } as any) : null,
        serverOnline: true,
        recordBlockedAttempt: () => {},
        requestGrace: async () => ({ granted: false, graceRemaining: 0, snapshot: null }),
        isPrivacyMode: () => false,
      },
      enforcer: {
        isGraceActive: () => false,
        recordBrowserActivity: () => {},
        activateGrace: () => {},
      },
      bridgeToken: token,
      onFocusMain: () => {},
      onOpenNegotiate: (prefill, targetApp) => negotiated.push({ prefill, targetApp }),
      onOpenEmergency: () => {},
      onStatusChange: () => {},
    });
    servers.push(bridge);
    await bridge.start(0);
    const port = bridge.getPort();

    const res = await fetch(`http://127.0.0.1:${port}/v1/browser/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Vigil-Bridge-Token': token },
      body: JSON.stringify({ action: 'negotiate', browser: 'edge', url: 'https://distract.example/feed' }),
    });
    expect(res.status).toBe(200);
    expect(negotiated).toHaveLength(1);
    expect(negotiated[0].targetApp).toBe(target);
    if (local) expect(negotiated[0].prefill).toBe('');
    else expect(negotiated[0].prefill).toContain('distract.example');
  });

  it('DesktopEnforcer shield report in localGuardian mode routes cleanly without calling sendChat', async () => {
    const dir = createTempDir('vigil-enforcer-lg-');
    try {
      const localSrv = {} as any;
      const sync = new SyncEngine(localSrv, { userDataDir: dir, safeStorage: null });
      const sendChatSpy = vi.spyOn(sync, 'sendChat');
      (sync as any).snapshot = {
        agentName: 'Vigil',
        onboardingDone: true,
        policy: makeMockPolicy({ mode: 'blacklist', patterns: ['steam'], warnSeconds: 0 }),
        signedPolicy: { revision: 1, digest: 'd1' },
        activeGrant: null,
        bonusGrant: null,
        tempGrants: [],
        emergency: { phase: 'idle', releaseEndsAt: 0 },
        agentBrain: { localGuardian: true, mode: 'mcp_inbox' },
      };

      const opened: Array<{ prefill: string; targetApp?: string }> = [];
      const enforcer = new DesktopEnforcer({
        sync,
        preloadPath: '',
        getMainWindow: () => null,
        loadWindowRoute: () => {},
        onOpenNegotiate: (prefill, targetApp) => opened.push({ prefill, targetApp }),
        onOpenEmergency: () => {},
      });
      enforcer.lastForeground = {
        hwnd: 5001,
        pid: 9999,
        process: 'steam',
        title: 'Steam',
        rect: { x: 0, y: 0, width: 800, height: 600 },
        minimized: false,
      };

      await expect(enforcer.handleShieldAction('report', '完成作业')).resolves.toBeUndefined();
      expect(sendChatSpy).not.toHaveBeenCalled();
      expect(opened).toEqual([{ prefill: '', targetApp: 'steam' }]);

      enforcer.stop();
      sync.stop();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('DesktopEnforcer keeps unconfigured assistants offline and labels localGuardian accurately', () => {
    const dir = createTempDir('vigil-enforcer-labels-');
    try {
      const localSrv = {} as any;
      const sync = new SyncEngine(localSrv, { userDataDir: dir, safeStorage: null });
      sync.serverOnline = true;
      const sentPayloads: any[] = [];
      let visible = false;
      const fakeShieldWin = {
        isDestroyed: () => false,
        isVisible: () => visible,
        show: () => { visible = true; },
        hide: () => { visible = false; },
        moveTop: () => {},
        setResizable: () => {},
        setBounds: () => {},
        setAlwaysOnTop: () => {},
        webContents: { id: 77, send: (_ch: string, payload: any) => sentPayloads.push(payload) },
      };
      const workArea = { x: 0, y: 0, width: 1920, height: 1040 };
      const enforcer = new DesktopEnforcer({
        sync,
        preloadPath: '',
        getMainWindow: () => null,
        loadWindowRoute: () => {},
        onOpenNegotiate: () => {},
        onOpenEmergency: () => {},
        screenApi: {
          getPrimaryDisplay: () => ({ workArea }),
          getDisplayMatching: () => ({ workArea }),
          screenToDipRect: (_w, rect) => rect,
        },
      });
      (enforcer as any).shieldWindow = fakeShieldWin;
      (enforcer as any).shieldReady = true;
      (enforcer as any).createOverlayWindow = () => {};

      // Case 1: unconfigured assistant transport is unverified -> enforcement suspended
      (sync as any).snapshot = {
        agentName: 'Vigil',
        onboardingDone: true,
        policy: makeMockPolicy({ mode: 'blacklist', patterns: ['steam'], warnSeconds: 0 }),
        signedPolicy: { revision: 1, digest: 'd1' },
        activeGrant: null,
        bonusGrant: null,
        tempGrants: [],
        emergency: { phase: 'idle', releaseEndsAt: 0 },
        agentBrain: { mode: 'unconfigured' },
      };
      enforcer.lastForeground = {
        hwnd: 6001,
        pid: 8888,
        process: 'steam',
        title: 'Steam',
        rect: { x: 100, y: 100, width: 800, height: 600 },
        minimized: false,
      };
      enforcer.evaluateCurrent();
      expect(sentPayloads).toHaveLength(0);

      // Case 2: localGuardian is online only when a fresh signed assistant heartbeat is present
      (sync as any).snapshot.agentBrain = {
        localGuardian: true,
        mode: 'mcp_inbox',
      };
      delete (sync as any).snapshot.discipline;
      enforcer.evaluateCurrent();
      expect(sentPayloads).toHaveLength(0);
      const pulseAt = Date.now();
      (sync as any).snapshot.discipline = { at: pulseAt, offline: false, target: '', minutes: 15, pending: 0 };
      enforcer.evaluateCurrent();
      expect(sentPayloads[sentPayloads.length - 1].agentOnline).toBe(true);
      expect(sentPayloads[sentPayloads.length - 1].agentStatusText).toBe('外部助手在线 · 应急通道可用');
      const shownCount = sentPayloads.length;
      (sync as any).snapshot.discipline = { at: pulseAt - 120_000, offline: true, target: 'docs.example.org', minutes: 10, pending: 2 };
      enforcer.evaluateCurrent();
      expect(sentPayloads).toHaveLength(shownCount);
      expect(visible).toBe(false);

      // Case 3: relay external PA mode is verified by live relay presence
      (sync as any).snapshot.relayPresence = { agentOnline: true, agentTyping: false, agentActivity: '' };
      (sync as any).snapshot.agentBrain = {
        mode: 'relay',
        relayOnline: true,
      };
      enforcer.evaluateCurrent();
      expect(sentPayloads[sentPayloads.length - 1].agentOnline).toBe(true);
      expect(sentPayloads[sentPayloads.length - 1].agentStatusText).toBe('外部助手在线');

      enforcer.stop();
      sync.stop();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('requires ownership of the desktop service', () => {
    const dir = createTempDir('vigil-mode-');
    const sync = new SyncEngine(createFakeLocalServer(), {userDataDir:dir, safeStorage:createMockSafeStorage()});
    try {
      expect(() => sync.requireGuardianService()).toThrow();
      sync.saveSettings({connectionMode:'remote', deviceToken:'old', serverUrl:'https://old.invalid'});
      expect(() => sync.requireGuardianService()).toThrow();
      sync.saveSettings({connectionMode:'local'});
      expect(() => sync.requireGuardianService()).toThrow();
      sync.saveSettings({serverUrl:'http://127.0.0.1:47820', deviceToken:'paired'});
      expect(() => sync.requireGuardianService()).not.toThrow();
    } finally { sync.stop(); fs.rmSync(dir,{recursive:true,force:true}); }
  });

  it('validates external assistant config and clears removed legacy settings on save', () => {
    const dir = createTempDir('vigil-guardian-cfg-');
    try {
      const file = path.join(dir, 'guardian.json');
      expect(readLocalGuardianConfigFromFile(file)).toEqual(DEFAULT_LOCAL_GUARDIAN_CONFIG);
      fs.writeFileSync(file, '{not valid json', 'utf8');
      expect(readLocalGuardianConfigFromFile(file)).toEqual(DEFAULT_LOCAL_GUARDIAN_CONFIG);

      fs.writeFileSync(file, JSON.stringify({
        companionToken: 'secret-token-012345678901234567890123456789',
        tailscaleServeUrl: 'https://box.tail.ts.net',
        allowScreenshots: true,
        model: 'qwen2.5:7b',
        url: 'http://127.0.0.1:11434/v1/chat/completions',
        windowEvidence: { enabled: true, url: 'http://127.0.0.1:11434/v1/chat/completions', model: 'llava' },
        encryptedGuardianKey: 'legacy-secret',
      }), 'utf8');
      const loaded = readLocalGuardianConfigFromFile(file);
      expect(loaded).toEqual({
        ...DEFAULT_LOCAL_GUARDIAN_CONFIG,
        companionEnabled: true,
        tailscaleServeUrl: 'https://box.tail.ts.net',
      });
      expect(loaded).not.toHaveProperty('model');
      expect(loaded).not.toHaveProperty('windowEvidence');

      expect(() => validateLocalGuardianConfig({ ...DEFAULT_LOCAL_GUARDIAN_CONFIG, enabled: true, dailyMinutes: 1441 })).toThrow();
      expect(validateLocalGuardianConfig({ ...DEFAULT_LOCAL_GUARDIAN_CONFIG, enabled: true, dailyMinutes: 0 }).dailyMinutes).toBe(0);
      expect(validateLocalGuardianConfig({ ...DEFAULT_LOCAL_GUARDIAN_CONFIG, enabled: true, dailyMinutes: 1440 }).dailyMinutes).toBe(1440);
      expect(() => validateLocalGuardianConfig({ ...DEFAULT_LOCAL_GUARDIAN_CONFIG, enabled: true, dailyMinutes: -1 })).toThrow();
      expect(() => validateLocalGuardianConfig({ ...DEFAULT_LOCAL_GUARDIAN_CONFIG, enabled: true, companionPort: 0 })).toThrow();
      expect(() => validateLocalGuardianConfig({ ...DEFAULT_LOCAL_GUARDIAN_CONFIG, enabled: false, dailyMinutes: 1441 })).not.toThrow();
      expect(validateLocalGuardianConfig({ ...DEFAULT_LOCAL_GUARDIAN_CONFIG, enabled: false, dailyMinutes: 1441 }).dailyMinutes)
        .toBe(DEFAULT_LOCAL_GUARDIAN_CONFIG.dailyMinutes);

      const saved = writeLocalGuardianConfigToFile(file, {
        enabled: true,
        dailyMinutes: 25,
        backgroundService: true,
        companionEnabled: true,
        companionPort: 47831,
      });
      expect(readLocalGuardianConfigFromFile(file)).toEqual(saved);
      const rawDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
      expect(rawDisk).toEqual({
        enabled: true,
        dailyMinutes: 25,
        backgroundService: true,
        companionEnabled: true,
        companionPort: 47831,
      });

      for (const tailscaleServeUrl of ['http://x.ts.net', 'https://x.ts.net.evil', 'https://user@x.ts.net',
        'https://x.ts.net/mcp', 'https://x.ts.net?secret', 'https://x.ts.net/#']) {
        expect(() => validateLocalGuardianConfig({ ...saved, tailscaleServeUrl })).toThrow();
      }
      expect(writeLocalGuardianConfigToFile(file, { ...saved, tailscaleServeUrl: 'https://BOX.tail.ts.net:8443/' })
        .tailscaleServeUrl).toBe('https://box.tail.ts.net:8443');
      expect(writeLocalGuardianConfigToFile(file, { ...saved, tailscaleServeUrl: '' }).tailscaleServeUrl).toBeUndefined();
      expect(JSON.parse(fs.readFileSync(file, 'utf8')).tailscaleServeUrl).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
