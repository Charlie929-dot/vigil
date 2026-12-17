import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { verifyServerEnvelope } from '../src/engine/crypto';
import { formatClockMinutes } from '../src/engine/policy';
import { createVigilServer } from './index.mjs';

describe('VIGIL Clean Initial State, Honest Chat Errors & Cross-Runtime Crypto', () => {
  let tmpDir;
  let srv;
  let baseUrl;
  let adminToken;
  let pairingCode;
  let deviceToken;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-srv-test-'));
    srv = createVigilServer({
      dataDir: tmpDir,
      host: '127.0.0.1',
      port: 0,
      localTrial: false,
    });
    const started = await srv.start();
    baseUrl = started.url;
    adminToken = srv.store.state.adminToken;
    pairingCode = srv.store.ensureValidPairingCode().code;
  });

  afterAll(async () => {
    await srv.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('starts completely clean with zero fake rules or messages, pairs device, and verifies Node ECDSA signature in Web Crypto', async () => {
    const health = await fetch(`${baseUrl}/health`).then((r) => r.json());
    expect(health.ok).toBe(true);
    expect(health.version).toBe('2.2.0');
    expect(health.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(health.agentBrain.mode).toBe('unconfigured');

    const badPair = await fetch(`${baseUrl}/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'WRONG1', deviceName: 'TestPC' }),
    });
    expect(badPair.status).toBe(401);

    const paired = await fetch(`${baseUrl}/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: pairingCode, deviceName: 'TestPC' }),
    }).then((r) => r.json());

    expect(paired.ok).toBe(true);
    expect(paired.deviceToken).toBeTruthy();
    deviceToken = paired.deviceToken;

    expect(paired.snapshot.serverVersion).toBe('2.2.0');
    expect(paired.snapshot.messages).toHaveLength(0);
    expect(paired.snapshot.policy.appGroups).toHaveLength(0);
    expect(paired.snapshot.policy.blockedDomains).toHaveLength(0);
    expect(paired.snapshot.policy.curfew.enabled).toBe(false);
    expect(paired.snapshot.agentBrain.mode).toBe('unconfigured');

    const { serverPublicKeyPem, signedPolicy } = paired.snapshot;
    const valid = await verifyServerEnvelope(
      serverPublicKeyPem,
      signedPolicy.payload,
      signedPolicy.signature,
    );
    expect(valid).toBe(true);

    const tampered = await verifyServerEnvelope(
      serverPublicKeyPem,
      signedPolicy.payload + ' ',
      signedPolicy.signature,
    );
    expect(tampered).toBe(false);
  });

  it('refuses /api/chat with 409 NO_AGENT_CONNECTED when no PA is connected (never fabricates replies)', async () => {
    const res = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Device-Token': deviceToken,
      },
      body: JSON.stringify({ text: '我想用 Steam 15 分钟' }),
    });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.code).toBe('NO_AGENT_CONNECTED');

    const state = await fetch(`${baseUrl}/api/state`, {
      headers: { 'X-Device-Token': deviceToken },
    }).then((r) => r.json());
    expect(state.snapshot.messages).toHaveLength(0);
  });

  it('completes clean onboarding setup with only user-selected items and supports Personal Agent admin commands', async () => {
    const setupRes = await fetch(`${baseUrl}/api/setup/initial-policy`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Device-Token': deviceToken,
      },
      body: JSON.stringify({
        blockedApps: ['steam'],
        blockedDomains: ['douyin.com'],
      }),
    }).then((r) => r.json());

    expect(setupRes.ok).toBe(true);
    expect(setupRes.snapshot.onboardingDone).toBe(true);
    expect(setupRes.snapshot.policy.blockedDomains).toEqual(['douyin.com']);
    expect(setupRes.snapshot.policy.appGroups).toHaveLength(1);
    expect(setupRes.snapshot.policy.appGroups[0].apps).toEqual(['steam']);

    const blockRes = await fetch(`${baseUrl}/api/admin/domain`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ action: 'block', domain: 'reddit.com' }),
    }).then((r) => r.json());

    expect(blockRes.ok).toBe(true);
    expect(blockRes.snapshot.policy.blockedDomains).toContain('reddit.com');

    const sigOk = await verifyServerEnvelope(
      blockRes.snapshot.serverPublicKeyPem,
      blockRes.snapshot.signedPolicy.payload,
      blockRes.snapshot.signedPolicy.signature,
    );
    expect(sigOk).toBe(true);

    const focusRes = await fetch(`${baseUrl}/api/focus/complete`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Device-Token': deviceToken,
      },
      body: JSON.stringify({ minutes: 25, taskName: '完成核心测试' }),
    }).then((r) => r.json());

    expect(focusRes.snapshot.stats.todayFocusMinutes).toBe(25);
    expect(focusRes.snapshot.stats.todayRounds).toBe(1);

    const emgStart = await fetch(`${baseUrl}/api/emergency/start`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Device-Token': deviceToken,
      },
      body: JSON.stringify({ reason: '紧急调试' }),
    }).then((r) => r.json());

    const reqId = emgStart.snapshot.emergency.requestId;
    expect(emgStart.snapshot.emergency.phase).toBe('waiting');

    const emgApprove = await fetch(`${baseUrl}/api/admin/emergency/${reqId}/decide`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ decision: 'approve', minutes: 10 }),
    }).then((r) => r.json());

    expect(emgApprove.snapshot.emergency.phase).toBe('approved');
  });

  it('supports PA updating group schedules via admin API cleanly', async () => {
    const now = new Date();
    const minNow = now.getHours() * 60 + now.getMinutes();
    const winStart = formatClockMinutes((minNow + 120) % 1440);
    const winEnd = formatClockMinutes((minNow + 180) % 1440);

    const upd = await fetch(`${baseUrl}/api/admin/group`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        groupId: 'guarded-apps',
        start: winStart,
        end: winEnd,
        minutes: 20,
      }),
    }).then((r) => r.json());

    expect(upd.ok).toBe(true);
    const grp = upd.snapshot.policy.appGroups.find((g) => g.id === 'guarded-apps');
    expect(grp.start).toBe(winStart);
    expect(grp.minutes).toBe(20);
  });
});

describe('VIGIL Personal Agent Webhook Bridge (Sync + Async + Emergency)', () => {
  let tmpDir;
  let mockPaServer;
  let mockPaUrl;
  let srv;
  let baseUrl;
  let adminToken;
  let deviceToken;
  const receivedEvents = [];
  let nextMode = 'sync';

  beforeAll(async () => {
    mockPaServer = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      receivedEvents.push({ headers: req.headers, body });

      if (body.event === 'user_message' && nextMode === 'sync') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            reply: `PA 收到「${body.message.text}」，已为你放行 15 分钟。`,
            proposal: {
              type: 'group_grant',
              groupId: 'tools',
              extraMinutes: 15,
              allowOutsideHours: true,
            },
          }),
        );
        return;
      }

      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ accepted: true }));
    });

    await new Promise((resolve) => mockPaServer.listen(0, '127.0.0.1', resolve));
    const paAddr = mockPaServer.address();
    mockPaUrl = `http://127.0.0.1:${paAddr.port}/hooks/vigil`;

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-webhook-test-'));
    srv = createVigilServer({
      dataDir: tmpDir,
      host: '127.0.0.1',
      port: 0,
      webhookUrl: mockPaUrl,
      webhookToken: 'pa-secret-123',
    });
    const started = await srv.start();
    baseUrl = started.url;
    adminToken = srv.store.state.adminToken;
    const code = srv.store.ensureValidPairingCode().code;

    // Seed a group via admin policy API
    await fetch(`${baseUrl}/api/admin/policy`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        appGroups: [
          {
            id: 'tools',
            label: '工具软件',
            apps: ['orca'],
            start: '09:00',
            end: '18:00',
            minutes: 30,
            usedMinutes: 0,
            color: '#2B6E5C',
          },
        ],
      }),
    });

    const paired = await fetch(`${baseUrl}/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, deviceName: 'PATestPC' }),
    }).then((r) => r.json());
    deviceToken = paired.deviceToken;
  });

  afterAll(async () => {
    await srv.stop();
    await new Promise((resolve) => mockPaServer.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('forwards chat synchronously to PA webhook and signs returned proposal', async () => {
    nextMode = 'sync';
    const chatRes = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Device-Token': deviceToken,
      },
      body: JSON.stringify({ text: '临时需要用一会工具' }),
    }).then((r) => r.json());

    expect(chatRes.ok).toBe(true);
    expect(chatRes.snapshot.agentBrain.mode).toBe('webhook');
    expect(chatRes.snapshot.pendingChat).toBeNull();
    expect(chatRes.reply.text).toContain('PA 收到');
    expect(chatRes.reply.proposal.action.type).toBe('group_grant');
    expect(receivedEvents[0].headers.authorization).toBe('Bearer pa-secret-123');
    expect(receivedEvents[0].body.callback.replyUrl).toContain('/api/admin/reply');
  });

  it('supports async 202 webhook, admin inbox/app whitelist, and emergency webhook push', async () => {
    nextMode = 'async';
    const chatRes = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Device-Token': deviceToken,
      },
      body: JSON.stringify({ text: '把 orca 加入白名单好吗' }),
    }).then((r) => r.json());

    expect(chatRes.ok).toBe(true);
    expect(chatRes.pending).toBe(true);
    expect(chatRes.snapshot.pendingChat.status).toBe('waiting');

    const inbox = await fetch(`${baseUrl}/api/admin/inbox`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    }).then((r) => r.json());
    expect(inbox.pendingChat.text).toContain('orca');

    const appRes = await fetch(`${baseUrl}/api/admin/app`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ action: 'allow', processName: 'orca' }),
    }).then((r) => r.json());
    expect(appRes.snapshot.policy.allowed).toContain('orca');

    const replyRes = await fetch(`${baseUrl}/api/admin/reply`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ text: '已将 orca 加入白名单。' }),
    }).then((r) => r.json());

    expect(replyRes.snapshot.pendingChat).toBeNull();
    expect(replyRes.snapshot.messages.at(-1).text).toContain('已将 orca 加入白名单');

    await fetch(`${baseUrl}/api/emergency/start`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Device-Token': deviceToken,
      },
      body: JSON.stringify({ reason: '服务器报警处理' }),
    });
    await new Promise((r) => setTimeout(r, 150));
    expect(receivedEvents.some((e) => e.body.event === 'emergency_request')).toBe(true);
  });
});
