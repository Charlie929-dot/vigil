import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserBridgeServer } from './browserBridge';
import { isUnsafePresetPath, loadExternalLocalPreset } from './externalPreset';
import { evaluatePolicyDesktop, matchesAllowedProcess, matchesBlockedPattern } from './policyEval';
import {
  extractRegistrableHost,
  sanitizeOutboundPayload,
  sanitizeTelemetryForPrivacy,
  stripUrlsInText,
} from './privacy';
import { DesktopRelayClient } from './relayClient';
import { isLoopbackHttpUrl, resolveSafeDevUrl } from './securityHelpers';
import {
  ALLOWED_RECOVERY_ACTIONS,
  isBlockedLlmUrl,
  shouldReuseSavedLlmApiKey,
  SyncEngine,
  type VerifiedServerSnapshot,
} from './sync';
import { computePublicKeyFingerprint, TrustStore, type SafeStorageLike } from './trustStore';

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

  function createBridge(opts?: {
    token?: string;
    privacyMode?: boolean;
    policyOverrides?: Record<string, unknown>;
    tempGrants?: any[];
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

  it('compiles dynamic assistantDomains and tempAllow into extension DNR rules with zero hardcoded personal domains', () => {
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
    const tempAllowRule = withAssistant.rules.find(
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
    normal.startLocalEmergency('urgent');
    const noticesBefore = normal.data.pendingNotices.length;
    expect(normal.applyLocalRevoke('all', 1700000100, 'revoke1:all:1700000100:sig')).toBe(true);
    expect(normal.data.emergency.phase).toBe('idle');
    expect(normal.data.emergency.decidedBy).toBe('guardian');
    expect(normal.data.pendingNotices.length).toBe(noticesBefore);
    // Replaying exact same revoke token returns false
    expect(normal.applyLocalRevoke('all', 1700000100, 'revoke1:all:1700000100:sig')).toBe(false);
  });

  it('enforces LLM API key origin isolation and blocks link-local/metadata URLs', () => {
    expect(shouldReuseSavedLlmApiKey('https://api.openai.com/v1', 'https://api.openai.com/v1')).toBe(true);
    expect(shouldReuseSavedLlmApiKey('https://api.openai.com/v2', 'https://api.openai.com/v1')).toBe(true);
    expect(shouldReuseSavedLlmApiKey('https://attacker.example/v1', 'https://api.openai.com/v1')).toBe(false);
    expect(shouldReuseSavedLlmApiKey('http://api.openai.com/v1', 'https://api.openai.com/v1')).toBe(false);

    expect(isBlockedLlmUrl('http://169.254.169.254/latest/meta-data')).toBe(true);
    expect(isBlockedLlmUrl('http://[fe80::1]/v1')).toBe(true);
    expect(isBlockedLlmUrl('http://0.0.0.0:11434/v1')).toBe(true);
    expect(isBlockedLlmUrl('file:///etc/passwd')).toBe(true);
    expect(isBlockedLlmUrl('http://127.0.0.1:11434/v1')).toBe(false);
    expect(isBlockedLlmUrl('https://api.openai.com/v1')).toBe(false);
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
    legacyUnlocked: false,
    legacyUnlockUntil: 0,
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
    setLlmConfigProvider: () => {},
    wipeData: async () => {},
    stop: () => {},
    pushLlmConfigLive: async () => ({ ok: true }),
    ensureStarted: async () => ({ url: 'http://127.0.0.1:47820' }),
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

    expect(isLoopbackHttpUrl('http://[::1]:11434/v1')).toBe(true);
    expect(isLoopbackHttpUrl('https://127.0.0.1:8443')).toBe(true);
    expect(isLoopbackHttpUrl('http://192.168.1.10:11434')).toBe(false);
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

    // Legitimate local emergency + signed emergency1: approve verdict works cleanly
    const em = sync.trustStore.startLocalEmergency('real emergency');
    const endSec = Math.floor(Date.now() / 1000) + 1200;
    const body = `emergency1:${em.requestId}:approve:${endSec}`;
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

    // Explicit reset clears onboardingDone
    await sync.resetToCleanInitial();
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
    clockStore.startLocalEmergency('clock jump test');
    // Jump wall clock +120s without advancing hrtime
    dateSpy.mockReturnValue(realNow + 120_000);
    expect(clockStore.advanceLocalEmergency()).toBe(false);
    expect(clockStore.data.emergency.phase).toBe('waiting');
    // Explicit simulated nowMs still advances deterministically
    expect(clockStore.advanceLocalEmergency(realNow + 61_000)).toBe(true);
    expect(clockStore.data.emergency.phase).toBe('auto_released');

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
    validRetained.legacyUnlocked = true;
    validRetained.legacyUnlockUntil = Date.now() + 60_000;
    coldVault.data.retainedRulesSnapshot = validRetained;
    coldVault.save();

    const okSync = new SyncEngine(createFakeLocalServer(), {
      userDataDir: coldDir,
      safeStorage: mockSafe,
    });
    expect(okSync.getSnapshot()).not.toBeNull();
    expect(okSync.signatureValid).toBe(true);
    expect(okSync.getSnapshot()?.curfewPassActive).toBe(false);
    expect(okSync.getSnapshot()?.legacyUnlocked).toBe(false);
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
    await expect(sync.recoveryAction('../../admin/llm/config')).rejects.toThrow(/非法接续操作/);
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

    await sync.startEmergency('急需访问github.com/org/secret-repo处理故障');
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
