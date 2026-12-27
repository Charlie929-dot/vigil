import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createVigilServer } from './index.mjs';

const dirs = [];
const servers = [];

async function startGuardianServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-status-'));
  dirs.push(dir);
  fs.writeFileSync(path.join(dir, 'guardian.json'), JSON.stringify({
    enabled: true,
    companionEnabled: true,
    companionPort: 0,
  }));
  const srv = createVigilServer({ dataDir: dir, host: '127.0.0.1', port: 0, localTrial: false });
  servers.push(srv);
  const { url } = await srv.start();
  srv.store.resignPolicy('测试规则', '添加受限应用', 'sign', {
    ...srv.store.state.policy,
    blockedApps: ['steam'],
  });
  const adminToken = srv.store.state.adminToken;
  const code = srv.store.ensureValidPairingCode().code;
  const pairRes = await fetch(url + '/api/pair', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, deviceName: 'Test-PC' }),
    redirect: 'error',
  }).then(r => r.json());
  const deviceToken = pairRes.deviceToken;

  async function pairCompanion(name, perms = {}) {
    const adminHeaders = {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + adminToken,
      'X-Device-Token': deviceToken,
    };
    const inviteRes = await fetch(url + '/api/guardian/companions', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ action: 'invite', name, transport: 'mcp' }),
      redirect: 'error',
    }).then(r => r.json());
    const env = JSON.parse(inviteRes.prompt).mcpServers['vigil-companion'].env;
    const companionUrl = env.VIGIL_SERVER_URL;
    const inviteToken = env.VIGIL_COMPANION_INVITE;
    const claim = await fetch(companionUrl + '/api/companion/pair', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + inviteToken },
      body: JSON.stringify({ action: 'claim', name }),
      redirect: 'error',
    }).then(r => r.json());
    const sessions = await fetch(url + '/api/guardian/companions', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ action: 'list' }),
      redirect: 'error',
    }).then(r => r.json());
    const pending = sessions.pending.find(s => s.code === claim.code);
    await fetch(url + '/api/guardian/companions', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ action: 'approve', id: pending.id, ...perms }),
      redirect: 'error',
    });
    const polled = await fetch(companionUrl + '/api/companion/pair', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + claim.session },
      body: JSON.stringify({ action: 'poll' }),
      redirect: 'error',
    }).then(r => r.json());
    return { companionUrl, token: polled.token, id: pending.id };
  }

  return { srv, url, adminToken, deviceToken, pairCompanion };
}

afterEach(async () => {
  while (servers.length) await servers.pop().stop();
  while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true });
});

describe('vigil_status unified assistant overview', () => {
  it('returns active grants, pending device requests, pending quits, and permission-scoped sections', async () => {
    const { url, deviceToken, pairCompanion } = await startGuardianServer();
    const peerA = await pairCompanion('助手A', { rules: true, ruleScope: 'collab', emergency: true });
    const peerB = await pairCompanion('助手B', { rules: false, ruleScope: 'off', emergency: false });

    const call = (peer, body) => fetch(peer.companionUrl + '/api/companion', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + peer.token },
      body: JSON.stringify(body),
      redirect: 'error',
    }).then(async r => ({ status: r.status, body: await r.json() }));

    // 1. Peer A issues a direct grant
    const grantRes = await call(peerA, {
      action: 'vigil_submit',
      id: 'grant-req-1',
      app: 'steam',
      minutes: 20,
      reason: '午休放松',
    });
    expect(grantRes.status).toBe(200);
    expect(grantRes.body.result.grantId).toBeTruthy();

    // 2. Device submits a request that waits for external confirmation
    await fetch(url + '/api/guardian', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + deviceToken },
      body: JSON.stringify({ action: 'submit', id: 'dev-req-1', app: 'steam', minutes: 15, reason: '测试申请' }),
      redirect: 'error',
    });

    // 3. Peer A calls vigil_status (semantic alias)
    const statusA = await call(peerA, { action: 'vigil_status' });
    expect(statusA.status).toBe(200);
    const dataA = statusA.body.result;
    expect(dataA.server).toMatchObject({ protocolVersion: expect.any(Number) });
    expect(dataA.permissions).toMatchObject({ ruleScope: 'collab', emergency: true });
    expect(dataA.activeGrants).toHaveLength(1);
    expect(dataA.activeGrants[0]).toMatchObject({
      id: 'grant-req-1',
      grantId: grantRes.body.result.grantId,
      target: 'steam',
      kind: 'app',
    });
    expect(dataA.pendingRequests).toHaveLength(1);
    expect(dataA.pendingRequests[0]).toMatchObject({
      id: 'dev-req-1',
      target: 'steam',
      canConfirm: true,
    });
    expect(dataA.pendingRules).toBeDefined();
    expect(dataA.pendingEmergency).toBeDefined();

    // 4. Peer B has no rules/emergency permission and must NOT see Peer A's grant or restricted sections
    const statusB = await call(peerB, { action: 'status' });
    expect(statusB.status).toBe(200);
    const dataB = statusB.body.result;
    expect(dataB.activeGrants).toHaveLength(0); // Isolated from Peer A's grant
    expect(dataB.pendingRequests).toHaveLength(1); // Device request is visible to paired assistants
    expect(dataB.pendingRules).toBeUndefined();
    expect(dataB.pendingEmergency).toBeUndefined();
  });

  it('rejects unauthenticated or invalid tokens on vigil_status', async () => {
    const { pairCompanion } = await startGuardianServer();
    const peer = await pairCompanion('助手C');
    const res = await fetch(peer.companionUrl + '/api/companion', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + 'a'.repeat(43) },
      body: JSON.stringify({ action: 'vigil_status' }),
      redirect: 'error',
    });
    expect(res.status).toBe(401);
  });
});
