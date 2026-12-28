import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  ensureServerIdentity,
  signGoalExpectationCredential,
  verifyGoalExpectationCredentialToken,
} from './crypto.mjs';
import { GOAL_ALLOWANCE_TOKEN_MAX_LENGTH } from './limits.js';
import { verifyGoalExpectationCredentialWeb } from '../src/engine/crypto';
import { VigilStore } from './store.mjs';
import { createAssistantRequests, grantScope } from './assistant-requests.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-gec-electron-'));
vi.mock('electron', () => ({
  app: { getPath: () => dir },
  safeStorage: null,
}));

const identity = ensureServerIdentity(fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-gec-')));

describe('goal expectation credential token', () => {
  it('round-trips multiple apps and domains with a child goalId containing a colon', async () => {
    const credential = signGoalExpectationCredential(identity, {
      goalId: '11111111-1111-1111-1111-111111111111:abcd1234',
      apps: ['Code.exe', 'code', 'obsidian'],
      domains: ['https://www.MOOC.example/a', 'docs.example'],
    });
    expect(credential).toMatchObject({
      goalId: '11111111-1111-1111-1111-111111111111:abcd1234',
      apps: ['code', 'obsidian'],
      domains: ['docs.example', 'mooc.example'],
    });
    expect(verifyGoalExpectationCredentialToken(identity.publicKeyPem, credential.token).ok).toBe(true);
    const web = await verifyGoalExpectationCredentialWeb(identity.publicKeyPem, credential.token);
    expect(web).toMatchObject({ id: credential.id, apps: ['code', 'obsidian'], domains: ['docs.example', 'mooc.example'] });
  });

  it('rejects tampering, wrong key, malformed payloads, and oversized tokens', async () => {
    const credential = signGoalExpectationCredential(identity, { goalId: 'g1', apps: ['code'], domains: [] });
    const tampered = credential.token.replace('goal1:', 'goal1:x');
    expect(verifyGoalExpectationCredentialToken(identity.publicKeyPem, tampered).ok).toBe(false);
    expect(verifyGoalExpectationCredentialToken(identity.publicKeyPem, 'goal1:notbase64:sig').ok).toBe(false);
    expect(verifyGoalExpectationCredentialToken(identity.publicKeyPem, 'x'.repeat(GOAL_ALLOWANCE_TOKEN_MAX_LENGTH + 1)).ok).toBe(false);
    const other = ensureServerIdentity(fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-gec-other-')));
    expect(verifyGoalExpectationCredentialToken(other.publicKeyPem, credential.token).ok).toBe(false);
    expect(await verifyGoalExpectationCredentialWeb(other.publicKeyPem, credential.token)).toBeNull();
    expect(await verifyGoalExpectationCredentialWeb(identity.publicKeyPem, 'goal1:abc:def')).toBeNull();
    expect(() => signGoalExpectationCredential(identity, { goalId: 'g1', apps: ['chrome'], domains: [] })).toThrow();
    expect(() => signGoalExpectationCredential(identity, { goalId: 'g1', apps: [], domains: [] })).toThrow();
    expect(() => signGoalExpectationCredential(identity, { goalId: 'g1', apps: [], domains: ['127.0.0.1'] })).toThrow();
  });

  it('fits 16 max-length domains and 16 max-length apps under the token limit', () => {
    const domain = (i) => `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(59)}${String(i).padStart(2, '0')}`;
    expect(domain(0).length).toBe(253);
    const credential = signGoalExpectationCredential(identity, {
      goalId: 'g-max',
      apps: Array.from({ length: 16 }, (_, i) => `${'p'.repeat(124)}${String(i).padStart(4, '0')}`),
      domains: Array.from({ length: 16 }, (_, i) => domain(i)),
    });
    expect(credential.apps.every((app) => app.length === 128)).toBe(true);
    expect(credential.domains.every((item) => item.length === 253)).toBe(true);
    expect(credential.token.length).toBeLessThanOrEqual(GOAL_ALLOWANCE_TOKEN_MAX_LENGTH);
    expect(verifyGoalExpectationCredentialToken(identity.publicKeyPem, credential.token).ok).toBe(true);
  });
});

describe('goal expectation credential lifecycle', () => {
  function setup() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-gec-store-'));
    const store = new VigilStore(path.join(dir, 'server'));
    return { store, dir };
  }
  it('issues, replaces, and clears credentials from goal requests', () => {
    const { store } = setup();
    const update = (patch) => store.applyGoalExpectationCredentialUpdates(
      { action: 'vigil_update_goal', peerId: 'peer1', goalId: 'g1', baseRevision: 1, patch },
      { goalIds: ['g1'] },
    );
    update({ expectedApps: ['code'], expectedDomains: ['mooc.example'] });
    expect(store.getClientSnapshot().goalExpectationCredentials).toMatchObject([
      { goalId: 'g1', apps: ['code'], domains: ['mooc.example'] },
    ]);
    const first = store.getClientSnapshot().goalExpectationCredentials[0];
    expect(verifyGoalExpectationCredentialToken(store.identity.publicKeyPem, first.token).ok).toBe(true);
    update({ expectedDomains: null });
    expect(store.getClientSnapshot().goalExpectationCredentials).toMatchObject([{ goalId: 'g1', apps: ['code'], domains: [] }]);
    update({ expectedApps: null });
    expect(store.getClientSnapshot().goalExpectationCredentials).toEqual([]);
    expect(store.state.revokedGrantIds).toContain(first.id);
  });
  it('binds created goals and rejects over-limit/unavailable signing before enqueue', () => {
    const { store } = setup();
    store.applyGoalExpectationCredentialUpdates(
      { action: 'vigil_create_goal', peerId: 'peer1', name: '复习', expectedApps: ['obsidian'] },
      { goalIds: ['g-new'] },
    );
    expect(store.getClientSnapshot().goalExpectationCredentials[0]).toMatchObject({ goalId: 'g-new', apps: ['obsidian'] });
    store.state.goalExpectationCredentials = Array.from({ length: 256 }, (_, i) => ({
      id: `cred${String(i).padStart(4, '0')}`, goalId: `g${i}`, apps: ['code'], domains: [], token: 'x', signature: 'y', peerId: 'p',
    }));
    expect(() => store.precheckGoalExpectationCredentialRequest(
      { action: 'vigil_create_goal', name: '新', expectedApps: ['code'] },
    )).toThrow(/上限|超出|最多/);
    const spy = vi.spyOn(store, 'getActiveAuthority').mockReturnValue({ canServerSign: false });
    expect(() => store.precheckGoalExpectationCredentialRequest(
      { action: 'vigil_update_goal', goalId: 'g0', baseRevision: 1, patch: { expectedApps: ['code'] } },
    )).toThrow(/签发|签名/);
    spy.mockRestore();
  });
  it('finishes assistant requests by issuing credentials and revokes on peer removal', async () => {
    const { store } = setup();
    const peer = { id: 'peer2', hash: 'credential', goals: true };
    store.state.companionPeers = [peer];
    store.state.devices = { local: { id: 'local' } };
    grantScope(store, peer, 'all', 'local');
    const requests = createAssistantRequests(store);
    requests.listen('local');
    const cmd = { action: 'vigil_update_goal', id: 'upd1', goalId: 'g2', baseRevision: 1, patch: { expectedApps: ['code'] } };
    expect(requests.enqueue(peer, cmd).status).toBe('accepted');
    const req = requests.next('local');
    requests.verify('local', req);
    requests.finish('local', { ...req, result: { goalIds: ['g2'] } });
    expect(store.getClientSnapshot().goalExpectationCredentials).toMatchObject([{ goalId: 'g2', apps: ['code'] }]);
    store.revokeGoalExpectationCredentialsForPeer('peer2');
    expect(store.getClientSnapshot().goalExpectationCredentials).toEqual([]);
    store.issueServerRevoke('all');
    expect(store.getClientSnapshot().goalExpectationCredentials).toEqual([]);
  });
  it('does not re-issue credentials when a finished request is replayed after a later update', () => {
    const { store } = setup();
    const first = {
      action: 'vigil_update_goal', peerId: 'peer1', id: 'req1', fingerprint: 'fp1',
      goalId: 'g1', baseRevision: 1, patch: { expectedApps: ['code'] },
    };
    store.applyGoalExpectationCredentialUpdates(first, { goalIds: ['g1'] });
    const firstCred = store.getClientSnapshot().goalExpectationCredentials[0];
    store.applyGoalExpectationCredentialUpdates(
      { ...first, id: 'req2', fingerprint: 'fp2', patch: { expectedApps: ['obsidian'] } },
      { goalIds: ['g1'] },
    );
    store.applyGoalExpectationCredentialUpdates(first, { goalIds: ['g1'] });
    const replay = store.getClientSnapshot().goalExpectationCredentials;
    expect(replay).toHaveLength(1);
    expect(replay[0]).toMatchObject({ goalId: 'g1', apps: ['obsidian'] });
    expect(replay[0].id).not.toBe(firstCred.id);
  });
  it('allows clear-only updates without signing authority and keeps old credentials on failed replacement', () => {
    const { store } = setup();
    const update = (patch, id = 'r1') => store.applyGoalExpectationCredentialUpdates(
      { action: 'vigil_update_goal', peerId: 'p', id, goalId: 'g1', baseRevision: 1, patch },
      { goalIds: ['g1'] },
    );
    update({ expectedApps: ['code'] });
    const initial = store.getClientSnapshot().goalExpectationCredentials[0];
    const spy = vi.spyOn(store, 'getActiveAuthority').mockReturnValue({ canServerSign: false });
    expect(() => store.precheckGoalExpectationCredentialRequest(
      { action: 'vigil_update_goal', goalId: 'g1', baseRevision: 1, patch: { expectedApps: null } },
    )).not.toThrow();
    update({ expectedDomains: ['mooc.example'] }, 'r2');
    expect(store.getClientSnapshot().goalExpectationCredentials[0].id).toBe(initial.id);
    update({ expectedApps: null, expectedDomains: null }, 'r3');
    expect(store.getClientSnapshot().goalExpectationCredentials).toEqual([]);
    spy.mockRestore();
  });
  it('rejects ineligible expectation targets and revokes credentials when a peer device is revoked', () => {
    const { store } = setup();
    store.state.policy.assistantDomains = ['assistant.example'];
    expect(() => store.precheckGoalExpectationCredentialRequest({
      action: 'vigil_update_goal', goalId: 'g1', baseRevision: 1,
      patch: { expectedDomains: ['assistant.example'] },
    })).toThrow(/预期网站不可用于放行/);
    expect(() => store.precheckGoalExpectationCredentialRequest({
      action: 'vigil_update_goal', goalId: 'g1', baseRevision: 1,
      patch: { expectedDomains: ['127.0.0.1'] },
    })).toThrow(/预期网站不可用于放行/);

    store.state.devices.dev1 = { id: 'dev1', name: 'Desktop' };
    store.state.companionPeers = [{ id: 'peer3', goalDevice: 'dev1' }];
    store.applyGoalExpectationCredentialUpdates(
      { action: 'vigil_update_goal', peerId: 'peer3', id: 'req-revoke', goalId: 'g1', baseRevision: 1, patch: { expectedApps: ['code'] } },
      { goalIds: ['g1'] },
    );
    const credential = store.getClientSnapshot().goalExpectationCredentials[0];
    expect(store.revokeDevice('dev1')).toMatchObject({ ok: true, deviceId: 'dev1' });
    expect(store.getClientSnapshot().goalExpectationCredentials).toEqual([]);
    expect(store.state.revokedGrantIds).toContain(credential.id);
  });
  it('clears credentials on revoke id/all scope and persists across reload', () => {
    const { store, dir } = setup();
    const update = (patch, id) => store.applyGoalExpectationCredentialUpdates(
      { action: 'vigil_update_goal', peerId: 'p', id, goalId: 'g1', baseRevision: 1, patch },
      { goalIds: ['g1'] },
    );
    update({ expectedApps: ['code'] }, 'r1');
    const firstId = store.getClientSnapshot().goalExpectationCredentials[0].id;
    store.issueServerRevoke('id:' + firstId);
    expect(store.getClientSnapshot().goalExpectationCredentials).toEqual([]);
    update({ expectedApps: ['code'] }, 'r2');
    const reloaded = new VigilStore(path.join(dir, 'server'));
    expect(reloaded.getClientSnapshot().goalExpectationCredentials).toMatchObject([{ goalId: 'g1', apps: ['code'] }]);
    reloaded.issueServerRevoke('all');
    expect(reloaded.getClientSnapshot().goalExpectationCredentials).toEqual([]);
  });
});
