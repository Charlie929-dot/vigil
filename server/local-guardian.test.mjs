import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createVigilServer } from './index.mjs';
import { verifyTempGrantToken, verifyText } from './crypto.mjs';
import { createFocusStudyPolicy, createLightBlacklistPolicy, decodeDiscipline } from './policy.mjs';
import { ruleFields } from './rule-changes.js';

const companionToken = 'c'.repeat(40);
const host = '127.0.0.1';
const submit = { action: 'submit', app: 'steam.exe', minutes: 5, id: 'demo1', reason: '查资料' };
let dir, app, info, token, config;
async function start() {
  app = createVigilServer({ dataDir: dir, host, port: 0, localTrial: true });
  info = await app.start();
}
function post(route, body, key = companionToken) {
  return fetch(info.url + '/api/' + route, { method: 'POST',
    headers: { Authorization: 'Bearer ' + key }, body: JSON.stringify(body) });
}
async function ask(body = submit) {
  return (await (await post('companion', body)).json()).result;
}
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-duo-'));
  config = { enabled: true, dailyMinutes: 5, companionPort: 0, companionToken };
  fs.writeFileSync(path.join(dir, 'guardian.json'), JSON.stringify(config));
  await start();
  const store = app.store;
  token = store.pairDevice(info.pairingCode).deviceToken;
  store.resignPolicy('test', '', 'sign', createLightBlacklistPolicy('PA', { blockedApps: ['steam'], dailyLimitMinutes: 10 }));
  store.state.onboardingDone = true;
  store.save();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

it('blocks admin, proposal, device edits and store issuers while retaining emergency escrow', async () => {
  for (const route of ['admin/grant', 'admin/temp-grant', 'admin/signed-grant', 'admin/authority']) {
    expect((await post(route, submit, info.adminToken)).status).toBe(403);
  }
  for (const route of ['policy/update', 'setup/initial-policy', 'proposals/p1/apply', 'usage/grace']) {
    expect((await post(route, {}, token)).status).toBe(403);
  }
  expect((await post('companion', submit, info.adminToken)).status).toBe(401);
  expect((await post('heartbeat', {})).status).toBe(401);
  expect(() => app.store.issueServerTempGrant({ kind: 'app', targets: ['steam'] })).toThrow(/Guardian/);
  expect(() => app.store.issueServerBonusGrant({ extraMinutes: 5 })).toThrow(/Guardian/);
  expect((await post('emergency/start', {target:'steam.exe'}, token)).status).toBe(200);
  expect(app.store.state.emergency.phase).toBe('waiting');
});

it('requires external confirmation', async () => {
  const data = await (await post('guardian', submit, token)).json();
  expect(data.result.canConfirm).toBe(true);
  expect(data.snapshot.tempGrants).toHaveLength(0);
  const confirm = { action: 'confirm', id: submit.id, minutes: 5 };
  expect((await post('guardian', confirm, token)).status).toBe(403);
  expect((await post('companion', { ...confirm, minutes: 6 })).status).toBe(409);
  expect((await ask(confirm)).decision).toBe('approved');
  const grant = app.store.state.tempGrants[0];
  expect(verifyTempGrantToken(app.store.identity.publicKeyPem, grant.token, Date.now()).ok).toBe(true);
  expect(grant.bypassCurfew).toBeFalsy();
});

it('deduplicates concurrently and after restart without a daily extra cap', async () => {
  const [r1, r2, r3] = await Promise.all([ask(), ask(), ask({ ...submit, id: 'demo2' })]);
  expect(r1.decision).toBe('approved');
  expect(r2.decision).toBe('approved');
  expect(r3.decision).toBe('approved');
  expect(app.store.state.guardianRequests).toHaveLength(2);
  expect(app.store.state.tempGrants).toHaveLength(2);
  await app.stop();
  await start();
  expect((await ask()).decision).toBe('approved');
  expect((await ask({ ...submit, id: 'demo3' })).decision).toBe('approved');
  expect(app.store.state.tempGrants).toHaveLength(3);
});

it('binds supplementary evidence to the original device request and supports query', async () => {
  const device = async body => (await post('guardian', body, token)).json();
  expect((await device(submit)).result.decision).toBe('need_info');
  const supplemented = (await device({ action: 'supplement', id: submit.id, app: 'other', reason: '课程' })).result;
  expect(supplemented.decision).toBe('need_info');
  expect((await device({ action: 'query', id: submit.id })).result).toEqual(supplemented);
  expect((await ask({ action: 'confirm', id: submit.id, minutes: 2 })).minutes).toBe(2);
  expect(app.store.state.tempGrants[0].targets).toEqual(['steam']);
});

it('rejects bad input and excessive grants', async () => {
  for (const fields of [{ app: 'firefox' }, { app: 'explorer' }, { app: '../other' }, { minutes: -1 }, { minutes: 0 }, { minutes: 1441 }, { reason: '字'.repeat(201) }]) {
    expect((await post('companion', { ...submit, ...fields })).status).toBe(400);
  }
  const device = async body => (await post('guardian', body, token)).json();
  expect((await device(submit)).result.canConfirm).toBe(true);
  expect((await post('companion', { action: 'confirm', id: submit.id, minutes: 6 })).status).toBe(409);
  expect(app.store.state.tempGrants || []).toHaveLength(0);
});

it('rejects relay upgrades and limits the stdio companion to a single request tool', async () => {
  const status = await new Promise((resolve, reject) => {
    const req = http.get(info.url + '/ws/relay', { headers: { Connection: 'Upgrade', Upgrade: 'websocket' } },
      res => { res.resume(); resolve(res.statusCode); });
    req.on('upgrade', (_, socket) => { socket.destroy(); resolve(101); });
    req.on('error', reject);
  });
  expect(status).toBe(404);
  const child = spawn(process.execPath, ['server/mcp.mjs'], {
    env: { ...process.env, VIGIL_COMPANION_TOKEN: companionToken, VIGIL_SERVER_URL: info.url },
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  const done = new Promise(resolve => child.on('close', resolve));
  child.stdin.end([
    { id: 1, method: 'tools/list' },
    { id: 2, method: 'tools/call', params: { name: 'vigil_grant', arguments: {} } },
    { id: 3, method: 'tools/call', params: { name: 'vigil_request', arguments: submit } },
  ].map(r => JSON.stringify({ jsonrpc: '2.0', ...r })).join('\n') + '\n');
  expect(await done).toBe(0);
  const replies = output.trim().split('\n').map(line => JSON.parse(line)).sort((a, b) => a.id - b.id);
  expect(replies[0].result.tools.map(t => t.name)).toEqual(['vigil_request']);
  expect(replies[1].result.isError).toBe(true);
  expect(replies[2].result.content[0].text).toContain('approved');
});

it('uses heartbeat figures and rejects expired follow-ups', async () => {
  const group = app.store.state.policy.appGroups[0];
  await post('heartbeat', { usageSeconds: { date: app.store.state.usage.date, groupSeconds: { [group.id]: 120 } } }, token);
  const device = async body => (await post('guardian', body, token)).json();
  expect((await device(submit)).result.report.groups[0].used).toBe(2);
  app.store.state.guardianRequests[0].expires = Date.now() - 1;
  expect((await post('guardian', { action: 'supplement', id: submit.id, reason: '课程' }, token)).status).toBe(400);
  expect((await ask({ action: 'confirm', id: submit.id })).decision).toBe('approved');
});

it('exposes device-authenticated ledger without touching chat history', async () => {
  const device = async body => (await post('guardian', body, token)).json();
  expect((await post('guardian', submit)).status).toBe(401);
  const messages = structuredClone(app.store.state.messages);
  expect((await device(submit)).history[0].availableChars).toBe(196);
  await device({ action: 'supplement', id: submit.id, reason: '课程' });
  await device(submit);
  await ask({ action: 'confirm', id: submit.id, minutes: 3, reason: '三分钟' });
  const overview = await device({ action: 'overview' });
  expect(overview.unlimited).toBe(true);
  expect(overview.remaining).toBe(1440);
  expect(overview.history).toMatchObject([{ decision: 'approved', own: true, minutes: 3 }]);
  expect((await device({ action: 'query', id: submit.id })).result.reason).toContain('三分钟');
  expect(app.store.state.messages).toEqual(messages);
});

async function local(action, id, remote = false, options = {}) {
  const response = await fetch(info.url + '/api/guardian/companions', {
    method: 'POST', headers: { Authorization: 'Bearer ' + info.adminToken, 'X-Device-Token': token },
    body: JSON.stringify({ action, id, remote, ...options }),
  });
  return response.json();
}

async function restricted(pathname, bearer, input) {
  const { localUrl } = await local('list');
  const response = await fetch(localUrl + pathname, {
    method: 'POST', headers: { Authorization: 'Bearer ' + bearer }, body: JSON.stringify(input),
  });
  return { statusCode: response.status, ...await response.json() };
}
const pair = (bearer, input) => restricted('/api/companion/pair', bearer, input);
const call = (bearer, input) => restricted('/api/companion', bearer, input);

async function claim(name) {
  const { prompt } = await local('invite');
  const secret = /Bearer ([A-Za-z0-9_-]{43})/.exec(prompt)[1];
  const input = { action: 'claim', name };
  const session = await pair(secret, input);
  expect(session.status).toBe('pending');
  expect((await pair(secret, input)).statusCode).toBe(401);
  expect((await pair(session.session, { action: 'poll' })).status).toBe('pending');
  const { pending } = await local('list');
  const match = pending.find(p => p.code === session.code);
  expect(match.name).toBe(name);
  return { ...session, id: match.id };
}

async function connect(name) {
  const s = await claim(name);
  expect((await local('approve', s.id)).ok).toBe(true);
  const result = await pair(s.session, { action: 'poll' });
  expect(result.status).toBe('approved');
  expect((await pair(s.session, { action: 'poll' })).statusCode).toBe(401);
  return result;
}

const deviceRules = async body => (await post('guardian', body, token)).json();

it('applies explicit pairing restrictions before issuing the first credential', async () => {
  const s = await claim('有限授权');
  for (const invalid of [{goalScope:null}, {attachments:null}, {emergency:'false'}, {rules:1}]) {
    expect((await local('approve', s.id, false, invalid)).ok).toBe(false);
    expect((await pair(s.session, {action:'poll'})).status).toBe('pending');
  }
  const permissions = {goalScope:'all', attachments:false, emergency:false, rules:false};
  expect((await local('approve', s.id, false, permissions)).ok).toBe(true);
  const result = await pair(s.session, {action:'poll'});
  expect(result.status).toBe('approved');
  expect((await local('list')).active.find(peer => peer.id === result.id)).toMatchObject(permissions);
  expect((await call(result.token, {action:'emergency_inbox'})).statusCode).toBe(403);
  const catalog = (await call(result.token, {action:'discover'})).result;
  expect(catalog.tools.map(tool => tool.name)).not.toContain('vigil_rules');
  expect((await call(result.token, {action:'vigil_rules'})).ok).toBe(false);
});

it('keeps approved invitations pending until the exact peer claims its credential', async () => {
  const old = await connect('Muse');
  const invite = await claim('Muse');
  const approved = await local('approve', invite.id);
  expect(approved.pending).toContainEqual(expect.objectContaining({ id: invite.id, status: 'approved' }));
  expect(approved.active.map(p => p.id)).toContain(old.id);
  expect(approved.active.map(p => p.id)).not.toContain(invite.id);
  expect((await pair(old.token, {action:'status'})).status).toBe('paired');
  const result = await pair(invite.session, {action:'poll'});
  expect(result.id).toBe(invite.id);
  expect((await local('list')).active.map(p => p.id)).toEqual(expect.arrayContaining([old.id, invite.id]));
});

it('offers an adapter upgrade only for an authenticated older release', async () => {
  const peer = await connect('Version');
  const { VIGIL_VERSION } = await import('./version.mjs');
  for (const adapterVersion of [undefined, '0.9.0', VIGIL_VERSION, '999.0.0', '0.9.0', 'invalid']) {
    await pair(peer.token, { action: 'status', adapterVersion });
    const row = (await local('list')).active.find(p => p.id === peer.id);
    expect(row.upgradeAvailable).toBe(!adapterVersion || adapterVersion === 'invalid' ? undefined : adapterVersion === '0.9.0');
    await pair(peer.token, { action: 'status' });
    expect((await local('list')).active.find(p => p.id === peer.id).upgradeAvailable).toBe(row.upgradeAvailable);
  }
});

it('signs a fresh contact pulse from a normal authenticated heartbeat without emergency permission', async () => {
  const peer = await connect('Heartbeat');
  await local('disable_emergency', peer.id);
  expect((await local('list')).active.find(p => p.id === peer.id).emergency).toBe(false);
  expect((await pair(peer.token, { action: 'status' })).status).toBe('paired');
  const token = app.store.state.disciplineToken;
  expect(token).toMatch(/^discipline1:/);
  const decoded = decodeDiscipline(token, app.store.state.signedPolicy.digest,
    (body, sig) => verifyText(app.store.identity.publicKeyPem, body, sig));
  expect(decoded).toMatchObject({ target: '', minutes: 15 });
  const at = decoded.at;
  await new Promise(resolve => setTimeout(resolve, 5));
  expect((await pair(peer.token, { action: 'status' })).status).toBe('paired');
  expect(app.store.state.disciplineToken).not.toBe(token);
  expect(Number(app.store.state.disciplineToken.split(':')[1])).toBeGreaterThan(at);
});

it('exposes the signed contact pulse only to the paired desktop device', async () => {
  const peer = await connect('Contact');
  await pair(peer.token, { action: 'status' });
  const signed = app.store.state.disciplineToken;
  const contact = (headers = {}) => fetch(info.url + '/api/guardian/contact', { headers });
  expect((await contact()).status).toBe(401);
  expect((await contact({ Authorization: 'Bearer ' + info.adminToken })).status).toBe(401);
  const response = await contact({ 'X-Device-Token': token });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    ok: true, disciplineToken: signed, disciplineRevocations: [],
  });
  await local('revoke', peer.id);
  expect(await (await contact({ 'X-Device-Token': token })).json()).toMatchObject({
    ok: true, disciplineToken: '',
  });
});

it('queues write-only goals for the local desktop, preserving ownership, retries and opt-out across restarts', async () => {
  const a = await connect('助手');
  const b = await connect('助手');
  const read = async () => (await local('list', undefined, false, { includeGoals: true })).goalBatch;
  const add = { action: 'add_goal', id: 'go_1', name: '复习词汇' };
  const policy = app.store.state.signedPolicy.digest;
  const { result } = await call(a.token, add);
  expect(result).toEqual({ status: 'accepted', id: add.id, goalId: expect.any(String) });
  expect((await call(a.token, add)).result).toEqual(result);
  expect((await call(a.token, { ...add, name: '更换内容' })).statusCode).toBe(409);
  expect((await call(b.token, add)).result.goalId).not.toBe(result.goalId);
  const rename = { action: 'rename_goal', baseRevision: 1, id: 'go_2', name: '默写单词', goalId: result.goalId };
  expect((await call(b.token, rename)).statusCode).toBe(403);
  expect((await call(a.token, rename)).result.goalId).toBe(result.goalId);
  expect((await call(a.token, { ...add, id: 'go_3', name: ' ' })).statusCode).toBe(400);
  expect((await post('companion', add)).status).toBe(403);
  expect((await post('guardian', add, token)).status).toBe(403);
  expect((await post('guardian/companions', { action: 'list', includeGoals: true }, a.token)).status).toBe(403);
  expect((await fetch(info.url + '/api/state', { headers: { Authorization: 'Bearer ' + a.token } })).status).toBe(401);
  expect(await local('list')).not.toHaveProperty('goalBatch');
  expect(JSON.stringify(app.store.getClientSnapshot())).not.toContain(add.name);
  expect(JSON.stringify(await deviceRules({ action: 'overview' }))).not.toContain(rename.name);
  expect((await local('disable_goals', a.id)).active.find(p => p.id === a.id).goals).toBe(false);
  await app.stop();
  await start();
  expect((await call(a.token, add)).statusCode).toBe(403);
  expect((await call(b.token, add)).result.status).toBe('accepted');
  const { stream, events } = await read();
  expect(events.map(e => [e.seq, e.peerId, e.name])).toEqual([
    [1, a.id, add.name], [2, b.id, add.name], [3, a.id, rename.name],
  ]);
  const ack = (through, source = stream) => local('ack_goals', undefined, false, { stream: source, through });
  expect((await ack(3, 'old')).ok).toBe(false);
  expect((await ack(4)).ok).toBe(false);
  expect((await ack(2)).ok).toBe(true);
  expect((await read()).events).toEqual(events.slice(2));
  await ack(3);
  await local('enable_goals', a.id);
  expect((await call(a.token, add)).result).toEqual(result);
  expect(await read()).toBeUndefined();
  expect(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).not.toContain(rename.name);
  expect(app.store.state.signedPolicy.digest).toBe(policy);
});

it('forwards goal expectation writes and reads across companion routes with ownership and revision checks', async () => {
  const a = await connect('助手甲');
  const b = await connect('助手乙');
  const add = {
    action: 'add_goal', id: 'exp_go1', items: [{
      name: '复习高数', expectedApps: ['code'], expectedAppGroupId: 'guarded-apps',
      expectedDomains: ['https://www.MOOC.example/a', 'docs.example'],
    }],
  };
  const added = await call(a.token, add);
  expect(added.result.goalIds).toEqual([expect.any(String)]);
  const goalId = added.result.goalIds[0];
  const listed = (await call(a.token, { action: 'list_goals' })).result;
  expect(listed.expectedAppGroups).toEqual([{ id: 'guarded-apps', label: '受控应用' }, { id: '@allowed', label: '不限时应用' }]);
  expect(listed.pending).toContainEqual({
    requestId: 'exp_go1', action: 'add_goal', goalId, name: '复习高数',
    itemExpectations: [{
      index: 0, expectedApps: ['code'], expectedAppGroupId: 'guarded-apps', expectedDomains: ['docs.example', 'mooc.example'],
    }],
  });
  expect((await call(a.token, {
    action: 'add_goal', id: 'exp_bad1', items: [{ name: '坏', expectedAppGroupId: 'missing' }],
  })).statusCode).toBe(400);
  expect((await call(a.token, {
    action: 'add_goal', id: 'exp_bad2', items: [{ name: '坏', expectedDomains: ['ftp://mooc.example'] }],
  })).statusCode).toBe(400);

  const set = {
    action: 'set_goal_expectation', id: 'exp_set1', goalId, baseRevision: 1,
    expectedApps: ['code'], expectedAppGroupId: 'guarded-apps', expectedDomains: ['docs.example'],
  };
  expect((await call(a.token, set)).statusCode).toBe(409);
  await local('goal_versions', undefined, false, { rows: [
    { goalId, rootId: goalId, revision: 1, missingTime: false, name: '复习高数', owner: a.id },
  ] });
  expect((await call(b.token, set)).statusCode).toBe(403);
  expect((await call(a.token, { ...set, id: 'exp_set2', baseRevision: 2 })).statusCode).toBe(409);
  expect((await call(a.token, set)).result).toEqual({ status: 'accepted', id: 'exp_set1', goalId });
  expect((await call(a.token, set)).result).toEqual({ status: 'accepted', id: 'exp_set1', goalId });
  expect((await call(a.token, { ...set, expectedDomains: ['other.example'] })).statusCode).toBe(409);
  expect((await call(a.token, { action: 'list_goals' })).result.pending).toContainEqual({
    requestId: 'exp_set1', action: 'set_goal_expectation', goalId,
    expectedApps: ['code'], expectedAppGroupId: 'guarded-apps', expectedDomains: ['docs.example'],
  });

  await local('goal_versions', undefined, false, { rows: [
    { goalId, rootId: goalId, revision: 2, missingTime: false, name: '复习高数', owner: a.id,
      expectedApps: ['code'], expectedAppGroupId: 'guarded-apps', expectedDomains: ['docs.example'] },
  ] });
  expect((await call(a.token, { action: 'list_goals' })).result.goals[0].items[0]).toEqual({
    id: goalId, name: '复习高数', expectedApps: ['code'], expectedAppGroupId: 'guarded-apps', expectedDomains: ['docs.example'],
  });
  expect((await call(a.token, { action: 'goal_status', goalId })).result).toEqual({
    goalId, synced: true, revision: 2, missingTime: false,
    expectedApps: ['code'], expectedAppGroupId: 'guarded-apps', expectedDomains: ['docs.example'],
  });

  await local('disable_goals', a.id);
  expect((await call(a.token, { ...set, id: 'exp_set3', baseRevision: 2 })).statusCode).toBe(403);
  await local('enable_goals', a.id);
  await local('goal_versions', undefined, false, { rows: [
    { goalId, rootId: goalId, revision: 2, missingTime: false, name: '复习高数', owner: a.id,
      expectedApps: ['code'], expectedAppGroupId: 'guarded-apps', expectedDomains: ['docs.example'] },
  ] });
  expect((await call(a.token, { ...set, id: 'exp_set4', baseRevision: 2 })).result)
    .toEqual({ status: 'accepted', id: 'exp_set4', goalId });
  await local('revoke', a.id);
  expect((await call(a.token, { ...set, id: 'exp_set5', baseRevision: 2 })).statusCode).toBe(401);
});

it('wakes companion goal polling as soon as the background accepts a goal', async () => {
  const a = await connect('助手');
  const first = await local('list', undefined, false, { includeGoals: true, waitMs: 0 });
  expect(Number.isInteger(first.revision)).toBe(true);
  const started = Date.now();
  const waiting = local('list', undefined, false, { includeGoals: true, waitMs: 5000, since: first.revision });
  await new Promise(resolve => setTimeout(resolve, 20));
  const { result } = await call(a.token, { action: 'add_goal', id: 'fast_go', name: '立即出现' });
  const woke = await waiting;
  expect(Date.now() - started).toBeLessThan(1000);
  expect(woke.revision).toBeGreaterThan(first.revision);
  expect(woke.goalBatch.events.at(-1)).toMatchObject({
    action: 'add_goal', goalId: result.goalId, name: '立即出现',
  });
  const idleStart = Date.now();
  const idle = await local('list', undefined, false, { includeGoals: true, waitMs: 80, since: woke.revision });
  expect(Date.now() - idleStart).toBeGreaterThanOrEqual(50);
  expect(idle.revision).toBe(woke.revision);
  const staleStart = Date.now();
  await local('list', undefined, false, { includeGoals: true, waitMs: 5000, since: woke.revision - 1 });
  expect(Date.now() - staleStart).toBeLessThan(1000);
  expect((await local('list', undefined, false, { includeGoals: true, waitMs: 25001 })).ok).toBe(false);
});

it('binds the reviewed change to its signer, signed revision and current usage', async () => {
  const a = await connect('Muse');
  const b = await connect('Dot');
  const read = { action: 'rules' };
  await local('disable_rules', a.id);
  expect((await call(a.token, read)).statusCode).toBe(403);
  expect((await post('companion', read)).status).toBe(403);
  for (const p of [a, b]) await local('enable_rules', p.id);
  const { baseDigest, rules, revision } = (await call(a.token, read)).result;
  expect(rules).not.toHaveProperty('tasks');
  expect(rules).not.toHaveProperty('legacyUsedMinutes');
  const body = { action: 'propose_rules', peerId: a.id, baseDigest, patch: { dailyLimitMinutes: 45 } };
  const { result } = await deviceRules(body);
  expect(result.changes[0]).toContain('45');
  expect((await deviceRules(body)).result.id).toBe(result.id);
  expect((await call(b.token, read)).result.proposals).toEqual([]);
  const accept = { action: 'approve_rules', id: result.id, peerId: a.id };
  expect((await deviceRules(accept)).ok).toBe(false);
  expect((await call(b.token, accept)).ok).toBe(false);
  expect((await call(a.token, { ...accept, patch: {} })).ok).toBe(false);
  expect(app.store.state.revision).toBe(revision);
  app.store.state.usage.legacyUsedMinutes = 7;
  const applied = (await call(a.token, accept)).result;
  expect(applied).toMatchObject({ status: 'applied', appliedRevision: revision + 1 });
  expect(app.store.verifyCurrentPolicySignature()).toMatchObject({ valid: true, digest: applied.digest });
  expect(app.store.state.policy).toMatchObject({ dailyLimitMinutes: 45, legacyUsedMinutes: 7 });
  expect((await call(a.token, accept)).ok).toBe(false);
  expect((await deviceRules(body)).ok).toBe(false);
  expect(app.store.state.guardianEnabled).toBe(true);
});

it('preserves group usage on signing, rolls back failed writes, and invalidates proposals on restart', async () => {
  const peer = await connect('Dot');
  await local('enable_rules', peer.id);
  const rules = async () => (await call(peer.token, { action: 'rules' })).result;
  const { baseDigest, rules: { appGroups } } = await rules();
  const group = appGroups[0];
  expect(group).not.toHaveProperty('usedMinutes');
  const proposal = await deviceRules({ action: 'propose_rules', baseDigest, peerId: peer.id,
    patch: { appGroups: [{ ...group, minutes: 53 }] } });
  const approve = { action: 'approve_rules', id: proposal.result.id };
  app.store.state.usage.groupUsed[group.id] = 6;
  vi.spyOn(app.store, 'save').mockImplementationOnce(() => { throw new Error('failed write'); });
  expect((await call(peer.token, approve)).ok).toBe(false);
  expect(app.store.state.signedPolicy.digest).toBe(baseDigest);
  expect(app.store.state.policy.appGroups[0].minutes).toBe(group.minutes);
  expect((await call(peer.token, approve)).result.status).toBe('applied');
  expect(app.store.state.policy.appGroups[0]).toMatchObject({ minutes: 53, usedMinutes: 6 });
  const pending = await deviceRules({ action: 'propose_rules', baseDigest: (await rules()).baseDigest,
    peerId: peer.id, patch: { dailyLimitMinutes: 51 } });
  await app.stop();
  await start();
  expect((await rules()).proposals).toEqual([]);
  expect((await call(peer.token, { ...approve, id: pending.result.id })).ok).toBe(false);
  expect(app.store.state.policy.appGroups[0].minutes).toBe(53);
});

it('requires device consent for agent proposals and drops expired, revoked and stale tickets', async () => {
  const a = await connect('Muse');
  await local('enable_rules', a.id);
  const baseDigest = app.store.state.signedPolicy.digest;
  const propose = patch => call(a.token, { action: 'propose_rules', baseDigest, patch, reason: '课程需要' });
  for (const patch of [{ tasks: [] }, { dailyLimitMinutes: -1 }, { curfew: { enabled: 'false' } },
    { appGroups: [{}] }, { legacyUsedMinutes: 0 }, {}]) expect((await propose(patch)).ok).toBe(false);
  const create = async () => (await propose({ blockedDomains: ['example.org'] })).result;
  const approve = row => ({ action: 'approve_rules', id: row.id, peerId: a.id });
  const first = await create();
  expect((await call(a.token, approve(first))).ok).toBe(false);
  await local('disable_rules', a.id);
  await local('enable_rules', a.id);
  expect((await deviceRules(approve(first))).ok).toBe(false);
  const expired = await create();
  const now = vi.spyOn(Date, 'now').mockReturnValue(expired.expires);
  expect((await deviceRules(approve(expired))).ok).toBe(false);
  now.mockRestore();
  const last = await create();
  const other = await deviceRules({ action: 'propose_rules', baseDigest, peerId: a.id, patch: { dailyLimitMinutes: 42 } });
  const result = await deviceRules(approve(last));
  expect(result.snapshot.policy.blockedDomains).toEqual(['example.org']);
  expect(result.ruleProposals.find(p => p.id === other.result.id).status).toBe('stale');
  expect((await call(a.token, approve(other.result))).ok).toBe(false);
});

it('requires local approval and prevents invitation reuse and management through the dedicated listener', async () => {
  expect((await post('guardian/companions', { action: 'invite' }, token)).status).toBe(403);
  expect((await post('guardian/companions', { action: 'invite' }, info.adminToken)).status).toBe(403);
  const pending = await claim('Muse');
  expect((await call(pending.session, submit)).statusCode).toBe(401);
  expect((await local('reject', pending.id)).ok).toBe(true);
  expect((await pair(pending.session, { action: 'poll' })).status).toBe('rejected');
  expect((await local('approve', pending.id)).ok).toBe(false);
  for (const url of ['/api/guardian/companions', '/api/guardian', '/api/admin/grant', '/api/state', '/api/pair', '/ws/relay']) {
    expect((await restricted(url, info.adminToken, submit)).statusCode).toBe(404);
  }
  expect((await call(companionToken, submit)).statusCode).toBe(401);
});

it('separates owners with identical request IDs, persists only hashes and keeps revocation after restart', async () => {
  const a = await connect('Muse');
  const b = await connect('Agent 2');
  expect(a.token).not.toBe(b.token);
  expect(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).not.toContain(a.token);
  await call(a.token, submit);
  const query = { action: 'query', id: submit.id, owner: a.id };
  expect((await call(b.token, query)).statusCode).toBe(404);
  expect((await call(b.token, { ...query, action: 'supplement', reason: 'abc' })).statusCode).toBe(400);
  expect((await call(b.token, submit)).result.decision).toBe('approved');
  expect((await call(a.token, query)).result.decision).toBe('approved');
  expect((await call(b.token, { action: 'overview' })).ok).toBe(false);
  expect((await local('revoke', a.id)).ok).toBe(true);
  await app.stop();
  await start();
  expect((await call(a.token, query)).statusCode).toBe(401);
  expect((await call(b.token, query)).result.decision).toBe('approved');
  expect((await local('list')).active.some(p => p.id === a.id)).toBe(false);
});

it('invalidates expired invitations and sessions', async () => {
  const { vi } = await import('vitest');
  const s = await claim('Helper');
  const { prompt } = await local('invite');
  const secret = /Bearer ([A-Za-z0-9_-]{43})/.exec(prompt)[1];
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 181000);
  try {
    expect((await pair(secret, { action: 'claim', name: 'Late' })).statusCode).toBe(401);
    expect((await local('approve', s.id)).ok).toBe(false);
    expect((await pair(s.session, { action: 'poll' })).statusCode).toBe(401);
  } finally { clock.mockRestore(); }
});

it('rejects a revoked assistant before signing', async () => {
  const peer = await connect('Test');
  const devReq = await (await post('guardian', submit, token)).json();
  expect(devReq.result.canConfirm).toBe(true);
  await local('revoke', peer.id);
  expect((await call(peer.token, { action: 'confirm', id: submit.id })).statusCode).toBe(401);
  expect(app.store.state.tempGrants).toHaveLength(0);
  expect((await call(peer.token, submit)).statusCode).toBe(401);
  expect((await local('revoke', 'companion')).ok).toBe(true);
  expect((await post('companion', submit)).status).toBe(401);
});

it('only includes the configured Serve origin in a remote invitation', async () => {
  expect((await local('invite', undefined, true)).ok).toBe(false);
  const port = Number(new URL((await local('list')).localUrl).port);
  await app.stop();
  const remote = 'https://guardian.example.ts.net';
  fs.writeFileSync(path.join(dir, 'guardian.json'), JSON.stringify({ ...config, companionPort: port, tailscaleServeUrl: remote }));
  await start();
  const { prompt, localUrl } = await local('invite', undefined, true);
  expect(prompt).toContain(remote);
  expect(prompt).not.toContain('127.0.0.1');
  expect(prompt).not.toContain(info.adminToken);
  expect(localUrl).toBe('http://127.0.0.1:' + port);
  expect(localUrl).not.toBe(info.url);
  expect((await fetch(localUrl + '/health')).status).toBe(404);
});

it('pairs stateless HTTP MCP across a simulated Serve mapping with local consent and isolation', async () => {
  const { localUrl } = await local('list');
  const remote = 'https://box.test.ts.net';
  await app.stop();
  fs.writeFileSync(path.join(dir, 'guardian.json'), JSON.stringify({ ...config,
    companionPort: Number(new URL(localUrl).port), tailscaleServeUrl: remote }));
  await start();
  const realFetch = globalThis.fetch;
  const proxy = vi.spyOn(globalThis, 'fetch').mockImplementation((url, opts) =>
    realFetch(String(url).replace(remote, localUrl), opts));
  try {
    expect((await local('verify')).ok).toBe(true);
    const [, probe] = proxy.mock.calls.find(([url]) => url === remote + '/api/companion/check');
    expect(probe.redirect).toBe('error');
    expect(Object.keys(probe.headers)).toEqual(['X-Vigil-Probe']);
    expect((await realFetch(localUrl + '/api/companion/check', probe)).status).toBe(404);
    proxy.mockImplementation((url, opts) => String(url).startsWith(remote)
      ? Promise.resolve(new Response(null, { status: 204 })) : realFetch(url, opts));
    expect((await local('verify')).ok).toBe(false);
  } finally { proxy.mockRestore(); }
  const invite = async () => {
    const { prompt } = await local('invite', undefined, true, { transport: 'http-mcp', name: 'Cloud Agent' });
    expect(prompt).not.toContain(info.adminToken);
    const client = JSON.parse(prompt).mcpServers['vigil-companion'];
    expect(client.url).toBe(remote + '/mcp');
    return client.headers.Authorization.slice(7);
  };
  expect((await local('invite', undefined, true, { expectedRemote: 'https://different.test.ts.net' })).ok).toBe(false);
  let key = await invite();
  const rpc = (method, params) => restricted('/mcp', key, { jsonrpc: '2.0', id: 1, method, params });
  const tool = (args, name = 'vigil_request') => rpc('tools/call', { name, arguments: args });
  const read = async args => JSON.parse((await tool(args)).result.content[0].text);
  expect((await pair(key, { action: 'claim', name: 'other' })).statusCode).toBe(401);
  expect((await tool(submit)).statusCode).toBe(401);
  await rpc('initialize');
  await local('reject', (await local('list')).pending[0].id);
  expect((await rpc('initialize')).statusCode).toBe(401);
  key = await invite();
  await rpc('initialize');
  const expired = (await local('list')).pending[0];
  const time = vi.spyOn(Date, 'now').mockReturnValue(expired.expires + 1);
  try { expect((await local('approve', expired.id)).ok).toBe(false); }
  finally { time.mockRestore(); }
  expect((await rpc('initialize')).statusCode).toBe(401);
  key = await invite();
  const init = await rpc('initialize', { protocolVersion: '2025-06-18' });
  expect(init.result.protocolVersion).toBe('2025-06-18');
  await rpc('initialize');
  const pending = (await local('list')).pending;
  expect(pending).toHaveLength(1);
  expect((await read({ action: 'pair' })).code).toBe(pending[0].code);
  expect((await pair(key, { action: 'poll' })).statusCode).toBe(401);
  expect((await tool(submit)).result.isError).toBe(true);
  await local('approve', pending[0].id);
  expect((await rpc('tools/list')).result.tools.map(t => t.name)).toContain('vigil_request');
  const item = { action: 'add_goal', name: '整理资料', id: 'item1' };
  const receipt = await read(item);
  expect(receipt.goalId).toEqual(expect.any(String));
  await local('disable_goals', pending[0].id);
  expect((await tool(item)).result.isError).toBe(true);
  await local('enable_rules', pending[0].id);
  const { baseDigest } = await read({ action: 'rules' });
  const proposal = await read({ action: 'propose_rules', baseDigest, patch: { dailyLimitMinutes: 32 }, reason: '学习' });
  expect(proposal.status).toBe('pending');
  expect((await read({ action: 'dismiss_rules', id: proposal.id })).status).toBe('withdrawn');
  expect((await tool(submit, 'sign')).result.isError).toBe(true);
  expect((await tool({ action: 'overview' })).result.isError).toBe(true);
  expect((await fetch(localUrl + '/mcp')).status).toBe(405);
  const notify = body => fetch(localUrl + '/mcp', { method: 'POST',
    headers: { Authorization: 'Bearer ' + key }, body: JSON.stringify({ jsonrpc: '2.0', ...body }) });
  expect((await notify({ method: 'notifications/initialized' })).status).toBe(202);
  expect((await notify({ method: 'tools/call', params: { name: 'vigil_request', arguments: submit } })).status).toBe(400);
  expect((await read(submit)).decision).toBe('approved');
  const query = { action: 'query', id: submit.id };
  expect((await call((await connect('Other')).token, query)).statusCode).toBe(404);
  expect(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).not.toContain(key);
  await app.stop();
  await start();
  expect((await read(query)).decision).toBe('approved');
  await local('revoke', pending[0].id);
  expect((await tool(query)).statusCode).toBe(401);
});

it('answers offline, requires a fresh executor sample, and rechecks it before signing', async () => {
  await app.stop();
  fs.writeFileSync(path.join(dir, 'guardian.json'), JSON.stringify({ ...config, backgroundService: true }));
  await start();
  const sample = () => post('heartbeat', {
    desktopWatcherReady: true, sampleEpoch: Math.floor(Date.now() / 1000),
    policyDigest: app.store.state.signedPolicy.digest,
    usageSeconds: { date: app.store.state.usage.date, groupSeconds: {}, legacySeconds: 0 },
  }, token);
  expect((await ask()).decision).toBe('need_info');
  await sample();
  expect((await ask({ action: 'supplement', id: submit.id, reason: '重新同步' })).decision).toBe('approved');
  await post('heartbeat', { desktopWatcherReady: false }, token);
  expect((await ask({ ...submit, id: 'stale-1' })).decision).toBe('need_info');
  expect((await post('companion', { action: 'confirm', id: 'stale-1' })).status).toBe(409);
  await sample();
  expect((await ask({ ...submit, id: 'fresh' })).decision).toBe('approved');
  await app.stop();
  await start();
  expect((await ask({ action: 'query', id: 'fresh' })).minutes).toBe(5);
  expect((await ask({ ...submit, id: 'after' })).decision).toBe('need_info');
});

it('blocks /api/recovery/*, allows /api/focus/complete, and hardens legacy /api/companion', async () => {
  expect((await post('recovery/challenge', {}, token)).status).toBe(403);
  const taskName = Array(32).fill('题'.repeat(500)).join('、');
  const focusRes = await post('focus/complete', { minutes: 25, taskName }, token);
  expect(focusRes.status).toBe(200);
  const focusData = await focusRes.json();
  const truncatedTaskName = taskName.slice(0, 80);
  expect(truncatedTaskName.length).toBe(80);
  expect(focusData.snapshot.sessions.some(s => s.taskName === truncatedTaskName && s.minutes === 25)).toBe(true);

  const originRes = await fetch(info.url + '/api/companion', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + companionToken, Origin: 'http://localhost:4173' },
    body: JSON.stringify(submit),
  });
  expect(originRes.status).toBe(401);
  expect(originRes.headers.get('cache-control')).toBe('no-store');

  const bigRes = await fetch(info.url + '/api/companion', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + companionToken },
    body: JSON.stringify({ ...submit, reason: 'x'.repeat(9000) }),
  });
  expect(bigRes.status).toBe(413);

  const okRes = await post('companion', submit);
  expect(okRes.status).toBe(200);
  expect(okRes.headers.get('cache-control')).toBe('no-store');
});

it('evaluates whitelist/shared-pool and patterns-only apps, and preserves emergencyDecisionToken on first activation', async () => {
  // Whitelist (focus_study): non-allowed app is restricted and can be granted directly; allowed/browser apps are rejected
  app.store.resignPolicy('whitelist', '', 'sign', createFocusStudyPolicy('PA'));
  expect((await ask({ ...submit, id: 'wl01', app: 'discord', minutes: 2 })).decision).toBe('approved');
  // Assistants may request targets outside the current rule lists; browsers stay protected.
  expect((await post('companion', { ...submit, id: 'wl02', app: 'code', minutes: 2 })).status).toBe(200);
  expect((await post('companion', { ...submit, id: 'wl03', app: 'chrome', minutes: 2 })).status).toBe(400);

  // Blacklist patterns-only (no appGroups): matched pattern can be granted
  app.store.resignPolicy('patterns', '', 'sign', createLightBlacklistPolicy('PA', { blockedApps: ['dota2'], createAppGroup: false }));
  expect((await ask({ ...submit, id: 'pat01', app: 'dota2', minutes: 2 })).decision).toBe('approved');

  // First activation preserves emergencyDecisionToken
  await app.stop();
  const statePath = path.join(dir, 'state.json');
  const saved = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  saved.guardianEnabled = false;
  saved.emergency = { phase: 'approved', requestId: 'EMG-1', startedAt: Date.now() - 5000, waitEndsAt: Date.now(), releaseEndsAt: Date.now() + 60000, reason: 'urgent' };
  saved.emergencyDecisionToken = 'emergency1:EMG-1:approve:9999999999:sig';
  fs.writeFileSync(statePath, JSON.stringify(saved, null, 2));
  await start();
  expect(app.store.state.emergency.requestId).toBe('EMG-1');
  expect(app.store.state.emergencyDecisionToken).toBe('emergency1:EMG-1:approve:9999999999:sig');
});

it('disables the companion listener, invitations and legacy bearer without disabling device requests', async () => {
  await app.stop();
  fs.writeFileSync(path.join(dir, 'guardian.json'), JSON.stringify({...config, companionEnabled:false}));
  await start();
  const state = await local('list');
  expect(state.enabled).toBe(false);
  expect(state.localUrl).toBeUndefined();
  expect((await local('invite')).prompt).toBeUndefined();
  expect((await post('companion', submit)).status).toBe(403);
  expect((await post('guardian', submit, token)).status).toBe(200);
});

it('matches the same group, pattern and whitelist targets across application surfaces', async () => {
  const { guardianEligible } = await import('./policy.mjs');
  const base = {mode:'blacklist', appGroups:[{apps:['Steam.exe']}], patterns:['example'], blockedApps:[]};
  expect(guardianEligible(base,'steam')).toBe(true);
  expect(guardianEligible(base,'example.exe')).toBe(true);
  expect(guardianEligible(base,'other')).toBe(false);
  const white = {...base,mode:'whitelist',allowed:['editor']};
  expect(guardianEligible(white,'editor.exe')).toBe(false);
  expect(guardianEligible(white,'chrome')).toBe(false);
  expect(guardianEligible(white,'other')).toBe(true);
  expect(guardianEligible(white,'../other')).toBe(false);
  const browsers = {
    mode: 'blacklist',
    appGroups: [{ id: 'browsers', apps: ['firefox'] }],
    patterns: ['chrome'],
    blockedApps: ['msedge'],
    allowed: [],
  };
  for (const browser of ['firefox', 'chrome', 'msedge']) {
    expect(guardianEligible(browsers, browser)).toBe(false);
  }
  expect(guardianEligible(browsers, 'steam')).toBe(false);
});

it('keeps a new minimal Guardian configuration private without legacy companion options', async () => {
  const { createCompanions } = await import('./companion.mjs');
  const peers = createCompanions(app.store, {}, () => { throw new Error('unexpected dispatch'); });
  expect(peers.manage({ action: 'list' }).enabled).toBe(false);
  expect(() => peers.dispatch(submit, companionToken, true)).toThrow('未开启外部助手');
});

it('resumes an owner-only query and returns a grant deadline without the license', async () => {
  const a = await connect('大肥鱼');
  const b = await connect('Muse');
  const issued = (await call(a.token, submit)).result;
  expect(issued.decision).toBe('approved');
  const query = { action: 'query', id: submit.id };
  expect((await call(b.token, query)).statusCode).toBe(404);
  const result = (await call(a.token, query)).result;
  expect(result.grantUntil).toBeGreaterThan(Date.now());
  expect(JSON.stringify(result)).not.toContain('temp1:');
});

it('distinguishes matching ids, supplement deadlines, signed windows and deduplicated usage', async () => {
  const peer = await connect('Muse');
  await call(peer.token, submit);
  const device = async body => (await post('guardian', body, token)).json();
  const first = await device(submit);
  expect(first.result.supplementUntil).toBe(first.history[0].expires);
  expect(first.history[1].source).toContain('Muse');
  expect(first.history[1].key).not.toBe(first.history[0].key);
  await device({action:'supplement',id:submit.id,reason:'数学'});
  await ask({ action: 'confirm', id: submit.id, minutes: 2 });
  const row = (await device({action:'overview'})).history[0];
  expect(row.grantId).toBe(app.store.state.tempGrants.at(-1).id);
  expect(row.decidedAt).toBeGreaterThanOrEqual(row.createdAt);
  expect(row.grantUntil).toBeLessThan(row.expires);
  for (const seconds of [4,4,3,6,500]) await post('heartbeat', {
    desktopWatcherReady:true,sampleEpoch:Math.floor(Date.now()/1000),policyDigest:app.store.state.signedPolicy.digest,
    usageSeconds:{date:app.store.state.usage.date,groupSeconds:{},legacySeconds:0},
    tempUsage:[{id:row.grantId,session:'c'.repeat(24),seconds}],
  },token);
  const overview = await device({action:'overview'});
  expect(overview.history[0].observedSeconds).toBe(6);
  expect(overview.unlimited).toBe(true);
  expect(overview.history[1].observedSeconds).toBeUndefined();
});

it('refuses to start the restricted MCP adapter with only admin credentials', async () => {
  const child = spawn(process.execPath, ['server/companion-mcp.mjs'], {
    env: { VIGIL_SERVER_URL: info.url, VIGIL_ADMIN_TOKEN: info.adminToken },
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stdin.end('{"id":1,"method":"tools/list"}\n');
  expect(await new Promise(resolve => child.on('close', resolve))).toBe(1);
  expect(output).toBe('');
});

it('pairs an MCP-only external assistant in memory with human approval before any request', async () => {
  const { createInterface } = await import('node:readline');
  const response = await fetch(info.url + '/api/guardian/companions', {
    method:'POST', headers:{Authorization:'Bearer '+info.adminToken,'X-Device-Token':token},
    body:JSON.stringify({action:'invite',transport:'mcp',name:'大肥鱼'}),
  });
  const {prompt,localUrl} = await response.json();
  const {args,env} = JSON.parse(prompt).mcpServers['vigil-companion'];
  const invitation = env.VIGIL_COMPANION_INVITE;
  expect(env.VIGIL_SERVER_URL).toBe(localUrl);
  expect(prompt).not.toContain(info.adminToken);
  const child = spawn(process.execPath, args, {env});
  const lines = createInterface({ input:child.stdout })[Symbol.asyncIterator]();
  let id=0;
  async function rpc(name, input = submit) {
    child.stdin.write(JSON.stringify({ jsonrpc:'2.0',id:++id,method:name?'tools/call':'tools/list',
      params:{name,arguments:input} })+'\n');
    const {value} = await lines.next();
    expect(value).not.toContain(invitation);
    expect(value).not.toContain('temp1:');
    expect(value).not.toContain('session');
    return JSON.parse(value).result;
  }
  try {
    expect((await rpc()).tools.map(t=>t.name)).toEqual(['vigil_request']);
    expect((await rpc('vigil_grant')).isError).toBe(true);
    const pairing = await rpc('vigil_request');
    expect(pairing.isError, 'MCP pairing failed on loopback port ' + new URL(localUrl).port).not.toBe(true);
    const claim = JSON.parse(pairing.content[0].text);
    const pending = (await local('list')).pending[0];
    expect(claim.code).toEqual(pending.code);
    expect(pending.name).toBe('大肥鱼');
    await local('approve',pending.id);
    const outcome = JSON.parse((await rpc('vigil_request')).content[0].text);
    expect(outcome.result.decision).toBe('approved');
    await local('enable_rules', pending.id);
    const readRules = async input => JSON.parse((await rpc('vigil_request', input)).content[0].text).result;
    const batch = { action:'add_goal', id:'list1', items:[...Array(20).fill('读'.repeat(500)), {name:'复习', children:['单词'], start:'2027-01-01T09:00', end:'2027-01-01T09:30', remind:15}] };
    const receipt = await readRules(batch);
    expect(receipt.goalIds).toHaveLength(21);
    expect(await readRules(batch)).toEqual(receipt);
    expect(app.store.state.goalInbox.events.at(-1).rows[1]).toEqual({name:'单词', parent:0});
    const { goalId } = await readRules({ action: 'add_goal', id: 'item1', name: '复习' });
    const listed = await readRules({ action: 'list_goals' });
    expect(listed.synced).toBe(false);
    expect(listed.pending).toContainEqual({ requestId: 'item1', action: 'add_goal', goalId, name: '复习' });
    const appended = await readRules({ action: 'append_goal', id: 'item3', goalId, baseRevision: 1, name: '补充' });
    expect(appended.itemIds).toHaveLength(1);
    expect((await readRules({ action: 'move_goal', id: 'item4', goalId: appended.itemIds[0], baseRevision: 1,
      targetGoalId: goalId, targetRevision: 1 })).targetGoalId).toBe(goalId);
    expect((await readRules({ action: 'delete_goal', id: 'item5', goalId: appended.itemIds[0], baseRevision: 1 })).goalId)
      .toBe(appended.itemIds[0]);
    expect((await readRules({ action: 'rename_goal', baseRevision: 1, goalId, id: 'item2', name: '复习数学' })).goalId).toBe(goalId);
    await local('goal_versions', undefined, false, { rows: [
      { goalId, rootId: goalId, revision: 1, missingTime: false, name: '复习数学', owner: pending.id },
    ] });
    expect(await readRules({
      action: 'set_goal_expectation', id: 'item6', goalId, baseRevision: 1,
      expectedApps: ['code'], expectedAppGroupId: 'guarded-apps', expectedDomains: ['https://www.MOOC.example/a'],
    })).toEqual({ status: 'accepted', id: 'item6', goalId });
    expect(app.store.state.goalInbox.events.at(-1)).toMatchObject({
      action: 'set_goal_expectation', goalId, baseRevision: 1,
      expectedApps: ['code'], expectedAppGroupId: 'guarded-apps', expectedDomains: ['mooc.example'],
    });
    const { baseDigest } = await readRules({ action: 'rules' });
    const proposal = await readRules({ action: 'propose_rules', baseDigest, patch: { dailyLimitMinutes: 15 }, reason: '讨论' });
    expect(proposal.status).toBe('pending');
    expect((await readRules({ action: 'dismiss_rules', id: proposal.id })).status).toBe('withdrawn');
    await local('revoke',pending.id);
    expect((await rpc('vigil_request')).isError).toBe(true);
  } finally { child.stdin.end(); }
});

it('pairs across short-lived harnesses without requesting time and checks revocation on reconnect', async () => {
  const response = await fetch(info.url + '/api/guardian/companions', {
    method: 'POST', headers:{Authorization:'Bearer '+info.adminToken,'X-Device-Token':token},
    body: JSON.stringify({action:'invite',transport:'mcp',name:'Claude Code',remember:true}),
  });
  const { prompt } = await response.json();
  const {args,env} = JSON.parse(prompt).mcpServers['vigil-companion'];
  expect(env.VIGIL_COMPANION_PROFILE_KEY).toHaveLength(43);
  async function invoke(input) {
    const child = spawn(process.execPath,args,{env:{...env,HOME:dir,USERPROFILE:dir}});
    let raw='';
    child.stdout.on('data', chunk=>{ raw+=chunk; });
    child.stdin.end(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',
      params:{name:'vigil_request',arguments:input}})+'\n');
    expect(await new Promise(resolve=>child.on('close',resolve))).toBe(0);
    expect(raw).not.toContain(env.VIGIL_COMPANION_PROFILE_KEY);
    expect(raw).not.toContain(env.VIGIL_COMPANION_INVITE);
    const result = JSON.parse(raw).result;
    return result.isError ? result : JSON.parse(result.content[0].text);
  }
  const claim = await invoke({action:'pair'});
  const pending = (await local('list')).pending[0];
  expect(claim.code).toBe(pending.code);
  expect((await invoke({action:'pair'})).code).toBe(claim.code);
  await local('approve',pending.id);
  expect(await invoke({action:'pair'})).toEqual({status:'paired',name:'Claude Code'});
  expect((await invoke(submit)).result.decision).toBe('approved');
  expect((await invoke({action:'query',id:submit.id})).result.grantUntil).toBeGreaterThan(Date.now());
  await local('revoke',pending.id);
  expect((await invoke({action:'pair'})).isError).toBe(true);
  expect((await invoke(submit)).isError).toBe(true);
}, 20000);

it('runs a headless heartbeat adapter that pairs, restores from its profile and exits when revoked', async () => {
  const response = await fetch(info.url + '/api/guardian/companions', {
    method: 'POST', headers: { Authorization: 'Bearer ' + info.adminToken, 'X-Device-Token': token },
    body: JSON.stringify({ action: 'invite', transport: 'mcp', name: 'Muse', remember: true }),
  });
  const { prompt } = await response.json();
  const { args, env } = JSON.parse(prompt).mcpServers['vigil-companion'];
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-headless-profile-'));
  const spawnBeat = (childEnv) => {
    const child = spawn(process.execPath, [args[0], '--heartbeat'], { env: childEnv });
    let output = '';
    let errors = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { errors += chunk; });
    return { child, output: () => output, errors: () => errors };
  };
  const first = spawnBeat({
    ...env, HOME: dir, USERPROFILE: dir, VIGIL_COMPANION_PROFILE_DIR: profileDir,
  });
  let second;
  try {
    await expect.poll(() => /(\d{6})/.exec(first.output())?.[1], { timeout: 5000 }).toMatch(/^\d{6}$/);
    const code = /(\d{6})/.exec(first.output())[1];
    expect(first.output()).toContain('核对并确认');
    expect(first.output()).not.toContain(env.VIGIL_COMPANION_INVITE);
    const pending = (await local('list')).pending[0];
    expect(pending.name).toBe('Muse');
    expect(pending.code).toBe(code);
    expect(fs.readdirSync(profileDir)).toHaveLength(1);
    await local('approve', pending.id);
    const seen = () => local('list').then(body => body.active.find(a => a.id === pending.id)?.lastSeen);
    await expect.poll(seen, { timeout: 9000 }).toBeGreaterThan(0);
    const firstSeen = await seen();
    await expect.poll(async () => (await seen()) > firstSeen, { timeout: 12000 }).toBe(true);
    const firstExit = new Promise(resolve => first.child.once('exit', resolve));
    first.child.kill('SIGTERM');
    expect([0, null]).toContain(await firstExit);

    // A freshly rebuilt instance has an empty local profile and may still carry the
    // already-consumed invitation in its config. The recovery key alone must resume
    // heartbeats without touching local files or re-pairing.
    second = spawnBeat({
      VIGIL_SERVER_URL: env.VIGIL_SERVER_URL,
      VIGIL_COMPANION_NAME: env.VIGIL_COMPANION_NAME,
      VIGIL_COMPANION_PROFILE_KEY: env.VIGIL_COMPANION_PROFILE_KEY,
      VIGIL_COMPANION_PROFILE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-empty-profile-')),
      VIGIL_COMPANION_INVITE: env.VIGIL_COMPANION_INVITE,
      INVOCATION_ID: 'test-systemd-invocation',
      HOME: dir, USERPROFILE: dir,
    });
    const beforeRestart = await seen();
    await expect.poll(async () => (await seen()) > beforeRestart, { timeout: 9000 }).toBe(true);
    expect(second.output()).toBe('');
    expect(second.errors()).not.toContain(env.VIGIL_COMPANION_PROFILE_KEY);
    expect(second.errors().trim()).toMatch(/^(?:\[vigil\] 应急事件推送暂时不可用（未授权应急审批 \(HTTP 403\)），将继续重试。)?$/);

    const secondExit = new Promise(resolve => second.child.once('exit', resolve));
    await local('revoke', pending.id);
    const exitInfo = await secondExit;
    expect(exitInfo).toBe(1);
    expect(second.errors()).toContain('配对凭证已失效或被撤销');
  } finally {
    for (const child of [first?.child, second?.child]) {
      if (child && child.exitCode === null && !child.killed) child.kill('SIGKILL');
    }
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
}, 20000);

it('bounds outstanding device requests, preserves deadlines and releases expired slots', async () => {
  const device = async body => (await post('guardian', body, token)).json();
  const first = (await device(submit)).result;
  for (const id of ['next1', 'next2', 'next3']) await device({ ...submit, id });
  const extra = { ...submit, id: 'next4' };
  expect((await post('guardian', extra, token)).status).toBe(429);
  expect((await device(submit)).result.confirmExpiresAt).toBe(first.confirmExpiresAt);
  expect((await device({ action: 'supplement', id: submit.id, reason: '课程' })).result.confirmExpiresAt).toBe(first.confirmExpiresAt);
  Object.assign(app.store.state.guardianRequests[0], { expires: 1, confirmExpiresAt: 1 });
  expect((await post('companion', { action: 'confirm', id: submit.id })).status).toBe(409);
  expect((await device(extra)).result.canConfirm).toBe(true);
});

it('lists eligible targets and directly approves restricted website domain grants while rejecting browsers', async () => {
  await start();
  const basePolicy = app.store.state.policy;
  app.store.state.policy = {
    ...basePolicy,
    mode: 'blacklist',
    allowedDomains: ['github.com'],
    blockedDomains: ['bilibili.com'],
  };
  app.store.resignPolicy('test-domain-policy', '');

  const listed = await ask({ action: 'targets' });
  expect(listed.mode).toBe('blacklist');
  expect(listed.apps).toContain('steam');
  expect(listed.domains).toContain('bilibili.com');
  expect(listed.remaining).toBe(1440);
  expect(listed).toMatchObject({ dailyMinutes: 0, unlimited: true, minMinutes: 1, maxMinutes: 1440 });

  // Browser process is still rejected
  const badBrowser = await post('companion', {
    action: 'submit', id: 'dom-browser-1', app: 'firefox', minutes: 5, reason: '查资料',
  });
  expect(badBrowser.status).toBe(400);

  // Assistant-originated requests may target domains outside the current rule lists and issue directly
  const outOfRuleDomain = await post('companion', {
    action: 'submit', id: 'dom-allowed-1', domain: 'github.com', minutes: 5, reason: '查代码',
  });
  expect(outOfRuleDomain.status).toBe(200);
  expect((await outOfRuleDomain.json()).result.decision).toBe('approved');

  // Restricted domain is approved directly and issues a signed kind='domain' temp1 grant
  const approved = await ask({
    action: 'submit', id: 'dom-bili-1', domain: 'https://www.bilibili.com/video/BV123', minutes: 5, reason: '看课程视频',
  });
  expect(approved.decision).toBe('approved');
  expect(approved.minutes).toBe(5);
  expect(approved.grantUntil).toBeGreaterThan(Date.now());
  const domainGrant = app.store.state.tempGrants.find((g) => g.kind === 'domain' && g.targets.includes('bilibili.com'));
  expect(domainGrant).toBeTruthy();
  expect(domainGrant.token).toContain(':domain:bilibili.com:');
});

it('lets assistants directly grant targets outside rule lists while keeping protected and device boundaries', async () => {
  const basePolicy = app.store.state.policy;
  app.store.state.policy = {
    ...basePolicy, mode: 'blacklist', allowedDomains: ['github.com'], blockedDomains: [],
    assistantDomains: ['assistant.example'],
  };
  app.store.resignPolicy('rule-out-policy', '');

  // Rule-out app and domain are directly granted by the external assistant.
  const appReq = await ask({ ...submit, id: 'flex-app-1', app: 'spotify', minutes: 2, reason: '整理歌单' });
  expect(appReq).toMatchObject({ decision: 'approved', minutes: 2 });
  expect(appReq.report).toMatchObject({ unlimited: true, maxMinutes: 1440, remaining: 1440 });
  const domReq = await ask({ action: 'submit', id: 'flex-dom-1', domain: 'example.org', minutes: 2, reason: '查资料' });
  expect(domReq).toMatchObject({ decision: 'approved', minutes: 2 });

  for (const fields of [
    { app: 'chrome' }, { app: 'msedge' }, { app: 'explorer' }, { app: 'taskmgr' },
    { domain: 'localhost' }, { domain: '127.0.0.1' }, { domain: 'assistant.example' }, { domain: 'bad domain' },
  ]) {
    const base = 'domain' in fields
      ? { action: 'submit', id: 'flex-bad', minutes: 2, reason: '查资料' }
      : { ...submit, id: 'flex-bad' };
    expect((await post('companion', { ...base, ...fields })).status).toBe(400);
  }

  // Device-originated requests keep the original rule-only eligibility.
  const device = await post('guardian', { ...submit, id: 'dev-flex-1', app: 'spotify', minutes: 2, reason: '查资料' }, token);
  expect(device.status).toBe(400);
  const deviceDomain = await post('guardian', { action: 'submit', id: 'dev-flex-2', domain: 'example.org', minutes: 2, reason: '查资料' }, token);
  expect(deviceDomain.status).toBe(400);
});

it('allows custom 1-1440 durations without a daily extra cap and supports revoke_grant', async () => {
  const targets = await ask({ action: 'targets' });
  expect(targets).toMatchObject({ dailyMinutes: 0, unlimited: true, minMinutes: 1, maxMinutes: 1440, remaining: 1440 });
  const overview = await (await post('guardian', { action: 'overview' }, token)).json();
  expect(overview).toMatchObject({ daily: 0, unlimited: true, maxMinutes: 1440, remaining: 1440 });

  const longReq = await ask({ ...submit, id: 'long-1', app: 'spotify', minutes: 600, reason: '整理项目' });
  expect(longReq).toMatchObject({ decision: 'approved', minutes: 600 });
  expect(longReq.grantId).toBeTruthy();
  const longDom = await ask({ action: 'submit', id: 'long-2', domain: 'example.org', minutes: 1440, reason: '长期项目' });
  expect(longDom).toMatchObject({ decision: 'approved', minutes: 1440 });

  for (const [id, minutes] of [['badm0', 0], ['badm1', -1], ['badm2', 1441], ['badm3', 1.5]]) {
    expect((await post('companion', { ...submit, id, minutes })).status).toBe(400);
  }

  // Device cannot revoke; assistant can revoke active grant by id or grantId, and duplicate revoke fails with 409.
  expect((await post('guardian', { action: 'revoke_grant', id: 'long-1' }, token)).status).toBe(403);
  const revoked = await ask({ action: 'revoke_grant', id: 'long-1', reason: '任务完成' });
  expect(revoked).toMatchObject({ action: 'revoke_grant', id: 'long-1', revoked: true, reason: '任务完成' });
  expect(app.store.state.tempGrants.some((g) => g.id === longReq.grantId)).toBe(false);
  expect((await post('companion', { action: 'revoke_grant', id: 'long-1' })).status).toBe(409);
  expect((await post('companion', { action: 'revoke_grant', id: 'non-existent' })).status).toBe(404);
  const revokedByGrantId = await ask({ action: 'revoke_grant', id: longDom.grantId });
  expect(revokedByGrantId).toMatchObject({ action: 'revoke_grant', id: 'long-2', grantId: longDom.grantId, revoked: true });
});

it('supports autonomous rule adjustment (auto) while preserving collab and legacy upgrade safety', async () => {
  const peer = await connect('AutoAgent');
  // Normal pairing defaults to ruleScope: 'auto'
  expect((await local('list')).active.find(p => p.id === peer.id)).toMatchObject({ rules: true, ruleScope: 'auto' });
  const initial = (await call(peer.token, { action: 'rules' })).result;
  expect(initial.ruleScope).toBe('auto');
  expect(initial.autoApply).toBe(true);
  const autoApplied = (await call(peer.token, {
    action: 'propose_rules',
    baseDigest: initial.baseDigest,
    patch: { dailyLimitMinutes: 42, title: '专注中', message: '完成这节再休息' },
    reason: '按今日节奏微调',
  })).result;
  expect(autoApplied).toMatchObject({ status: 'applied', autoApplied: true });
  expect(app.store.state.policy).toMatchObject({ dailyLimitMinutes: 42, title: '专注中', message: '完成这节再休息' });
  // Stale baseDigest or invalid schema still fails closed in auto mode.
  expect((await call(peer.token, {
    action: 'propose_rules', baseDigest: initial.baseDigest, patch: { dailyLimitMinutes: 50 }, reason: '过期',
  })).statusCode).toBe(409);
  const latest = (await call(peer.token, { action: 'rules' })).result;
  expect((await call(peer.token, {
    action: 'propose_rules', baseDigest: latest.baseDigest, patch: { title: '' }, reason: '无效',
  })).statusCode).toBe(400);

  // Switching to collab requires device confirmation again.
  await local('enable_rules', peer.id);
  expect((await call(peer.token, { action: 'rules' })).result.ruleScope).toBe('collab');
  const pendingProp = (await call(peer.token, {
    action: 'propose_rules', baseDigest: latest.baseDigest, patch: { dailyLimitMinutes: 55 }, reason: '协作',
  })).result;
  expect(pendingProp.status).toBe('pending');
  expect(app.store.state.policy.dailyLimitMinutes).toBe(42);

  // Legacy peer with rules: true and no ruleScope stays on collab (never silently escalates).
  const storedPeer = app.store.state.companionPeers.find(p => p.id === peer.id);
  delete storedPeer.ruleScope;
  storedPeer.rules = true;
  expect((await call(peer.token, { action: 'rules' })).result.ruleScope).toBe('collab');
  expect((await call(peer.token, { action: 'discover' })).result.permissions).toMatchObject({ rules: true, ruleScope: 'collab' });

  // Tampered/unrecognized non-undefined ruleScope fails closed to 'off' in both rules and discover.
  storedPeer.ruleScope = 'superadmin';
  expect((await call(peer.token, { action: 'rules' })).statusCode).toBe(403);
  const tamperedDiscover = (await call(peer.token, { action: 'discover' })).result;
  expect(tamperedDiscover.permissions).toMatchObject({ rules: false, ruleScope: 'off' });
  expect(tamperedDiscover.tools.map(t => t.name)).not.toContain('vigil_rules');

  // Switching back to auto via enable_auto_rules works and updates discover().
  await local('enable_auto_rules', peer.id);
  expect((await call(peer.token, { action: 'discover' })).result.permissions).toMatchObject({ rules: true, ruleScope: 'auto' });

  // Switching to off denies access.
  await local('disable_rules', peer.id);
  expect((await call(peer.token, { action: 'rules' })).statusCode).toBe(403);

  // Invalid ruleScope on approve is rejected (400).
  const pendingClaim = await claim('InvalidRuleScope');
  expect((await local('approve', pendingClaim.id, false, { ruleScope: 'invalid' })).ok).toBe(false);
  await local('reject', pendingClaim.id);
});

it('enforces revoke_grant isolation, id precedence, revocation (401), and HTTP MCP / stdio MCP parity', async () => {
  const peerA = await connect('RevokeA');
  const peerB = await connect('RevokeB');

  // Device and PeerA both use the same request id 'shared-rev-1'; PeerA revokes its own grant, not the device's.
  const devSub = await (await post('guardian', { ...submit, id: 'shared-rev-1', minutes: 10 }, token)).json();
  expect(devSub.result.decision).toBe('need_info');
  const devConfirm = await call(peerB.token, { action: 'confirm', id: 'shared-rev-1', minutes: 10 });
  expect(devConfirm.result.decision).toBe('approved');
  const peerASub = await call(peerA.token, { ...submit, id: 'shared-rev-1', minutes: 15 });
  expect(peerASub.result.decision).toBe('approved');
  expect(peerASub.result.grantId).not.toBe(devConfirm.result.grantId);

  // PeerB cannot revoke PeerA's grant by grantId (404), and empty id is rejected (400).
  expect((await call(peerB.token, { action: 'revoke_grant', id: peerASub.result.grantId })).statusCode).toBe(404);
  expect((await call(peerA.token, { action: 'revoke_grant', id: '   ' })).statusCode).toBe(400);

  // PeerA revoking 'shared-rev-1' targets PeerA's own grant, leaving the device grant intact.
  const revokedA = await call(peerA.token, { action: 'revoke_grant', id: 'shared-rev-1', reason: '自己收回' });
  expect(revokedA.statusCode).toBe(200);
  expect(revokedA.result.grantId).toBe(peerASub.result.grantId);
  expect(app.store.state.tempGrants.some(g => g.id === devConfirm.result.grantId)).toBe(true);

  // PeerB can revoke the device-originated grant by grantId.
  const revokedDev = await call(peerB.token, { action: 'revoke_grant', id: devConfirm.result.grantId });
  expect(revokedDev.statusCode).toBe(200);
  expect(app.store.state.tempGrants.some(g => g.id === devConfirm.result.grantId)).toBe(false);

  // Revoked companion credential receives 401 on revoke_grant.
  const freshGrant = await call(peerA.token, { ...submit, id: 'rev-401-1', minutes: 10 });
  expect(freshGrant.result.decision).toBe('approved');
  await local('revoke', peerA.id);
  expect((await call(peerA.token, { action: 'revoke_grant', id: 'rev-401-1' })).statusCode).toBe(401);

  // intersectTools preserves ruleScope and revoke_grant.
  const { discover, intersectTools } = await import('./assistant-discovery.mjs');
  const summary = discover({ paired: true, scope: 'own', rules: true, ruleScope: 'auto', emergency: false, desktop: false });
  const tools = intersectTools(summary);
  expect(tools.map(t => t.name)).toContain('vigil_revoke_grant');
  expect(tools.map(t => t.name)).toContain('vigil_rules');
});

it('exposes editable rule schema and accepts title and message adjustments', async () => {
  const peer = await connect('Muse');
  await local('enable_rules', peer.id);
  const read = (await call(peer.token, { action: 'rules' })).result;
  expect(Object.keys(read.schema).sort()).toEqual([...ruleFields].sort());
  expect(read.schema.title).toMatchObject({ type: 'string', minLength: 1, maxLength: 120 });
  expect(read.schema.message).toMatchObject({ type: 'string', minLength: 1, maxLength: 500 });
  expect(read.rules).toHaveProperty('title');
  expect(read.rules).toHaveProperty('message');
  const propose = patch => call(peer.token, { action: 'propose_rules', baseDigest: read.baseDigest, patch, reason: '课程需要' });
  for (const patch of [{ title: '' }, { title: 'x'.repeat(121) }, { title: 'a\nb' }, { message: 'x'.repeat(501) }]) {
    expect((await propose(patch)).ok).toBe(false);
  }
  const proposal = await propose({ title: '学习提醒', message: '先完成当前步骤' });
  expect(proposal.result.changes).toEqual(['拦截页标题 · 已暂缓打开 → 学习提醒', '拦截页提示 ·  → 先完成当前步骤']);
  const applied = await deviceRules({ action: 'approve_rules', id: proposal.result.id, peerId: peer.id });
  expect(applied.ok).toBe(true);
  expect(app.store.state.policy).toMatchObject({ title: '学习提醒', message: '先完成当前步骤' });
});

it('lets a paired external companion query a device-originated request and inspect its report before confirm', async () => {
  const peer = await connect('Muse');
  const submitted = (await (await post('guardian', { action: 'submit', id: 'dev-req-1', app: 'steam', minutes: 10, reason: '放松一下' }, token)).json()).result;
  expect(submitted.decision).toBe('need_info');
  expect(submitted.canConfirm).toBe(true);

  const queried = await call(peer.token, { action: 'query', id: 'dev-req-1' });
  expect(queried.statusCode).toBe(200);
  expect(queried.result.decision).toBe('need_info');
  expect(queried.result.canConfirm).toBe(true);
  expect(queried.result.app).toBe('steam');
  expect(queried.result.requested).toBe(10);
  expect(queried.result.source).toBe('device');
  expect(queried.result.report).toBeTruthy();
  expect(queried.result.report.unlimited).toBe(true);
  expect(queried.result.report.remaining).toBe(1440);

  const confirmed = await call(peer.token, { action: 'confirm', id: 'dev-req-1', minutes: 5, reason: '核对报告后放行' });
  expect(confirmed.statusCode).toBe(200);
  expect(confirmed.result.decision).toBe('approved');
  expect(confirmed.result.minutes).toBe(5);
});

it('requires explicit companion permission and a separate receipt before starting the clock', async () => {
  const peer = await connect('Emergency');
  const inbox = {action:'emergency_inbox'};
  await local('disable_emergency', peer.id);
  expect((await call(peer.token,inbox)).statusCode).toBe(403);
  await local('enable_emergency',peer.id);
  expect((await post('emergency/start',{target:'chrome.exe'},token)).status).toBe(400);
  expect((await post('emergency/start',{target:'steam.exe'},token)).status).toBe(200);
  const {requestId,target,waitEndsAt,receivedAt} = (await call(peer.token,inbox)).result;
  expect(waitEndsAt).toBe(0);
  expect(receivedAt).toBe(0);
  const receipt = {action:'emergency_decide',requestId,target,decision:'receive'};
  expect((await call(peer.token,{...receipt,target:'other.exe'})).statusCode).toBe(409);
  const end = (await call(peer.token,receipt)).result.waitEndsAt;
  expect(end).toBe(app.store.state.emergency.receivedAt+60000);
  const received = (await call(peer.token,inbox)).result;
  expect(received.receivedAt).toBe(app.store.state.emergency.receivedAt);
  expect(received.receivedAt).toBeGreaterThan(0);
  expect((await call(peer.token,receipt)).statusCode).toBe(409);
  expect(app.store.state.emergency.waitEndsAt).toBe(end);
  await local('disable_emergency',peer.id);
  expect((await call(peer.token,{...receipt,decision:'approve'})).statusCode).toBe(403);
});

it('keeps assistant pulses separate from device reports and deduplicates expired reports', async () => {
  const peer = await connect('Offline');
  const pulse = {action:'discipline_heartbeat',target:'docs.example.org',minutes:10};
  await local('disable_emergency', peer.id);
  expect((await call(peer.token,pulse)).statusCode).toBe(403);
  await local('enable_emergency',peer.id);
  const first = await call(peer.token,pulse);
  expect(first.result.reports).toEqual([]);
  const signed = app.store.state.disciplineToken;
  const at = Date.now()-120000;
  const report = {at,until:at+60000,id:'SELF-12345678-1234-1234-1234-123456789abc',target:pulse.target};
  for (let i=0;i<2;i++) {
    const response = await post('heartbeat',{disciplineReports:[report]},token);
    expect((await response.json()).disciplineAck).toEqual([report.id]);
  }
  expect(app.store.state.disciplineToken).toBe(signed);
  await post('heartbeat',{disciplineReports:[{...report,until:at+30000}]},token);
  await post('heartbeat',{disciplineReports:[report]},token);
  const response = await call(peer.token,pulse);
  expect(response.result.reports).toHaveLength(1);
  expect(response.result.reports[0].until).toBe(at+30000);
  expect(app.store.state.emergency.phase).toBe('idle');
  await local('disable_emergency',peer.id);
  expect((await call(peer.token,pulse)).statusCode).toBe(403);
});

function createSse(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  async function withTimeout(promise, ms, message) {
    let timer;
    try {
      return await Promise.race([
        promise,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  async function next(timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const idx = buffer.indexOf('\n\n');
      if (idx >= 0) {
        const raw = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        let event = 'message';
        const data = [];
        for (const line of raw.split('\n')) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
        }
        if (data.length) return { event, data: JSON.parse(data.join('\n')) };
        continue;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('SSE event timeout');
      const chunk = await withTimeout(reader.read(), remaining, 'SSE read timeout');
      if (chunk.done) return null;
      buffer += decoder.decode(chunk.value, { stream: true });
    }
  }
  async function end(timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      if (buffer.trim()) return false;
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('SSE close timeout');
      const chunk = await withTimeout(reader.read(), remaining, 'SSE close timeout');
      if (chunk.done) return true;
      buffer += decoder.decode(chunk.value, { stream: true });
    }
  }
  return { next, end };
}

it('pushes emergency requests to authorized companion event streams and keeps only catalog updates on permission loss', async () => {
  const peer = await connect('Push');
  const { localUrl } = await local('list');
  const eventsUrl = localUrl + '/api/companion/events';
  const auth = { Authorization: 'Bearer ' + peer.token };
  expect((await fetch(eventsUrl)).status).toBe(401);
  expect((await fetch(eventsUrl, { headers: { ...auth, Origin: 'http://evil.example' } })).status).toBe(401);
  await local('disable_emergency', peer.id);
  const restricted = new AbortController();
  const onlyCatalog = createSse(await fetch(eventsUrl, { headers: auth, signal: restricted.signal }));
  expect(await onlyCatalog.next()).toMatchObject({event:'catalog',data:{permissions:{emergency:false}}});
  await local('list',undefined,false,{includeGoals:true,assistantProtocol:1});
  expect(await onlyCatalog.next()).toMatchObject({event:'catalog',data:{permissions:{desktop:true,emergency:false}}});
  restricted.abort();

  await local('enable_emergency', peer.id);
  const firstAbort = new AbortController();
  const secondAbort = new AbortController();
  const first = await fetch(eventsUrl, { headers: { ...auth, 'X-Vigil-Route': 'loopback' }, signal: firstAbort.signal });
  const second = await fetch(eventsUrl, { headers: auth, signal: secondAbort.signal });
  expect(first.status).toBe(200);
  expect(second.status).toBe(200);
  const limited = await fetch(eventsUrl, { headers: auth });
  expect(limited.status).toBe(429);
  await limited.text();
  firstAbort.abort();
  secondAbort.abort();
  await new Promise(resolve => setTimeout(resolve, 100));

  const streamAbort = new AbortController();
  const stream = await fetch(eventsUrl, { headers: auth, signal: streamAbort.signal });
  expect(stream.status).toBe(200);
  const sse = createSse(stream);
  expect((await sse.next()).event).toBe('catalog');
  const initialClear = await sse.next();
  expect(initialClear.event).toBe('emergency_clear');
  expect(initialClear.data).toEqual({ phase: 'idle' });
  const started = await post('emergency/start', { target: 'steam.exe', requestId: 'EMG-PUSH-1', reason: '急事' }, token);
  expect(started.status).toBe(200);
  const pushed = await sse.next();
  expect(pushed.event).toBe('emergency');
  expect(pushed.data).toMatchObject({
    requestId: 'EMG-PUSH-1', target: 'steam.exe', reason: '急事', receivedAt: 0, waitEndsAt: 0, ackedAt: 0,
  });
  expect(pushed.data.startedAt).toBeGreaterThan(0);

  const receipt = await call(peer.token, {
    action: 'emergency_decide', requestId: 'EMG-PUSH-1', target: 'steam.exe', decision: 'receive',
  });
  expect(receipt.statusCode).toBe(200);
  const receivedEvent = await sse.next();
  expect(receivedEvent.event).toBe('emergency');
  expect(receivedEvent.data.requestId).toBe('EMG-PUSH-1');
  expect(receivedEvent.data.receivedAt).toBeGreaterThan(0);
  expect(receivedEvent.data.waitEndsAt).toBeGreaterThan(0);
  streamAbort.abort();

  const catchupAbort = new AbortController();
  const catchupStream = await fetch(eventsUrl, { headers: auth, signal: catchupAbort.signal });
  const catchupSse = createSse(catchupStream);
  expect((await catchupSse.next()).event).toBe('catalog');
  const catchup = await catchupSse.next();
  expect(catchup.event).toBe('emergency');
  expect(catchup.data.requestId).toBe('EMG-PUSH-1');
  expect(catchup.data.receivedAt).toBeGreaterThan(0);
  expect(catchup.data.waitEndsAt).toBeGreaterThan(0);
  expect(catchup.data.startedAt).toBe(pushed.data.startedAt);

  expect((await post('emergency/cancel', {}, token)).status).toBe(200);
  const cleared = await catchupSse.next();
  expect(cleared.event).toBe('emergency_clear');
  expect(cleared.data).toMatchObject({
    requestId: 'EMG-PUSH-1', startedAt: catchup.data.startedAt, phase: 'idle',
  });
  await new Promise(resolve => setTimeout(resolve, 5));
  expect((await post('emergency/start', {
    target: 'steam.exe', requestId: 'EMG-PUSH-1', reason: '再次',
  }, token)).status).toBe(200);
  const repeated = await catchupSse.next();
  expect(repeated.event).toBe('emergency');
  expect(repeated.data.requestId).toBe('EMG-PUSH-1');
  expect(repeated.data.reason).toBe('再次');
  expect(repeated.data.receivedAt).toBe(0);
  expect(repeated.data.startedAt).toBeGreaterThan(catchup.data.startedAt);

  await local('disable_rules', peer.id);
  const catalogUpdate = await catchupSse.next();
  expect(catalogUpdate.event).toBe('catalog');
  expect(catalogUpdate.data).toMatchObject({
    catalogRevision: expect.any(String),
    accessRevision: expect.any(String),
    permissions: expect.objectContaining({ rules: false }),
  });

  await local('disable_emergency', peer.id);
  expect(await catchupSse.next()).toMatchObject({event:'catalog',data:{permissions:{emergency:false}}});
  await local('enable_rules', peer.id);
  expect(await catchupSse.next()).toMatchObject({event:'catalog',data:{permissions:{rules:true}}});
  catchupAbort.abort();
});

it('records idempotent bounded emergency_ack receipts without starting the countdown', async () => {
  const peerA = await connect('MachineA');
  const peerB = await connect('MachineB');
  const unauth = await connect('NoEmergency');
  await local('disable_emergency', unauth.id);
  await local('enable_emergency', peerA.id);
  await local('enable_emergency', peerB.id);

  expect((await post('emergency/start', { target: 'steam.exe', requestId: 'EMG-ACK-1', reason: '急' }, token)).status).toBe(200);
  const firstStartedAt = app.store.state.emergency.startedAt;
  const ackBody = { action: 'emergency_ack', requestId: 'EMG-ACK-1', target: 'steam.exe', startedAt: firstStartedAt };

  // Unauthorized peer and legacy shared token are rejected with 403.
  expect((await call(unauth.token, ackBody)).statusCode).toBe(403);
  expect((await post('companion', ackBody, companionToken)).status).toBe(403);

  // POST /mcp rejects emergency_ack (and unknown actions) Fail-Closed.
  const { localUrl: mcpBaseUrl } = await local('list');
  const mcpAckRes = await fetch(mcpBaseUrl + '/mcp', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + peerA.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'vigil_request', arguments: ackBody },
    }),
  });
  const mcpAckJson = await mcpAckRes.json();
  expect(mcpAckJson.result.isError).toBe(true);
  expect(app.store.state.emergency.machineAcks || []).toHaveLength(0);

  // Mismatched requestId / target / startedAt (including null and string) are rejected with 409.
  expect((await call(peerA.token, { ...ackBody, requestId: 'EMG-OTHER' })).statusCode).toBe(409);
  expect((await call(peerA.token, { ...ackBody, target: 'other.exe' })).statusCode).toBe(409);
  expect((await call(peerA.token, { ...ackBody, startedAt: firstStartedAt - 1 })).statusCode).toBe(409);
  expect((await call(peerA.token, { ...ackBody, startedAt: null })).statusCode).toBe(409);
  expect((await call(peerA.token, { ...ackBody, startedAt: String(firstStartedAt) })).statusCode).toBe(409);

  // Empty em.requestId is rejected Fail-Closed.
  const savedReqId = app.store.state.emergency.requestId;
  app.store.state.emergency.requestId = '';
  try {
    expect(app.store.recordCompanionEmergencyAck(
      app.store.state.companionPeers.find(p => p.id === peerA.id),
      { requestId: '', target: 'steam.exe', startedAt: firstStartedAt },
    ).ok).toBe(false);
  } finally {
    app.store.state.emergency.requestId = savedReqId;
  }

  // store.save() failure rolls back em.machineAcks and rethrows.
  vi.spyOn(app.store, 'save').mockImplementationOnce(() => { throw new Error('disk full'); });
  expect(() => app.store.recordCompanionEmergencyAck(
    app.store.state.companionPeers.find(p => p.id === peerA.id),
    { requestId: 'EMG-ACK-1', target: 'steam.exe', startedAt: firstStartedAt },
  )).toThrow('disk full');
  expect(Object.hasOwn(app.store.state.emergency, 'machineAcks')).toBe(false);

  // Authorized peer ack succeeds without touching receivedAt/waitEndsAt/phase.
  const first = await call(peerA.token, ackBody);
  expect(first.statusCode).toBe(200);
  expect(first.result).toMatchObject({
    phase: 'waiting', receivedAt: 0, alreadyAcked: false, ackedAt: expect.any(Number),
  });
  expect(app.store.state.emergency.receivedAt || 0).toBe(0);
  expect(app.store.state.emergency.waitEndsAt).toBe(0);
  expect(app.store.state.emergency.phase).toBe('waiting');
  expect(app.store.state.emergency.machineAcks).toHaveLength(1);
  expect(app.store.state.emergency.machineAcks[0]).toMatchObject({
    peerId: peerA.id, peerName: 'MachineA', requestId: 'EMG-ACK-1', startedAt: firstStartedAt,
    ackedAt: first.result.ackedAt,
  });

  // Duplicate ack returns original ackedAt with alreadyAcked: true and does NOT call store.save().
  const saveSpy = vi.spyOn(app.store, 'save');
  const dup = await call(peerA.token, ackBody);
  expect(dup.statusCode).toBe(200);
  expect(dup.result).toEqual({
    phase: 'waiting', receivedAt: 0, ackedAt: first.result.ackedAt, alreadyAcked: true,
  });
  expect(saveSpy).not.toHaveBeenCalled();
  saveSpy.mockRestore();

  // emergency_inbox and SSE event: emergency scope ackedAt strictly to the requesting peer.
  expect((await call(peerA.token, { action: 'emergency_inbox' })).result.ackedAt).toBe(first.result.ackedAt);
  expect((await call(peerB.token, { action: 'emergency_inbox' })).result.ackedAt).toBe(0);
  const { localUrl } = await local('list');
  const eventsUrl = localUrl + '/api/companion/events';
  const abortA = new AbortController();
  const abortB = new AbortController();
  try {
    const sseA = createSse(await fetch(eventsUrl, { headers: { Authorization: 'Bearer ' + peerA.token }, signal: abortA.signal }));
    expect((await sseA.next()).event).toBe('catalog');
    const sseB = createSse(await fetch(eventsUrl, { headers: { Authorization: 'Bearer ' + peerB.token }, signal: abortB.signal }));
    expect((await sseB.next()).event).toBe('catalog');
    const repushedA = await sseA.next();
    expect(repushedA.data).toMatchObject({ ackedAt: first.result.ackedAt, receivedAt: 0, waitEndsAt: 0 });
    const repushedB = await sseB.next();
    expect(repushedB.data).toMatchObject({ ackedAt: 0, receivedAt: 0, waitEndsAt: 0 });
  } finally {
    abortA.abort();
    abortB.abort();
  }

  // Exceeding COMPANION_EMERGENCY_MAX_ACKS (16) evicts oldest entry.
  for (let i = 0; i < 18; i++) {
    const id = `extra-peer-${i}`;
    const peer = { id, name: `P${i}`, hash: `h${i}`, emergency: true };
    app.store.state.companionPeers.push(peer);
    expect(app.store.recordCompanionEmergencyAck(peer, {
      requestId: 'EMG-ACK-1', target: 'steam.exe', startedAt: firstStartedAt,
    }).ok).toBe(true);
  }
  expect(app.store.state.emergency.machineAcks).toHaveLength(16);
  expect(app.store.state.emergency.machineAcks.some(a => a.peerId === peerA.id)).toBe(false);
  expect(app.store.state.emergency.machineAcks.at(-1).peerId).toBe('extra-peer-17');

  // Omitted startedAt succeeds when requestId/target match.
  const peerObjB = app.store.state.companionPeers.find(p => p.id === peerB.id);
  expect(app.store.recordCompanionEmergencyAck(peerObjB, {
    requestId: 'EMG-ACK-1', target: 'steam.exe',
  }).ok).toBe(true);
  expect(app.store.state.emergency.machineAcks.some(a => a.peerId === peerB.id)).toBe(true);

  // Reused requestId with new startedAt rejects late ack with old startedAt.
  expect((await post('emergency/cancel', {}, token)).status).toBe(200);
  await new Promise(resolve => setTimeout(resolve, 5));
  expect((await post('emergency/start', { target: 'steam.exe', requestId: 'EMG-ACK-1', reason: '新' }, token)).status).toBe(200);
  expect(app.store.state.emergency.startedAt).toBeGreaterThan(firstStartedAt);
  expect(app.store.state.emergency.machineAcks || []).toHaveLength(0);
  expect((await call(peerA.token, ackBody)).statusCode).toBe(409);

  // Non-waiting phase rejects emergency_ack with 409.
  const decide = await call(peerA.token, {
    action: 'emergency_decide', requestId: 'EMG-ACK-1', target: 'steam.exe', decision: 'approve', minutes: 10,
  });
  expect(decide.statusCode).toBe(200);
  expect((await call(peerA.token, {
    ...ackBody, startedAt: app.store.state.emergency.startedAt,
  })).statusCode).toBe(409);
});

it.each([undefined, 10])('uses the signed emergency duration for minutes=%s', async (minutes) => {
  const peer = await connect('Duration');
  await local('enable_emergency', peer.id);
  const requestId = 'EMG-DURATION';
  const target = 'steam.exe';
  expect((await post('emergency/start', { target, requestId, reason: 'urgent' }, token)).status).toBe(200);
  const before = Date.now();
  const result = await call(peer.token, { action: 'emergency_decide', requestId, target, decision: 'approve', minutes });
  expect(result.statusCode).toBe(200);
  const end = app.store.state.emergency.releaseEndsAt;
  const duration = (minutes ?? 30) * 60000;
  expect(end).toBeGreaterThanOrEqual(before + duration - 1000);
  expect(end).toBeLessThanOrEqual(Date.now() + duration);
});

it('emits emergency_clear on revoke-all and tick expiry transitions', async () => {
  const peer = await connect('ClearWatcher');
  await local('enable_emergency', peer.id);
  const { localUrl } = await local('list');
  const eventsUrl = localUrl + '/api/companion/events';
  const auth = { Authorization: 'Bearer ' + peer.token };

  const abort = new AbortController();
  try {
    const sse = createSse(await fetch(eventsUrl, { headers: auth, signal: abort.signal }));
    expect((await sse.next()).event).toBe('catalog');
    expect((await sse.next()).event).toBe('emergency_clear');

    // Reset via store.issueServerRevoke('all')
    expect((await post('emergency/start', { target: 'steam.exe', requestId: 'EMG-REV-1', reason: '急' }, token)).status).toBe(200);
    const revStarted = await sse.next();
    expect(revStarted.event).toBe('emergency');
    expect(app.store.issueServerRevoke('all').ok).toBe(true);
    const revCleared = await sse.next();
    expect(revCleared.event).toBe('emergency_clear');
    expect(revCleared.data).toMatchObject({
      requestId: 'EMG-REV-1', startedAt: revStarted.data.startedAt, phase: 'idle',
    });

    // Reset via store.tickTimers() expiry after auto_released window ends
    expect((await post('emergency/start', { target: 'steam.exe', requestId: 'EMG-TICK-1', reason: '急' }, token)).status).toBe(200);
    const tickStarted = await sse.next();
    expect(tickStarted.event).toBe('emergency');
    const received = await call(peer.token, {
      action: 'emergency_decide', requestId: 'EMG-TICK-1', target: 'steam.exe', decision: 'receive',
    });
    expect(received.statusCode).toBe(200);
    const tickReceived = await sse.next();
    expect(tickReceived.event).toBe('emergency');
    expect(tickReceived.data.receivedAt).toBeGreaterThan(0);

    // Advance to waitEndsAt so tickTimers() transitions waiting -> auto_released (emits emergency_clear once).
    const autoReleaseNow = app.store.state.emergency.waitEndsAt + 1;
    const autoNowSpy = vi.spyOn(Date, 'now').mockReturnValue(autoReleaseNow);
    try {
      app.store.tickTimers();
    } finally {
      autoNowSpy.mockRestore();
    }
    expect(app.store.state.emergency.phase).toBe('auto_released');
    const autoCleared = await sse.next();
    expect(autoCleared.event).toBe('emergency_clear');
    expect(autoCleared.data).toMatchObject({
      requestId: 'EMG-TICK-1', startedAt: tickStarted.data.startedAt, phase: 'auto_released',
    });

    // Connecting while phase === 'auto_released' emits actual phase instead of 'idle'.
    const midAbort = new AbortController();
    try {
      const midSse = createSse(await fetch(eventsUrl, { headers: auth, signal: midAbort.signal }));
      expect((await midSse.next()).event).toBe('catalog');
      expect(await midSse.next()).toEqual({ event: 'emergency_clear', data: { phase: 'auto_released' } });
    } finally {
      midAbort.abort();
    }

    // Advance past releaseEndsAt so auto_released -> idle emits NO duplicate emergency_clear.
    const idleNowSpy = vi.spyOn(Date, 'now').mockReturnValue(app.store.state.emergency.releaseEndsAt + 1);
    try {
      app.store.tickTimers();
    } finally {
      idleNowSpy.mockRestore();
    }
    expect(app.store.state.emergency.phase).toBe('idle');
    // Push a fresh waiting event; the very next event on sse must be 'emergency', proving no duplicate clear.
    expect((await post('emergency/start', { target: 'steam.exe', requestId: 'EMG-AFTER-AUTO', reason: '急' }, token)).status).toBe(200);
    expect((await sse.next()).event).toBe('emergency');
  } finally {
    abort.abort();
  }
});

it('invokes store.onEmergencyChange when /api/admin/lock-now resets emergency', async () => {
  const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-lock-now-'));
  const lockApp = createVigilServer({ dataDir: lockDir, host, port: 0, localTrial: true });
  try {
    const lockInfo = await lockApp.start();
    const onChange = vi.fn();
    lockApp.store.onEmergencyChange = onChange;
    lockApp.store.state.emergency = {
      phase: 'waiting',
      requestId: 'EMG-LOCK-1',
      target: 'steam.exe',
      startedAt: Date.now(),
      waitEndsAt: 0,
      releaseEndsAt: 0,
      reason: '急',
    };
    lockApp.store.save();
    const res = await fetch(lockInfo.url + '/api/admin/lock-now', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + lockInfo.adminToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'all', reason: '立即收紧' }),
    });
    expect(res.status).toBe(200);
    expect(lockApp.store.state.emergency.phase).toBe('idle');
    expect(onChange).toHaveBeenCalledTimes(1);
  } finally {
    await lockApp.stop();
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
});

it('pushes emergency notifications to a stdio MCP adapter and reports received state on reconnect', async () => {
  const peer = await connect('Push');
  await local('enable_emergency', peer.id);
  const { localUrl } = await local('list');
  const spawnWatcher = () => {
    const child = spawn(process.execPath, ['server/companion-mcp.mjs'], {
      env: {
        ...process.env, HOME: dir, USERPROFILE: dir,
        VIGIL_SERVER_URL: localUrl, VIGIL_COMPANION_TOKEN: peer.token,
      },
    });
    const queue = [];
    const waiters = [];
    const raw = [];
    let stderr = '';
    const rl = createInterface({ input: child.stdout });
    rl.on('line', line => {
      raw.push(line);
      let parsed;
      try { parsed = JSON.parse(line); } catch { return; }
      const index = waiters.findIndex(w => w.pred(parsed));
      if (index >= 0) {
        const [waiter] = waiters.splice(index, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(parsed);
      } else queue.push(parsed);
    });
    child.stderr.on('data', chunk => { stderr += chunk; });
    return {
      child,
      send: value => child.stdin.write(JSON.stringify(value) + '\n'),
      next(pred, timeout = 4000) {
        const index = queue.findIndex(pred);
        if (index >= 0) return Promise.resolve(queue.splice(index, 1)[0]);
        return new Promise((resolve, reject) => {
          const entry = { pred, resolve, timer: null };
          entry.timer = setTimeout(() => {
            const at = waiters.indexOf(entry);
            if (at >= 0) waiters.splice(at, 1);
            reject(new Error('timed out waiting for MCP notification'));
          }, timeout);
          waiters.push(entry);
        });
      },
      text: () => raw.join('\n') + stderr,
      async close() {
        child.stdin.end();
        const closed = new Promise(resolve => child.once('close', code => resolve(code)));
        const timed = new Promise(resolve => setTimeout(() => { child.kill(); resolve(null); }, 3500));
        return Promise.race([closed, timed]);
      },
    };
  };
  const first = spawnWatcher();
  const second = spawnWatcher();
  try {
    first.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    const init = await first.next(message => message.id === 1);
    expect(init.result.capabilities.logging).toEqual({});
    const started = await post('emergency/start', {
      target: 'steam.exe', requestId: 'EMG-MCP-1', reason: '急事',
    }, token);
    expect(started.status).toBe(200);
    const notification = await first.next(message => message.method === 'notifications/message');
    expect(notification.params).toMatchObject({
      level: 'warning', logger: 'vigil',
      data: {
        kind: 'emergency_request', requestId: 'EMG-MCP-1', target: 'steam.exe', reason: '急事',
        receivedAt: 0,
      },
    });
    expect(notification.params.data.text).toContain('emergency_decide');
    expect(notification.params.data.text).toContain('receive');
    expect(first.text()).not.toContain(peer.token);

    const receipt = await call(peer.token, {
      action: 'emergency_decide', requestId: 'EMG-MCP-1', target: 'steam.exe', decision: 'receive',
    });
    expect(receipt.statusCode).toBe(200);
    expect(await first.close()).toBe(0);

    second.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    const secondInit = await second.next(message => message.id === 1);
    expect(secondInit.result.capabilities.logging).toEqual({});
    const catchup = await second.next(message => message.method === 'notifications/message');
    expect(catchup.params.data).toMatchObject({
      kind: 'emergency_request', requestId: 'EMG-MCP-1', target: 'steam.exe', receivedAt: expect.any(Number),
    });
    expect(catchup.params.data.receivedAt).toBeGreaterThan(0);
    expect(catchup.params.data.text).toContain('approve');
    expect(catchup.params.data.text).toContain('deny');
    expect(catchup.params.data.text).toContain('不要再次');
    expect(second.text()).not.toContain(peer.token);
    expect(await second.close()).toBe(0);
  } finally {
    first.child.kill();
    second.child.kill();
  }
}, 20000);

it('evicts expired history while retaining today grants', async () => {
  await ask({ ...submit, minutes: 2 });
  const ledger = app.store.state.guardianRequests;
  for (let i = 0; i < 199; i++) {
    ledger.push({ id: 'old' + i, decision: 'need_info', expires: 1, confirmExpiresAt: 1, minutes: 0 });
  }
  const next = await ask({ ...submit, id: 'next' });
  expect(next.report.unlimited).toBe(true);
  expect(ledger).toHaveLength(200);
  expect(ledger[0].minutes).toBe(2);
  expect(ledger[1].id).toBe('old1');
});

it('isolates request history and quit tickets between paired assistants', async () => {
  const a = await connect('ParentA');
  const b = await connect('ParentB');
  const firstA = await call(a.token, { ...submit, id: 'iso-a1', minutes: 2 });
  expect(firstA.statusCode).toBe(200);
  expect(firstA.result.decision).toBe('approved');

  const secondA = await call(a.token, { ...submit, id: 'iso-a2' });
  expect(secondA.result.report.history.some((h) => h.app === 'steam')).toBe(true);
  const firstB = await call(b.token, { ...submit, id: 'iso-b1', app: 'discord' });
  expect(firstB.result.report.history).toEqual([]);

  const quitA = await call(a.token, { action: 'request_quit', id: 'quit-a1', reason: '接电话' });
  expect(quitA.statusCode).toBe(200);
  expect(quitA.result.report.recentHistory.some((h) => h.app === 'steam' && h.decision === 'approved')).toBe(true);
  const ticketId = quitA.result.id;
  const listA = await call(a.token, { action: 'quit_requests' });
  expect(listA.result.quitRequests.map((t) => t.id)).toContain(ticketId);
  const listB = await call(b.token, { action: 'quit_requests' });
  expect(listB.result.quitRequests.map((t) => t.id)).not.toContain(ticketId);
  expect((await call(b.token, { action: 'dismiss_quit', id: ticketId, reason: '越权' })).statusCode).toBe(403);
  expect((await call(b.token, { action: 'confirm', id: ticketId, reason: '越权' })).statusCode).toBe(403);
  const quitB = await call(b.token, { action: 'request_quit', id: 'quit-b1', reason: '开会' });
  expect(quitB.result.report.recentHistory.some((h) => h.app === 'steam' && h.decision === 'approved')).toBe(false);
});

it('keeps device-originated quit tickets on their device boundary', async () => {
  const second = app.store.pairDevice(app.store.ensureValidPairingCode(true).code, 'Second PC', 'win32');
  expect(second).toBeTruthy();
  const own = await post('guardian', { action: 'request_quit', id: 'dev-quit-own', reason: '本机请求' }, token);
  expect(own.status).toBe(200);
  const ownTicket = (await own.json()).result.id;
  const ownList = await (await post('guardian', { action: 'quit_requests' }, token)).json();
  expect(ownList.result.quitRequests.map((t) => t.id)).toContain(ownTicket);
  const otherList = await (await post('guardian', { action: 'quit_requests' }, second.deviceToken)).json();
  expect(otherList.result.quitRequests).toEqual([]);
  const otherDismiss = await post('guardian', { action: 'dismiss_quit', id: ownTicket }, second.deviceToken);
  expect(otherDismiss.status).toBe(403);
  const otherQuery = await post('guardian', { action: 'query', id: ownTicket }, second.deviceToken);
  expect(otherQuery.status).toBe(404);
});

it('manages paired devices in Guardian mode only with local admin and device auth', async () => {
  const localHeaders = { Authorization: 'Bearer ' + info.adminToken, 'X-Device-Token': token };
  const listed = await fetch(info.url + '/api/guardian/devices', { headers: localHeaders });
  expect(listed.status).toBe(200);
  const listedBody = await listed.json();
  expect(listedBody.devices.some((d) => d.name === 'Windows Desktop')).toBe(true);
  expect(listedBody.devices[0]).not.toHaveProperty('token');
  expect((await fetch(info.url + '/api/guardian/devices')).status).toBe(403);
  expect((await fetch(info.url + '/api/guardian/devices', { headers: { Authorization: 'Bearer ' + info.adminToken } })).status).toBe(403);
  expect((await fetch(info.url + '/api/guardian/devices', { headers: { 'X-Device-Token': token } })).status).toBe(403);

  const code = app.store.ensureValidPairingCode(true).code;
  const second = app.store.pairDevice(code, 'Second PC', 'win32');
  expect(second).toBeTruthy();
  const rotatedRes = await fetch(info.url + '/api/guardian/devices/rotate', {
    method: 'POST',
    headers: { ...localHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: second.deviceId }),
  });
  const rotated = await rotatedRes.json();
  expect(rotatedRes.status).toBe(200);
  expect(rotated.deviceToken).not.toBe(second.deviceToken);
  expect(rotated.devices.map((d) => d.id)).toContain(second.deviceId);
  expect((await fetch(info.url + '/api/state', { headers: { 'X-Device-Token': second.deviceToken } })).status).toBe(401);
  expect((await fetch(info.url + '/api/state', { headers: { 'X-Device-Token': rotated.deviceToken } })).status).toBe(200);
  const revokedRes = await fetch(info.url + '/api/guardian/devices/revoke', {
    method: 'POST',
    headers: { ...localHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId: second.deviceId }),
  });
  expect(revokedRes.status).toBe(200);
  expect((await fetch(info.url + '/api/state', { headers: { 'X-Device-Token': rotated.deviceToken } })).status).toBe(401);
});

it('delivers authorized goal queries only to the approving desktop and discards revoked work', async () => {
  const s = await claim('全量协作');
  expect((await local('approve', s.id, false, {goalScope:'all'})).ok).toBe(true);
  const peer = await pair(s.session, {action:'poll'});
  const invoke = input => call(peer.token,input);
  const read = {action:'vigil_list_goals',id:'read_1',details:true};
  expect((await invoke(read)).statusCode).toBe(503);
  const poll = () => local('list',undefined,false,{includeGoals:true,assistantProtocol:1});
  expect((await poll()).active[0]).toMatchObject({goalScope:'all',attachments:true,emergency:true,rules:true});
  const summary = (await invoke({action:'discover'})).result;
  expect(summary.tools.map(t=>t.name)).toContain(read.action);
  expect((await invoke({action:'vigil_targets'})).result).toEqual((await invoke({action:'targets'})).result);
  expect((await invoke({action:'vigil_rules'})).ok).toBe(true);
  await local('disable_rules', peer.id);
  const deniedRules = await invoke({action:'vigil_rules'});
  expect(deniedRules.ok).toBe(false);
  expect(deniedRules.statusCode).toBe(403);
  expect(deniedRules.error).toContain('未授权');
  expect((await invoke({...read,invalid:true})).details.field).toBe('invalid');
  expect((await invoke({action:'vigil_create_goal',id:'allowed_grp',name:'允许组',expectedAppGroupId:'@allowed'})).result.status).toBe('accepted');
  const recoveryKey = 'r'.repeat(43);
  expect((await pair(peer.token, {action:'status',recoveryKey})).status).toBe('paired');
  expect((await poll()).active[0]).toMatchObject({goalScope:'all',attachments:true});
  expect((await invoke(read)).result.status).toBe('accepted');
  const {assistantRequest:r} = await poll();
  const lease = {peerId:r.peerId,lease:r.lease};
  const {localUrl,bridgeKey} = await poll();
  expect((await local('assistant_check',r.id,false,lease))).toMatchObject({confirmed:true,localUrl,bridgeKey});
  expect(await local('assistant_finish',r.id,false,{...lease,result:{items:[{name:'手写'}]}}))
    .toMatchObject({confirmed:true,localUrl,bridgeKey});
  expect((await invoke({action:'vigil_goal_receipt',id:r.id})).result)
    .toMatchObject({status:'synced',result:{items:[{name:'手写'}]}});
  expect((await invoke({...read,id:'read_2'})).result.status).toBe('accepted');
  const pending = (await poll()).assistantRequest;
  await local('enable_goals',peer.id);
  expect((await local('assistant_check',pending.id,false,{peerId:pending.peerId,lease:pending.lease})).ok).toBe(false);
  expect((await invoke(read)).statusCode).toBe(403);
  expect((await invoke({action:'discover'})).result.tools.map(t=>t.name)).not.toContain(read.action);
  expect((await poll()).assistantRequest).toBeUndefined();
});

it('gates attachment delivery, exact lease validation and receipt replay independently of goal scope',async()=>{
  const peer = await connect('资料');
  const invoke = input => call(peer.token,input);
  const poll = () => local('list',undefined,false,{includeGoals:true,assistantProtocol:1});
  const upload = {action:'vigil_attachment_write',id:'part1',goalId:'root',offset:0,name:'notes',data:Buffer.alloc(32768).toString('base64')};
  expect((await poll()).active[0]).toMatchObject({goalScope:'all',attachments:true,emergency:true,rules:true});
  await local('enable_goals',peer.id);
  expect((await local('enable_attachments',peer.id)).ok).toBe(false);
  await local('enable_all_goals',peer.id);
  expect((await poll()).active[0].attachments).toBe(false);
  expect((await invoke(upload)).statusCode).toBe(403);
  expect((await local('enable_attachments',peer.id)).active[0].attachments).toBe(true);
  expect((await invoke(upload)).result.status).toBe('accepted');
  const {action:name,...args} = upload;
  const retry = () => restricted('/mcp',peer.token,{jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}});
  expect((await retry()).result.content[0].text).toContain('pending');
  const {action,peerId,expires,fingerprint,...fields} = (await poll()).assistantRequest;
  const lease = {peerId,lease:fields.lease};
  const attachment = {...fields,actor:peerId,action:'write'};
  expect((await local('assistant_check',fields.id,false,{...lease,attachment})).confirmed).toBe(true);
  expect((await local('assistant_check',fields.id,false,{...lease,attachment:{...attachment,goalId:'other'}})).ok).toBe(false);
  await local('assistant_finish',fields.id,false,{...lease,result:{transferId:'secret'}});
  const receipt = {action:'vigil_goal_receipt',id:fields.id};
  expect((await invoke(receipt)).result.result.transferId).toBe('secret');
  await local('disable_attachments',peer.id);
  expect((await retry()).result.isError).toBe(true);
  expect((await invoke(receipt)).ok).toBe(false);
  expect((await invoke(upload)).statusCode).toBe(403);
});

it('acknowledges modern tool subscriptions and sends a scoped change after permission updates',async()=>{
  const peer = await connect('订阅');
  const {localUrl} = await local('list');
  const _meta = {'io.modelcontextprotocol/protocolVersion':'2026-07-28',
    'io.modelcontextprotocol/clientInfo':{name:'test',version:'1'},'io.modelcontextprotocol/clientCapabilities':{}};
  const controller = new AbortController();
  try {
    const res = await fetch(localUrl+'/mcp',{method:'POST',headers:{Authorization:'Bearer '+peer.token},
      signal:controller.signal,body:JSON.stringify({jsonrpc:'2.0',id:'sub1',method:'subscriptions/listen',
        params:{_meta,notifications:{toolsListChanged:true}}})});
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader=res.body.getReader();
    const read=async()=>new TextDecoder().decode((await reader.read()).value);
    expect(await read()).toContain('notifications/subscriptions/acknowledged');
    await local('disable_rules',peer.id);
    const notice=await read();
    expect(notice).toContain('notifications/tools/list_changed');
    expect(notice).toContain('sub1');
    expect(notice).not.toContain(peer.token);
  } finally {controller.abort();}
});

it('serves an authenticated adapter manifest and upgrades both modern and legacy companions without re-pairing', async () => {
  const peer = await connect('升级测试');
  const recoveryKey = 'x'.repeat(42) + 'A';
  expect((await pair(peer.token, { action: 'status', recoveryKey })).status).toBe('paired');
  const { localUrl } = await local('list');
  expect((await fetch(localUrl + '/api/companion/adapter/manifest.json')).status).toBe(401);
  const manifestRes = await fetch(localUrl + '/api/companion/adapter/manifest.json', {
    headers: { Authorization: 'Bearer ' + peer.token },
  });
  expect(manifestRes.status).toBe(200);
  const manifest = await manifestRes.json();
  expect(manifest.files).toContain('companion-mcp.mjs');
  expect(manifest.checksums['companion-mcp.mjs']).toMatch(/^[0-9a-f]{64}$/);

  const promptRes = await local('upgrade_prompt', peer.id);
  expect(promptRes.prompt).toContain('vigil-upgrade');
  expect(promptRes.prompt).toContain('manifest.json');
  expect(promptRes.active.some(p => p.id === peer.id)).toBe(true);

  const stageDir = fs.mkdtempSync(path.join(os.homedir(), '.vigil-upgrade-test-'));
  try {
    for (const file of manifest.files) {
      const content = file === 'package.json'
        ? '{"type":"module"}\n'
        : fs.readFileSync(new URL('./' + file, import.meta.url), 'utf8');
      fs.writeFileSync(path.join(stageDir, file), content);
    }
    const out = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(stageDir, 'companion-mcp.mjs'), '--upgrade'], {
        env: { ...process.env, VIGIL_SERVER_URL: localUrl, VIGIL_COMPANION_PROFILE_KEY: recoveryKey,
          VIGIL_COMPANION_NAME: '升级测试', VIGIL_COMPANION_PROFILE_DIR: path.join(stageDir, 'empty-cache') },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', d => { stdout += d; });
      child.stderr.on('data', d => { stderr += d; });
      child.on('error', reject);
      child.on('close', code => resolve({ code, stdout, stderr }));
    });
    expect(out.code).toBe(0);
    const parsed = JSON.parse(out.stdout.trim());
    expect(parsed).toMatchObject({ ok: true, upgraded: true, toVersion: manifest.version });
    const script = promptRes.prompt.split("<<'VIGIL_UPGRADE'\n")[1].split('\nVIGIL_UPGRADE')[0];
    fs.unlinkSync(path.join(stageDir, 'companion-upgrade.mjs'));
    fs.writeFileSync(path.join(stageDir, 'vigil.env'),
      `VIGIL_SERVER_URL='${localUrl}'\nVIGIL_COMPANION_TOKEN='${peer.token}'\n`, { mode: 0o600 });
    const legacy = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-'], {
        cwd: stageDir, env: { ...process.env, DIR: stageDir },
      });
      let stdout = '', stderr = '';
      child.stdout.on('data', data => { stdout += data; });
      child.stderr.on('data', data => { stderr += data; });
      child.on('error', reject);
      child.on('close', code => resolve({ code, stdout, stderr }));
      child.stdin.end(script);
    });
    expect(legacy.code, legacy.stderr).toBe(0);
    expect(JSON.parse(legacy.stdout)).toMatchObject({ ok: true, upgraded: true, files: manifest.files });
    expect(fs.readFileSync(path.join(stageDir, 'vigil-upgrade'), 'utf8')).toContain('--upgrade');
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}, 20000);
