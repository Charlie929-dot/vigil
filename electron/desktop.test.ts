import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BrowserBridgeServer } from './browserBridge';
import { loadExternalLocalPreset } from './externalPreset';
import { evaluatePolicyDesktop, matchesAllowedProcess, matchesBlockedPattern } from './policyEval';
import {
  extractRegistrableHost,
  sanitizeOutboundPayload,
  sanitizeTelemetryForPrivacy,
} from './privacy';
import { DesktopRelayClient } from './relayClient';
import { TrustStore, type SafeStorageLike } from './trustStore';

// @ts-ignore - extension/policy.js is plain ESM without .d.ts
import { compileDnrPolicy } from '../extension/policy.js';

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

  function createBridge(opts?: { token?: string; privacyMode?: boolean; policyOverrides?: Record<string, unknown> }) {
    const token = opts?.token ?? 'a'.repeat(64);
    const privacyMode = opts?.privacyMode ?? false;
    const blockedKeys: string[] = [];
    const negotiatePrefills: string[] = [];
    const policy = makeMockPolicy(opts?.policyOverrides);

    const mockSnap = {
      agentName: 'Vigil Helper',
      onboardingDone: true,
      policy,
      signedPolicy: { revision: 3, digest: 'abc123' },
      activeGrant: null,
      bonusGrant: null,
      tempGrants: [],
      legacyUnlocked: false,
      legacyUnlockUntil: 0,
      emergency: { phase: 'idle', releaseEndsAt: 0 },
    };

    const bridge = new BrowserBridgeServer({
      sync: {
        getSnapshot: () => mockSnap as any,
        serverOnline: true,
        recordBlockedAttempt: (key: string) => blockedKeys.push(key),
        requestGrace: async () => ({ granted: true, graceEndsAt: Date.now() + 60_000, graceRemaining: 2, snapshot: null }),
        isPrivacyMode: () => privacyMode,
      },
      enforcer: {
        isGraceActive: () => false,
        recordBrowserActivity: () => {},
        activateGrace: () => {},
      },
      bridgeToken: token,
      onFocusMain: () => {},
      onOpenNegotiate: (prefill) => negotiatePrefills.push(prefill),
      onOpenEmergency: () => {},
      onStatusChange: () => {},
    });
    servers.push(bridge);
    return { bridge, token, blockedKeys, negotiatePrefills };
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

  it('accepts valid X-Vigil-Bridge-Token or valid extension Origin and serves dynamic assistantDomains', async () => {
    const { bridge, token } = createBridge();
    await bridge.start(0);
    const port = bridge.getPort();
    const base = `http://127.0.0.1:${port}`;

    // Valid Bridge Token without Origin
    const byToken = await fetch(`${base}/v1/browser/policy?browser=chrome`, {
      headers: { 'X-Vigil-Bridge-Token': token },
    });
    expect(byToken.status).toBe(200);
    const pol = (await byToken.json()) as any;
    expect(pol.ok).toBe(true);
    expect(pol.assistant).toEqual(['assistant.example']);
    expect(pol.allow).toContain('assistant.example');
    expect(pol.allow).toContain('docs.example.org');
    // Assistant root is never in deny, while explicitly blocked subdomain remains in deny
    expect(pol.deny).not.toContain('assistant.example');
    expect(pol.deny).toContain('bad.assistant.example');
    expect(pol.deny).toContain('distract.example');

    // Valid chrome-extension:// Origin without Token
    const byChromeOrigin = await fetch(`${base}/v1/browser/policy?browser=chrome`, {
      headers: { Origin: 'chrome-extension://abcdefghijklmnop' },
    });
    expect(byChromeOrigin.status).toBe(200);
    expect(byChromeOrigin.headers.get('access-control-allow-origin')).toBe(
      'chrome-extension://abcdefghijklmnop',
    );

    // Valid moz-extension:// Origin without Token
    const byFirefoxOrigin = await fetch(`${base}/v1/focus-app`, {
      method: 'POST',
      headers: { Origin: 'moz-extension://12345678-abcd-ef00' },
    });
    expect(byFirefoxOrigin.status).toBe(200);

    // Health now reflects connected: true after authorized extension call
    const health = await fetch(`${base}/v1/health`);
    expect(await health.json()).toEqual({ ok: true, connected: true });
  });

  it('compiles dynamic assistantDomains into extension DNR rules with zero hardcoded personal domains', () => {
    const emptyCompiled = compileDnrPolicy({
      v: 1,
      onboardingDone: true,
      mode: 'blacklist',
      sharedPool: false,
      browserFree: false,
      assistant: [],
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
      allow: [],
      deny: ['bad.assistant.example'],
      frames: [],
    });
    const allowRule = withAssistant.rules.find(
      (r: any) => r.priority === 2 && r.action.type === 'allow',
    );
    const denyRule = withAssistant.rules.find(
      (r: any) => r.priority === 3 && r.action.type === 'redirect',
    );
    expect(allowRule).toBeTruthy();
    expect(new RegExp(allowRule.condition.regexFilter).test('https://chat.assistant.example/room')).toBe(true);
    expect(new RegExp(allowRule.condition.regexFilter).test('https://evilassistant.example/')).toBe(false);
    expect(denyRule).toBeTruthy();
    expect(new RegExp(denyRule.condition.regexFilter).test('https://bad.assistant.example/')).toBe(true);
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
});

describe('P0.2 & P1.1 TrustStore DPAPI bridgeToken and LLM key isolation', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('encrypts bridgeToken and LLM apiKey with DPAPI and never returns plaintext apiKey publicly', () => {
    const dir = createTempDir('vigil-vault-');
    dirs.push(dir);
    const vaultPath = path.join(dir, 'trust-vault.dat');
    const mockSafe = createMockSafeStorage();

    const store = new TrustStore(vaultPath, mockSafe);
    const token1 = store.getOrCreateBridgeToken();
    expect(token1).toMatch(/^[a-f0-9]{64}$/);
    expect(store.getOrCreateBridgeToken()).toBe(token1);

    const secretKey = 'sk-super-secret-llm-key-9876543210';
    const pub = store.saveLlmConfig({
      mode: 'llm',
      provider: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: secretKey,
      model: 'gpt-4o-mini',
      guardianName: 'Focus Coach',
      persona: 'gentle',
    });

    expect(pub.hasApiKey).toBe(true);
    expect(pub.dpapiProtected).toBe(true);
    expect(pub.apiKeyMasked).toBe('sk-••••3210');
    expect(JSON.stringify(pub)).not.toContain(secretKey);

    // Raw file on disk is DPV1-encrypted and does NOT contain plaintext secretKey or bridgeToken
    const rawDisk = fs.readFileSync(vaultPath);
    expect(rawDisk.subarray(0, 4).toString('ascii')).toBe('DPV1');
    expect(rawDisk.toString('utf8')).not.toContain(secretKey);
    expect(rawDisk.toString('utf8')).not.toContain(token1);

    // Reload from disk and verify round-trip + preservation when updating non-key fields
    const reloaded = new TrustStore(vaultPath, mockSafe);
    expect(reloaded.getOrCreateBridgeToken()).toBe(token1);
    expect(reloaded.getLlmConfigInternal().apiKey).toBe(secretKey);

    const updatedPub = reloaded.saveLlmConfig({ model: 'gpt-4.1-mini', persona: 'minimal' });
    expect(updatedPub.hasApiKey).toBe(true);
    expect(reloaded.getLlmConfigInternal().apiKey).toBe(secretKey);
    expect(reloaded.getLlmConfigInternal().model).toBe('gpt-4.1-mini');

    // Explicit clear wipes API key
    const cleared = reloaded.saveLlmConfig({ clearApiKey: true });
    expect(cleared.hasApiKey).toBe(false);
    expect(cleared.apiKeyMasked).toBe('');
    expect(reloaded.getLlmConfigInternal().apiKey).toBe('');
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

    for (const proc of ['taskmgr', 'TaskMgr.exe', 'systemsettings', 'explorer']) {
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
