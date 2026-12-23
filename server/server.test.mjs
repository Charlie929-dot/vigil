import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { verifyServerEnvelope } from '../src/engine/crypto';
import { formatClockMinutes } from '../src/engine/policy';
import { createVigilServer } from './index.mjs';
import { formatAuditClock, todayIsoDate, VigilStore } from './store.mjs';
import { validateOutboundHttpUrl } from './webhook.mjs';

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
    expect(health.version).toBe('2.11.0');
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

    expect(paired.snapshot.serverVersion).toBe('2.11.0');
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
      body: JSON.stringify({ target:'steam.exe', reason: '紧急调试' }),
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
      body: JSON.stringify({ target:'example.org', reason: '服务器报警处理' }),
    });
    await new Promise((r) => setTimeout(r, 150));
    expect(receivedEvents.some((e) => e.body.event === 'emergency_request')).toBe(true);

    // Reliable security alert via POST /api/alerts dispatches security_alert webhook, records audit + chat notice, and deduplicates
    const alertId = 'quit-test-alert-1';
    const alertRes = await fetch(`${baseUrl}/api/alerts`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Device-Token': deviceToken,
      },
      body: JSON.stringify({
        id: alertId,
        kind: 'desktop_quit_attempt',
        text: '用户尝试从系统托盘退出 VIGIL 桌面端（已拦截）',
        authorized: false,
      }),
    }).then((r) => r.json());
    expect(alertRes.ok).toBe(true);
    expect(alertRes.duplicate).toBe(false);
    expect(alertRes.webhookDispatched).toBe(true);
    expect(alertRes.webhookOk).toBe(true);
    expect(receivedEvents.filter((e) => e.body.event === 'security_alert')).toHaveLength(1);
    expect(alertRes.snapshot.messages.some((m) => m.id === `sys-${alertId}` && m.systemNotice)).toBe(true);

    // Duplicate alert ID is deduplicated and does not double-fire webhook
    const dupRes = await fetch(`${baseUrl}/api/alerts`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Device-Token': deviceToken,
      },
      body: JSON.stringify({
        id: alertId,
        kind: 'desktop_quit_attempt',
        text: '用户尝试从系统托盘退出 VIGIL 桌面端（已拦截）',
      }),
    }).then((r) => r.json());
    expect(dupRes.ok).toBe(true);
    expect(dupRes.duplicate).toBe(true);
    expect(receivedEvents.filter((e) => e.body.event === 'security_alert')).toHaveLength(1);

    // Signed quit1 pass issuance and revocation via lock-now
    const quitRes = await fetch(`${baseUrl}/api/admin/quit-pass`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ minutes: 10 }),
    }).then((r) => r.json());
    expect(quitRes.ok).toBe(true);
    expect(quitRes.token).toMatch(/^quit1:\d+:/);
    expect(quitRes.snapshot.quitPassActive).toBe(true);
    expect(quitRes.snapshot.quitPassToken).toBe(quitRes.token);

    const lockRes = await fetch(`${baseUrl}/api/admin/lock-now`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ scope: 'all' }),
    }).then((r) => r.json());
    expect(lockRes.ok).toBe(true);
    expect(lockRes.snapshot.quitPassActive).toBe(false);
    expect(lockRes.snapshot.quitPassToken).toBe('');
  });
});

describe('VIGIL Timezone Rollover, Audit Clock, blockedApps, bypassCurfew, appGroups Dedup & Stale Device Pruning', () => {
  let tmpDir;
  let srv;
  let baseUrl;
  let adminToken;
  let pairingCode;
  let deviceToken;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-tz-wiring-'));
    srv = createVigilServer({
      dataDir: tmpDir,
      host: '127.0.0.1',
      port: 0,
    });
    const started = await srv.start();
    baseUrl = started.url;
    adminToken = started.adminToken;
    pairingCode = started.pairingCode;

    const paired = await fetch(`${baseUrl}/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: pairingCode, deviceName: 'LAPTOP-小卡布', platform: 'win32' }),
    }).then((r) => r.json());
    deviceToken = paired.deviceToken;
  });

  afterAll(async () => {
    await srv.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('respects VIGIL_TZ in todayIsoDate & formatAuditClock and aligns heartbeat usage.date monotonically forward within ±1 day of UTC', async () => {
    // 2026-04-12T16:30:00Z is 2026-04-13 00:30 in Asia/Shanghai (UTC+8)
    const sampleTs = Date.parse('2026-04-12T16:30:00Z');
    expect(todayIsoDate(sampleTs, 'UTC')).toBe('2026-04-12');
    expect(todayIsoDate(sampleTs, 'Asia/Shanghai')).toBe('2026-04-13');
    expect(formatAuditClock(sampleTs, 'Asia/Shanghai')).toBe('00:30');
    expect(formatAuditClock(Date.parse('2026-04-12T08:21:11Z'), 'Asia/Shanghai')).toBe('16:21');
    expect(formatAuditClock(sampleTs, 'UTC')).not.toMatch(/AM|PM/i);

    // Seed an app group to verify groupSeconds sync
    await fetch(`${baseUrl}/api/admin/policy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        appGroups: [
          { id: 'games', label: '游戏', apps: ['steam'], start: '19:00', end: '22:00', minutes: 60, usedMinutes: 0 },
        ],
      }),
    });

    // Simulate desktop in UTC+8 sending tomorrow's local date (UTC + 1 day)
    const nowUtc = new Date();
    const utcDayMs = Date.UTC(nowUtc.getUTCFullYear(), nowUtc.getUTCMonth(), nowUtc.getUTCDate());
    const tomorrowIso = new Date(utcDayMs + 86_400_000).toISOString().slice(0, 10);
    const tamperedFutureIso = new Date(utcDayMs + 3 * 86_400_000).toISOString().slice(0, 10);

    // Clock tampering (+3 days) must be ignored
    await fetch(`${baseUrl}/api/heartbeat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Device-Token': deviceToken },
      body: JSON.stringify({
        usageSeconds: { date: tamperedFutureIso, legacySeconds: 900, groupSeconds: { games: 600 }, graceUsedToday: 0 },
      }),
    });
    expect(srv.store.state.usage.date).not.toBe(tamperedFutureIso);

    // Valid +1 calendar day client local date rolls server usage.date forward monotonically and syncs usage
    const hbRes = await fetch(`${baseUrl}/api/heartbeat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Device-Token': deviceToken },
      body: JSON.stringify({
        usageSeconds: { date: tomorrowIso, legacySeconds: 1200, groupSeconds: { games: 900 }, graceUsedToday: 1 },
      }),
    }).then((r) => r.json());
    expect(hbRes.ok).toBe(true);
    expect(hbRes.snapshot.usage.date).toBe(tomorrowIso);
    expect(hbRes.snapshot.usage.legacyUsedMinutes).toBe(20);
    expect(hbRes.snapshot.usage.groupUsed.games).toBe(15);

    // ensureTodayRollover() on server UTC date (earlier than tomorrowIso) must NEVER roll backward or wipe usage
    srv.store.ensureTodayRollover(utcDayMs);
    expect(srv.store.state.usage.date).toBe(tomorrowIso);
    expect(srv.store.state.usage.legacyUsedMinutes).toBe(20);

    // ensureTodayRollover() when server UTC catches up to tomorrowIso (08:00 CST) must NOT wipe usage
    srv.store.ensureTodayRollover(utcDayMs + 86_400_000);
    expect(srv.store.state.usage.date).toBe(tomorrowIso);
    expect(srv.store.state.usage.legacyUsedMinutes).toBe(20);
  });

  it('wires blockedApps, browser block routing, appGroups dedup, bypassCurfew temp_grant with spaces, and 24h audit timestamps', async () => {
    // Seed two groups: games and ai-agents
    await fetch(`${baseUrl}/api/admin/policy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        allowed: ['code', 'firefox', 'discord'],
        appGroups: [
          { id: 'games', label: '游戏', apps: ['steam'], start: '19:00', end: '22:00', minutes: 60, usedMinutes: 0 },
          { id: 'ai-agents', label: 'AI Agent', apps: ['codex', 'claude'], start: '00:00', end: '00:00', minutes: 0, usedMinutes: 0 },
        ],
      }),
    });

    // 1. action: 'block' with recognized browser (firefox) routes to policy.blockedApps, NOT appGroups
    const blockBrowser = await fetch(`${baseUrl}/api/admin/app`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ action: 'block', processName: 'firefox.exe' }),
    }).then((r) => r.json());
    expect(blockBrowser.ok).toBe(true);
    expect(blockBrowser.snapshot.policy.blockedApps).toContain('firefox');
    expect(blockBrowser.snapshot.policy.allowed).not.toContain('firefox');
    expect(blockBrowser.snapshot.policy.appGroups.some((g) => g.apps.includes('firefox'))).toBe(false);

    // 2. action: 'block_app' adds regular app to blockedApps and removes from allowed
    const blockApp = await fetch(`${baseUrl}/api/admin/app`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ action: 'block_app', processName: 'Discord.exe' }),
    }).then((r) => r.json());
    expect(blockApp.ok).toBe(true);
    expect(blockApp.snapshot.policy.blockedApps).toEqual(expect.arrayContaining(['firefox', 'discord']));
    expect(blockApp.snapshot.policy.allowed).not.toContain('discord');

    // 3. action: 'unblock_app' removes firefox from blockedApps
    const unblockBrowser = await fetch(`${baseUrl}/api/admin/app`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ action: 'unblock_app', processName: 'firefox' }),
    }).then((r) => r.json());
    expect(unblockBrowser.ok).toBe(true);
    expect(unblockBrowser.snapshot.policy.blockedApps).not.toContain('firefox');
    expect(unblockBrowser.snapshot.policy.blockedApps).toContain('discord');

    // 4. action: 'allow' also clears from blockedApps
    const allowDiscord = await fetch(`${baseUrl}/api/admin/app`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ action: 'allow', processName: 'discord' }),
    }).then((r) => r.json());
    expect(allowDiscord.ok).toBe(true);
    expect(allowDiscord.snapshot.policy.blockedApps).not.toContain('discord');
    expect(allowDiscord.snapshot.policy.allowed).toContain('discord');

    // 5. Adding codex to games via manageAppRule removes codex from ai-agents (no duplicate shadowing)
    const moveCodex = await fetch(`${baseUrl}/api/admin/app`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ action: 'block', processName: 'codex', groupId: 'games' }),
    }).then((r) => r.json());
    expect(moveCodex.ok).toBe(true);
    expect(moveCodex.snapshot.policy.appGroups.find((g) => g.id === 'games')?.apps).toContain('codex');
    expect(moveCodex.snapshot.policy.appGroups.find((g) => g.id === 'ai-agents')?.apps).not.toContain('codex');

    // 6. Updating ai-agents via /api/admin/group with codex removes codex from games
    const updateGroup = await fetch(`${baseUrl}/api/admin/group`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ groupId: 'ai-agents', apps: ['codex', 'claude'] }),
    }).then((r) => r.json());
    expect(updateGroup.ok).toBe(true);
    expect(updateGroup.snapshot.policy.appGroups.find((g) => g.id === 'ai-agents')?.apps).toContain('codex');
    expect(updateGroup.snapshot.policy.appGroups.find((g) => g.id === 'games')?.apps).not.toContain('codex');

    // 7. temp-grant supports app names with spaces + bypassCurfew: true, and writes 24-hour audit clock (no AM/PM)
    const tgRes = await fetch(`${baseUrl}/api/admin/temp-grant`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        kind: 'app',
        targets: ['t3 code (beta)'],
        minutes: 20,
        bypassCurfew: true,
      }),
    }).then((r) => r.json());
    expect(tgRes.ok).toBe(true);
    expect(tgRes.grant.targets).toEqual(['t3 code (beta)']);
    expect(tgRes.grant.bypassCurfew).toBe(true);
    expect(tgRes.grant.token).toContain(':curfew:');
    const latestAudit = tgRes.snapshot.auditLog[0];
    expect(latestAudit.detail).toMatch(/\d{2}:\d{2}/);
    expect(latestAudit.detail).not.toMatch(/AM|PM/i);
  });

  it('prunes older stale duplicate device entries on pairDevice while preserving other devices', async () => {
    // Pair a second distinct device WorkPC
    await fetch(`${baseUrl}/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: pairingCode, deviceName: 'WorkPC', platform: 'win32' }),
    });

    // Age existing LAPTOP-小卡布 device entry past 10 min threshold
    for (const dev of Object.values(srv.store.state.devices)) {
      if (dev.name === 'LAPTOP-小卡布') {
        dev.lastSeenAt = Date.now() - 15 * 60 * 1000;
      }
    }

    // Re-pair LAPTOP-小卡布 (win32): old stale entry must be pruned, WorkPC kept
    const rePaired = await fetch(`${baseUrl}/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: pairingCode, deviceName: 'LAPTOP-小卡布', platform: 'win32' }),
    }).then((r) => r.json());
    expect(rePaired.ok).toBe(true);
    const laptops = rePaired.snapshot.devices.filter((d) => d.name === 'LAPTOP-小卡布');
    expect(laptops).toHaveLength(1);
    expect(laptops[0].id).toBe(rePaired.deviceId);
    expect(rePaired.snapshot.devices.some((d) => d.name === 'WorkPC')).toBe(true);
  });
});


describe('signed client rule edits', () => {
  it.each([
    { localTrial: true, flag: undefined, editable: true },
    { localTrial: false, flag: undefined, editable: true },
    { localTrial: false, flag: '0', editable: false },
  ])('checks signed edits (local=$localTrial, flag=$flag)', async ({ localTrial, flag, editable }) => {
    vi.stubEnv('VIGIL_ALLOW_CLIENT_POLICY_EDIT', flag);
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-edit-'));
    const server = createVigilServer({ dataDir, host: '127.0.0.1', port: 0, localTrial });
    try {
      const { url } = await server.start();
      const { snapshot, deviceToken } = await fetch(url + '/api/pair', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: server.store.ensureValidPairingCode().code, deviceName: 'Editor' }),
      }).then(r => r.json());
      expect(snapshot.serverCapabilities.includes('client-policy-readonly')).toBe(!editable);
      expect(snapshot.serverCapabilities.includes('client-policy-edit')).toBe(editable);
      const post = () => fetch(url + '/api/policy/update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + deviceToken },
        body: JSON.stringify({ baseDigest: snapshot.signedPolicy.digest, policy: { dailyLimitMinutes: 47 } }),
      });
      if (editable) {
        const key = server.store.identity.privateKey;
        server.store.identity.privateKey = null;
        try {
          expect((await post()).status).toBe(500);
          expect(server.store.state.policy.dailyLimitMinutes).toBe(snapshot.policy.dailyLimitMinutes);
          expect(server.store.state.revision).toBe(snapshot.signedPolicy.revision);
        } finally {
          server.store.identity.privateKey = key;
        }
      }
      const response = await post();
      if (!editable) {
        expect(response.status).toBe(403);
        expect(server.store.state.signedPolicy.digest).toBe(snapshot.signedPolicy.digest);
        return;
      }
      expect(response.status).toBe(200);
      const { snapshot: updated } = await response.json();
      const { payload, signature, revision } = updated.signedPolicy;
      expect(revision).toBe(snapshot.signedPolicy.revision + 1);
      expect(JSON.parse(payload).policy.dailyLimitMinutes).toBe(47);
      expect(await verifyServerEnvelope(snapshot.serverPublicKeyPem, payload, signature)).toBe(true);
      expect((await post()).status).toBe(409);
      expect(server.store.state.signedPolicy.revision).toBe(revision);
    } finally {
      vi.unstubAllEnvs();
      await server.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('blocks IPv4-mapped IPv6 metadata URLs, rejects unvalidated signedProposal in server-sign mode, and fails closed on invalid authority env PEM', async () => {
    expect(validateOutboundHttpUrl('http://[::ffff:169.254.169.254]/latest/meta-data/').ok).toBe(false);
    expect(validateOutboundHttpUrl('http://[::ffff:a9fe:a9fe]/latest/meta-data/').ok).toBe(false);
    expect(validateOutboundHttpUrl('http://100.100.100.200/latest/meta-data/').ok).toBe(false);
    expect(validateOutboundHttpUrl('http://[fd00:ec2::254]/latest/meta-data/').ok).toBe(false);
    expect(validateOutboundHttpUrl('http://[::ffff:0.0.0.0]/').ok).toBe(false);
    expect(validateOutboundHttpUrl('https://api.openai.com/v1').ok).toBe(true);

    // Unvalidated signedProposal (e.g. invalid curfew time or unsafe domain) must not bypass validation in server-sign mode
    const propDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-prop-guard-'));
    const propSrv = createVigilServer({ dataDir: propDir, host: '127.0.0.1', port: 0, localTrial: false });
    try {
      const { url } = await propSrv.start();
      const forgedCurfewReply = await fetch(`${url}/api/admin/reply`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${propSrv.store.state.adminToken}`,
        },
        body: JSON.stringify({
          text: '尝试注入非法宵禁时间',
          signedProposal: {
            title: '非法宵禁',
            summary: '绕过格式校验',
            action: { type: 'set_curfew', enabled: true, weekdayStart: '99:99', weekendStart: '23:30', end: '07:00' },
          },
        }),
      }).then((r) => r.json());
      expect(forgedCurfewReply.ok).toBe(true);
      expect(forgedCurfewReply.reply.proposal).toBeUndefined();

      const forgedDomainReply = await fetch(`${url}/api/admin/reply`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${propSrv.store.state.adminToken}`,
        },
        body: JSON.stringify({
          text: '尝试注入非法域名',
          signedProposal: {
            title: '放行非法域名',
            summary: '绕过清洗',
            action: { type: 'allow_domain', domain: 'javascript:alert(1)' },
          },
        }),
      }).then((r) => r.json());
      expect(forgedDomainReply.ok).toBe(true);
      expect(forgedDomainReply.reply.proposal).toBeUndefined();
    } finally {
      await propSrv.stop();
      fs.rmSync(propDir, { recursive: true, force: true });
    }

    // Invalid VIGIL_AUTHORITY_PUBLIC_KEY_PEM must fail closed rather than silently falling back to server signing mode
    const badDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-bad-pem-'));
    try {
      vi.stubEnv('VIGIL_AUTHORITY_PUBLIC_KEY_PEM', 'NOT-A-VALID-PEM');
      expect(() => new VigilStore(badDir, false)).toThrow(/refusing to fall back to server signing mode/i);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(badDir, { recursive: true, force: true });
    }
  });
});
