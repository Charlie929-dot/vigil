import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createVigilServer } from './index.mjs';
import { VigilStore } from './store.mjs';
import {
  normalizeEcdsaSignatureBase64,
  signRevokeToken,
  signTimedToken,
  verifyTimedToken,
} from './crypto.mjs';
import {
  createAgentLockPolicy,
  decodeDiscipline,
  evaluatePolicy,
  guardianEligible,
  PROTECTED_SYSTEM_PROCS,
  RECOGNIZED_BROWSERS,
} from './policy.mjs';
import { verifyText } from './crypto.mjs';
import { BrowserBridgeServer } from '../electron/browserBridge';
import { compileDnrPolicy } from '../extension/policy.js';
import {
  MAX_CHAT_TEXT_LENGTH,
  MAX_DEVICE_PROCESS_LENGTH,
  MAX_DEVICE_URL_LENGTH,
  MAX_MESSAGE_ID_LENGTH,
  MAX_RELAY_QUEUE_BYTES,
  MAX_REPLY_CHUNK_LENGTH,
  MAX_TASK_NAME_LENGTH,
} from './limits.js';
import { VigilRelayHub } from './relay.mjs';

const cleanup = [];
afterEach(async () => {
  while (cleanup.length) {
    const fn = cleanup.pop();
    try {
      await fn();
    } catch {
      // ignore cleanup errors
    }
  }
});

function tempDir(prefix = 'vigil-sec-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startServer(dir = tempDir(), options = {}) {
  const app = createVigilServer({ dataDir: dir, host: '127.0.0.1', port: 0, ...options });
  const info = await app.start();
  cleanup.push(() => app.stop());
  return { app, info };
}

const P256_ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

function flipToHighS(signatureBase64) {
  const raw = Buffer.from(signatureBase64, 'base64');
  const r = raw.subarray(0, 32);
  const s = BigInt(`0x${raw.subarray(32).toString('hex')}`);
  const high = P256_ORDER - s;
  return Buffer.concat([r, Buffer.from(high.toString(16).padStart(64, '0'), 'hex')]).toString('base64');
}

describe('H2 timed token canonicalization and revocation', () => {
  it('normalizes high-S variants and rejects padding/whitespace variants', () => {
    const dir = tempDir();
    const store = new VigilStore(path.join(dir, 'server'));
    const exp = Math.floor(Date.now() / 1000) + 300;
    const token = signTimedToken(store.identity, 'quit1', exp);
    const [prefix, expStr, sig] = token.split(':');
    const highS = flipToHighS(sig);
    expect(highS).not.toBe(sig);
    expect(normalizeEcdsaSignatureBase64(highS)?.base64).toBe(sig);
    const canonical = verifyTimedToken(store.identity.publicKeyPem, 'quit1', token);
    expect(canonical.ok).toBe(true);
    const normalized = verifyTimedToken(store.identity.publicKeyPem, 'quit1', `${prefix}:${expStr}:${highS}`);
    expect(normalized.ok).toBe(true);
    expect(normalized.token).toBe(token);
    for (const bad of [
      `${prefix}:${expStr}:${sig.replace(/=+$/, '')}`,
      `${prefix}:${expStr}:${sig.slice(0, 40)} ${sig.slice(40)}`,
      `${prefix}:0${expStr}:${sig}`,
    ]) {
      expect(verifyTimedToken(store.identity.publicKeyPem, 'quit1', bad).ok).toBe(false);
    }
  });

  it('blocks revoked quit/curfew passes even when re-encoded with a high-S signature', () => {
    const dir = tempDir();
    const store = new VigilStore(path.join(dir, 'server'));
    const source = store.issueServerQuitPass(10);
    expect(source.ok).toBe(true);
    const [, , sig] = source.token.split(':');
    const highSToken = source.token.replace(sig, flipToHighS(sig));
    expect(store.issueServerRevoke('all').ok).toBe(true);
    const replay = store.applySignedQuitPass(highSToken);
    expect(replay.ok).toBe(false);
    expect(replay.error).toContain('吊销');
    // A fresh pass issued after the revocation is accepted, then revoked together with its variants.
    const fresh = store.issueServerCurfewPass(20);
    expect(fresh.ok).toBe(true);
    const freshToken = store.state.curfewPassToken;
    expect(store.issueServerRevoke('all').ok).toBe(true);
    const [, , curfewSig] = freshToken.split(':');
    const curfewHighS = freshToken.replace(curfewSig, flipToHighS(curfewSig));
    expect(store.applySignedCurfewPass(curfewHighS).ok).toBe(false);
  });

  it('rejects replayed revoke tokens (including high-S variants) while accepting freshly signed ones', () => {
    const dir = tempDir();
    const store = new VigilStore(path.join(dir, 'server'));
    const token = signRevokeToken(store.identity, 'temp');
    expect(store.applySignedRevoke(token).ok).toBe(true);
    expect(store.applySignedRevoke(token).ok).toBe(false);
    const parts = token.split(':');
    const highS = parts.slice(0, -1).concat(flipToHighS(parts.at(-1))).join(':');
    expect(store.applySignedRevoke(highS).ok).toBe(false);
    // A legitimately re-issued token (fresh signature) is accepted.
    const later = signRevokeToken(store.identity, 'temp');
    expect(store.applySignedRevoke(later).ok).toBe(true);
  });

  it('consumes equal-second revoke signatures idempotently and bounds the consumed set', () => {
    const dir = tempDir();
    const store = new VigilStore(path.join(dir, 'server'));
    const fixedSec = Math.floor(Date.now() / 1000);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(fixedSec * 1000);
    try {
      const token = signRevokeToken(store.identity, 'temp');
      expect(token.split(':')[2]).toBe(String(fixedSec));
      expect(store.applySignedRevoke(token).ok).toBe(true);
      expect(store.applySignedRevoke(token).ok).toBe(false);
      const parts = token.split(':');
      const highS = parts.slice(0, -1).concat(flipToHighS(parts.at(-1))).join(':');
      expect(store.applySignedRevoke(highS).ok).toBe(false);
      for (let i = 0; i < 260; i += 1) {
        expect(store.applySignedRevoke(signRevokeToken(store.identity, 'temp')).ok).toBe(true);
      }
      expect(store.state.revokeConsumedKeys.length).toBeLessThanOrEqual(256);
    } finally {
      clock.mockRestore();
    }
  }, 20_000); // 260 signed revocations persist state on disk, including on slower Windows runners.
});

describe('H3 discipline preauthorization source binding', () => {
  const tick = () => new Promise((resolve) => setTimeout(resolve, 3));

  it('does not let another peer inherit or refresh offline preauthorization', async () => {
    const dir = tempDir();
    const store = new VigilStore(path.join(dir, 'server'));
    const peerA = { id: 'peer-a', name: 'A', emergency: true };
    const peerB = { id: 'peer-b', name: 'B', emergency: false };
    store.state.companionPeers = [peerA, peerB];
    store.state.guardianEnabled = true;
    const digest = store.state.signedPolicy.digest;
    const verify = (body, sig) => verifyText(store.identity.publicKeyPem, body, sig);
    const decode = (token) => decodeDiscipline(token, digest, verify);

    store.disciplinePulse({ target: 'docs.example.org', minutes: 10 }, peerA);
    expect(decode(store.state.disciplineToken)?.target).toBe('docs.example.org');
    expect(store.state.disciplinePreauthPeer).toBe('peer-a');

    // Same peer contact/plain pulse preserves its own preauthorization.
    store.contactPulse(peerA);
    expect(decode(store.state.disciplineToken)?.target).toBe('docs.example.org');
    await tick();
    store.disciplinePulse({}, peerA);
    expect(decode(store.state.disciplineToken)?.target).toBe('docs.example.org');

    // Another peer's contact pulse and plain heartbeat must not inherit it.
    await tick();
    store.contactPulse(peerB);
    expect(decode(store.state.disciplineToken)?.target).toBe('');
    await tick();
    store.disciplinePulse({}, peerB);
    expect(decode(store.state.disciplineToken)?.target).toBe('');
    expect(store.state.disciplinePreauthPeer).toBe('');
  });

  it('clears preauthorization when the source peer is revoked or all grants are revoked', () => {
    const dir = tempDir();
    const store = new VigilStore(path.join(dir, 'server'));
    const peerA = { id: 'peer-a', name: 'A', emergency: true };
    store.state.companionPeers = [peerA];
    store.state.guardianEnabled = true;
    const digest = store.state.signedPolicy.digest;
    const decode = (token) => decodeDiscipline(token, digest, (b, s) => verifyText(store.identity.publicKeyPem, b, s));

    store.disciplinePulse({ target: 'docs.example.org', minutes: 5 }, peerA);
    store.clearDisciplinePeer('peer-a');
    expect(store.state.disciplineToken).toBe('');
    expect(decode(store.state.disciplineToken)).toBeNull();

    store.disciplinePulse({ target: 'docs.example.org', minutes: 5 }, peerA);
    store.issueServerRevoke('all');
    expect(store.state.disciplineToken).toBe('');
    expect(store.state.disciplinePreauthPeer).toBe('');
  });
});

describe('H7 frames policy consistency under exhaustion and browser locks', () => {
  const snapshot = (policy) => ({
    onboardingDone: true,
    serverOnline: true,
    signedPolicy: { revision: 1, digest: 'digest' },
    policy,
    agentBrain: {},
  });

  function makeBridge(policy) {
    const snap = snapshot(policy);
    const sync = {
      getSnapshot: () => snap,
      serverOnline: true,
      isAssistantContactVerified: () => true,
    };
    const enforcer = { isGraceActive: () => false };
    return { bridge: new BrowserBridgeServer({ sync, enforcer, bridgeToken: 'token' }), snap };
  }

  it('drops frame exceptions when the browser is locked or the shared pool is exhausted', () => {
    const policy = createAgentLockPolicy('PA');
    policy.allowedFrameDomains = ['video.study.example'];
    policy.blockedApps = ['chrome'];
    const { bridge, snap } = makeBridge(policy);
    const locked = bridge.buildCompiledNavigationPolicy('chrome');
    expect(locked.access).toBe('exhausted');
    expect(locked.frames).toEqual([]);

    snap.policy.blockedApps = [];
    snap.policy.legacyUsedMinutes = 30;
    const exhausted = bridge.buildCompiledNavigationPolicy('chrome');
    expect(exhausted.access).toBe('exhausted');
    expect(exhausted.frames).toEqual([]);
  });

  it('keeps DNR and server evaluation aligned for frames with blockedApps/exhausted', () => {
    const policy = createAgentLockPolicy('PA');
    policy.mode = 'whitelist';
    policy.curfew.enabled = false;
    policy.blockedDomains = ['video.study.example'];
    policy.blockedApps = [];
    policy.allowedFrameDomains = ['video.study.example'];
    const compile = (overrides) => compileDnrPolicy({
      v: 1,
      onboardingDone: true,
      sharedPool: true,
      mode: 'whitelist',
      browserFree: false,
      allow: ['github.com'],
      deny: ['video.study.example'],
      frames: ['video.study.example'],
      ...overrides,
    });
    expect(compile({ access: 'normal' }).rules.some((r) => r.priority === 5 && r.condition.resourceTypes.includes('sub_frame'))).toBe(true);
    expect(compile({ access: 'exhausted' }).rules.some((r) => r.priority === 5 && r.condition.resourceTypes.includes('sub_frame'))).toBe(false);

    const ctx = { dayOfWeek: 3, minuteOfDay: 720, processName: 'chrome', isSubFrame: true };
    policy.dailyLimitMinutes = 5;
    policy.legacyUsedMinutes = 0;
    expect(evaluatePolicy(policy, { ...ctx, url: 'https://video.study.example/embed' }).matchedRule).toBe('allowed_frame_domains:video.study.example');
    policy.legacyUsedMinutes = 5;
    expect(evaluatePolicy(policy, { ...ctx, url: 'https://video.study.example/embed' }).verdict).toBe('SHIELD');
    // An explicitly allowed browser keeps frame domains while the shared pool is exhausted.
    policy.allowed = ['chrome'];
    expect(evaluatePolicy(policy, { ...ctx, url: 'https://video.study.example/embed' }).matchedRule).toBe('allowed_frame_domains:video.study.example');
    const allowedBridge = makeBridge({ ...policy, allowedFrameDomains: ['video.study.example'] });
    expect(allowedBridge.bridge.buildCompiledNavigationPolicy('chrome').frames).toEqual(['video.study.example']);
    expect(compile({ access: 'normal', browserFree: true }).rules.some((r) => r.priority === 5 && r.condition.resourceTypes.includes('sub_frame'))).toBe(true);
    policy.allowed = [];
    policy.legacyUsedMinutes = 0;
    // Explicit app lock blocks the subframe regardless of frame exceptions.
    policy.blockedApps = ['chrome'];
    expect(evaluatePolicy(policy, { ...ctx, url: 'https://video.study.example/embed' }).verdict).toBe('SHIELD');
  });

  it('keeps curfew above frames and never drops frames for ordinary sessions', () => {
    const policy = createAgentLockPolicy('PA');
    policy.allowedFrameDomains = ['video.study.example'];
    policy.blockedDomains = ['video.study.example'];
    policy.mode = 'whitelist';
    policy.blockedApps = [];
    const compiled = compileDnrPolicy({
      v: 1,
      onboardingDone: true,
      sharedPool: true,
      mode: 'whitelist',
      browserFree: false,
      allow: ['github.com'],
      deny: [],
      frames: ['video.study.example'],
      access: 'curfew',
    });
    const frameRules = compiled.rules.filter((r) => r.priority === 5);
    expect(frameRules).toHaveLength(1);
    expect(frameRules[0].condition.resourceTypes).toEqual(['sub_frame']);
    policy.curfew.enabled = false;
    const ctx = { dayOfWeek: 3, minuteOfDay: 720, processName: 'chrome', isSubFrame: true };
    policy.dailyLimitMinutes = 5;
    policy.legacyUsedMinutes = 0;
    expect(evaluatePolicy(policy, { ...ctx, url: 'https://video.study.example/embed' }).verdict).toBe('ALLOW');
  });
});

describe('M1 browser eligibility', () => {
  it('never treats browsers or protected system processes as guardian app targets', () => {
    const policy = createAgentLockPolicy('PA');
    policy.blockedApps = ['firefox', 'chrome'];
    policy.patterns = ['firefox'];
    policy.appGroups = [{ id: 'g', label: 'G', apps: ['firefox'], start: '00:00', end: '23:59', minutes: 30, usedMinutes: 0 }];
    for (const browser of RECOGNIZED_BROWSERS) {
      expect(guardianEligible(policy, browser)).toBe(false);
    }
    for (const proc of PROTECTED_SYSTEM_PROCS) {
      expect(guardianEligible({ ...policy, blockedApps: [proc], patterns: [proc] }, proc)).toBe(false);
    }
  });
});

describe('M2 message limits and queue bounds', () => {
  it('caps relay queues by bytes as well as item count', () => {
    const dir = tempDir();
    const hub = new VigilRelayHub({
      dataDir: dir,
      authenticateHuman: () => null,
      authenticateAgent: () => null,
    });
    cleanup.push(() => clearInterval(hub.pingTimer));
    for (let i = 0; i < 20; i += 1) {
      hub.deliverToHuman({ type: 'reply', id: `pa-${i}`, text: 'x'.repeat(400_000) });
    }
    const total = Buffer.byteLength(JSON.stringify(hub.queues.human), 'utf8');
    expect(total).toBeLessThanOrEqual(MAX_RELAY_QUEUE_BYTES + 1024);
    expect(hub.queues.human.length).toBeLessThan(20);
  });

  it('reserves relay reply IDs before awaiting the handler and rejects oversized chunks/replies', async () => {
    const dir = tempDir();
    let handlerCalls = 0;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const hub = new VigilRelayHub({
      dataDir: dir,
      authenticateHuman: () => null,
      authenticateAgent: () => null,
      onAgentFrame: async (frame) => {
        handlerCalls += 1;
        await gate;
        return { broadcastExtra: { message: { id: frame.id } } };
      },
    });
    cleanup.push(() => {
      release();
      clearInterval(hub.pingTimer);
    });
    const acks = [];
    const session = {
      role: 'agent', id: 'agent-1', name: 'Agent',
      channel: { sendJson: (obj) => acks.push(obj) },
    };
    const replyId = 'pa-11111111-2222-4333-8444-555555555555';
    const first = hub._handlePeerMessage(session, { type: 'reply', id: replyId, text: '并发回复' });
    const second = hub._handlePeerMessage(session, { type: 'reply', id: replyId, text: '并发回复' });
    release();
    await Promise.all([first, second]);
    expect(handlerCalls).toBe(1);
    expect(acks.some((ack) => ack.duplicate === true && ack.replyId === replyId)).toBe(true);

    acks.length = 0;
    await hub._handlePeerMessage(session, {
      type: 'reply_chunk', id: 'chunk-1', delta: 'x'.repeat(MAX_REPLY_CHUNK_LENGTH + 1),
    });
    await hub._handlePeerMessage(session, {
      type: 'reply', id: 'pa-too-long', text: 'x'.repeat(MAX_CHAT_TEXT_LENGTH + 1),
    });
    expect(acks.every((ack) => ack.delivered === false && ack.error)).toBe(true);
    expect(handlerCalls).toBe(1);
  });

  it('truncates device-controlled telemetry fields on the store boundary', async () => {
    const dir = tempDir();
    const store = new VigilStore(path.join(dir, 'server'));
    const paired = store.pairDevice(store.ensureValidPairingCode(true).code, 'LongFields', 'p'.repeat(200));
    expect(paired).toBeTruthy();
    const device = store.state.devices[paired.deviceId];
    expect(device.platform).toHaveLength(40);
    store.recordHeartbeat(device, {
      activeProcess: 'p'.repeat(MAX_DEVICE_PROCESS_LENGTH + 100),
      activeUrl: 'u'.repeat(MAX_DEVICE_URL_LENGTH + 100),
      policyDigest: 'd'.repeat(300),
    });
    expect(device.activeProcess).toHaveLength(MAX_DEVICE_PROCESS_LENGTH);
    expect(device.activeUrl).toHaveLength(MAX_DEVICE_URL_LENGTH);
    expect(device.enforcedPolicyDigest).toHaveLength(128);
    expect(store.listDevices().find((d) => d.id === paired.deviceId)).not.toHaveProperty('token');
  });

  it('enforces reply/message text limits and device admin routes with opaque revoke/rotate', async () => {
    const { app, info } = await startServer();
    const adminHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${info.adminToken}` };
    const oversized = await fetch(info.url + '/api/admin/message', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ text: 'x'.repeat(MAX_CHAT_TEXT_LENGTH + 1) }),
    });
    expect(oversized.status).toBe(400);
    const replyOversized = await fetch(info.url + '/api/admin/reply', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ text: 'x'.repeat(MAX_CHAT_TEXT_LENGTH + 1) }),
    });
    expect(replyOversized.status).toBe(400);
    const replyTargetOversized = await fetch(info.url + '/api/admin/reply', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ text: '正常回复', replyTo: 'r'.repeat(MAX_MESSAGE_ID_LENGTH + 1) }),
    });
    expect(replyTargetOversized.status).toBe(400);

    // M7: concurrent duplicate reply ID writes only one message.
    const replyId = 'pa-11111111-2222-4333-8444-555555555555';
    const [a, b] = await Promise.all([
      fetch(info.url + '/api/admin/reply', {
        method: 'POST', headers: adminHeaders, body: JSON.stringify({ text: '并发回复', replyId }),
      }),
      fetch(info.url + '/api/admin/reply', {
        method: 'POST', headers: adminHeaders, body: JSON.stringify({ text: '并发回复', replyId }),
      }),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(app.store.state.messages.filter((m) => m.id === replyId)).toHaveLength(1);

    // M4: device token rotation and revocation invalidate old credentials and are admin-only.
    const paired = await (await fetch(info.url + '/api/pair', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: info.pairingCode, deviceName: 'SecPC', platform: 'win32' }),
    })).json();
    expect(paired.ok).toBe(true);
    const deviceHeaders = (tok) => ({ 'Content-Type': 'application/json', 'X-Device-Token': tok });
    const nonAdmin = await fetch(info.url + '/api/admin/devices', {
      headers: { Authorization: `Bearer ${paired.deviceToken}` },
    });
    expect(nonAdmin.status).not.toBe(200);
    expect([401, 403]).toContain(nonAdmin.status);
    const listed = await (await fetch(info.url + '/api/admin/devices', { headers: adminHeaders })).json();
    expect(listed.ok).toBe(true);
    expect(listed.devices.map((d) => d.id)).toContain(paired.deviceId);
    expect(listed.devices[0]).not.toHaveProperty('token');

    const rotated = await (await fetch(info.url + '/api/admin/devices/rotate', {
      method: 'POST', headers: adminHeaders, body: JSON.stringify({ deviceId: paired.deviceId }),
    })).json();
    expect(rotated.ok).toBe(true);
    expect(rotated.deviceToken).not.toBe(paired.deviceToken);
    expect((await fetch(info.url + '/api/state', { headers: deviceHeaders(paired.deviceToken) })).status).toBe(401);
    expect((await fetch(info.url + '/api/state', { headers: deviceHeaders(rotated.deviceToken) })).status).toBe(200);

    const revoked = await fetch(info.url + '/api/admin/devices/revoke', {
      method: 'POST', headers: adminHeaders, body: JSON.stringify({ deviceId: paired.deviceId }),
    });
    expect(revoked.status).toBe(200);
    expect((await fetch(info.url + '/api/state', { headers: deviceHeaders(rotated.deviceToken) })).status).toBe(401);

    const focus = await fetch(info.url + '/api/focus/complete', {
      method: 'POST',
      headers: deviceHeaders(rotated.deviceToken),
      body: JSON.stringify({ minutes: 10, taskName: '题'.repeat(500) }),
    });
    expect(focus.status).toBe(401);

    const another = await (await fetch(info.url + '/api/pair', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: info.pairingCode, deviceName: 'FocusPC', platform: 'win32' }),
    })).json();
    expect(another.ok).toBe(true);
    const focusRes = await fetch(info.url + '/api/focus/complete', {
      method: 'POST',
      headers: deviceHeaders(another.deviceToken),
      body: JSON.stringify({ minutes: 10, taskName: '题'.repeat(500) }),
    });
    expect(focusRes.status).toBe(200);
    const focusBody = await focusRes.json();
    expect(focusBody.snapshot.sessions.at(-1).taskName).toHaveLength(MAX_TASK_NAME_LENGTH);
  });

  it('rejects non-JSON or untrusted-origin pairing requests before charging the limiter', async () => {
    const { info } = await startServer();
    const plain = await fetch(info.url + '/api/pair', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ code: info.pairingCode }),
    });
    expect(plain.status).toBe(415);
    const evil = await fetch(info.url + '/api/pair', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ code: info.pairingCode }),
    });
    expect(evil.status).toBe(403);
  });
});
