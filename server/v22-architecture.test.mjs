import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createVigilServer } from './index.mjs';
import { createVigilBridge } from './bridge.mjs';
import { createPaSigner } from './pa-signer.mjs';
import { createRecoveryChallenge, createSignedHandoverPackage, signRecoveryVeto } from './crypto.mjs';
import { compileDnrPolicy, compileTemporaryDnrRules } from '../extension/policy.js';
import { TrustStore, verifySignedPolicyLocally } from '../electron/trustStore';
import { BrowserBridgeServer } from '../electron/browserBridge';
import { DesktopRelayClient } from '../electron/relayClient';

function wait(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(predicate, timeoutMs = 4000, stepMs = 40) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await wait(stepMs);
  }
  throw new Error('Timed out waiting for condition');
}

describe('VIGIL v2.2 Outbound Relay + HTTP CONNECT Proxy + Universal PA Bridge', () => {
  let tmpDir;
  let bridgeDir;
  let proxyServer;
  let proxySockets;
  let proxyPort;
  let proxyConnectCount = 0;
  let localHookServer;
  let localHookUrl;
  const hookPayloads = [];
  let srv;
  let baseUrl;
  let adminToken;
  let deviceToken;
  let bridge;
  let bridgeApiUrl;
  let bridgeSecret;
  const bridgeHeaders = (extra = {}) => ({ 'X-Vigil-Bridge-Secret': bridgeSecret, ...extra });

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-relay-srv-'));
    bridgeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-relay-bridge-'));

    // Minimal HTTP CONNECT proxy simulating outbound-only sandbox egress proxy
    proxySockets = new Set();
    proxyServer = http.createServer((_req, res) => {
      res.writeHead(405);
      res.end('CONNECT only');
    });
    proxyServer.on('connection', (socket) => {
      proxySockets.add(socket);
      socket.once('close', () => proxySockets.delete(socket));
    });
    proxyServer.on('connect', (req, clientSocket, head) => {
      proxyConnectCount += 1;
      const [host, portStr] = String(req.url || '').split(':');
      const upstream = net.connect(Number(portStr || 80), host, () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head && head.length) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstream.destroy());
      upstream.on('close', () => clientSocket.destroy());
      clientSocket.on('close', () => upstream.destroy());
    });
    await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
    proxyPort = proxyServer.address().port;

    // Local PA hook listener (e.g., OpenClaw/Hermes/custom PA local wakeup endpoint)
    localHookServer = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      hookPayloads.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
    await new Promise((resolve) => localHookServer.listen(0, '127.0.0.1', resolve));
    localHookUrl = `http://127.0.0.1:${localHookServer.address().port}/wake`;

    srv = createVigilServer({
      dataDir: tmpDir,
      host: '127.0.0.1',
      port: 0,
      agentMode: 'relay',
    });
    const started = await srv.start();
    baseUrl = started.url;
    adminToken = srv.store.state.adminToken;

    // Seed an explicit group for group_grant relay test
    await fetch(`${baseUrl}/api/admin/policy`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        appGroups: [
          {
            id: 'games',
            label: '娱乐分组',
            apps: ['steam'],
            start: '19:00',
            end: '22:00',
            minutes: 30,
            usedMinutes: 0,
            color: '#C85A32',
          },
        ],
      }),
    });

    const code = srv.store.ensureValidPairingCode().code;
    const paired = await fetch(`${baseUrl}/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, deviceName: 'RelayTestPC' }),
    }).then((r) => r.json());
    deviceToken = paired.deviceToken;

    bridge = createVigilBridge({
      serverUrl: baseUrl,
      adminToken,
      agentName: 'DotPA',
      proxyUrl: `http://127.0.0.1:${proxyPort}`,
      eventsLogPath: path.join(bridgeDir, 'agent-events.log'),
      threadJsonlPath: path.join(bridgeDir, 'agent-thread.jsonl'),
      localHookUrl,
      controlPort: 0,
    });
    const bStarted = await bridge.start();
    bridgeApiUrl = bStarted.controlUrl;
    bridgeSecret = bStarted.controlSecret;

    await waitFor(async () => {
      const st = await fetch(`${bridgeApiUrl}/status`, { headers: bridgeHeaders() }).then((r) => r.json());
      return st.connected;
    });
  });

  afterAll(async () => {
    await bridge.stop();
    await srv.stop();
    for (const sock of proxySockets) {
      try {
        sock.destroy();
      } catch {
        // ignore
      }
    }
    proxySockets.clear();
    await new Promise((resolve) => {
      proxyServer.close(() => resolve());
      proxyServer.closeAllConnections?.();
    });
    await new Promise((resolve) => {
      localHookServer.close(() => resolve());
      localHookServer.closeAllConnections?.();
    });
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(bridgeDir, { recursive: true, force: true });
  });

  it('connects PA bridge outbound through HTTP CONNECT proxy, enforces control API auth/CSRF, and reports live presence', async () => {
    expect(proxyConnectCount).toBeGreaterThanOrEqual(1);

    // Bridge control API must reject missing auth, cross-origin requests, and non-JSON POST /send
    const noAuth = await fetch(`${bridgeApiUrl}/status`);
    expect(noAuth.status).toBe(401);
    const csrfReq = await fetch(`${bridgeApiUrl}/send`, {
      method: 'POST',
      headers: bridgeHeaders({ Origin: 'https://evil.example', 'Content-Type': 'application/json' }),
      body: JSON.stringify({ type: 'reply', text: 'forged' }),
    });
    expect(csrfReq.status).toBe(403);
    const wrongCt = await fetch(`${bridgeApiUrl}/send`, {
      method: 'POST',
      headers: bridgeHeaders({ 'Content-Type': 'text/plain' }),
      body: JSON.stringify({ type: 'reply', text: 'forged' }),
    });
    expect(wrongCt.status).toBe(415);

    const presence = await fetch(`${baseUrl}/api/admin/presence`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    }).then((r) => r.json());

    expect(presence.ok).toBe(true);
    expect(presence.presence.agentOnline).toBe(true);
    expect(presence.presence.agentCount).toBe(1);
    expect(presence.presence.agents[0].name).toBe('DotPA');
  });

  it('delivers chat live over relay, wakes local file/HTTP hooks, and handles typing/seen/reply', async () => {
    const chatRes = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Device-Token': deviceToken,
      },
      body: JSON.stringify({ text: 'Dot，今天写完论文可以放行 15 分钟 Steam 吗？' }),
    }).then((r) => r.json());

    expect(chatRes.ok).toBe(true);
    expect(chatRes.pending).toBe(true);
    expect(chatRes.delivery).toBe('delivered');
    expect(chatRes.snapshot.messages.at(-1).receipt).toBe('delivered');

    // Wait for bridge to receive and write events log + hook
    const eventsLogPath = path.join(bridgeDir, 'agent-events.log');
    await waitFor(() => fs.existsSync(eventsLogPath) && fs.readFileSync(eventsLogPath, 'utf8').includes('Steam'));
    await waitFor(() => hookPayloads.length >= 1);
    expect(hookPayloads[0].text).toContain('Steam');

    // PA sends typing + activity + seen through local bridge control API
    const typingAck = await fetch(`${bridgeApiUrl}/send`, {
      method: 'POST',
      headers: bridgeHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ type: 'typing', on: true }),
    }).then((r) => r.json());
    expect(typingAck.ok).toBe(true);

    const actAck = await fetch(`${bridgeApiUrl}/send`, {
      method: 'POST',
      headers: bridgeHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ type: 'activity', text: '正在核对今日专注记录…' }),
    }).then((r) => r.json());
    expect(actAck.ok).toBe(true);

    const seenAck = await fetch(`${bridgeApiUrl}/send`, {
      method: 'POST',
      headers: bridgeHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ type: 'seen', messageId: chatRes.snapshot.messages.at(-1).id }),
    }).then((r) => r.json());
    expect(seenAck.ok).toBe(true);

    const midState = await waitFor(async () => {
      const st = await fetch(`${baseUrl}/api/state`, {
        headers: { 'X-Device-Token': deviceToken },
      }).then((r) => r.json());
      return st.snapshot.messages.at(-1).receipt === 'seen' ? st : null;
    });
    expect(midState.snapshot.agentBrain.agentTyping).toBe(true);
    expect(midState.snapshot.agentBrain.agentActivity).toContain('核对今日专注记录');
    expect(midState.snapshot.messages.at(-1).receipt).toBe('seen');

    // PA replies via bridge /send
    const replyAck = await fetch(`${bridgeApiUrl}/send`, {
      method: 'POST',
      headers: bridgeHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        type: 'reply',
        text: '可以！我已批准晚间娱乐加时 15 分钟。',
        proposal: {
          type: 'group_grant',
          groupId: 'games',
          extraMinutes: 15,
          allowOutsideHours: true,
        },
      }),
    }).then((r) => r.json());
    expect(replyAck.ok).toBe(true);
    expect(typeof replyAck.latencyMs).toBe('number');

    await waitFor(async () => {
      const st = await fetch(`${baseUrl}/api/state`, {
        headers: { 'X-Device-Token': deviceToken },
      }).then((r) => r.json());
      return st.snapshot.pendingChat === null && st.snapshot.messages.at(-1).role === 'guardian';
    });

    const finalState = await fetch(`${baseUrl}/api/state`, {
      headers: { 'X-Device-Token': deviceToken },
    }).then((r) => r.json());
    expect(finalState.snapshot.messages.at(-1).text).toContain('批准晚间娱乐加时 15 分钟');
    expect(finalState.snapshot.messages.at(-1).proposal.action.type).toBe('group_grant');
    expect(finalState.snapshot.agentBrain.agentTyping).toBe(false);
    expect(finalState.snapshot.agentBrain.agentActivity).toBe('');
  });

  it('clears stale activity on reply/chat, delivers curfew-pass policy_updated, and syncs DesktopRelayClient cleanly', async () => {
    const relayClient = new DesktopRelayClient();
    let policyUpdatedCount = 0;
    relayClient.on('policy_updated', () => {
      policyUpdatedCount += 1;
    });

    try {
      relayClient.configure(baseUrl, deviceToken);
      await waitFor(() => relayClient.connected);
      expect(relayClient.agentOnline).toBe(true);
      expect(relayClient.agentName).toBe('DotPA');

      // Simulate PA reporting activity (e.g. "正在接入…") then replying over WS
      const act1 = await fetch(`${bridgeApiUrl}/send`, {
        method: 'POST',
        headers: bridgeHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ type: 'activity', text: '正在接入…' }),
      }).then((r) => r.json());
      expect(act1.ok).toBe(true);
      await waitFor(() => relayClient.agentActivity === '正在接入…');

      const rep1 = await fetch(`${bridgeApiUrl}/send`, {
        method: 'POST',
        headers: bridgeHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ type: 'reply', text: '已接入完成。' }),
      }).then((r) => r.json());
      expect(rep1.ok).toBe(true);
      await waitFor(() => relayClient.agentActivity === '' && !relayClient.agentTyping);

      // Verify HTTP POST /api/admin/reply also clears prior PA activity
      const act2 = await fetch(`${bridgeApiUrl}/send`, {
        method: 'POST',
        headers: bridgeHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ type: 'activity', text: '正在核对规则…' }),
      }).then((r) => r.json());
      expect(act2.ok).toBe(true);
      await waitFor(() => relayClient.agentActivity === '正在核对规则…');

      const adminRep = await fetch(`${baseUrl}/api/admin/reply`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ text: '规则已更新。' }),
      }).then((r) => r.json());
      expect(adminRep.ok).toBe(true);
      const afterHttpReply = await fetch(`${baseUrl}/api/state`, {
        headers: { 'X-Device-Token': deviceToken },
      }).then((r) => r.json());
      expect(afterHttpReply.snapshot.agentBrain.agentActivity).toBe('');
      relayClient.clearTransientActivity();
      expect(relayClient.agentActivity).toBe('');

      // Verify fresh user POST /api/chat clears leftover PA activity on the server
      const act3 = await fetch(`${bridgeApiUrl}/send`, {
        method: 'POST',
        headers: bridgeHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ type: 'activity', text: '旧的接入提示' }),
      }).then((r) => r.json());
      expect(act3.ok).toBe(true);
      await waitFor(() => relayClient.agentActivity === '旧的接入提示');

      const newChat = await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Device-Token': deviceToken,
        },
        body: JSON.stringify({ text: '开启新对话轮次' }),
      }).then((r) => r.json());
      expect(newChat.ok).toBe(true);
      expect(newChat.snapshot.agentBrain.agentActivity).toBe('');

      // Verify POST /api/admin/curfew-pass pushes policy_updated immediately to WS client
      const curfewRes = await fetch(`${baseUrl}/api/admin/curfew-pass`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ minutes: 15 }),
      }).then((r) => r.json());
      expect(curfewRes.ok).toBe(true);
      await waitFor(() => policyUpdatedCount >= 1);
    } finally {
      relayClient.stop();
    }
  });

  it('delivers direct WS sendChat -> /wait & /stream in milliseconds, streams reply_chunk, and deduplicates POST /api/chat id', async () => {
    const relayClient = new DesktopRelayClient();
    const chunks = [];
    const replies = [];
    const acks = [];
    relayClient.on('ack', (a) => acks.push(a));
    relayClient.on('reply_chunk', (c) => chunks.push(c));
    relayClient.on('reply', (r) => replies.push(r));

    const sseCtrl = new AbortController();
    let sseBuf = '';
    const ssePromise = (async () => {
      try {
        const res = await fetch(`${bridgeApiUrl}/stream`, { headers: bridgeHeaders(), signal: sseCtrl.signal });
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          sseBuf += dec.decode(value, { stream: true });
        }
      } catch {
        // aborted on cleanup
      }
    })();

    try {
      relayClient.configure(baseUrl, deviceToken);
      await waitFor(() => relayClient.connected);

      // Start blocking long-poll /wait before sending chat
      const waitPromise = fetch(`${bridgeApiUrl}/wait?timeout=5000`, { headers: bridgeHeaders() }).then((r) => r.json());
      await wait(30);

      const wsMsgId = `u-ws-${Date.now()}`;
      const t0 = Date.now();
      const sentOk = relayClient.sendChat(wsMsgId, '毫秒直出测试消息', 'code');
      expect(sentOk).toBe(true);

      const [waitRes, ack] = await Promise.all([
        waitPromise,
        waitFor(() => acks.find((a) => a.id === wsMsgId)),
      ]);
      const elapsedMs = Date.now() - t0;

      expect(elapsedMs).toBeLessThan(500);
      expect(ack.delivered).toBe(true);
      expect(waitRes.ok).toBe(true);
      expect(waitRes.events.some((e) => e.id === wsMsgId && e.text === '毫秒直出测试消息')).toBe(true);

      await waitFor(() => sseBuf.includes(wsMsgId));
      expect(sseBuf).toContain('event: vigil');
      expect(sseBuf).toContain('毫秒直出测试消息');

      // Test idempotent POST /api/chat with same wsMsgId does not create a duplicate message
      await waitFor(async () => {
        const st = await fetch(`${baseUrl}/api/state`, {
          headers: { 'X-Device-Token': deviceToken },
        }).then((r) => r.json());
        return st.snapshot.messages.some((m) => m.id === wsMsgId);
      });
      const dupPost = await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Device-Token': deviceToken,
        },
        body: JSON.stringify({ id: wsMsgId, text: '毫秒直出测试消息' }),
      }).then((r) => r.json());
      expect(dupPost.ok).toBe(true);
      expect(dupPost.duplicate).toBe(true);
      expect(dupPost.snapshot.messages.filter((m) => m.id === wsMsgId)).toHaveLength(1);

      // Stream reply_chunk frames then final reply
      const streamId = `g-stream-${Date.now()}`;
      const c1 = await fetch(`${bridgeApiUrl}/send`, {
        method: 'POST',
        headers: bridgeHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ type: 'reply_chunk', id: streamId, delta: '秒回' }),
      }).then((r) => r.json());
      const c2 = await fetch(`${bridgeApiUrl}/send`, {
        method: 'POST',
        headers: bridgeHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ type: 'reply_chunk', id: streamId, delta: '没问题！', done: true }),
      }).then((r) => r.json());
      expect(c1.ok).toBe(true);
      expect(c2.ok).toBe(true);
      await waitFor(() => chunks.length >= 2);
      expect(chunks.map((c) => c.delta).join('')).toBe('秒回没问题！');

      const finalRep = await fetch(`${bridgeApiUrl}/send`, {
        method: 'POST',
        headers: bridgeHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ type: 'reply', id: streamId, text: '秒回没问题！' }),
      }).then((r) => r.json());
      expect(finalRep.ok).toBe(true);
      await waitFor(() => replies.some((r) => r.id === streamId && r.text === '秒回没问题！'));

      // POST /send with omitted `type` defaults cleanly to 'reply' (no 6s timeout hang)
      const omittedTypeRep = await fetch(`${bridgeApiUrl}/send`, {
        method: 'POST',
        headers: bridgeHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ text: '省略type默认reply测试' }),
      }).then((r) => r.json());
      expect(omittedTypeRep.ok).toBe(true);
      expect(omittedTypeRep.delivered).toBe(true);
      await waitFor(() => replies.some((r) => r.text === '省略type默认reply测试'));

      // Passing the user's `u-...` message ID as reply `id` must NOT collide or disappear
      const collidedRep = await fetch(`${bridgeApiUrl}/send`, {
        method: 'POST',
        headers: bridgeHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ type: 'reply', id: wsMsgId, text: '防ID冲突回复' }),
      }).then((r) => r.json());
      expect(collidedRep.ok).toBe(true);
      expect(collidedRep.id).not.toBe(wsMsgId);
      await waitFor(() =>
        replies.some((r) => r.text === '防ID冲突回复' && r.id !== wsMsgId && r.replyTo === wsMsgId),
      );
      const afterCollisionState = await fetch(`${baseUrl}/api/state`, {
        headers: { 'X-Device-Token': deviceToken },
      }).then((r) => r.json());
      const matchedCollisionMsg = afterCollisionState.snapshot.messages.find(
        (m) => m.role === 'guardian' && m.text === '防ID冲突回复',
      );
      expect(matchedCollisionMsg).toBeTruthy();
      expect(matchedCollisionMsg.id).not.toBe(wsMsgId);
      expect(matchedCollisionMsg.replyTo).toBe(wsMsgId);
      // Direct reply without an explicit prior `seen` call must automatically upgrade delivered user message to `seen`
      expect(afterCollisionState.snapshot.messages.find((m) => m.id === wsMsgId)?.receipt).toBe('seen');
    } finally {
      sseCtrl.abort();
      await ssePromise;
      relayClient.stop();
    }
  });

  it('attaches inline recentMessages/unansweredMessages context, marks only target seen, and preserves bridge /wait cursors across gaps and restarts', async () => {
    const relayClient = new DesktopRelayClient();
    try {
      relayClient.configure(baseUrl, deviceToken);
      await waitFor(() => relayClient.connected);

      // Initialize a consumer cursor on /wait BEFORE new messages arrive
      const initWait = await fetch(`${bridgeApiUrl}/wait?consumer=watch1&timeout=120`, { headers: bridgeHeaders() }).then((r) => r.json());
      expect(initWait.ok).toBe(true);
      expect(initWait.events).toHaveLength(0);

      // User sends m1 then m2 without any guardian reply in between (so m1 is unanswered when m2 arrives)
      const m1Id = `u-ctx1-${Date.now()}`;
      const m2Id = `u-ctx2-${Date.now()}`;
      relayClient.sendChat(m1Id, '这是第一条没收到回复的问题', 'code');
      await waitFor(async () => {
        const ev = await fetch(`${bridgeApiUrl}/events?limit=20`, { headers: bridgeHeaders() }).then((r) => r.json());
        return ev.events.find((e) => e.id === m1Id);
      });

      // Consumer poll catches m1 across the poll gap automatically
      const gapWait = await fetch(`${bridgeApiUrl}/wait?consumer=watch1&timeout=300`, { headers: bridgeHeaders() }).then((r) => r.json());
      expect(gapWait.ok).toBe(true);
      expect(gapWait.events.some((e) => e.id === m1Id)).toBe(true);

      relayClient.sendChat(m2Id, '？', 'code');
      const m2Evt = await waitFor(async () => {
        const ev = await fetch(`${bridgeApiUrl}/events?limit=20`, { headers: bridgeHeaders() }).then((r) => r.json());
        return ev.events.find((e) => e.id === m2Id);
      });
      expect(Array.isArray(m2Evt.recentMessages)).toBe(true);
      expect(m2Evt.recentMessages.some((m) => m.id === m1Id && m.text.includes('第一条'))).toBe(true);
      expect(Array.isArray(m2Evt.unansweredMessages)).toBe(true);
      expect(m2Evt.unansweredMessages.some((m) => m.id === m1Id)).toBe(true);

      // Direct reply without replyTo must mark ONLY m2 seen, keeping earlier missed m1 honestly as 'delivered'
      const rep = await fetch(`${bridgeApiUrl}/send`, {
        method: 'POST',
        headers: bridgeHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ text: '抱歉刚才漏了，看到你的问题了' }),
      }).then((r) => r.json());
      expect(rep.ok).toBe(true);

      const st = await fetch(`${baseUrl}/api/state`, {
        headers: { 'X-Device-Token': deviceToken },
      }).then((r) => r.json());
      expect(st.snapshot.messages.find((m) => m.id === m2Id)?.receipt).toBe('seen');
      expect(st.snapshot.messages.find((m) => m.id === m1Id)?.receipt).toBe('delivered');

      // Stale numeric cursor (> eventSeq) must clamp/recover instead of dropping events
      const staleWait = await fetch(`${bridgeApiUrl}/wait?after=999999&timeout=150`, { headers: bridgeHeaders() }).then((r) => r.json());
      expect(staleWait.ok).toBe(true);
      expect(staleWait.events.some((e) => e.id === m2Id)).toBe(true);
    } finally {
      relayClient.stop();
    }

    // Restart persistence: threadFile restores eventSeq monotonically so next bridge increments from previous seq
    const persistThread = path.join(bridgeDir, 'persist-thread.jsonl');
    const persistLog = path.join(bridgeDir, 'persist-events.log');
    const bFirst = createVigilBridge({
      serverUrl: baseUrl,
      adminToken,
      agentName: 'kabubu',
      agentId: 'pa-persist-test',
      eventsLogPath: persistLog,
      threadJsonlPath: persistThread,
      controlPort: 0,
    });
    const bFirstInfo = await bFirst.start();
    const bFirstHdrs = { 'X-Vigil-Bridge-Secret': bFirstInfo.controlSecret };
    let seqBeforeRestart = 0;
    try {
      await waitFor(async () => {
        const st = await fetch(`${bFirstInfo.controlUrl}/status`, { headers: bFirstHdrs }).then((r) => r.json());
        return st.connected;
      });
      const rChat = await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Device-Token': deviceToken },
        body: JSON.stringify({ text: '重启前事件' }),
      }).then((r) => r.json());
      const preId = rChat.snapshot.messages.at(-1).id;
      const ev1 = await waitFor(async () => {
        const e = await fetch(`${bFirstInfo.controlUrl}/events`, { headers: bFirstHdrs }).then((r) => r.json());
        return e.events.some((x) => x.id === preId) ? e : null;
      });
      seqBeforeRestart = ev1.cursor;
      expect(seqBeforeRestart).toBeGreaterThanOrEqual(1);
    } finally {
      await bFirst.stop();
    }

    const bSecond = createVigilBridge({
      serverUrl: baseUrl,
      adminToken,
      agentName: 'kabubu',
      agentId: 'pa-persist-test',
      eventsLogPath: persistLog,
      threadJsonlPath: persistThread,
      controlPort: 0,
    });
    const bSecondInfo = await bSecond.start();
    try {
      const evRestored = await fetch(`${bSecondInfo.controlUrl}/events`, {
        headers: { 'X-Vigil-Bridge-Secret': bSecondInfo.controlSecret },
      }).then((r) => r.json());
      expect(evRestored.cursor).toBe(seqBeforeRestart);
      expect(evRestored.events.some((x) => x.text === '重启前事件')).toBe(true);
    } finally {
      await bSecond.stop();
    }
  });

  it('queues messages while PA is offline and drains with late=true on reconnect', async () => {
    await bridge.stop();
    await waitFor(async () => {
      const p = await fetch(`${baseUrl}/api/admin/presence`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      }).then((r) => r.json());
      return !p.presence.agentOnline;
    });

    const queuedChat = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Device-Token': deviceToken,
      },
      body: JSON.stringify({ text: '离线排队测试消息 #99' }),
    }).then((r) => r.json());

    expect(queuedChat.ok).toBe(true);
    expect(queuedChat.delivery).toBe('queued');
    expect(queuedChat.snapshot.messages.at(-1).receipt).toBe('queued');

    // Reconnect a fresh bridge and verify queued message drains with late=true
    const bridge2 = createVigilBridge({
      serverUrl: baseUrl,
      adminToken,
      agentName: 'DotPA',
      eventsLogPath: path.join(bridgeDir, 'agent-events-2.log'),
      threadJsonlPath: path.join(bridgeDir, 'agent-thread-2.jsonl'),
      controlPort: 0,
    });
    const b2 = await bridge2.start();
    try {
      const drained = await waitFor(async () => {
        const res = await fetch(`${b2.controlUrl}/events`, {
          headers: { 'X-Vigil-Bridge-Secret': b2.controlSecret },
        }).then((r) => r.json());
        return res.events.find((e) => String(e.text || '').includes('离线排队测试消息 #99'));
      });
      expect(drained.late).toBe(true);

      // Drained queued messages must also update server persisted receipt & pendingChat delivery state
      const afterDrain = await fetch(`${baseUrl}/api/state`, {
        headers: { 'X-Device-Token': deviceToken },
      }).then((r) => r.json());
      expect(afterDrain.snapshot.messages.at(-1).receipt).toBe('delivered');
      expect(afterDrain.snapshot.pendingChat.delivery).toBe('delivered');
    } finally {
      await bridge2.stop();
    }
  });

  it('marks exact message seen without mutating earlier user messages and auto-names agent on connect', async () => {
    const r1 = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Device-Token': deviceToken,
      },
      body: JSON.stringify({ text: '第一条消息' }),
    }).then((r) => r.json());
    const m1 = r1.snapshot.messages.at(-1);

    const r2 = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Device-Token': deviceToken,
      },
      body: JSON.stringify({ text: '第二条消息' }),
    }).then((r) => r.json());
    const m2 = r2.snapshot.messages.at(-1);

    const bNamed = createVigilBridge({
      serverUrl: baseUrl,
      adminToken,
      agentName: 'Atlas',
      eventsLogPath: path.join(bridgeDir, 'agent-events-atlas.log'),
      threadJsonlPath: path.join(bridgeDir, 'agent-thread-atlas.jsonl'),
      controlPort: 0,
    });
    const bInfo = await bNamed.start();
    const bNamedHdrs = (extra = {}) => ({ 'X-Vigil-Bridge-Secret': bInfo.controlSecret, ...extra });
    try {
      await waitFor(async () => {
        const st = await fetch(`${bInfo.controlUrl}/status`, { headers: bNamedHdrs() }).then((r) => r.json());
        return st.connected;
      });

      const stateNamed = await fetch(`${baseUrl}/api/state`, {
        headers: { 'X-Device-Token': deviceToken },
      }).then((r) => r.json());
      expect(stateNamed.snapshot.agentName).toBe('Atlas');
      expect(stateNamed.snapshot.policy.agentName).toBe('Atlas');

      const seenRes = await fetch(`${bInfo.controlUrl}/send`, {
        method: 'POST',
        headers: bNamedHdrs({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ type: 'seen', id: m2.id }),
      }).then((r) => r.json());
      expect(seenRes.ok).toBe(true);

      const afterSeen = await waitFor(async () => {
        const st = await fetch(`${baseUrl}/api/state`, {
          headers: { 'X-Device-Token': deviceToken },
        }).then((r) => r.json());
        return st.snapshot.messages.find((m) => m.id === m2.id)?.receipt === 'seen' ? st : null;
      });
      const stored1 = afterSeen.snapshot.messages.find((m) => m.id === m1.id);
      const stored2 = afterSeen.snapshot.messages.find((m) => m.id === m2.id);
      expect(stored1.receipt).not.toBe('seen');
      expect(stored2.receipt).toBe('seen');

      // Also verify POST /api/admin/profile updates agentName
      const prof = await fetch(`${baseUrl}/api/admin/profile`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ agentName: 'Helios' }),
      }).then((r) => r.json());
      expect(prof.ok).toBe(true);
      expect(prof.agentName).toBe('Helios');
      expect(prof.snapshot.policy.agentName).toBe('Helios');
    } finally {
      await bNamed.stop();
    }
  });

  it('surfaces lastError on invalid token and bypasses implicit env proxy for intranet/CGNAT hosts', async () => {
    const errBridge = createVigilBridge({
      serverUrl: baseUrl,
      adminToken: 'wrong-token-123',
      eventsLogPath: path.join(bridgeDir, 'err-events.log'),
      threadJsonlPath: path.join(bridgeDir, 'err-thread.jsonl'),
      controlPort: 0,
    });
    const errInfo = await errBridge.start();
    try {
      const status = await waitFor(async () => {
        const st = await fetch(`${errInfo.controlUrl}/status`, {
          headers: { 'X-Vigil-Bridge-Secret': errInfo.controlSecret },
        }).then((r) => r.json());
        return st.lastError ? st : null;
      });
      expect(status.connected).toBe(false);
      expect(status.lastError).toMatch(/unauthorized/i);
    } finally {
      await errBridge.stop();
    }

    const prevHttpProxy = process.env.HTTP_PROXY;
    const prevHttpsProxy = process.env.HTTPS_PROXY;
    try {
      process.env.HTTP_PROXY = `http://127.0.0.1:${proxyPort}`;
      process.env.HTTPS_PROXY = `http://127.0.0.1:${proxyPort}`;

      const intranetBridge = createVigilBridge({
        serverUrl: 'http://my-server:47820',
        adminToken: '',
        controlPort: 0,
      });
      expect(intranetBridge.getStatus().proxyConfigured).toBe(false);

      const cgnatBridge = createVigilBridge({
        serverUrl: 'http://100.64.12.8:47820',
        adminToken: '',
        controlPort: 0,
      });
      expect(cgnatBridge.getStatus().proxyConfigured).toBe(false);

      const explicitOverride = createVigilBridge({
        serverUrl: 'http://my-server:47820',
        adminToken: '',
        proxy: `http://127.0.0.1:${proxyPort}`,
        controlPort: 0,
      });
      expect(explicitOverride.getStatus().proxyConfigured).toBe(true);
    } finally {
      if (prevHttpProxy === undefined) delete process.env.HTTP_PROXY;
      else process.env.HTTP_PROXY = prevHttpProxy;
      if (prevHttpsProxy === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = prevHttpsProxy;
    }
  });

  it('expires stale delivered pendingChat on tickTimers/state while preserving queued entries', async () => {
    const prevMessages = srv.store.state.messages;
    srv.store.state.messages = [];
    try {
      const oldDeliveredId = `u-stale-${Date.now()}`;
      srv.store.state.pendingChat = {
        id: `chat-${oldDeliveredId}`,
        userMessageId: oldDeliveredId,
        text: '已送达但超时未回',
        createdAt: Date.now() - 95_000,
        status: 'waiting',
        delivery: 'delivered',
      };
      srv.store.tickTimers();
      expect(srv.store.state.pendingChat).toBeNull();

      // Queued entries waiting for offline PA reconnect must NOT expire via stale timeout
      const oldQueuedId = `u-queued-${Date.now()}`;
      srv.store.state.pendingChat = {
        id: `chat-${oldQueuedId}`,
        userMessageId: oldQueuedId,
        text: '离线排队等待PA上线',
        createdAt: Date.now() - 180_000,
        status: 'waiting',
        delivery: 'queued',
      };
      const stateRes = await fetch(`${baseUrl}/api/state`, {
        headers: { 'X-Device-Token': deviceToken },
      }).then((r) => r.json());
      expect(stateRes.ok).toBe(true);
      expect(stateRes.snapshot.pendingChat?.userMessageId).toBe(oldQueuedId);

      // Admin HTTP reply marks delivered user messages seen without mutating queued messages
      srv.store.state.pendingChat = null;
      const delivId = `u-deliv-${Date.now()}`;
      const qKeepId = `u-qkeep-${Date.now()}`;
      srv.store.state.messages.push(
        { id: delivId, role: 'user', text: '已送达消息', timestamp: Date.now(), receipt: 'delivered' },
        { id: qKeepId, role: 'user', text: '排队中消息', timestamp: Date.now(), receipt: 'queued' },
      );
      const admRep = await fetch(`${baseUrl}/api/admin/reply`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ text: '直接回复并自动标已读' }),
      }).then((r) => r.json());
      expect(admRep.ok).toBe(true);
      expect(admRep.snapshot.messages.find((m) => m.id === delivId)?.receipt).toBe('seen');
      expect(admRep.snapshot.messages.find((m) => m.id === qKeepId)?.receipt).toBe('queued');
    } finally {
      srv.store.state.messages = prevMessages;
      srv.store.state.pendingChat = null;
    }
  });

  it('reassembles fragmented WebSocket text frames in DesktopRelayClient', async () => {
    const { acceptWebSocketUpgrade } = await import('./ws-lite.mjs');
    const fragServerSockets = new Set();
    const fragServer = http.createServer();
    fragServer.on('connection', (sock) => {
      fragServerSockets.add(sock);
      sock.once('close', () => fragServerSockets.delete(sock));
    });
    fragServer.on('upgrade', (req, socket, head) => {
      const ws = acceptWebSocketUpgrade(req, socket, head);
      if (!ws) return;
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw);
        if (msg.type === 'hello') {
          ws.sendJson({ type: 'welcome', role: 'human', peer_online: true });
          const payload = Buffer.from(
            JSON.stringify({ type: 'reply', id: 'frag-1', text: '分片UTF8长消息验证🦉' }),
            'utf8',
          );
          const mid = Math.floor(payload.length / 2);
          const part1 = payload.subarray(0, mid);
          const part2 = payload.subarray(mid);
          const f1 = Buffer.allocUnsafe(2 + part1.length);
          f1[0] = 0x01; // fin=0, opcode=0x1
          f1[1] = part1.length;
          part1.copy(f1, 2);
          const f2 = Buffer.allocUnsafe(2 + part2.length);
          f2[0] = 0x80; // fin=1, opcode=0x0
          f2[1] = part2.length;
          part2.copy(f2, 2);
          socket.write(Buffer.concat([f1, f2]));
        }
      });
    });

    await new Promise((r) => fragServer.listen(0, '127.0.0.1', r));
    const port = fragServer.address().port;
    const rc = new DesktopRelayClient();
    const replies = [];
    rc.on('reply', (m) => replies.push(m));
    try {
      rc.configure(`http://127.0.0.1:${port}`, 'tok');
      const got = await waitFor(() => replies.find((r) => r.id === 'frag-1'));
      expect(got.text).toBe('分片UTF8长消息验证🦉');
    } finally {
      rc.stop();
      for (const s of fragServerSockets) s.destroy();
      await new Promise((r) => fragServer.close(r));
    }
  });
});

describe('VIGIL v2.2 External PA Authority, Two-Step Group Edit & Telemetry Freshness', () => {
  let tmpDir;
  let paKeyDir;
  let srv;
  let baseUrl;
  let adminToken;
  let deviceToken;
  let paSigner;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-extpa-srv-'));
    paKeyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-pa-keys-'));
    paSigner = createPaSigner(paKeyDir);

    srv = createVigilServer({
      dataDir: tmpDir,
      host: '127.0.0.1',
      port: 0,
    });
    const started = await srv.start();
    baseUrl = started.url;
    adminToken = srv.store.state.adminToken;

    // Seed an explicit group for group_grant relay test
    await fetch(`${baseUrl}/api/admin/policy`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        appGroups: [
          {
            id: 'games',
            label: '娱乐分组',
            apps: ['steam'],
            start: '19:00',
            end: '22:00',
            minutes: 30,
            usedMinutes: 0,
            color: '#C85A32',
          },
        ],
      }),
    });

    const code = srv.store.ensureValidPairingCode().code;
    const paired = await fetch(`${baseUrl}/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, deviceName: 'AuthTestPC' }),
    }).then((r) => r.json());
    deviceToken = paired.deviceToken;
  });

  afterAll(async () => {
    await srv.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(paKeyDir, { recursive: true, force: true });
  });

  it('enforces preview-ticket two-step group editing and detects concurrent conflict', async () => {
    // Seed an explicit group first (clean initial policy starts empty!)
    await fetch(`${baseUrl}/api/admin/policy`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        appGroups: [
          {
            id: 'games',
            label: '游戏娱乐',
            apps: ['steam', 'discord'],
            start: '19:00',
            end: '22:00',
            minutes: 30,
            usedMinutes: 0,
            color: '#C85A32',
          },
        ],
      }),
    });

    const prev = await fetch(`${baseUrl}/api/admin/group-edit/preview`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ groupId: 'games', minutes: 45, start: '19:30', end: '22:30' }),
    }).then((r) => r.json());
    expect(prev.ok).toBe(true);
    expect(prev.ticket).toMatch(/^[a-f0-9]{64}$/);
    expect(prev.after.minutes).toBe(45);

    const prev2 = await fetch(`${baseUrl}/api/admin/group-edit/preview`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ groupId: 'games', minutes: 60 }),
    }).then((r) => r.json());

    // Commit prev1 succeeds
    const commit1 = await fetch(`${baseUrl}/api/admin/group-edit/commit`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        groupId: 'games',
        minutes: 45,
        start: '19:30',
        end: '22:30',
        ticket: prev.ticket,
      }),
    }).then((r) => r.json());
    expect(commit1.ok).toBe(true);
    expect(commit1.snapshot.policy.appGroups.find((g) => g.id === 'games').minutes).toBe(45);

    // Committing stale prev2 ticket fails with 409 because policy digest changed
    const commit2 = await fetch(`${baseUrl}/api/admin/group-edit/commit`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        groupId: 'games',
        minutes: 60,
        ticket: prev2.ticket,
      }),
    });
    expect(commit2.status).toBe(409);
  });

  it('keeps signedPolicy revision/digest stable across heartbeat quota updates and enforces grace limits', async () => {
    const before = await fetch(`${baseUrl}/api/state`, {
      headers: { 'X-Device-Token': deviceToken },
    }).then((r) => r.json());
    const revBefore = before.snapshot.signedPolicy.revision;
    const digestBefore = before.snapshot.signedPolicy.digest;

    const grantRes = await fetch(`${baseUrl}/api/admin/grant`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ groupId: 'games', extraMinutes: 15, validMinutes: 30, allowOutsideHours: true }),
    }).then((r) => r.json());
    expect(grantRes.ok).toBe(true);

    // Simulate quota usage tick via heartbeat
    const hb = await fetch(`${baseUrl}/api/heartbeat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Device-Token': deviceToken,
      },
      body: JSON.stringify({
        activeProcess: 'steam',
        sampleEpoch: Math.floor(Date.now() / 1000),
        policyDigest: digestBefore,
        groupDeltaMinutes: { games: 5 },
      }),
    }).then((r) => r.json());

    expect(hb.snapshot.signedPolicy.revision).toBe(revBefore);
    expect(hb.snapshot.signedPolicy.digest).toBe(digestBefore);
    expect(hb.snapshot.usage.groupUsed.games).toBe(5);
    expect(hb.snapshot.policy.appGroups.find((g) => g.id === 'games').usedMinutes).toBe(5);
    expect(hb.snapshot.activeGrant).not.toBeNull();

    // Grace quota exhaustion check
    const maxGrace = hb.snapshot.policy.gracePerDay;
    for (let i = 0; i < maxGrace; i++) {
      const g = await fetch(`${baseUrl}/api/usage/grace`, {
        method: 'POST',
        headers: { 'X-Device-Token': deviceToken },
      }).then((r) => r.json());
      expect(g.granted).toBe(true);
      expect(g.snapshot.usage.graceUsedToday).toBe(i + 1);
      expect(g.snapshot.signedPolicy.digest).toBe(digestBefore);
    }
    const exhausted = await fetch(`${baseUrl}/api/usage/grace`, {
      method: 'POST',
      headers: { 'X-Device-Token': deviceToken },
    }).then((r) => r.json());
    expect(exhausted.granted).toBe(false);
    expect(exhausted.snapshot.policy.graceUsedToday).toBe(maxGrace);
  });

  it('validates telemetry freshness (-5..30s and policyDigest match)', async () => {
    const state = await fetch(`${baseUrl}/api/state`, {
      headers: { 'X-Device-Token': deviceToken },
    }).then((r) => r.json());
    const currentDigest = state.snapshot.signedPolicy.digest;

    // Matching digest + fresh epoch -> fresh
    const hbOk = await fetch(`${baseUrl}/api/heartbeat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Device-Token': deviceToken,
      },
      body: JSON.stringify({
        activeProcess: 'code',
        sampleEpoch: Math.floor(Date.now() / 1000),
        policyDigest: currentDigest,
      }),
    }).then((r) => r.json());
    expect(hbOk.snapshot.telemetryFreshness.isFresh).toBe(true);
    expect(hbOk.snapshot.telemetryFreshness.policyMatches).toBe(true);

    // Stale epoch (120s old) -> not fresh
    const hbStale = await fetch(`${baseUrl}/api/heartbeat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Device-Token': deviceToken,
      },
      body: JSON.stringify({
        activeProcess: 'code',
        sampleEpoch: Math.floor(Date.now() / 1000) - 120,
        policyDigest: currentDigest,
      }),
    }).then((r) => r.json());
    expect(hbStale.snapshot.telemetryFreshness.isFresh).toBe(false);
  });

  it('enrolls external PA key, rejects unsigned server mutations, and accepts PA-signed artifacts', async () => {
    const stateBefore = await fetch(`${baseUrl}/api/state`, {
      headers: { 'X-Device-Token': deviceToken },
    }).then((r) => r.json());
    const nextPolicy = structuredClone(stateBefore.snapshot.policy);
    nextPolicy.blockedDomains.push('tiktok.com');
    const nextRev = stateBefore.snapshot.signedPolicy.revision + 1;
    const initialSignedEnvelope = paSigner.signPolicy(nextPolicy, nextRev);

    const enrollRes = await fetch(`${baseUrl}/api/admin/authority`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        publicKeyPem: paSigner.publicKeyPem,
        agentName: 'DuteZeroTrust',
        initialSignedEnvelope,
      }),
    }).then((r) => r.json());

    expect(enrollRes.ok).toBe(true);
    expect(enrollRes.snapshot.authorityMode).toBe('external_pa');
    expect(enrollRes.snapshot.serverFingerprint).toBe(paSigner.fingerprint);
    expect(enrollRes.snapshot.policy.blockedDomains).toContain('tiktok.com');

    // Unsigned server-side mutation must now be refused (409)
    const refused = await fetch(`${baseUrl}/api/admin/grant`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ groupId: 'games', extraMinutes: 10 }),
    });
    expect(refused.status).toBe(409);

    // Grant bound to a WRONG policy digest must be rejected (400)
    const badGrant = paSigner.signGroupGrant({
      configDigest: '0'.repeat(64),
      groupId: 'games',
      extraMinutes: 20,
      validMinutes: 30,
      allowOutsideHours: true,
    });
    const badGrantRes = await fetch(`${baseUrl}/api/admin/signed-grant`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ token: badGrant.token }),
    });
    expect(badGrantRes.status).toBe(400);

    // Grant bound to CURRENT policy digest must be accepted
    const goodGrant = paSigner.signGroupGrant({
      configDigest: initialSignedEnvelope.digest,
      groupId: 'games',
      extraMinutes: 20,
      validMinutes: 30,
      allowOutsideHours: true,
    });
    const goodGrantRes = await fetch(`${baseUrl}/api/admin/signed-grant`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ token: goodGrant.token }),
    }).then((r) => r.json());
    expect(goodGrantRes.ok).toBe(true);
    expect(goodGrantRes.snapshot.activeGrant.extraMinutes).toBe(20);

    // PA-signed curfew pass token accepted
    const curfewToken = paSigner.signCurfewPass(30);
    const curfewRes = await fetch(`${baseUrl}/api/admin/curfew-pass`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ token: curfewToken }),
    }).then((r) => r.json());
    expect(curfewRes.ok).toBe(true);
    expect(curfewRes.snapshot.curfewPassActive).toBe(true);

    // PA-signed emergency verdict accepted
    const emgStart = await fetch(`${baseUrl}/api/emergency/start`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Device-Token': deviceToken,
      },
      body: JSON.stringify({ reason: '紧急线上故障' }),
    }).then((r) => r.json());
    const reqId = emgStart.snapshot.emergency.requestId;
    const verdictToken = paSigner.signEmergencyVerdict({
      requestId: reqId,
      decision: 'approve',
      minutes: 15,
    });
    const verdictRes = await fetch(`${baseUrl}/api/admin/signed-emergency`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ token: verdictToken }),
    }).then((r) => r.json());
    expect(verdictRes.ok).toBe(true);
    expect(verdictRes.snapshot.emergency.phase).toBe('approved');
  });
});

describe('VIGIL v2.2 Client TrustStore (DPAPI, Offline Escrow, 72h ECDSA Recovery)', () => {
  let tmpDir;
  let paDir1;
  let paDir2;
  let mockSafeStorage;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-trust-'));
    paDir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-trust-pa1-'));
    paDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-trust-pa2-'));
    // Mock DPAPI safeStorage using XOR obfuscation to verify roundtrip without Electron runtime
    mockSafeStorage = {
      isEncryptionAvailable: () => true,
      encryptString: (plain) => Buffer.from(plain, 'utf8').map((b) => b ^ 0x5a),
      decryptString: (buf) => Buffer.from(buf).map((b) => b ^ 0x5a).toString('utf8'),
    };
  });

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(paDir1, { recursive: true, force: true });
    fs.rmSync(paDir2, { recursive: true, force: true });
  });

  it('persists encrypted vault, verifies signed rules offline, runs 60s emergency & 72h ECDSA recovery+veto', () => {
    const signer1 = createPaSigner(paDir1);
    const signer2 = createPaSigner(paDir2);
    const vaultFile = path.join(tmpDir, 'trust-vault.dat');

    const store = new TrustStore(vaultFile, mockSafeStorage);

    // Pin authority key
    store.pinAuthority(signer1.publicKeyPem, 'external_pa');
    expect(store.dpapiProtected).toBe(true);

    // Verify and retain a signed policy
    const policy = {
      presetName: '深度研学',
      agentName: 'PA1',
      mode: 'whitelist',
      patterns: [],
      allowed: ['code'],
      allowedTitles: [],
      allowedDomains: ['github.com'],
      blockedDomains: ['bilibili.com'],
      allowedFrameDomains: [],
      dailyLimitMinutes: 30,
      legacyUsedMinutes: 0,
      graceMinutes: 1,
      gracePerDay: 3,
      graceUsedToday: 0,
      warnSeconds: 30,
      alertMinutes: 30,
      curfew: { enabled: false, weekdayStart: '23:30', weekendStart: '00:30', end: '06:30' },
      appGroups: [],
      title: 'T',
      message: 'M',
    };
    const env = signer1.signPolicy(policy, 5);
    expect(verifySignedPolicyLocally(signer1.publicKeyPem, env).ok).toBe(true);
    // Tampered envelope rejected
    expect(verifySignedPolicyLocally(signer1.publicKeyPem, { ...env, payload: env.payload + ' ' }).ok).toBe(false);
    store.recordVerifiedSnapshot({ policy, signedPolicy: env }, 5);

    // Reload from encrypted disk file and verify DPAPI vault is not plaintext JSON
    const rawVault = fs.readFileSync(vaultFile);
    expect(rawVault.subarray(0, 4).toString('ascii')).toBe('DPV1');
    expect(rawVault.toString('utf8')).not.toContain(signer1.fingerprint);
    const reloaded = new TrustStore(vaultFile, mockSafeStorage);
    expect(reloaded.dpapiProtected).toBe(true);
    expect(reloaded.data.activeFingerprint).toBe(signer1.fingerprint);
    expect(reloaded.getOfflineSnapshot()?.signedPolicy?.revision).toBe(5);

    // Offline 60s emergency escrow -> tampered verdict rejected -> 61s timeout auto-releases
    const now = Date.now();
    const em = reloaded.startLocalEmergency('离线紧急放行', now);
    expect(em.phase).toBe('waiting');
    const badVerdict = signer2.signEmergencyVerdict({
      requestId: em.requestId,
      decision: 'deny',
      minutes: 0,
    });
    expect(reloaded.applySignedEmergencyVerdict(badVerdict, now)).toBe(false);

    // After 61 seconds with no verdict, auto-releases for 30 minutes
    const changed = reloaded.advanceLocalEmergency(now + 61_000);
    expect(changed).toBe(true);
    expect(reloaded.data.emergency.phase).toBe('auto_released');

    // 72h ECDSA key recovery + original-key veto
    const recChallenge = reloaded.beginLocalRecoveryChallenge();
    const pkg = createSignedHandoverPackage(recChallenge.challenge, signer2.identity);
    const inspected = reloaded.inspectLocalHandover(pkg.packageText);
    expect(inspected).toBeTruthy();
    expect(inspected.candidateFingerprint).toBe(signer2.fingerprint);

    const confirmed = reloaded.confirmLocalRecovery72h(signer2.fingerprint.slice(-8), now);
    expect(confirmed.ok).toBe(true);

    // Veto signed by wrong key fails to veto
    const fakeVeto = signRecoveryVeto(signer2.identity, recChallenge.challenge, signer2.fingerprint);
    expect(reloaded.advanceLocalRecovery(now + 1000, fakeVeto)).toBe(false);
    expect(reloaded.data.recovery.step).toBe('pending_72h');

    // Veto signed by pinned authority key blocks promotion even after 72h deadline passes
    const realVeto = signRecoveryVeto(signer1.identity, recChallenge.challenge, signer2.fingerprint);
    expect(reloaded.advanceLocalRecovery(now + 73 * 3600 * 1000, realVeto)).toBe(true);
    expect(reloaded.data.recovery.step).toBe('vetoed');

    // Grace exhaustion persists cleanly in DPAPI TrustStore offline
    const g1 = reloaded.recordLocalGrace(2);
    const g2 = reloaded.recordLocalGrace(2);
    const g3 = reloaded.recordLocalGrace(2);
    expect(g1.granted).toBe(true);
    expect(g2.granted).toBe(true);
    expect(g3.granted).toBe(false);
    expect(g3.graceUsedToday).toBe(2);

    reloaded.syncServerDailyUsage({
      date: new Date().toLocaleDateString('sv-SE'),
      graceUsedToday: 3,
      groupUsed: { games: 10 },
    });
    expect(reloaded.data.dailyUsage.graceUsedToday).toBe(3);
    expect(reloaded.data.dailyUsage.groupSeconds.games).toBe(600);
  });
});

describe('VIGIL v2.2 MV3 DNR Compiler & Hardened BrowserBridge Origin Guard', () => {
  it('compiles main_frame redirect, sub_frame block, allowedFrameDomains priority 4, and temporary session rules', () => {
    const compiled = compileDnrPolicy({
      v: 1,
      onboardingDone: true,
      mode: 'whitelist',
      browserFree: false,
      allow: ['github.com', 'study.example'],
      deny: ['bilibili.com', 'video.study.example'],
      frames: ['video.study.example'],
    });
    const dynamicRules = compiled.rules;
    expect(compiled.mode).toBe('allowlist');

    // Priority 1 catch-all redirect when allowlist is non-empty
    expect(dynamicRules.some((r) => r.priority === 1 && r.action.type === 'redirect')).toBe(true);
    // Priority 2 allow for github.com
    expect(dynamicRules.some((r) => r.priority === 2 && r.action.type === 'allow' && r.condition.regexFilter.includes('github\\.com'))).toBe(true);
    // Priority 3 main_frame redirect + sub_frame block for bilibili.com
    expect(dynamicRules.some((r) => r.priority === 3 && r.action.type === 'redirect' && r.condition.regexFilter.includes('bilibili\\.com'))).toBe(true);
    expect(dynamicRules.some((r) => r.priority === 3 && r.action.type === 'block' && r.condition.resourceTypes.includes('sub_frame') && r.condition.regexFilter.includes('bilibili\\.com'))).toBe(true);
    // Priority 5 sub_frame allow exception for video.study.example (above deny 3, below curfew 6)
    expect(dynamicRules.some((r) => r.priority === 5 && r.action.type === 'allow' && r.condition.resourceTypes.includes('sub_frame') && r.condition.regexFilter.includes('video\\.study\\.example'))).toBe(true);

    // Temporary session rules for open mode vs curfew mode vs normal mode
    const openSession = compileTemporaryDnrRules('open');
    expect(openSession.some((r) => r.id === 10001 && r.action.type === 'allow')).toBe(true);

    const curfewSession = compileTemporaryDnrRules('curfew');
    expect(curfewSession.some((r) => r.id === 10002 && r.action.type === 'redirect')).toBe(true);
    expect(curfewSession.some((r) => r.id === 10003 && r.action.type === 'block')).toBe(true);

    const normalSession = compileTemporaryDnrRules('normal');
    expect(normalSession).toHaveLength(0);
  });

  it('rejects untrusted webpage Origins with 403 and serves /v1/browser/policy to extension Origins', async () => {
    const fakeSync = {
      getSnapshot: () => ({
        onboardingDone: true,
        agentName: 'PA',
        curfewPassActive: false,
        legacyUnlocked: false,
        emergency: { phase: 'idle' },
        signedPolicy: { revision: 3, digest: 'abc123' },
        policy: {
          mode: 'whitelist',
          allowed: ['code'],
          allowedDomains: ['github.com'],
          blockedDomains: ['bilibili.com'],
          allowedFrameDomains: [],
          curfew: { enabled: false, weekdayStart: '23:30', weekendStart: '00:30', end: '06:30' },
          gracePerDay: 3,
          graceUsedToday: 0,
          graceMinutes: 1,
          message: '专注中',
        },
      }),
    };
    const fakeEnforcer = {
      isGraceActive: () => false,
      recordBrowserActivity: () => {},
    };
    const bridge = new BrowserBridgeServer({
      sync: fakeSync,
      enforcer: fakeEnforcer,
      bridgeToken: 'test-bridge-token',
      onFocusMain: () => {},
      onOpenNegotiate: () => {},
      onOpenEmergency: () => {},
      onStatusChange: () => {},
    });
    await bridge.start(0);
    const port = bridge.getPort();
    try {
      // Untrusted web origin must be rejected with 403
      const evilRes = await fetch(`http://127.0.0.1:${port}/v1/browser/policy`, {
        headers: { Origin: 'https://evil.example' },
      });
      expect(evilRes.status).toBe(403);

      // Chrome extension origin without bridge token must be rejected with 403
      const noTokExt = await fetch(`http://127.0.0.1:${port}/v1/browser/policy`, {
        headers: { Origin: 'chrome-extension://abcdefghijklmnop' },
      });
      expect(noTokExt.status).toBe(403);

      // Chrome extension origin + valid bridge token must be allowed and echoed without wildcard '*'
      const extRes = await fetch(`http://127.0.0.1:${port}/v1/browser/policy`, {
        headers: {
          Origin: 'chrome-extension://abcdefghijklmnop',
          'X-Vigil-Bridge-Token': 'test-bridge-token',
        },
      });
      expect(extRes.status).toBe(200);
      expect(extRes.headers.get('access-control-allow-origin')).toBe('chrome-extension://abcdefghijklmnop');
      const body = await extRes.json();
      expect(body.ok).toBe(true);
      expect(body.allow).toContain('github.com');
      expect(body.deny).toContain('bilibili.com');
    } finally {
      bridge.stop();
    }
  });
});
