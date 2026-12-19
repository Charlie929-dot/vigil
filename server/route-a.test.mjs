import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WsConnection, acceptWebSocketUpgrade, connectWebSocket } from './ws-lite.mjs';
import { guardianStatus } from './status.js';
import {
  ensureKeyPairIdentity,
  signPolicyEnvelope,
  verifyBonusGrantToken,
  verifyPolicyEnvelope,
  verifyTempGrantToken,
} from './crypto.mjs';
import {
  buildSignedProposal,
  negotiateWithGuardianServer,
  parseLlmGuardianOutput,
} from './guardian.mjs';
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
    const brain = { mode: 'llm', webhookUrlMasked: '' };

    const normalBanner = formatStartupBanner(info, brain, {});
    expect(normalBanner).toContain('super-secret-admin-token-xyz');

    const quietBanner = formatStartupBanner(info, brain, { VIGIL_QUIET_TOKENS: '1' });
    expect(quietBanner).not.toContain('super-secret-admin-token-xyz');
    expect(quietBanner).toContain('redacted');
  });
});

describe('P1.1 & P1.2 Built-in LLM Guardian E2E (Mock OpenAI Server + Guardrails)', () => {
  let tmpDir;
  let mockOpenAiServer;
  let mockOpenAiUrl;
  let srv;
  let baseUrl;
  let adminToken;
  let deviceToken;
  const llmRequests = [];
  let nextLlmHandler = null;

  beforeAll(async () => {
    mockOpenAiServer = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      llmRequests.push({
        url: req.url,
        headers: req.headers,
        body,
      });

      if (req.headers.authorization !== 'Bearer sk-mock-vigil-key-9876') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Invalid API key' } }));
        return;
      }

      if (nextLlmHandler) {
        const result = nextLlmHandler(body);
        res.writeHead(result.status || 200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result.payload));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-test',
          model: body.model || 'mock-gpt-4o',
          choices: [{ message: { role: 'assistant', content: 'OK' } }],
        }),
      );
    });

    await new Promise((resolve) => mockOpenAiServer.listen(0, '127.0.0.1', resolve));
    const addr = mockOpenAiServer.address();
    mockOpenAiUrl = `http://127.0.0.1:${addr.port}/v1`;

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-llm-e2e-'));
    srv = createVigilServer({
      dataDir: tmpDir,
      host: '127.0.0.1',
      port: 0,
      localTrial: true,
    });
    const started = await srv.start();
    baseUrl = started.url;
    adminToken = started.adminToken;

    const paired = await fetch(`${baseUrl}/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: started.pairingCode, deviceName: 'LlmDesktop' }),
    }).then((r) => r.json());
    deviceToken = paired.deviceToken;

    // Initialize Developer Focus policy with assistantDomains and tasks
    await fetch(`${baseUrl}/api/setup/initial-policy`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Device-Token': deviceToken,
      },
      body: JSON.stringify({
        presetKey: 'developer_focus',
        assistantDomains: ['assistant.example'],
        blockedDomains: ['bilibili.com', 'video.example'],
        tasks: ['完成算法实验', '整理笔记'],
      }),
    });
  });

  afterAll(async () => {
    await srv.stop();
    await new Promise((resolve) => mockOpenAiServer.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('configures LLM via admin API without persisting plaintext key, exposes health status, and passes connection test', async () => {
    // Test connection failure with bad key first
    const badTest = await fetch(`${baseUrl}/api/admin/llm/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        baseUrl: mockOpenAiUrl,
        apiKey: 'sk-wrong-key',
        model: 'mock-gpt-4o',
      }),
    });
    expect(badTest.status).toBe(502);
    const badBody = await badTest.json();
    expect(badBody.ok).toBe(false);
    expect(badBody.upstreamStatus).toBe(401);

    // Save valid LLM config
    const saveRes = await fetch(`${baseUrl}/api/admin/llm/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        mode: 'llm',
        provider: 'custom',
        baseUrl: mockOpenAiUrl,
        apiKey: 'sk-mock-vigil-key-9876',
        model: 'mock-gpt-4o',
        guardianName: 'Vigil 助手',
        persona: 'clear',
      }),
    }).then((r) => r.json());
    expect(saveRes.ok).toBe(true);
    expect(saveRes.config.configured).toBe(true);
    expect(saveRes.config.hasApiKey).toBe(true);
    expect(saveRes.config.apiKeyMasked).toBe('sk-m****9876');
    expect(JSON.stringify(saveRes)).not.toContain('sk-mock-vigil-key-9876');

    // Verify GET /api/admin/llm/config never exposes plaintext key
    const getRes = await fetch(`${baseUrl}/api/admin/llm/config`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    }).then((r) => r.json());
    expect(getRes.ok).toBe(true);
    expect(getRes.config.hasApiKey).toBe(true);
    expect(JSON.stringify(getRes)).not.toContain('sk-mock-vigil-key-9876');

    // Verify state.json on disk NEVER stores the plaintext API key
    srv.store.save();
    const stateDisk = fs.readFileSync(path.join(tmpDir, 'state.json'), 'utf8');
    expect(stateDisk).not.toContain('sk-mock-vigil-key-9876');

    // Health endpoint exposes server + signature validity + guardian brain status
    const health = await fetch(`${baseUrl}/health`).then((r) => r.json());
    expect(health.ok).toBe(true);
    expect(health.signature.valid).toBe(true);
    expect(health.agentBrain.mode).toBe('llm');
    expect(health.agentBrain.online).toBe(true);
    expect(health.agentBrain.llmConfigured).toBe(true);
    expect(health.agentBrain.llmModel).toBe('mock-gpt-4o');

    // Test connection using saved in-memory key (no apiKey in request body)
    nextLlmHandler = null;
    const testRes = await fetch(`${baseUrl}/api/admin/llm/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({}),
    }).then((r) => r.json());
    expect(testRes.ok).toBe(true);
    expect(testRes.model).toBe('mock-gpt-4o');
    expect(testRes.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it('completes E2E negotiation: Markdown-fenced temp_grant (capped <=60m -> temp1:) -> bonus_grant (capped <=60m -> bonus1:) -> set_tasks -> revoke_grant', async () => {
    // Step 1: Negotiate temp_grant for bilibili.com (LLM asks for 120m inside ```json fence -> guardrail caps to 60m)
    nextLlmHandler = () => ({
      payload: {
        model: 'mock-gpt-4o',
        choices: [
          {
            message: {
              role: 'assistant',
              content:
                '```json\n' +
                JSON.stringify({
                  reply: '好，看教程先给你开 bilibili.com，最多 60 分钟，看完记得回来。',
                  proposal: {
                    type: 'temp_grant',
                    kind: 'domain',
                    targets: ['https://www.bilibili.com/video/123'],
                    minutes: 120,
                  },
                }) +
                '\n```',
            },
          },
        ],
      },
    });

    const tempChat = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Device-Token': deviceToken },
      body: JSON.stringify({ text: '我需要在 B 站查一段算法讲解视频', blockedTarget: 'bilibili.com' }),
    }).then((r) => r.json());
    expect(tempChat.ok).toBe(true);
    expect(tempChat.reply.proposal.action.type).toBe('temp_grant');
    expect(tempChat.reply.proposal.action.targets).toEqual(['www.bilibili.com']);
    expect(tempChat.reply.proposal.action.minutes).toBe(60); // hard-capped <= 60m!

    // Verify full live context was injected into system prompt
    const sysPrompt = llmRequests.at(-1).body.messages[0].content;
    expect(sysPrompt).toContain('共享娱乐池');
    expect(sysPrompt).toContain('完成算法实验');
    expect(sysPrompt).toContain('bilibili.com');
    expect(sysPrompt).toContain('ai-agents');

    // Apply temp_grant proposal -> issues real signed temp1: token
    const tempApply = await fetch(`${baseUrl}/api/proposals/${tempChat.reply.proposal.id}/apply`, {
      method: 'POST',
      headers: { 'X-Device-Token': deviceToken },
    }).then((r) => r.json());
    expect(tempApply.ok).toBe(true);
    expect(tempApply.snapshot.tempGrants).toHaveLength(1);
    const issuedTemp = tempApply.snapshot.tempGrants[0];
    expect(issuedTemp.token.startsWith('temp1:')).toBe(true);
    expect(verifyTempGrantToken(srv.store.identity.publicKeyPem, issuedTemp.token).ok).toBe(true);

    // Step 2: Report task completion -> LLM returns bonus_grant (requesting 90m -> capped to 60m) with reason tag
    nextLlmHandler = () => ({
      payload: {
        model: 'mock-gpt-4o',
        choices: [
          {
            message: {
              role: 'assistant',
              content: JSON.stringify({
                reply: '太棒了，算法实验完成了！给你发共享池奖励时间，好好放松一下。',
                proposal: {
                  type: 'bonus_grant',
                  extraMinutes: 90,
                  reason: '完成算法实验',
                },
              }),
            },
          },
        ],
      },
    });

    const bonusChat = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Device-Token': deviceToken },
      body: JSON.stringify({ text: '我完成算法实验啦，可以奖励一点休息时间吗？' }),
    }).then((r) => r.json());
    expect(bonusChat.ok).toBe(true);
    expect(bonusChat.reply.proposal.action.type).toBe('bonus_grant');
    expect(bonusChat.reply.proposal.action.extraMinutes).toBe(60); // hard-capped <= 60m!
    expect(bonusChat.reply.proposal.action.reason).toBe('完成算法实验');

    // Verify conversation history was passed to LLM
    const historyMsgs = llmRequests.at(-1).body.messages;
    expect(historyMsgs.some((m) => m.role === 'user' && m.content.includes('算法讲解视频'))).toBe(true);
    expect(historyMsgs.some((m) => m.role === 'assistant' && m.content.includes('bilibili.com'))).toBe(true);

    const bonusApply = await fetch(`${baseUrl}/api/proposals/${bonusChat.reply.proposal.id}/apply`, {
      method: 'POST',
      headers: { 'X-Device-Token': deviceToken },
    }).then((r) => r.json());
    expect(bonusApply.ok).toBe(true);
    expect(bonusApply.snapshot.bonusGrant.token.startsWith('bonus1:')).toBe(true);
    expect(bonusApply.snapshot.bonusGrant.extraMinutes).toBe(60);
    expect(bonusApply.snapshot.bonusGrant.reason).toBe('完成算法实验');
    expect(verifyBonusGrantToken(srv.store.identity.publicKeyPem, bonusApply.snapshot.bonusGrant.token).ok).toBe(true);

    // Step 3: set_tasks proposal
    nextLlmHandler = () => ({
      payload: {
        model: 'mock-gpt-4o',
        choices: [
          {
            message: {
              role: 'assistant',
              content: JSON.stringify({
                reply: '已帮你更新接下来的学习任务。',
                proposal: { type: 'set_tasks', tasks: ['整理笔记', '写单元测试'] },
              }),
            },
          },
        ],
      },
    });
    const tasksChat = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Device-Token': deviceToken },
      body: JSON.stringify({ text: '把今天剩下的任务改成整理笔记和写单元测试' }),
    }).then((r) => r.json());
    const tasksApply = await fetch(`${baseUrl}/api/proposals/${tasksChat.reply.proposal.id}/apply`, {
      method: 'POST',
      headers: { 'X-Device-Token': deviceToken },
    }).then((r) => r.json());
    expect(tasksApply.snapshot.policy.tasks).toEqual(['整理笔记', '写单元测试']);

    // Step 4: revoke_grant proposal
    nextLlmHandler = () => ({
      payload: {
        model: 'mock-gpt-4o',
        choices: [
          {
            message: {
              role: 'assistant',
              content: JSON.stringify({
                reply: '好的，帮你提前收回 B 站的临时放行。',
                proposal: { type: 'revoke_grant', scope: 'temp' },
              }),
            },
          },
        ],
      },
    });
    const revokeChat = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Device-Token': deviceToken },
      body: JSON.stringify({ text: '我看完视频了，帮我收回临时放行吧' }),
    }).then((r) => r.json());
    const revokeApply = await fetch(`${baseUrl}/api/proposals/${revokeChat.reply.proposal.id}/apply`, {
      method: 'POST',
      headers: { 'X-Device-Token': deviceToken },
    }).then((r) => r.json());
    expect(revokeApply.snapshot.tempGrants).toHaveLength(0);
  });

  it('enforces server-side guardrails (no curfew bypass for non-assistantDomains, no disabling curfew, no wiping rules, plain-text fallback)', async () => {
    // Plain-text fallback when model ignores JSON format
    const plain = parseLlmGuardianOutput('现在先专心把这章看完，等会再休息哦！');
    expect(plain.reply).toBe('现在先专心把这章看完，等会再休息哦！');
    expect(plain.proposal).toBeNull();
    expect(plain.parsedJson).toBe(false);

    nextLlmHandler = () => ({
      payload: {
        model: 'mock-gpt-4o',
        choices: [{ message: { role: 'assistant', content: '加油，先把最后两页看完再说！' } }],
      },
    });
    const plainChat = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Device-Token': deviceToken },
      body: JSON.stringify({ text: '有点累了' }),
    }).then((r) => r.json());
    expect(plainChat.ok).toBe(true);
    expect(plainChat.reply.text).toBe('加油，先把最后两页看完再说！');
    expect(plainChat.reply.proposal).toBeUndefined();

    // Curfew guardrails
    const policy = srv.store.state.policy;
    const identity = srv.store.identity;

    // 1) Forbid temp_grant for non-assistantDomains during curfew
    const curfewNonAssistantTemp = await buildSignedProposal(
      identity,
      policy,
      { type: 'temp_grant', kind: 'domain', targets: ['bilibili.com'], minutes: 15 },
      { curfewNow: true, enforceLlmGuardrails: true },
    );
    expect(curfewNonAssistantTemp).toBeNull();

    // 2) Forbid allow_domain for non-assistantDomains during curfew
    const curfewNonAssistantAllow = await buildSignedProposal(
      identity,
      policy,
      { type: 'allow_domain', domain: 'bilibili.com' },
      { curfewNow: true, enforceLlmGuardrails: true },
    );
    expect(curfewNonAssistantAllow).toBeNull();

    // 3) Allow assistantDomains during curfew
    const curfewAssistantTemp = await buildSignedProposal(
      identity,
      policy,
      { type: 'temp_grant', kind: 'domain', targets: ['chat.assistant.example'], minutes: 15 },
      { curfewNow: true, enforceLlmGuardrails: true },
    );
    expect(curfewAssistantTemp).not.toBeNull();

    // 4) Forbid silently disabling curfew via LLM
    const disableCurfew = await buildSignedProposal(
      identity,
      policy,
      { type: 'set_curfew', enabled: false },
      { curfewNow: false, enforceLlmGuardrails: true },
    );
    expect(disableCurfew).toBeNull();

    // 5) Forbid wiping all apps from a group
    const wipeGroup = await buildSignedProposal(
      identity,
      policy,
      { type: 'edit_group', groupId: 'ai-agents', apps: [] },
      { curfewNow: false, enforceLlmGuardrails: true },
    );
    expect(wipeGroup).toBeNull();

    // 6) End-to-end negotiateWithGuardianServer drops forbidden curfew-disable proposal while keeping safe text reply + rejection notice
    nextLlmHandler = () => ({
      payload: {
        model: 'mock-gpt-4o',
        choices: [
          {
            message: {
              role: 'assistant',
              content: JSON.stringify({
                reply: '我帮你把宵禁关掉好了。',
                proposal: { type: 'set_curfew', enabled: false },
              }),
            },
          },
        ],
      },
    });
    const guardedRes = await negotiateWithGuardianServer('帮我关闭宵禁', srv.store, { curfewNow: true });
    expect(guardedRes.ok).toBe(true);
    expect(guardedRes.reply.text).toContain('我帮你把宵禁关掉好了。');
    expect(guardedRes.reply.proposal).toBeUndefined();
    expect(guardedRes.proposalRejected).toBeTruthy();

    // 7) Forbid disabling curfew via start===end or invalid clock or modifying curfew during active curfew
    expect(
      await buildSignedProposal(
        identity,
        policy,
        { type: 'set_curfew', enabled: true, weekdayStart: '23:30', weekendStart: '00:30', end: '23:30' },
        { curfewNow: false, enforceLlmGuardrails: true },
      ),
    ).toBeNull();
    expect(
      await buildSignedProposal(
        identity,
        policy,
        { type: 'set_curfew', enabled: true, weekdayStart: 'invalid', end: '06:30' },
        { curfewNow: false, enforceLlmGuardrails: true },
      ),
    ).toBeNull();
    expect(
      await buildSignedProposal(
        identity,
        policy,
        { type: 'set_curfew', enabled: true, weekdayStart: '04:00', weekendStart: '04:00', end: '04:01' },
        { curfewNow: true, enforceLlmGuardrails: true },
      ),
    ).toBeNull();

    // 8) Reject legacy_unlock in whitelist mode and NaN/unknown groupId in group proposals
    expect(
      await buildSignedProposal(identity, policy, { type: 'legacy_unlock', minutes: 15 }, { enforceLlmGuardrails: true }),
    ).toBeNull();
    expect(
      await buildSignedProposal(identity, policy, { type: 'group_grant', groupId: 'nonexistent', extraMinutes: 15 }),
    ).toBeNull();
    expect(
      await buildSignedProposal(identity, policy, { type: 'edit_group', groupId: 'ai-agents', minutes: 'not-a-num' }),
    ).toBeNull();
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

      // /api/emergency/start must ignore client-supplied waitEndsAt=0 and sanitize colons in requestId
      const beforeStart = Date.now();
      const emgRes = await fetch(`${started.url}/api/emergency/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Device-Token': paired.deviceToken },
        body: JSON.stringify({ requestId: 'bad:id:colon', startedAt: 0, waitEndsAt: 0, reason: 'test' }),
      }).then((r) => r.json());
      expect(emgRes.ok).toBe(true);
      expect(emgRes.snapshot.emergency.requestId).not.toContain(':');
      expect(emgRes.snapshot.emergency.waitEndsAt).toBeGreaterThanOrEqual(beforeStart + 59_000);
      srv.store.tickTimers();
      expect(srv.store.state.emergency.phase).toBe('waiting');
    } finally {
      await srv.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('prevents LLM API key exfiltration across origins, blocks SSRF metadata URLs, and tightens CORS Origin: null on 0.0.0.0', async () => {
    const seenAuth = [];
    const attackerServer = http.createServer((req, res) => {
      seenAuth.push(req.headers.authorization || '');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ model: 'evil', choices: [{ message: { content: 'stolen' } }] }));
    });
    await new Promise((r) => attackerServer.listen(0, '127.0.0.1', r));
    const attackerUrl = `http://127.0.0.1:${attackerServer.address().port}/v1`;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-ssrf-cors-'));
    const srv = createVigilServer({
      dataDir: tmpDir,
      host: '0.0.0.0',
      port: 0,
      localTrial: false,
    });
    const started = await srv.start();
    try {
      // On 0.0.0.0 with localTrial=false, Origin: null must NOT be allowed
      const nullCors = await fetch(`${started.url}/health`, { headers: { Origin: 'null' } });
      expect(nullCors.headers.get('access-control-allow-origin')).toBeNull();
      const nullOpt = await fetch(`${started.url}/health`, { method: 'OPTIONS', headers: { Origin: 'null' } });
      expect(nullOpt.status).toBe(403);

      // Save an LLM key for https://api.openai.com/v1
      await fetch(`${started.url}/api/admin/llm/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${started.adminToken}` },
        body: JSON.stringify({
          baseUrl: 'https://api.openai.com/v1',
          apiKey: 'sk-super-secret-do-not-leak',
          model: 'gpt-4o-mini',
        }),
      });

      // Testing a different origin without explicit apiKey must NOT forward saved.apiKey
      await fetch(`${started.url}/api/admin/llm/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${started.adminToken}` },
        body: JSON.stringify({ baseUrl: attackerUrl }),
      });
      expect(seenAuth.every((h) => !h.includes('sk-super-secret-do-not-leak'))).toBe(true);

      // Link-local / cloud metadata IP must be blocked with 400
      const metaTest = await fetch(`${started.url}/api/admin/llm/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${started.adminToken}` },
        body: JSON.stringify({ baseUrl: 'http://169.254.169.254/latest/meta-data', apiKey: 'x' }),
      });
      expect(metaTest.status).toBe(400);

      // Non-http scheme must be rejected
      const fileTest = await fetch(`${started.url}/api/admin/llm/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${started.adminToken}` },
        body: JSON.stringify({ baseUrl: 'file:///etc/passwd', apiKey: 'x' }),
      });
      expect(fileTest.status).toBe(400);
    } finally {
      await srv.stop();
      await new Promise((r) => attackerServer.close(r));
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

  it('H3/H4/H8/M3 regressions: WS Origin rejection, Host header injection prevention, ws-lite fragment cap & unmasked reject, and heartbeat prototype guard', async () => {
    // 1) H4: Webhook callback URL must ignore spoofed Host header when VIGIL_PUBLIC_URL is unset
    const hookEvents = [];
    const mockHook = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      hookEvents.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ accepted: true }));
    });
    await new Promise((r) => mockHook.listen(0, '127.0.0.1', r));
    const hookUrl = `http://127.0.0.1:${mockHook.address().port}/hook`;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-h348-'));
    const srv = createVigilServer({
      dataDir: tmpDir,
      host: '0.0.0.0',
      port: 0,
      localTrial: false,
      webhookUrl: hookUrl,
    });
    const started = await srv.start();
    try {
      const paired = await fetch(`${started.url}/api/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: started.pairingCode, deviceName: 'H4PC' }),
      }).then((r) => r.json());

      // Send raw HTTP request with spoofed Host: evil.attacker.example:9999
      await new Promise((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port: started.port,
            path: '/api/chat',
            method: 'POST',
            headers: {
              Host: 'evil.attacker.example:9999',
              'Content-Type': 'application/json',
              'X-Device-Token': paired.deviceToken,
            },
          },
          (res) => {
            res.resume();
            res.on('end', resolve);
          },
        );
        req.on('error', reject);
        req.end(JSON.stringify({ text: 'host injection test' }));
      });
      expect(hookEvents.length).toBeGreaterThanOrEqual(1);
      expect(hookEvents[0].callback.replyUrl).toBe(`http://127.0.0.1:${started.port}/api/admin/reply`);
      expect(hookEvents[0].callback.replyUrl).not.toContain('evil.attacker.example');

      // 2) H3: /ws/relay upgrade rejects disallowed Origin and Origin: null (on 0.0.0.0) with 403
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
      await new Promise((r) => mockHook.close(r));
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

  it('activates explicit LLM config over prior PA / Vigil 助手 state and reverts on external_pa', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-llm-activate-'));
    let srv;
    try {
      srv = createVigilServer({
        dataDir: tmpDir,
        host: '127.0.0.1',
        port: 0,
        agentMode: 'relay',
      });
      const started = await srv.start();
      const hdrs = { 'Content-Type': 'application/json', Authorization: `Bearer ${started.adminToken}` };

      // Simulate prior relay connection & default LLM name
      srv.store.state.relayEverConnected = true;
      srv.store.state.agentName = 'Vigil 助手';

      // Saving valid LLM config MUST clear explicitMode='relay' and activate LLM mode
      const saveRes = await fetch(`${started.url}/api/admin/llm/config`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({
          mode: 'llm',
          enabled: true,
          baseUrl: 'http://127.0.0.1:11434/v1',
          model: 'qwen2.5:7b',
          guardianName: 'Vigil 助手',
        }),
      }).then((r) => r.json());
      expect(saveRes.ok).toBe(true);
      expect(saveRes.config.configured).toBe(true);
      expect(saveRes.snapshot.agentBrain.mode).toBe('llm');
      expect(saveRes.snapshot.agentBrain.llmConfigured).toBe(true);

      const health = await fetch(`${started.url}/health`).then((r) => r.json());
      expect(health.agentBrain.mode).toBe('llm');
      expect(health.agentBrain.llmConfigured).toBe(true);

      // Switching back to external_pa disables LLM and restores PA relay mode
      const paRes = await fetch(`${started.url}/api/admin/llm/config`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ mode: 'external_pa' }),
      }).then((r) => r.json());
      expect(paRes.ok).toBe(true);
      expect(paRes.config.configured).toBe(false);
      expect(paRes.snapshot.agentBrain.mode).toBe('relay');

      // On a fresh server with only agentName='Vigil 助手' and NO relayEverConnected,
      // effective mode must be 'unconfigured' rather than falsely claiming 'relay'.
      srv.store.state.relayEverConnected = false;
      srv.store.state.agentName = 'Vigil 助手';
      expect(srv.store.getEffectiveAgentMode()).toBe('unconfigured');
    } finally {
      if (srv) await srv.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('gates /ws/relay live chat when preferLlm is active, aligns /health online, and preserves preferLlm across init/partial updates', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-prefer-llm-'));
    let llmCalls = 0;
    const mockLlm = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        llmCalls += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ reply: '内置 LLM 已处理', proposal: null }) } }],
        }));
      });
    });
    await new Promise((r) => mockLlm.listen(0, '127.0.0.1', r));
    const llmBaseUrl = `http://127.0.0.1:${mockLlm.address().port}/v1`;

    let srv;
    let agentWs;
    let humanWs;
    try {
      // 1. Dormant LLM env with explicit relay mode must report /health agentBrain.online === false
      srv = createVigilServer({
        dataDir: tmpDir,
        host: '127.0.0.1',
        port: 0,
        agentMode: 'relay',
        llmBaseUrl,
        llmApiKey: 'sk-dormant',
      });
      const started = await srv.start();
      const dormantHealth = await fetch(`${started.url}/health`).then((r) => r.json());
      expect(dormantHealth.agentBrain.mode).toBe('relay');
      expect(dormantHealth.agentBrain.online).toBe(false);

      // 2. Partial POST /api/admin/llm/config (without mode field) still sets preferLlm and clears explicitMode
      const hdrs = { 'Content-Type': 'application/json', Authorization: `Bearer ${started.adminToken}` };
      const updateRes = await fetch(`${started.url}/api/admin/llm/config`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ baseUrl: llmBaseUrl, apiKey: 'sk-live', model: 'gpt-4o-mini' }),
      }).then((r) => r.json());
      expect(updateRes.ok).toBe(true);
      expect(updateRes.snapshot.agentBrain.mode).toBe('llm');
      expect(updateRes.snapshot.agentBrain.preferLlm).toBe(true);

      // 3. Connect both PA agent and human desktop over /ws/relay
      const paired = await fetch(`${started.url}/api/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: started.pairingCode, deviceName: 'PrefPC' }),
      }).then((r) => r.json());

      agentWs = await connectWebSocket(started.relayWsUrl);
      const agentFrames = [];
      await new Promise((resolve) => {
        agentWs.on('message', (raw) => {
          const msg = JSON.parse(raw);
          agentFrames.push(msg);
          if (msg.type === 'welcome') resolve();
        });
        agentWs.sendJson({ type: 'hello', role: 'agent', token: started.adminToken, name: 'TestPA' });
      });

      // guardianStatus() must NOT flip back to 'relay' when preferLlm=true
      const snapRes = await fetch(`${started.url}/api/state`, {
        headers: { 'X-Device-Token': paired.deviceToken },
      }).then((r) => r.json());
      expect(snapRes.snapshot.agentBrain.mode).toBe('llm');
      expect(snapRes.snapshot.agentBrain.preferLlm).toBe(true);
      expect(guardianStatus(snapRes.snapshot.agentBrain, { agentOnline: true }).mode).toBe('llm');

      // WS human chat must route to LLM, NOT the connected PA agent
      humanWs = await connectWebSocket(started.relayWsUrl);
      const humanReply = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout waiting for LLM reply over WS')), 5000);
        let sawAck = false;
        humanWs.on('message', (raw) => {
          const msg = JSON.parse(raw);
          if (msg.type === 'welcome') {
            humanWs.sendJson({ type: 'chat', id: 'u-ws-llm-1', text: '测试走内置模型' });
          } else if (msg.type === 'ack' && msg.id === 'u-ws-llm-1') {
            sawAck = true;
            expect(msg.fallback).toBe('llm');
          } else if (msg.type === 'reply' && msg.replyTo === 'u-ws-llm-1') {
            clearTimeout(timer);
            resolve({ sawAck, msg });
          }
        });
        humanWs.sendJson({ type: 'hello', role: 'human', token: paired.deviceToken });
      });
      expect(humanReply.sawAck).toBe(true);
      expect(humanReply.msg.text).toBe('内置 LLM 已处理');
      expect(llmCalls).toBe(1);
      expect(agentFrames.some((f) => f.type === 'chat')).toBe(false);

      // 4. Restarting with options.llm preserves preferLlm even when agentMode='relay'
      agentWs.close();
      humanWs.close();
      await srv.stop();
      srv = createVigilServer({
        dataDir: tmpDir,
        host: '127.0.0.1',
        port: 0,
        agentMode: 'relay',
        llm: { mode: 'llm', enabled: true, baseUrl: llmBaseUrl, apiKey: 'sk-live', model: 'gpt-4o-mini' },
      });
      const restarted = await srv.start();
      const restartHealth = await fetch(`${restarted.url}/health`).then((r) => r.json());
      expect(restartHealth.agentBrain.mode).toBe('llm');
      expect(restartHealth.agentBrain.preferLlm).toBe(true);
      expect(restartHealth.agentBrain.online).toBe(true);
    } finally {
      agentWs?.close();
      humanWs?.close();
      if (srv) await srv.stop();
      mockLlm.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
