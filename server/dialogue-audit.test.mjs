import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createVigilBridge } from './bridge.mjs';
import { createVigilServer } from './index.mjs';
import { handleJsonRpcLine, PA_OPERATING_INSTRUCTIONS, TOOLS } from './mcp.mjs';
import { createPaSigner } from './pa-signer.mjs';
import { MAX_CHAT_TEXT_LENGTH } from './relay.mjs';
import { PROPOSAL_TTL_MS } from './store.mjs';
import { evaluateComponentVersion, VIGIL_CAPABILITIES, VIGIL_PROTOCOL_VERSION, VIGIL_VERSION } from './version.mjs';
import { connectWebSocket } from './ws-lite.mjs';

const MCP_SCRIPT_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'mcp.mjs');

function wait(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(predicate, timeoutMs = 4000, stepMs = 30) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await wait(stepMs);
  }
  throw new Error('Timed out waiting for condition');
}

function createMcpClient(env) {
  const child = spawn(process.execPath, [MCP_SCRIPT_PATH], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = '';
  const pending = [];
  const lines = [];

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    while (true) {
      const nl = buf.indexOf('\n');
      if (nl < 0) break;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const parsed = JSON.parse(line);
      if (pending.length > 0) pending.shift().resolve(parsed);
      else lines.push(parsed);
    }
  });

  function nextResponse(timeoutMs = 5000) {
    if (lines.length > 0) return Promise.resolve(lines.shift());
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject };
      const timer = setTimeout(() => {
        const idx = pending.indexOf(entry);
        if (idx >= 0) pending.splice(idx, 1);
        reject(new Error('MCP response timeout'));
      }, timeoutMs);
      entry.resolve = (v) => {
        clearTimeout(timer);
        resolve(v);
      };
      pending.push(entry);
    });
  }

  let seq = 1;
  async function callTool(name, args = {}) {
    const id = seq++;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`);
    const res = await nextResponse();
    if (res.result?.isError) {
      throw new Error(res.result.content?.[0]?.text || 'MCP tool error');
    }
    return JSON.parse(res.result.content[0].text);
  }

  async function close() {
    if (!child.killed) {
      child.stdin.end();
      child.kill();
      await new Promise((r) => child.once('exit', r));
    }
  }

  return { callTool, close };
}

async function openHumanWs(relayWsUrl, deviceToken) {
  const ws = await connectWebSocket(relayWsUrl, { timeoutMs: 4000 });
  const received = [];
  ws.on('message', (raw) => {
    try {
      received.push(JSON.parse(raw));
    } catch {
      // ignore
    }
  });
  ws.sendJson({ type: 'hello', role: 'human', token: deviceToken, client: 'test-desktop' });
  await waitFor(() => received.some((m) => m.type === 'welcome'));
  return { ws, received };
}

describe('Dialogue Audit Fixes: LLM diagnostics, Priority 4 pendingChat, WS fallback & dedup', () => {
  let tmpDir;
  let mockLlmServer;
  let mockLlmUrl;
  let nextLlmHandler;
  let srv;
  let baseUrl;
  let relayWsUrl;
  let adminToken;
  let deviceToken;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-audit-llm-'));
    nextLlmHandler = async () => ({
      status: 200,
      payload: {
        model: 'mock-llm',
        choices: [{ message: { role: 'assistant', content: JSON.stringify({ reply: '默认回复', proposal: null }) } }],
      },
    });
    mockLlmServer = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const out = await nextLlmHandler(body, req);
      res.writeHead(out.status || 200, { 'Content-Type': 'application/json' });
      res.end(typeof out.payload === 'string' ? out.payload : JSON.stringify(out.payload));
    });
    await new Promise((r) => mockLlmServer.listen(0, '127.0.0.1', r));
    mockLlmUrl = `http://127.0.0.1:${mockLlmServer.address().port}/v1`;

    srv = createVigilServer({
      dataDir: tmpDir,
      host: '127.0.0.1',
      port: 0,
      llm: {
        baseUrl: mockLlmUrl,
        apiKey: 'test-key-1234',
        model: 'mock-llm',
        enabled: true,
      },
    });
    // Isolate the legacy message lifecycle from the retired configuration API.
    srv.store._isLlmUsable = () => true;
    srv.store.initLlmConfig({ mode: 'llm', enabled: true, baseUrl: mockLlmUrl, apiKey: 'test-key-1234', model: 'mock-llm' });
    const started = await srv.start();
    baseUrl = started.url;
    relayWsUrl = started.relayWsUrl;
    adminToken = started.adminToken;

    const paired = await fetch(`${baseUrl}/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: started.pairingCode, deviceName: 'AuditPC' }),
    }).then((r) => r.json());
    deviceToken = paired.deviceToken;
  });

  afterAll(async () => {
    await srv.stop();
    await new Promise((r) => mockLlmServer.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('sets pendingChat while Priority 4 LLM call is in flight and clears cleanly on reply', async () => {
    let releaseLlm;
    const llmStarted = new Promise((resolve) => {
      nextLlmHandler = async () => {
        resolve();
        await new Promise((r) => {
          releaseLlm = r;
        });
        return {
          status: 200,
          payload: {
            model: 'mock-llm',
            choices: [{ message: { role: 'assistant', content: JSON.stringify({ reply: '已收到，专注加油！', proposal: null }) } }],
          },
        };
      };
    });

    const customMsgId = 'u-client-inflight-1';
    const chatPromise = fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Device-Token': deviceToken },
      body: JSON.stringify({ text: '测试等待态', messageId: customMsgId }),
    }).then((r) => r.json());

    await llmStarted;
    // Heartbeat / state poll while LLM is running must see pendingChat waiting
    const midState = await fetch(`${baseUrl}/api/state`, {
      headers: { 'X-Device-Token': deviceToken },
    }).then((r) => r.json());
    expect(midState.snapshot.pendingChat).toBeTruthy();
    expect(midState.snapshot.pendingChat.status).toBe('waiting');
    expect(midState.snapshot.pendingChat.userMessageId).toBe(customMsgId);
    expect(midState.snapshot.messages.some((m) => m.id === customMsgId)).toBe(true);

    releaseLlm();
    const done = await chatPromise;
    expect(done.ok).toBe(true);
    expect(done.snapshot.pendingChat).toBeNull();
    expect(done.reply.replyTo).toBe(customMsgId);
    expect(done.snapshot.messages.find((m) => m.id === customMsgId)?.receipt).toBe('seen');
  });

  it('surfaces structured LLM error diagnostics, keeps user message on failure, and retries without duplicating', async () => {
    nextLlmHandler = async () => ({
      status: 429,
      payload: { error: { message: 'Rate limit exceeded for mock-llm' } },
    });

    const msgId = 'u-retry-llm-1';
    const failRes = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Device-Token': deviceToken },
      body: JSON.stringify({ text: '帮我放行 10 分钟 B 站', messageId: msgId }),
    });
    expect(failRes.status).toBe(429);
    const failBody = await failRes.json();
    expect(failBody.ok).toBe(false);
    expect(failBody.code).toBe('LLM_RATE_LIMITED');
    expect(failBody.upstreamStatus).toBe(429);
    expect(failBody.error).toBeTruthy();
    expect(failBody.retryable).toBe(true);
    // User message must NOT be retroactively erased; pendingChat cleared cleanly
    expect(failBody.snapshot.pendingChat).toBeNull();
    expect(failBody.snapshot.messages.filter((m) => m.id === msgId)).toHaveLength(1);

    // Retry with retryMessageId reuses the exact user message without duplicating
    nextLlmHandler = async () => ({
      status: 200,
      payload: {
        model: 'mock-llm',
        choices: [{ message: { role: 'assistant', content: JSON.stringify({ reply: '重试成功，已收到。', proposal: null }) } }],
      },
    });
    const retryRes = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Device-Token': deviceToken },
      body: JSON.stringify({ text: '帮我放行 10 分钟 B 站', retryMessageId: msgId }),
    }).then((r) => r.json());
    expect(retryRes.ok).toBe(true);
    expect(retryRes.reply.text).toContain('重试成功');
    expect(retryRes.snapshot.messages.filter((m) => m.id === msgId)).toHaveLength(1);
    expect(retryRes.snapshot.messages.filter((m) => m.role === 'user' && m.text === '帮我放行 10 分钟 B 站')).toHaveLength(1);
  });

  it('falls back to built-in LLM in WS onHumanFrame when PA is offline instead of blindly queueing in relay', async () => {
    nextLlmHandler = async () => ({
      status: 200,
      payload: {
        model: 'mock-llm',
        choices: [{ message: { role: 'assistant', content: JSON.stringify({ reply: 'WS 降级到内置 LLM 回复成功', proposal: null }) } }],
      },
    });

    const { ws, received } = await openHumanWs(relayWsUrl, deviceToken);
    try {
      const wsMsgId = 'u-ws-fallback-llm-1';
      ws.sendJson({ type: 'chat', id: wsMsgId, text: 'PA 刚掉线测试' });

      const ack = await waitFor(() => received.find((m) => m.type === 'ack' && m.id === wsMsgId));
      expect(ack.delivered).toBe(true);
      expect(ack.queued).toBe(false);
      expect(ack.fallback).toBe('llm');

      const replyFrame = await waitFor(() =>
        received.find((m) => m.type === 'reply' && m.replyTo === wsMsgId),
      );
      expect(replyFrame.text).toContain('WS 降级到内置 LLM 回复成功');
      // Must NOT pollute relay agent queue
      expect(srv.relayHub.queues.agent.some((q) => q.id === wsMsgId || q.userMessageId === wsMsgId)).toBe(false);
    } finally {
      ws.close();
    }
  });

  it('enforces MAX_CHAT_TEXT_LENGTH on both HTTP /api/chat and WS relay', async () => {
    const tooLong = 'a'.repeat(MAX_CHAT_TEXT_LENGTH + 1);
    const httpRes = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Device-Token': deviceToken },
      body: JSON.stringify({ text: tooLong }),
    });
    expect(httpRes.status).toBe(400);
    const httpBody = await httpRes.json();
    expect(httpBody.ok).toBe(false);
    expect(httpBody.code).toBe('MESSAGE_TOO_LONG');
    expect(httpBody.maxLength).toBe(MAX_CHAT_TEXT_LENGTH);

    const { ws, received } = await openHumanWs(relayWsUrl, deviceToken);
    try {
      const wsId = 'u-ws-toolong-1';
      ws.sendJson({ type: 'chat', id: wsId, text: tooLong });
      const ack = await waitFor(() => received.find((m) => m.type === 'ack' && m.id === wsId));
      expect(ack.delivered).toBe(false);
      expect(ack.code).toBe('MESSAGE_TOO_LONG');
      expect(srv.store.state.messages.some((m) => m.id === wsId)).toBe(false);
    } finally {
      ws.close();
    }
  });
});

describe('Dialogue Audit Fixes: pendingChat races, WS dedup, external_pa proposals, expiry & MCP consistency', () => {
  let tmpDir;
  let bridgeDir;
  let paKeysDir;
  let srv;
  let bridge;
  let baseUrl;
  let relayWsUrl;
  let adminToken;
  let deviceToken;
  let bridgeApiUrl;
  let bridgeSecret;
  const bridgeEvents = [];

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-audit-relay-'));
    bridgeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-audit-bridge-'));
    paKeysDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-audit-pakeys-'));

    srv = createVigilServer({
      dataDir: tmpDir,
      host: '127.0.0.1',
      port: 0,
      agentMode: 'relay',
    });
    const started = await srv.start();
    baseUrl = started.url;
    relayWsUrl = started.relayWsUrl;
    adminToken = started.adminToken;

    await fetch(`${baseUrl}/api/admin/policy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        appGroups: [
          {
            id: 'games',
            label: '游戏娱乐',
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

    const paired = await fetch(`${baseUrl}/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: started.pairingCode, deviceName: 'RelayAuditPC' }),
    }).then((r) => r.json());
    deviceToken = paired.deviceToken;

    bridge = createVigilBridge({
      serverUrl: baseUrl,
      adminToken,
      agentName: 'AuditPA',
      eventsLogPath: path.join(bridgeDir, 'events.log'),
      threadJsonlPath: path.join(bridgeDir, 'thread.jsonl'),
      onEvent: (evt) => bridgeEvents.push(evt),
      controlPort: 0,
    });
    const bStarted = await bridge.start();
    bridgeApiUrl = bStarted.controlUrl;
    bridgeSecret = bStarted.controlSecret;

    await waitFor(async () => {
      const st = await fetch(`${bridgeApiUrl}/status`, {
        headers: { 'X-Vigil-Bridge-Secret': bridgeSecret },
      }).then((r) => r.json());
      return st.connected;
    });
  });

  afterAll(async () => {
    await bridge.stop();
    await srv.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(bridgeDir, { recursive: true, force: true });
    fs.rmSync(paKeysDir, { recursive: true, force: true });
  });

  it('prevents HTTP->WS outbox double delivery via relayHub.seen["agent"] and supports non-duplicating WS/HTTP retries', async () => {
    const dedupId = 'u-http-ws-dedup-1';
    const beforeCount = bridgeEvents.length;
    const httpRes = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Device-Token': deviceToken },
      body: JSON.stringify({ text: '防重复投递测试', messageId: dedupId }),
    }).then((r) => r.json());
    expect(httpRes.ok).toBe(true);
    expect(httpRes.delivered).toBe(true);
    await waitFor(() => bridgeEvents.length >= beforeCount + 1);

    // Simulating DesktopRelayClient.outbox flush over WS with the same msgId
    const { ws, received } = await openHumanWs(relayWsUrl, deviceToken);
    try {
      ws.sendJson({ type: 'chat', id: dedupId, text: '防重复投递测试' });
      const dupAck = await waitFor(() => received.find((m) => m.type === 'ack' && m.id === dedupId));
      expect(dupAck.duplicate).toBe(true);
      await wait(80);
      // PA bridge must NOT receive a second copy!
      expect(bridgeEvents.filter((e) => e.text === '防重复投递测试')).toHaveLength(1);

      // Now explicitly retry via WS with retryMessageId + retry: true -> PA DOES receive retry, messages has NO duplicate!
      ws.sendJson({ type: 'chat', id: dedupId, retryMessageId: dedupId, retry: true, text: '防重复投递测试' });
      const retryAck = await waitFor(() =>
        received.find((m) => m.type === 'ack' && m.id === dedupId && !m.duplicate),
      );
      expect(retryAck.delivered).toBe(true);
      await waitFor(() => bridgeEvents.filter((e) => e.text === '防重复投递测试').length === 2);
      expect(srv.store.state.messages.filter((m) => m.id === dedupId)).toHaveLength(1);
    } finally {
      ws.close();
    }
  });

  it('prevents arbitrary notices & old replies from clearing pendingChat and preserves stalled retry state', async () => {
    const m1 = 'u-race-m1';
    const m2 = 'u-race-m2';

    await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Device-Token': deviceToken },
      body: JSON.stringify({ text: '第一条消息', messageId: m1 }),
    });
    await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Device-Token': deviceToken },
      body: JSON.stringify({ text: '第二条消息', messageId: m2 }),
    });
    expect(srv.store.state.pendingChat?.userMessageId).toBe(m2);

    // 1) Proactive /api/admin/message with clearPending: false must NOT clear pendingChat
    const pushRes = await fetch(`${baseUrl}/api/admin/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ text: '提醒：记得喝水休息', clearPending: false }),
    }).then((r) => r.json());
    expect(pushRes.ok).toBe(true);
    expect(pushRes.snapshot.pendingChat?.userMessageId).toBe(m2);

    // 2) Reply targeting earlier message m1 must NOT clear pendingChat for m2
    const replyM1 = await fetch(`${baseUrl}/api/admin/reply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ text: '回复第一条', replyTo: m1 }),
    }).then((r) => r.json());
    expect(replyM1.ok).toBe(true);
    expect(replyM1.snapshot.pendingChat?.userMessageId).toBe(m2);
    expect(replyM1.snapshot.messages.find((m) => m.id === m1)?.receipt).toBe('seen');

    // 3) Automated emergency notice must NOT clear pendingChat
    srv.store.state.messages.push({
      id: 'g-emg-auto-test',
      role: 'guardian',
      text: '应急自动放行通知',
      timestamp: Date.now(),
      systemNotice: true,
    });
    srv.store.tickTimers();
    expect(srv.store.state.pendingChat?.userMessageId).toBe(m2);

    // 4) Reply targeting m2 DOES clear pendingChat
    const replyM2 = await fetch(`${baseUrl}/api/admin/reply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ text: '回复第二条', replyTo: m2 }),
    }).then((r) => r.json());
    expect(replyM2.ok).toBe(true);
    expect(replyM2.snapshot.pendingChat).toBeNull();
  });

  it('checks MCP vigil_reply_chat replyTo, vigil_send_message Bridge/HTTP consistency, and vigil_grant single message + group label', async () => {
    const replyTool = TOOLS.find((t) => t.name === 'vigil_reply_chat');
    expect(replyTool.inputSchema.properties.replyTo).toBeTruthy();

    const mcpBridge = createMcpClient({
      VIGIL_SERVER_URL: baseUrl,
      VIGIL_ADMIN_TOKEN: adminToken,
      VIGIL_BRIDGE_URL: bridgeApiUrl,
      VIGIL_BRIDGE_SECRET: bridgeSecret,
    });
    const mcpHttp = createMcpClient({
      VIGIL_SERVER_URL: baseUrl,
      VIGIL_ADMIN_TOKEN: adminToken,
      VIGIL_BRIDGE_URL: 'http://127.0.0.1:1', // force HTTP fallback
    });

    try {
      // Seed pending user message
      const userId = 'u-mcp-pending-1';
      await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Device-Token': deviceToken },
        body: JSON.stringify({ text: '请帮我加时', messageId: userId }),
      });

      // A local wait can time out after the event has already passed its cursor.
      for (const client of [mcpHttp, mcpBridge]) {
        const recovered = await client.callTool('vigil_wait_events', { timeoutSeconds: 1 });
        expect(recovered.via).toBe('inbox');
        expect(recovered.events.at(-1)).toMatchObject({ type: 'chat', userMessageId: userId, late: true });
      }

      // vigil_send_message over Bridge must NOT mark user message seen or clear pendingChat
      const sendViaBridge = await mcpBridge.callTool('vigil_send_message', { text: '主动鼓励（Bridge）' });
      expect(sendViaBridge.ok).toBe(true);
      expect(sendViaBridge.via).toBe('relay');
      await waitFor(() => srv.store.state.messages.some((m) => m.text === '主动鼓励（Bridge）'));
      expect(srv.store.state.pendingChat?.userMessageId).toBe(userId);
      expect(srv.store.state.messages.find((m) => m.id === userId)?.receipt).toBe('delivered');

      // vigil_send_message over HTTP must ALSO NOT mark user message seen or clear pendingChat
      const sendViaHttp = await mcpHttp.callTool('vigil_send_message', { text: '主动鼓励（HTTP）' });
      expect(sendViaHttp.ok).toBe(true);
      expect(sendViaHttp.snapshot.pendingChat?.userMessageId).toBe(userId);
      expect(sendViaHttp.snapshot.messages.find((m) => m.id === userId)?.receipt).toBe('delivered');

      // vigil_reply_chat with replyTo over Bridge marks userId seen and clears pendingChat
      const repBridge = await mcpBridge.callTool('vigil_reply_chat', {
        text: '通过 Bridge 定向回复',
        replyTo: userId,
      });
      expect(repBridge.ok).toBe(true);
      await waitFor(() => srv.store.state.pendingChat === null);
      const replyMsg = srv.store.state.messages.find((m) => m.text === '通过 Bridge 定向回复');
      expect(replyMsg?.replyTo).toBe(userId);
      const retry = await fetch(`${baseUrl}/api/admin/reply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ replyId: replyMsg.id, replyTo: userId, text: replyMsg.text }),
      }).then((r) => r.json());
      expect(retry.duplicate).toBe(true);
      expect(srv.store.state.messages.find((m) => m.id === userId)?.receipt).toBe('seen');

      // vigil_grant with groupId + reply (server-signed) must emit ONLY ONE guardian message (not 2!)
      const guardianCountBefore = srv.store.state.messages.filter((m) => m.role === 'guardian').length;
      const grantWithReply = await mcpHttp.callTool('vigil_grant', {
        groupId: 'games',
        minutes: 15,
        reply: '给你游戏娱乐加了 15 分钟！',
      });
      expect(grantWithReply.ok).toBe(true);
      const guardianCountAfter = srv.store.state.messages.filter((m) => m.role === 'guardian').length;
      expect(guardianCountAfter - guardianCountBefore).toBe(1);
      expect(srv.store.state.messages.at(-1).text).toBe('给你游戏娱乐加了 15 分钟！');

      // /api/admin/grant WITHOUT suppressAutoMessage emits 1 auto-message using human-readable label '游戏娱乐' AND broadcasts over WS
      const { ws, received } = await openHumanWs(relayWsUrl, deviceToken);
      try {
        const directGrant = await fetch(`${baseUrl}/api/admin/grant`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
          body: JSON.stringify({ groupId: 'games', extraMinutes: 10 }),
        }).then((r) => r.json());
        expect(directGrant.ok).toBe(true);
        const lastAuto = directGrant.snapshot.messages.at(-1);
        expect(lastAuto.text).toContain('游戏娱乐');
        expect(lastAuto.text).not.toContain('「games」');
        const wsNotice = await waitFor(() =>
          received.find((m) => m.type === 'reply' && m.id === lastAuto.id),
        );
        expect(wsNotice.clearPending).toBe(false);
      } finally {
        ws.close();
      }
    } finally {
      await mcpBridge.close();
      await mcpHttp.close();
    }
  });

  it('proactively expires proposals past 15m, returns snapshot on 410, and handles external_pa proposals cleanly', async () => {
    // 1) Create a server-signed proposal and backdate it past PROPOSAL_TTL_MS
    const propRes = await fetch(`${baseUrl}/api/admin/reply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        text: '这是一个即将过期的提案',
        proposal: { type: 'group_grant', groupId: 'games', extraMinutes: 15 },
      }),
    }).then((r) => r.json());
    expect(propRes.ok).toBe(true);
    expect(propRes.snapshot.canServerSign).toBe(true);
    expect(propRes.reply.proposal.applicable).toBe(true);
    expect(propRes.reply.proposal.expiresAt).toBeGreaterThan(Date.now());

    const propId = propRes.reply.proposal.id;
    const storedMsg = srv.store.state.messages.find((m) => m.proposal?.id === propId);
    storedMsg.timestamp = Date.now() - PROPOSAL_TTL_MS - 5000;
    storedMsg.proposal.expiresAt = storedMsg.timestamp + PROPOSAL_TTL_MS;

    // Proactive expiry in getClientSnapshot / tickTimers
    const stateBeforeApply = await fetch(`${baseUrl}/api/state`, {
      headers: { 'X-Device-Token': deviceToken },
    }).then((r) => r.json());
    expect(
      stateBeforeApply.snapshot.messages.find((m) => m.proposal?.id === propId)?.proposal.status,
    ).toBe('expired');

    // /api/proposals/:id/apply returns 410 WITH updated snapshot
    const apply410 = await fetch(`${baseUrl}/api/proposals/${propId}/apply`, {
      method: 'POST',
      headers: { 'X-Device-Token': deviceToken },
    });
    expect(apply410.status).toBe(410);
    const body410 = await apply410.json();
    expect(body410.ok).toBe(false);
    expect(body410.code).toBe('PROPOSAL_EXPIRED');
    expect(body410.snapshot).toBeTruthy();
    expect(body410.snapshot.messages.find((m) => m.proposal?.id === propId)?.proposal.status).toBe('expired');

    // 2) Enroll external PA authority -> canServerSign === false
    const signer = createPaSigner(paKeysDir);
    const nextRev = (srv.store.state.signedPolicy?.revision || 1) + 1;
    const enrollRes = await fetch(`${baseUrl}/api/admin/authority`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        publicKeyPem: signer.identity.publicKeyPem,
        agentName: 'ExternalAuditPA',
        initialSignedEnvelope: signer.signPolicy(srv.store.state.policy, nextRev),
      }),
    }).then((r) => r.json());
    expect(enrollRes.ok).toBe(true);
    expect(enrollRes.snapshot.authorityMode).toBe('external_pa');
    expect(enrollRes.snapshot.canServerSign).toBe(false);
    expect(enrollRes.snapshot.agentBrain.canServerSign).toBe(false);

    // Relay reply with unsigned proposal in external_pa mode must NOT be silently dropped; marked applicable: false
    const extReplyAck = await fetch(`${bridgeApiUrl}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Vigil-Bridge-Secret': bridgeSecret },
      body: JSON.stringify({
        type: 'reply',
        text: '我建议临时放行 bilibili.com 15 分钟',
        proposal: { type: 'temp_grant', kind: 'domain', targets: ['bilibili.com'], minutes: 15 },
      }),
    }).then((r) => r.json());
    expect(extReplyAck.ok).toBe(true);

    const extSnap = await waitFor(async () => {
      const st = await fetch(`${baseUrl}/api/state`, {
        headers: { 'X-Device-Token': deviceToken },
      }).then((r) => r.json());
      const m = st.snapshot.messages.find((x) => x.text === '我建议临时放行 bilibili.com 15 分钟');
      return m ? { snap: st.snapshot, msg: m } : null;
    });
    expect(extSnap.msg.proposal).toBeTruthy();
    expect(extSnap.msg.proposal.applicable).toBe(false);
    expect(extSnap.msg.proposal.inapplicableReason).toBeTruthy();
    expect(extSnap.msg.proposal.signature).toBe('');

    // Pre-signed proposal with PA signedToken in external_pa mode IS applicable and applies cleanly
    const paTemp = signer.signTempGrant({ kind: 'domain', targets: ['arxiv.org'], minutes: 20 });
    const preSignedRes = await fetch(`${baseUrl}/api/admin/reply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        text: '附带已签名的 arxiv.org 临时放行提案',
        signedProposal: {
          title: '临时放行 arxiv.org',
          summary: '20 分钟学习放行',
          action: { type: 'temp_grant', kind: 'domain', targets: ['arxiv.org'], minutes: 20 },
          signedToken: paTemp.token,
          signature: paTemp.signature,
          digest: 'pa-pre-signed',
        },
      }),
    }).then((r) => r.json());
    expect(preSignedRes.ok).toBe(true);
    expect(preSignedRes.reply.proposal.applicable).toBe(true);

    const applyPreSigned = await fetch(`${baseUrl}/api/proposals/${preSignedRes.reply.proposal.id}/apply`, {
      method: 'POST',
      headers: { 'X-Device-Token': deviceToken },
    }).then((r) => r.json());
    expect(applyPreSigned.ok).toBe(true);
    expect(applyPreSigned.snapshot.tempGrants.some((g) => g.targets.includes('arxiv.org'))).toBe(true);
  });

  it('generates collision-proof unique IDs under rapid same-millisecond requests', async () => {
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        fetch(`${baseUrl}/api/admin/message`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
          body: JSON.stringify({ text: `并发消息-${i}` }),
        }).then((r) => r.json()),
      ),
    );
    expect(results.every((r) => r.ok)).toBe(true);
    const pushMsgs = srv.store.state.messages.filter((m) => m.text.startsWith('并发消息-'));
    expect(pushMsgs).toHaveLength(6);
    const ids = new Set(pushMsgs.map((m) => m.id));
    expect(ids.size).toBe(6);
    for (const id of ids) {
      expect(id).toMatch(/^g-push-\d+-[a-f0-9]{8}$/);
    }
  });

  it('handles msg- ID collisions and marks all consecutive burst user messages seen on reply while preserving queued messages', async () => {
    const { ws, received } = await openHumanWs(relayWsUrl, deviceToken);
    try {
      const m1 = `msg-${Date.now()}-b1`;
      const m2 = `msg-${Date.now()}-b2`;
      const m3 = `msg-${Date.now()}-b3`;
      ws.sendJson({ type: 'chat', id: m1, text: '好了嘛' });
      ws.sendJson({ type: 'chat', id: m2, text: '？？？' });
      ws.sendJson({ type: 'chat', id: m3, text: '？？？' });

      await waitFor(() =>
        received.some((f) => f.type === 'ack' && f.id === m3 && f.delivered),
      );
      await waitFor(() => srv.store.state.messages.some((m) => m.id === m3));

      // Also append a queued user message AFTER m3 to ensure it stays queued
      const qAfter = `msg-${Date.now()}-q4`;
      srv.store.state.messages.push({
        id: qAfter,
        role: 'user',
        text: '离线排队消息',
        timestamp: Date.now(),
        receipt: 'queued',
      });

      // PA sends reply passing colliding msg- ID as frame.id -> bridge & relay rewrite id to pa-* and set replyTo=m3
      const replyAck = await fetch(`${bridgeApiUrl}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Vigil-Bridge-Secret': bridgeSecret },
        body: JSON.stringify({ type: 'reply', id: m3, text: '收到啦，三条我都看到了！' }),
      }).then((r) => r.json());
      expect(replyAck.ok).toBe(true);
      expect(replyAck.id).not.toBe(m3);
      expect(replyAck.id).toMatch(/^pa-/);

      // Human WS must receive a seen broadcast covering m1, m2, m3 and a reply with replyTo=m3
      const seenFrame = await waitFor(() =>
        received.find((f) => f.type === 'seen' && Array.isArray(f.ids) && f.ids.includes(m3)),
      );
      expect(seenFrame.ids).toEqual(expect.arrayContaining([m1, m2, m3]));
      expect(seenFrame.ids).not.toContain(qAfter);

      const replyFrame = await waitFor(() =>
        received.find((f) => f.type === 'reply' && f.replyTo === m3),
      );
      expect(replyFrame.id).not.toBe(m3);
      expect(replyFrame.seenIds).toEqual(expect.arrayContaining([m1, m2, m3]));

      const st = await fetch(`${baseUrl}/api/state`, {
        headers: { 'X-Device-Token': deviceToken },
      }).then((r) => r.json());
      expect(st.snapshot.messages.find((m) => m.id === m1)?.receipt).toBe('seen');
      expect(st.snapshot.messages.find((m) => m.id === m2)?.receipt).toBe('seen');
      expect(st.snapshot.messages.find((m) => m.id === m3)?.receipt).toBe('seen');
      expect(st.snapshot.messages.find((m) => m.id === qAfter)?.receipt).toBe('queued');
    } finally {
      ws.close();
    }
  });
});

describe('Timed domain blocks, recentAudit context & protocol version auto-check', () => {
  let tmpDir;
  let srv;
  let bridge;
  let baseUrl;
  let bridgeApiUrl;
  let adminToken;
  let deviceToken;
  let bridgeSecret;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-timed-block-'));
    srv = createVigilServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: path.join(tmpDir, 'server-data'),
      localTrial: false,
    });
    const info = await srv.start();
    baseUrl = info.url;
    adminToken = info.adminToken;

    const pairRes = await fetch(`${baseUrl}/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: info.pairingCode, deviceName: 'TimedBlockTestPC', platform: 'win32' }),
    }).then((r) => r.json());
    deviceToken = pairRes.deviceToken;

    bridgeSecret = 'test-timed-bridge-secret';
    bridge = createVigilBridge({
      serverUrl: baseUrl,
      token: adminToken,
      agentName: 'TimedAuditPA',
      controlPort: 0,
      controlSecret: bridgeSecret,
      eventsLogPath: path.join(tmpDir, 'events.log'),
      threadJsonlPath: path.join(tmpDir, 'thread.jsonl'),
      verboseLog: false,
    });
    const bInfo = await bridge.start();
    bridgeApiUrl = bInfo.controlUrl;
    await waitFor(async () => {
      const st = await fetch(`${bridgeApiUrl}/status`, {
        headers: { 'X-Vigil-Bridge-Secret': bridgeSecret },
      }).then((r) => r.json());
      return st.connected;
    });
  });

  afterAll(async () => {
    await bridge?.stop();
    await srv?.stop();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('supports server-managed timed domain blocks that automatically restore original whitelist state', async () => {
    // Seed muse.ai in allowedDomains
    const allowRes = await fetch(`${baseUrl}/api/admin/domain`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ action: 'allow', domain: 'muse.ai' }),
    }).then((r) => r.json());
    expect(allowRes.ok).toBe(true);
    expect(allowRes.snapshot.policy.allowedDomains).toContain('muse.ai');

    // Temporarily block muse.ai for 1 second (server-managed)
    const blockRes = await fetch(`${baseUrl}/api/admin/domain`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ action: 'block', domain: 'muse.ai', durationSeconds: 1, reason: '测试定时拦截' }),
    }).then((r) => r.json());
    expect(blockRes.ok).toBe(true);
    expect(blockRes.tempDomainBlock?.domain).toBe('muse.ai');
    expect(blockRes.tempDomainBlock?.wasAllowed).toBe(true);
    expect(blockRes.snapshot.policy.allowedDomains).not.toContain('muse.ai');
    expect(blockRes.snapshot.policy.blockedDomains).toContain('muse.ai');
    expect(blockRes.snapshot.tempDomainBlocks.some((b) => b.domain === 'muse.ai')).toBe(true);

    // Extending the timed block must preserve original wasAllowed=true
    const extendRes = await fetch(`${baseUrl}/api/admin/domain`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ action: 'block', domain: 'muse.ai', durationSeconds: 1 }),
    }).then((r) => r.json());
    expect(extendRes.ok).toBe(true);
    expect(extendRes.tempDomainBlock?.wasAllowed).toBe(true);

    // Wait for server tickTimers() to auto-restore muse.ai
    await waitFor(() => srv.store.state.policy.allowedDomains.includes('muse.ai'), 3500, 50);
    const afterSnap = await fetch(`${baseUrl}/api/state`, {
      headers: { 'X-Device-Token': deviceToken },
    }).then((r) => r.json());
    expect(afterSnap.snapshot.policy.allowedDomains).toContain('muse.ai');
    expect(afterSnap.snapshot.policy.blockedDomains).not.toContain('muse.ai');
    expect(afterSnap.snapshot.tempDomainBlocks).toEqual([]);
    expect(
      afterSnap.snapshot.auditLog.some((a) => a.title.includes('临时拦截已到期') && a.title.includes('muse.ai')),
    ).toBe(true);
    expect(
      afterSnap.snapshot.messages.some(
        (m) => m.systemNotice && String(m.text || '').includes('muse.ai') && String(m.text || '').includes('自动恢复'),
      ),
    ).toBe(true);
  });

  it('includes recentAudit in relay chat events and inbox, and exposes protocol version auto-check + MCP instructions', async () => {
    // 1. Server health & overview expose protocolVersion, capabilities, and versionCheck
    const health = await fetch(`${baseUrl}/api/health`).then((r) => r.json());
    expect(health.ok).toBe(true);
    expect(health.version).toBe(VIGIL_VERSION);
    expect(health.protocolVersion).toBe(VIGIL_PROTOCOL_VERSION);
    expect(health.capabilities).toEqual(expect.arrayContaining(VIGIL_CAPABILITIES));

    const bridgeStatus = await fetch(`${bridgeApiUrl}/status`, {
      headers: { 'X-Vigil-Bridge-Secret': bridgeSecret },
    }).then((r) => r.json());
    expect(bridgeStatus.ok).toBe(true);
    expect(bridgeStatus.protocolVersion).toBe(VIGIL_PROTOCOL_VERSION);
    expect(bridgeStatus.serverProtocolVersion).toBe(VIGIL_PROTOCOL_VERSION);
    expect(bridgeStatus.versionCheck?.status).toBe('ok');
    expect(bridgeStatus.versionCheck?.needsUpgrade).toBe(false);

    // 2. Outdated server / bridge check generates actionable AGENT instruction
    const outdatedCheck = evaluateComponentVersion({
      serverUrl: 'http://charlie:8904',
      serverVersion: '2.2.0',
      serverProtocolVersion: 0,
      bridgeVersion: '2.2.0',
      bridgeProtocolVersion: 0,
    });
    expect(outdatedCheck.status).toBe('both_outdated');
    expect(outdatedCheck.needsUpgrade).toBe(true);
    expect(outdatedCheck.agentInstruction).toContain('AGENT UPGRADE INSTRUCTION');
    expect(outdatedCheck.agentInstruction).toContain('http://charlie:8904/api/health');

    // 3. Relay /wait batch & /api/admin/inbox include recentAudit so PA sees already-completed actions
    const waitPromise = fetch(`${bridgeApiUrl}/wait?consumer=audit-ctx-test&timeout=4000`, {
      headers: { 'X-Vigil-Bridge-Secret': bridgeSecret },
    }).then((r) => r.json());
    await wait(50);

    await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Device-Token': deviceToken },
      body: JSON.stringify({ text: '好了嘛，咋那么慢啊', messageId: `msg-${Date.now()}-nudge` }),
    });

    const waitData = await waitPromise;
    expect(waitData.ok).toBe(true);
    expect(Array.isArray(waitData.recentAudit)).toBe(true);
    expect(waitData.recentAudit.length).toBeGreaterThan(0);

    const inbox = await fetch(`${baseUrl}/api/admin/inbox`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    }).then((r) => r.json());
    expect(inbox.ok).toBe(true);
    expect(inbox.serverProtocolVersion).toBe(VIGIL_PROTOCOL_VERSION);
    expect(Array.isArray(inbox.recentAudit)).toBe(true);

    // 4. MCP initialize returns PA operating instructions and timed domain tool schema
    const initResp = await handleJsonRpcLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }));
    expect(initResp.result.instructions).toBe(PA_OPERATING_INSTRUCTIONS);
    expect(initResp.result.instructions).toContain('versionCheck');
    expect(initResp.result.instructions).toContain('recentAudit');
    const domainTool = TOOLS.find((t) => t.name === 'vigil_lock_or_allow_domain');
    expect(domainTool?.inputSchema?.properties?.minutes).toBeDefined();
    expect(domainTool?.inputSchema?.properties?.durationSeconds).toBeDefined();
  });
});
