import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WsConnection, acceptWebSocketUpgrade, connectWebSocket } from './ws-lite.mjs';
import {
  ensureKeyPairIdentity,
  signPolicyEnvelope,
  verifyBonusGrantToken,
  verifyPolicyEnvelope,
  verifyTempGrantToken,
} from './crypto.mjs';
import { createVigilServer, formatStartupBanner } from './index.mjs';
import {
  AGENT_APPS,
  createDeveloperFocusPolicy,
  createEmptyPolicy,
  createFocusStudyPolicy,
  createLightBlacklistPolicy,
  createPolicyFromPreset,
  evaluatePolicy,
  isAssistantHost,
  parseAgentLockConfig,
  serializeAgentLockConfig,
} from './policy.mjs';
import { applyExternalPresetToPolicy, loadExternalPreset } from './preset-loader.mjs';

const day = { dayOfWeek: 3, minuteOfDay: 720 };
const night = { dayOfWeek: 3, minuteOfDay: 120 };

describe('P0.1 Generic Presets, assistantDomains Signing & External Preset Overrides', () => {
  it('converges AGENT_APPS to mainstream AI/coding tools and builds 3 generic preset factories', () => {
    expect(AGENT_APPS).toEqual([
      'codex', 'claude', 'cursor', 'windsurf', 'deepseek', 'kimi', 'ollama', 'antigravity', 'orca',
    ]);

    const study = createFocusStudyPolicy('Guardian', { assistantDomains: ['assistant.example'] });
    expect(study.mode).toBe('whitelist');
    expect(study.dailyLimitMinutes).toBe(30);
    expect(study.appGroups).toHaveLength(0);
    expect(study.assistantDomains).toEqual(['assistant.example']);
    expect(study.allowedDomains).toEqual([]);

    const dev = createDeveloperFocusPolicy('Guardian', { includeAgentGroup: true });
    expect(dev.mode).toBe('whitelist');
    expect(dev.appGroups).toHaveLength(1);
    expect(dev.appGroups[0].id).toBe('ai-agents');
    expect(dev.appGroups[0].minutes).toBe(0);
    expect(dev.appGroups[0].apps).toEqual(AGENT_APPS);

    const devNoAgents = createDeveloperFocusPolicy('Guardian', { includeAgentGroup: false });
    expect(devNoAgents.appGroups).toHaveLength(0);

    const light = createLightBlacklistPolicy('Guardian', {
      blockedApps: ['steam', 'discord'],
      blockedDomains: ['video.example'],
    });
    expect(light.mode).toBe('blacklist');
    expect(light.patterns).toEqual(['steam', 'discord']);
    expect(light.blockedDomains).toEqual(['video.example']);
    expect(light.appGroups).toHaveLength(1);

    expect(createPolicyFromPreset('focus_study').mode).toBe('whitelist');
    expect(createPolicyFromPreset('developer_focus').appGroups[0]?.id).toBe('ai-agents');
    expect(createPolicyFromPreset('light_blacklist').mode).toBe('blacklist');
  });

  it('round-trips assistantDomains through serialize/parse/sign and stays backward-compatible when omitted', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-sign-test-'));
    try {
      const identity = ensureKeyPairIdentity(tmpDir);
      const policy = createFocusStudyPolicy('Guardian', {
        assistantDomains: ['https://Assistant.Example/', 'chat.study.example'],
        allowedDomains: ['study.example'],
      });
      policy.curfew.enabled = true;
      policy.blockedDomains = ['videos.assistant.example'];

      const serialized = serializeAgentLockConfig(policy);
      expect(serialized).toContain('assistant_domains=assistant.example,chat.study.example');

      const parsed = parseAgentLockConfig(serialized);
      expect(parsed.assistantDomains).toEqual(['assistant.example', 'chat.study.example']);

      const env = signPolicyEnvelope(identity, policy, 2);
      const verified = verifyPolicyEnvelope(identity.publicKeyPem, env);
      expect(verified.ok).toBe(true);
      expect(verified.policy.assistantDomains).toEqual(['assistant.example', 'chat.study.example']);

      // Curfew allow for root + non-blocked subdomain, deny for explicitly blocked subdomain & spoofs
      expect(evaluatePolicy(verified.policy, { ...night, processName: 'firefox', url: 'https://assistant.example/' }).matchedRule).toBe('assistant_host');
      expect(evaluatePolicy(verified.policy, { ...night, processName: 'firefox', url: 'https://sub.assistant.example/room' }).matchedRule).toBe('assistant_host');
      expect(evaluatePolicy(verified.policy, { ...night, processName: 'firefox', url: 'https://videos.assistant.example/' }).verdict).toBe('CURFEW');
      expect(evaluatePolicy(verified.policy, { ...night, processName: 'firefox', url: 'https://evilassistant.example/' }).verdict).toBe('CURFEW');
      expect(evaluatePolicy(verified.policy, { ...night, processName: 'firefox', url: 'https://assistant.example.evil.com/' }).verdict).toBe('CURFEW');
      expect(isAssistantHost('evilassistant.example', ['assistant.example'])).toBe(false);
      expect(isAssistantHost('assistant.example.evil.com', ['assistant.example'])).toBe(false);

      // Backward compatibility: older signed policy omitting assistantDomains
      const legacySerialized = serialized
        .split('\n')
        .filter((l) => !l.startsWith('assistant_domains='))
        .join('\n');
      const legacyParsed = parseAgentLockConfig(legacySerialized, policy);
      expect(legacyParsed.assistantDomains).toEqual([]);

      const olderPolicy = createEmptyPolicy('Legacy');
      delete olderPolicy.assistantDomains;
      olderPolicy.mode = 'whitelist';
      olderPolicy.curfew.enabled = true;
      olderPolicy.allowedDomains = ['study.example'];
      const olderEnv = signPolicyEnvelope(identity, olderPolicy, 1);
      const olderVerified = verifyPolicyEnvelope(identity.publicKeyPem, olderEnv);
      expect(olderVerified.ok).toBe(true);
      expect(evaluatePolicy(olderVerified.policy, { ...night, processName: 'firefox', url: 'https://study.example/docs' }).verdict).toBe('ALLOW');
      expect(evaluatePolicy(olderVerified.policy, { ...night, processName: 'firefox', url: 'https://assistant.example/' }).verdict).toBe('CURFEW');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('loads external local preset from VIGIL_PRESET_FILE and VIGIL_ASSISTANT_DOMAINS and exposes it via API', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-ext-preset-'));
    const presetPath = path.join(tmpDir, 'personal-preset.json');
    fs.writeFileSync(
      presetPath,
      JSON.stringify({
        name: '我的本地学习配置',
        mode: 'whitelist',
        assistantDomains: ['assistant.example'],
        allowedDomains: ['study.example', 'docs.study.example'],
        blockedDomains: ['video.example'],
        agentApps: ['codex', 'claude'],
        dailyLimitMinutes: 45,
      }),
      'utf8',
    );

    const prevEnvDomains = process.env.VIGIL_ASSISTANT_DOMAINS;
    const prevEnvFile = process.env.VIGIL_PRESET_FILE;
    let srv;
    try {
      process.env.VIGIL_ASSISTANT_DOMAINS = 'ops.assistant.example';
      process.env.VIGIL_PRESET_FILE = presetPath;

      const loaded = loadExternalPreset();
      expect(loaded.available).toBe(true);
      expect(loaded.source).toBe('file+env');
      expect(loaded.name).toBe('我的本地学习配置');
      expect(loaded.assistantDomains).toEqual(['assistant.example', 'ops.assistant.example']);
      expect(loaded.allowedDomains).toEqual(['study.example', 'docs.study.example']);
      expect(loaded.agentApps).toEqual(['codex', 'claude']);

      const applied = applyExternalPresetToPolicy(createEmptyPolicy('PA'), loaded);
      expect(applied.mode).toBe('whitelist');
      expect(applied.dailyLimitMinutes).toBe(45);
      expect(applied.appGroups[0]?.apps).toEqual(['codex', 'claude']);

      srv = createVigilServer({
        dataDir: path.join(tmpDir, 'srv'),
        host: '127.0.0.1',
        port: 0,
      });
      const started = await srv.start();
      const paired = await fetch(`${started.url}/api/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: started.pairingCode, deviceName: 'PresetPC' }),
      }).then((r) => r.json());
      expect(paired.ok).toBe(true);

      const extRes = await fetch(`${started.url}/api/presets/external`, {
        headers: { 'X-Device-Token': paired.deviceToken },
      }).then((r) => r.json());
      expect(extRes.ok).toBe(true);
      const adminPreset = await fetch(`${started.url}/api/admin/presets/external`, {
        headers: { Authorization: `Bearer ${started.adminToken}` },
      });
      expect(await adminPreset.json()).toEqual(extRes);
      expect((await fetch(`${started.url}/api/admin/presets/external`)).ok).toBe(false);
      expect(extRes.available).toBe(true);
      expect(extRes.assistantDomains).toContain('assistant.example');
      expect(extRes.assistantDomains).toContain('ops.assistant.example');

      const setupRes = await fetch(`${started.url}/api/setup/initial-policy`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Device-Token': paired.deviceToken,
        },
        body: JSON.stringify({ presetKey: 'local_custom' }),
      }).then((r) => r.json());
      expect(setupRes.ok).toBe(true);
      expect(setupRes.snapshot.policy.mode).toBe('whitelist');
      expect(setupRes.snapshot.policy.dailyLimitMinutes).toBe(45);
      expect(setupRes.snapshot.policy.assistantDomains).toEqual(['assistant.example', 'ops.assistant.example']);
      expect(setupRes.snapshot.policy.allowedDomains).toEqual(['study.example', 'docs.study.example']);
    } finally {
      if (srv) await srv.stop();
      if (prevEnvDomains === undefined) delete process.env.VIGIL_ASSISTANT_DOMAINS;
      else process.env.VIGIL_ASSISTANT_DOMAINS = prevEnvDomains;
      if (prevEnvFile === undefined) delete process.env.VIGIL_PRESET_FILE;
      else process.env.VIGIL_PRESET_FILE = prevEnvFile;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('replaces preset allowed apps when replaceAllowed: true while keeping merge compatibility by default', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-replace-allowed-'));
    let srv;
    try {
      srv = createVigilServer({
        dataDir: tmpDir,
        host: '127.0.0.1',
        port: 0,
        localTrial: true,
      });
      const started = await srv.start();
      const paired = await fetch(`${started.url}/api/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: started.pairingCode, deviceName: 'SetupPC' }),
      }).then((r) => r.json());
      expect(paired.ok).toBe(true);

      // 1) Without replaceAllowed: merges user list with preset defaults
      const mergedRes = await fetch(`${started.url}/api/setup/initial-policy`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Device-Token': paired.deviceToken,
        },
        body: JSON.stringify({
          presetKey: 'focus_study',
          allowedApps: ['anki'],
        }),
      }).then((r) => r.json());
      expect(mergedRes.ok).toBe(true);
      expect(mergedRes.snapshot.policy.allowed).toContain('winword');
      expect(mergedRes.snapshot.policy.allowed).toContain('anki');

      // 2) With replaceAllowed: true -> replaces preset defaults cleanly
      const replacedRes = await fetch(`${started.url}/api/setup/initial-policy`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Device-Token': paired.deviceToken,
        },
        body: JSON.stringify({
          presetKey: 'focus_study',
          allowedApps: ['Code.exe', 'obsidian', 'code'],
          replaceAllowed: true,
        }),
      }).then((r) => r.json());
      expect(replacedRes.ok).toBe(true);
      expect(replacedRes.snapshot.policy.allowed).toEqual(['code', 'obsidian']);
      expect(replacedRes.snapshot.policy.allowed).not.toContain('winword');

      // 3) With replaceAllowed: true and empty array [] -> clears allowed list
      const clearedRes = await fetch(`${started.url}/api/setup/initial-policy`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Device-Token': paired.deviceToken,
        },
        body: JSON.stringify({
          presetKey: 'developer_focus',
          allowedApps: [],
          replaceAllowed: true,
        }),
      }).then((r) => r.json());
      expect(clearedRes.ok).toBe(true);
      expect(clearedRes.snapshot.policy.allowed).toEqual([]);
    } finally {
      if (srv) await srv.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('P0.2 Security Baseline (/api/pair Rate Limit & Lockout, CORS Tightening, Token Redaction)', () => {
  let tmpDir;
  let srv;
  let baseUrl;
  let adminToken;
  let initialCode;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-sec-test-'));
    srv = createVigilServer({
      dataDir: tmpDir,
      host: '127.0.0.1',
      port: 0,
      trustProxy: true,
      corsOrigins: 'https://panel.vigil.local,https://admin.example',
    });
    const started = await srv.start();
    baseUrl = started.url;
    adminToken = started.adminToken;
    initialCode = started.pairingCode;
  });

  afterAll(async () => {
    await srv.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('tightens CORS: echoes allowed origins + Vary: Origin, rejects untrusted origins, never emits *', async () => {
    const allowedOrigins = [
      'http://localhost:4173',
      'http://127.0.0.1:47820',
      'file://',
      'null',
      'https://panel.vigil.local',
      'https://admin.example',
    ];
    for (const origin of allowedOrigins) {
      const res = await fetch(`${baseUrl}/health`, { headers: { Origin: origin } });
      expect(res.status).toBe(200);
      expect(res.headers.get('access-control-allow-origin')).toBe(origin);
      expect(res.headers.get('vary')).toBe('Origin');

      const opt = await fetch(`${baseUrl}/health`, { method: 'OPTIONS', headers: { Origin: origin } });
      expect(opt.status).toBe(204);
      expect(opt.headers.get('access-control-allow-origin')).toBe(origin);
    }

    const blockedOrigins = [
      'https://evil.example',
      'http://localhost.evil.example',
      'http://127.0.0.1.evil.example',
    ];
    for (const origin of blockedOrigins) {
      const res = await fetch(`${baseUrl}/health`, { headers: { Origin: origin } });
      expect(res.status).toBe(200);
      expect(res.headers.get('access-control-allow-origin')).toBeNull();
      expect(res.headers.get('vary')).toBe('Origin');

      const opt = await fetch(`${baseUrl}/health`, { method: 'OPTIONS', headers: { Origin: origin } });
      expect(opt.status).toBe(403);
      expect(opt.headers.get('access-control-allow-origin')).toBeNull();
    }

    // No Origin header -> never returns '*'
    const bare = await fetch(`${baseUrl}/health`);
    expect(bare.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('rate-limits /api/pair per IP (429 + Retry-After after 5 failures) and invalidates pairing code after 10 consecutive failures', async () => {
    // IP 1: 5 failures -> 401, 6th -> 429 with Retry-After
    for (let i = 0; i < 5; i++) {
      const res = await fetch(`${baseUrl}/api/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.10' },
        body: JSON.stringify({ code: 'BAD-001', deviceName: 'Attacker1' }),
      });
      expect(res.status).toBe(401);
    }
    const throttled = await fetch(`${baseUrl}/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.10' },
      body: JSON.stringify({ code: initialCode, deviceName: 'Attacker1' }),
    });
    expect(throttled.status).toBe(429);
    const retryAfter = Number(throttled.headers.get('retry-after'));
    expect(retryAfter).toBeGreaterThan(0);

    // IP 2: 5 more failures -> global consecutive failures reaches 10 -> invalidates current pairing code & logs audit
    let lastBody;
    for (let i = 0; i < 5; i++) {
      const res = await fetch(`${baseUrl}/api/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.11' },
        body: JSON.stringify({ code: 'BAD-002', deviceName: 'Attacker2' }),
      });
      expect(res.status).toBe(401);
      lastBody = await res.json();
    }
    expect(lastBody.code).toBe('PAIRING_CODE_INVALIDATED');

    // Audit log recorded the invalidation
    expect(srv.store.state.auditLog.some((e) => e.kind === 'tamper' && e.title.includes('作废'))).toBe(true);

    // Fresh IP trying the OLD valid pairing code must now fail
    const oldCodeAttempt = await fetch(`${baseUrl}/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.12' },
      body: JSON.stringify({ code: initialCode, deviceName: 'LegitPC' }),
    });
    expect(oldCodeAttempt.status).toBe(401);
    const oldCodeBody = await oldCodeAttempt.json();
    expect(oldCodeBody.code).toBe('PAIRING_CODE_INVALIDATED');

    // Admin regenerates pairing code -> pairing works again cleanly
    const regen = await fetch(`${baseUrl}/api/admin/pairing-code`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
    }).then((r) => r.json());
    expect(regen.ok).toBe(true);
    expect(regen.pairing.code).toBeTruthy();
    expect(regen.pairing.code).not.toBe(initialCode);

    const paired = await fetch(`${baseUrl}/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.12' },
      body: JSON.stringify({ code: regen.pairing.code, deviceName: 'LegitPC' }),
    }).then((r) => r.json());
    expect(paired.ok).toBe(true);
  });

  it('redacts admin token in startup banner when VIGIL_QUIET_TOKENS=1', () => {
    const info = {
      url: 'http://127.0.0.1:47820',
      relayWsUrl: 'ws://127.0.0.1:47820/ws/relay',
      authorityMode: 'server',
      fingerprint: 'a'.repeat(64),
      pairingCode: 'ABC-123',
      adminToken: 'super-secret-admin-token-xyz',
    };
    const brain = { mode: 'relay' };

    const normalBanner = formatStartupBanner(info, brain, {});
    expect(normalBanner).toContain('super-secret-admin-token-xyz');

    const quietBanner = formatStartupBanner(info, brain, { VIGIL_QUIET_TOKENS: '1' });
    expect(quietBanner).not.toContain('super-secret-admin-token-xyz');
    expect(quietBanner).toContain('redacted');
  });
});

describe('P0/P1 Server Security & Hardening Regressions', () => {
  it('locks /api/setup/initial-policy after onboardingDone in remote mode, applies blockedApps & empty domain arrays, and enforces server-side 60s emergency escrow', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-p0-sec-'));
    const srv = createVigilServer({
      dataDir: tmpDir,
      host: '127.0.0.1',
      port: 0,
      localTrial: false,
      relayToken: 'relay-only-secret-token',
    });
    const started = await srv.start();
    try {
      // Relay-only token must NOT access /api/admin/*
      const relayAsAdmin = await fetch(`${started.url}/api/admin/overview`, {
        headers: { Authorization: 'Bearer relay-only-secret-token' },
      });
      expect(relayAsAdmin.status).toBe(401);

      const paired = await fetch(`${started.url}/api/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: started.pairingCode, deviceName: 'LockedPC' }),
      }).then((r) => r.json());
      expect(paired.ok).toBe(true);

      // Initial setup with focus_study + blockedApps + explicit empty domains succeeds once
      const initRes = await fetch(`${started.url}/api/setup/initial-policy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Device-Token': paired.deviceToken },
        body: JSON.stringify({
          presetKey: 'focus_study',
          blockedApps: ['steam', 'discord'],
          blockedDomains: [],
          allowedDomains: [],
        }),
      }).then((r) => r.json());
      expect(initRes.ok).toBe(true);
      expect(initRes.snapshot.onboardingDone).toBe(true);
      expect(initRes.snapshot.policy.appGroups.some((g) => g.id === 'guarded-apps' && g.apps.includes('steam'))).toBe(true);
      expect(initRes.snapshot.policy.blockedDomains).toEqual([]);
      expect(initRes.snapshot.policy.allowedDomains).toEqual([]);

      // Second /api/setup/initial-policy call must be rejected with 403 when localTrial=false
      const overwriteRes = await fetch(`${started.url}/api/setup/initial-policy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Device-Token': paired.deviceToken },
        body: JSON.stringify({ mode: 'blacklist', dailyLimitMinutes: 1440 }),
      });
      expect(overwriteRes.status).toBe(403);

      // Submission cannot start the receipt clock, even with a supplied deadline.
      const beforeStart = Date.now();
      const emgRes = await fetch(`${started.url}/api/emergency/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Device-Token': paired.deviceToken },
        body: JSON.stringify({ target:'steam.exe', requestId: 'bad:id:colon', startedAt: 0, waitEndsAt: beforeStart + 1000, reason: 'test' }),
      }).then((r) => r.json());
      expect(emgRes.ok).toBe(true);
      expect(emgRes.snapshot.emergency.requestId).not.toContain(':');
      expect(emgRes.snapshot.emergency.waitEndsAt).toBe(0);
      srv.store.tickTimers();
      expect(srv.store.state.emergency.phase).toBe('waiting');
    } finally {
      await srv.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('tightens CORS Origin: null on 0.0.0.0 and rejects removed legacy model endpoints', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-cors-removed-'));
    const srv = createVigilServer({ dataDir: tmpDir, host: '0.0.0.0', port: 0, localTrial: false });
    const started = await srv.start();
    try {
      const nullCors = await fetch(`${started.url}/health`, { headers: { Origin: 'null' } });
      expect(nullCors.headers.get('access-control-allow-origin')).toBeNull();
      const nullOpt = await fetch(`${started.url}/health`, { method: 'OPTIONS', headers: { Origin: 'null' } });
      expect(nullOpt.status).toBe(403);
      for (const route of ['config', 'test']) {
        const res = await fetch(`${started.url}/api/admin/llm/${route}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${started.adminToken}` },
          body: JSON.stringify({}),
        });
        expect(res.status).toBe(404);
      }
    } finally {
      await srv.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('hardens 72h recovery against unsigned handovers, idle confirm, tail leak, and unsigned device veto; fails closed on corrupt state.json', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-rec-sec-'));
    const srv = createVigilServer({ dataDir: tmpDir, host: '127.0.0.1', port: 0, localTrial: false });
    const started = await srv.start();
    try {
      const paired = await fetch(`${started.url}/api/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: started.pairingCode, deviceName: 'RecPC' }),
      }).then((r) => r.json());
      const devHeaders = { 'Content-Type': 'application/json', 'X-Device-Token': paired.deviceToken };

      // Confirming from idle with empty tail must fail
      const idleConfirm = await fetch(`${started.url}/api/recovery/confirm`, {
        method: 'POST',
        headers: devHeaders,
        body: JSON.stringify({ tail: '' }),
      });
      expect(idleConfirm.status).toBe(400);

      // Start challenge -> reject unsigned 3-field handover
      await fetch(`${started.url}/api/recovery/challenge`, { method: 'POST', headers: devHeaders });
      const unsignedInspect = await fetch(`${started.url}/api/recovery/inspect`, {
        method: 'POST',
        headers: devHeaders,
        body: JSON.stringify({ packageText: `handover1:${'b'.repeat(64)}:12345678` }),
      });
      expect(unsignedInspect.status).toBe(400);

      // Device calling /api/recovery/veto without a valid signed veto1 token must fail (must NOT mint server veto)
      const unsignedVeto = await fetch(`${started.url}/api/recovery/veto`, {
        method: 'POST',
        headers: devHeaders,
        body: JSON.stringify({}),
      });
      expect(unsignedVeto.status).toBe(400);
    } finally {
      await srv.stop();
    }

    // Corrupt state.json must back up and fail closed instead of silently overwriting
    fs.writeFileSync(path.join(tmpDir, 'state.json'), '{not-valid-json', 'utf8');
    expect(() => createVigilServer({ dataDir: tmpDir, host: '127.0.0.1', port: 0 })).toThrow(/corrupt/i);
    const backups = fs.readdirSync(tmpDir).filter((f) => f.startsWith('state.json.corrupt-'));
    expect(backups.length).toBeGreaterThanOrEqual(1);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('H3/H8/M3 regressions: WS Origin rejection, ws-lite fragment cap & unmasked reject, and heartbeat prototype guard', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-h348-'));
    const srv = createVigilServer({ dataDir: tmpDir, host: '0.0.0.0', port: 0, localTrial: false });
    const started = await srv.start();
    try {
      // 1) H3: /ws/relay upgrade rejects disallowed Origin and Origin: null (on 0.0.0.0) with 403
      const rawUpgrade = (originHeader) =>
        new Promise((resolve, reject) => {
          const sock = net.connect({ host: '127.0.0.1', port: started.port }, () => {
            const lines = [
              'GET /ws/relay HTTP/1.1',
              `Host: 127.0.0.1:${started.port}`,
              'Upgrade: websocket',
              'Connection: Upgrade',
              'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
              'Sec-WebSocket-Version: 13',
            ];
            if (originHeader !== undefined) lines.push(`Origin: ${originHeader}`);
            sock.write(`${lines.join('\r\n')}\r\n\r\n`);
          });
          let data = '';
          sock.on('data', (chunk) => {
            data += chunk.toString('utf8');
            if (data.includes('\r\n\r\n')) {
              sock.destroy();
              resolve(data.split('\r\n')[0]);
            }
          });
          sock.on('error', reject);
        });

      expect(await rawUpgrade('https://evil.example')).toContain('403');
      expect(await rawUpgrade('null')).toContain('403');
      expect(await rawUpgrade('http://127.0.0.1:4173')).toContain('101');
      expect(await rawUpgrade(undefined)).toContain('101');

      // 3) M3: recordHeartbeat rejects prototype pollution keys & unknown group IDs
      const beforeToString = srv.store.state.usage.groupUsed.toString;
      srv.store.recordHeartbeat(null, {
        groupDeltaMinutes: JSON.parse('{"__proto__":5,"constructor":5,"toString":5,"nonexistent":10}'),
      });
      expect(srv.store.state.usage.groupUsed.toString).toBe(beforeToString);
      expect(Object.hasOwn(srv.store.state.usage.groupUsed, 'toString')).toBe(false);
      expect(Object.hasOwn(srv.store.state.usage.groupUsed, 'nonexistent')).toBe(false);
      expect(({}).polluted).toBeUndefined();
    } finally {
      await srv.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 4) H8: ws-lite rejects unmasked client frames (1002) and >256 0-byte continuation frames (1009)
    const wsTestSrv = http.createServer();
    const serverConns = [];
    wsTestSrv.on('upgrade', (req, sock, head) => {
      const ws = acceptWebSocketUpgrade(req, sock, head);
      if (ws) serverConns.push(ws);
    });
    await new Promise((r) => wsTestSrv.listen(0, '127.0.0.1', r));
    const wsPort = wsTestSrv.address().port;

    const openRawWs = () =>
      new Promise((resolve, reject) => {
        const sock = net.connect({ host: '127.0.0.1', port: wsPort }, () => {
          sock.write(
            [
              'GET / HTTP/1.1',
              `Host: 127.0.0.1:${wsPort}`,
              'Upgrade: websocket',
              'Connection: Upgrade',
              'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
              'Sec-WebSocket-Version: 13',
              '\r\n',
            ].join('\r\n'),
          );
        });
        let acc = Buffer.alloc(0);
        const onData = (c) => {
          acc = Buffer.concat([acc, c]);
          const idx = acc.indexOf('\r\n\r\n');
          if (idx >= 0) {
            sock.off('data', onData);
            resolve(sock);
          }
        };
        sock.on('data', onData);
        sock.on('error', reject);
      });

    try {
      // Unmasked client text frame -> server closes with 1002
      const s1 = await openRawWs();
      const closeCode1 = new Promise((resolve) => {
        s1.on('data', (buf) => {
          if (buf.length >= 4 && (buf[0] & 0x0f) === 0x8) {
            resolve(buf.readUInt16BE(2));
          }
        });
      });
      s1.write(Buffer.from([0x81, 0x02, 0x68, 0x69])); // fin=1, text, masked=0, "hi"
      expect(await closeCode1).toBe(1002);
      s1.destroy();

      // >256 masked 0-byte continuation frames -> server closes with 1009
      const s2 = await openRawWs();
      const closeCode2 = new Promise((resolve) => {
        s2.on('data', (buf) => {
          if (buf.length >= 4 && (buf[0] & 0x0f) === 0x8) {
            resolve(buf.readUInt16BE(2));
          }
        });
      });
      const frames = [Buffer.from([0x01, 0x80, 1, 2, 3, 4])]; // fin=0, opcode=1, masked=1, len=0
      for (let i = 0; i < 260; i++) {
        frames.push(Buffer.from([0x00, 0x80, 1, 2, 3, 4])); // fin=0, opcode=0, masked=1, len=0
      }
      s2.write(Buffer.concat(frames));
      expect(await closeCode2).toBe(1009);
      s2.destroy();
    } finally {
      for (const c of serverConns) c.close();
      await new Promise((r) => wsTestSrv.close(r));
    }
  });

  it('sanitizes blockedApps and deduplicates cross-group apps in /api/admin/policy and two-step group edit', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-dedup-route-'));
    let srv;
    try {
      srv = createVigilServer({ dataDir: tmpDir, host: '127.0.0.1', port: 0 });
      const started = await srv.start();
      const hdrs = { 'Content-Type': 'application/json', Authorization: `Bearer ${started.adminToken}` };

      const polRes = await fetch(`${started.url}/api/admin/policy`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({
          blockedApps: ['Firefox.exe', 'firefox', 'Discord.exe'],
          appGroups: [
            { id: 'games', label: '游戏', apps: ['steam', 'codex'], start: '19:00', end: '22:00', minutes: 60 },
            { id: 'ai-agents', label: 'AI', apps: ['codex', 'claude'], start: '00:00', end: '00:00', minutes: 0 },
          ],
        }),
      }).then((r) => r.json());
      expect(polRes.ok).toBe(true);
      expect(polRes.snapshot.policy.blockedApps).toEqual(['firefox', 'discord']);
      // codex must only appear in one group (no silent shadowing)
      const groupsWithCodex = polRes.snapshot.policy.appGroups.filter((g) => g.apps.includes('codex'));
      expect(groupsWithCodex).toHaveLength(1);

      // Two-step preview/commit moving codex into ai-agents removes it cleanly from games
      const preview = await fetch(`${started.url}/api/admin/group-edit/preview`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ groupId: 'ai-agents', apps: ['codex', 'claude'] }),
      }).then((r) => r.json());
      expect(preview.ok).toBe(true);

      const commit = await fetch(`${started.url}/api/admin/group-edit/commit`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ groupId: 'ai-agents', apps: ['codex', 'claude'], ticket: preview.ticket }),
      }).then((r) => r.json());
      expect(commit.ok).toBe(true);
      expect(commit.snapshot.policy.appGroups.find((g) => g.id === 'ai-agents')?.apps).toContain('codex');
      expect(commit.snapshot.policy.appGroups.find((g) => g.id === 'games')?.apps).not.toContain('codex');
    } finally {
      if (srv) await srv.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

});
