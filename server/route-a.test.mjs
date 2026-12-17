import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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

    // 6) End-to-end negotiateWithGuardianServer drops forbidden curfew-disable proposal while keeping safe text reply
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
    const guardedReply = await negotiateWithGuardianServer('帮我关闭宵禁', srv.store, { curfewNow: true });
    expect(guardedReply.text).toBe('我帮你把宵禁关掉好了。');
    expect(guardedReply.proposal).toBeUndefined();
  });
});
