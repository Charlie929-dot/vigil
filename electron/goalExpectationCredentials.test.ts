import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { goalSetPayload } from '../server/goal-expectation';
import { signText, ensureServerIdentity, signGoalExpectationCredential } from '../server/crypto.mjs';
import { GOAL_ALLOWANCE_MAX_GRANTS } from '../server/limits.js';
import { verifyGoalExpectationCredentials } from '../src/engine/remoteSnapshot';
import { SyncEngine } from './sync';
import {
  computePublicKeyFingerprint,
  TrustStore,
  verifyGoalExpectationCredentialLocally,
  type SafeStorageLike,
} from './trustStore';

const identity = ensureServerIdentity(fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-gec-desktop-')));
const other = ensureServerIdentity(fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-gec-desktop-other-')));

function makeMockSafeStorage(): SafeStorageLike {
  const key = 0x5a;
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plainText: string) => {
      const buf = Buffer.from(plainText, 'utf8');
      const out = Buffer.alloc(buf.length);
      for (let i = 0; i < buf.length; i++) out[i] = buf[i] ^ key;
      return out;
    },
    decryptString: (encrypted: Buffer) => {
      const out = Buffer.alloc(encrypted.length);
      for (let i = 0; i < encrypted.length; i++) out[i] = encrypted[i] ^ key;
      return out.toString('utf8');
    },
  };
}

describe('desktop goal expectation credential verification', () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length > 0) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('round-trips locally signed credentials and rejects tampering or wrong keys', () => {
    const credential = signGoalExpectationCredential(identity, {
      goalId: '11111111-1111-1111-1111-111111111111:abcd1234',
      apps: ['Code.exe', 'obsidian'],
      domains: ['https://www.MOOC.example/a'],
    });
    expect(verifyGoalExpectationCredentialLocally(identity.publicKeyPem, credential.token)).toMatchObject({
      id: credential.id,
      goalId: credential.goalId,
      apps: ['code', 'obsidian'],
      domains: ['mooc.example'],
    });
    expect(verifyGoalExpectationCredentialLocally(identity.publicKeyPem, credential.token.replace('goal1:', 'goal1:x'))).toBeNull();
    expect(verifyGoalExpectationCredentialLocally(other.publicKeyPem, credential.token)).toBeNull();
    expect(verifyGoalExpectationCredentialLocally(identity.publicKeyPem, undefined)).toBeNull();
    expect(verifyGoalExpectationCredentialLocally('', credential.token)).toBeNull();
  });

  it('persists verified credentials and clears them on revoke all/id without touching temp grants', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-gec-vault-'));
    dirs.push(dir);
    const file = path.join(dir, 'trust-vault.dat');
    const safe = makeMockSafeStorage();
    const store = new TrustStore(file, safe);
    const one = signGoalExpectationCredential(identity, { goalId: 'g1', apps: ['code'], domains: [] });
    const two = signGoalExpectationCredential(identity, { goalId: 'g2', apps: ['obsidian'], domains: ['docs.example'] });
    store.setVerifiedTempGrants([
      { id: 'tg01', kind: 'app', targets: ['steam'], expiresAt: Date.now() + 60_000, token: 't', signature: 's' },
    ]);
    store.setVerifiedGoalExpectationCredentials([one, two]);
    expect(store.data.goalExpectationCredentials.map((c) => c.id)).toEqual([one.id, two.id]);

    const reloaded = new TrustStore(file, safe);
    expect(reloaded.isVaultLocked()).toBe(false);
    expect(reloaded.data.goalExpectationCredentials).toMatchObject([
      { id: one.id, goalId: 'g1', apps: ['code'], domains: [] },
      { id: two.id, goalId: 'g2', apps: ['obsidian'], domains: ['docs.example'] },
    ]);

    expect(reloaded.applyLocalRevoke(`id:${one.id}`, 1_700_000_100, 'revoke1:id:sig')).toBe(true);
    expect(reloaded.data.goalExpectationCredentials.map((c) => c.id)).toEqual([two.id]);
    expect(reloaded.data.tempGrants).toHaveLength(1);

    expect(reloaded.applyLocalRevoke('temp', 1_700_000_200, 'revoke1:temp:sig')).toBe(true);
    expect(reloaded.data.tempGrants).toEqual([]);
    expect(reloaded.data.goalExpectationCredentials.map((c) => c.id)).toEqual([two.id]);

    expect(reloaded.applyLocalRevoke('all', 1_700_000_300, 'revoke1:all:sig')).toBe(true);
    expect(reloaded.data.goalExpectationCredentials).toEqual([]);
    expect(new TrustStore(file, safe).data.goalExpectationCredentials).toEqual([]);
  });

  it('migrates legacy vaults without goal credentials and caps stored entries', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-gec-migrate-'));
    dirs.push(dir);
    const legacy = path.join(dir, 'legacy.dat');
    fs.writeFileSync(legacy, JSON.stringify({ version: 1, bridgeToken: 'a'.repeat(64) }), 'utf8');
    const safe = makeMockSafeStorage();
    const migrated = new TrustStore(legacy, safe);
    expect(migrated.isVaultLocked()).toBe(false);
    expect(migrated.data.goalExpectationCredentials).toEqual([]);
    const reloaded = new TrustStore(legacy, safe);
    expect(reloaded.data.goalExpectationCredentials).toEqual([]);

    const many = Array.from({ length: GOAL_ALLOWANCE_MAX_GRANTS + 5 }, (_, i) => ({
      id: `cred${String(i).padStart(4, '0')}`,
      goalId: `g${i}`,
      apps: ['code'],
      domains: [],
      token: 't',
      signature: 's',
    }));
    migrated.setVerifiedGoalExpectationCredentials(many);
    expect(migrated.data.goalExpectationCredentials).toHaveLength(GOAL_ALLOWANCE_MAX_GRANTS);
    migrated.clearGoalExpectationCredentials();
    expect(migrated.data.goalExpectationCredentials).toEqual([]);
  });

  it('verifies, dedupes, and filters renderer snapshot credentials', async () => {
    const good = signGoalExpectationCredential(identity, { goalId: 'g1', apps: ['code'], domains: ['mooc.example'] });
    const tampered = { ...good, id: 'tamper1', token: good.token.replace('goal1:', 'goal1:x') };
    const otherKey = signGoalExpectationCredential(other, { goalId: 'g2', apps: ['obsidian'], domains: [] });
    const result = await verifyGoalExpectationCredentials(identity.publicKeyPem, [
      good,
      { ...good, goalId: 'spoofed' },
      tampered,
      otherKey,
      'goal1:not-valid',
      null,
    ]);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      id: good.id,
      goalId: 'g1',
      apps: ['code'],
      domains: ['mooc.example'],
    });
    expect(await verifyGoalExpectationCredentials(identity.publicKeyPem, undefined)).toEqual([]);
    expect(await verifyGoalExpectationCredentials('', [good])).toEqual([]);
  });

  it('keeps only verified credentials when SyncEngine applies a snapshot', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-gec-sync-'));
    dirs.push(dir);
    const keyPair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pubPem = keyPair.publicKey.export({ type: 'spki', format: 'pem' }).toString().trim();
    const policy = {
      presetName: 'Test Focus',
      agentName: 'Vigil Helper',
      mode: 'whitelist',
      patterns: [],
      allowed: ['code'],
      blockedApps: [],
      allowedTitles: [],
      allowedDomains: [],
      assistantDomains: [],
      blockedDomains: [],
      allowedFrameDomains: [],
      dailyLimitMinutes: 30,
      legacyUsedMinutes: 0,
      graceMinutes: 1,
      gracePerDay: 3,
      graceUsedToday: 0,
      warnSeconds: 10,
      alertMinutes: 5,
      curfew: { enabled: false, weekdayStart: '23:00', weekendStart: '23:30', end: '07:00' },
      appGroups: [],
      title: 'Focus',
      message: '',
    };
    const payload = JSON.stringify({ revision: 1, policy });
    const signature = crypto
      .sign('sha256', Buffer.from(payload, 'utf8'), { key: keyPair.privateKey, dsaEncoding: 'ieee-p1363' })
      .toString('base64');
    const snap = {
      serverFingerprint: computePublicKeyFingerprint(pubPem),
      serverPublicKeyPem: pubPem,
      authorityMode: 'external_pa',
      agentName: 'Vigil Helper',
      onboardingDone: true,
      policy,
      signedPolicy: {
        payload,
        digest: crypto.createHash('sha256').update(payload, 'utf8').digest('hex'),
        signature,
        fingerprint: computePublicKeyFingerprint(pubPem),
        signedAt: Date.now(),
        revision: 1,
        verified: true,
      },
      activeGrant: null,
      bonusGrant: null,
      tempGrants: [],
      curfewPassActive: false,
      curfewPassUntil: 0,
      emergency: { phase: 'idle', requestId: '', startedAt: 0, waitEndsAt: 0, releaseEndsAt: 0, reason: '' },
      messages: [],
      auditLog: [],
      recovery: { step: 'idle', history: [] },
      sessions: [],
      stats: { todayFocusMinutes: 0, todayRounds: 0, streakDays: 0, trustScore: 100, blockedAttemptsToday: 0 },
      devices: [],
    } as any;
    const signed = (name: string, key: { privateKey: crypto.KeyObject; publicKeyPem: string }) =>
      signGoalExpectationCredential(
        { privateKey: key.privateKey, publicKeyPem: key.publicKeyPem },
        { goalId: name, apps: ['code'], domains: [] },
      );
    const otherPair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const otherKey = {
      privateKey: otherPair.privateKey,
      publicKeyPem: otherPair.publicKey.export({ type: 'spki', format: 'pem' }).toString().trim(),
    };
    const valid = signed('g1', { privateKey: keyPair.privateKey, publicKeyPem: pubPem });
    const foreign = signed('g2', otherKey);
    snap.goalExpectationCredentials = [valid, { ...valid, goalId: 'spoofed' }, foreign];

    const seal = (revision:number, credentials:typeof valid[]) => ({
      revision, revocations:[], signature:signText(keyPair.privateKey, goalSetPayload(revision,[],credentials)!),
    });
    snap.goalSet = seal(1,snap.goalExpectationCredentials);
    const sync = new SyncEngine(
      { wipeData: async () => {}, stop: () => {}, ensureStarted: async () => ({ url: 'http://127.0.0.1:47820' }) } as any,
      { userDataDir: dir, safeStorage: makeMockSafeStorage() },
    );
    sync.trustStore.pinAuthority(pubPem, 'external_pa');
    expect((sync as any).applyVerifiedSnapshot(snap)).toBe(true);
    expect(sync.getSnapshot()?.goalExpectationCredentials).toMatchObject([
      { id: valid.id, goalId: 'g1', apps: ['code'], domains: [] },
    ]);
    expect(sync.trustStore.data.goalExpectationCredentials).toMatchObject([
      { id: valid.id, goalId: 'g1' },
    ]);
    const old = {...snap, goalExpectationCredentials:[valid], goalSet:seal(1,[valid])};
    const revoked = {...snap, goalExpectationCredentials:[], goalSet:seal(2,[])};
    expect((sync as any).applyVerifiedSnapshot(revoked)).toBe(true);
    expect((sync as any).applyVerifiedSnapshot(old)).toBe(true);
    expect(sync.getSnapshot()?.goalExpectationCredentials).toEqual([]);
    const forged = {...snap, goalExpectationCredentials:[valid], goalSet:seal(3,[])};
    expect((sync as any).applyVerifiedSnapshot(forged)).toBe(true);
    expect(sync.getSnapshot()?.goalExpectationCredentials).toEqual([]);
    expect(new TrustStore(path.join(dir,'trust-vault.dat'), makeMockSafeStorage()).data.goalSetRevision).toBe(2);
    // A websocket revoke can arrive before its corresponding signed snapshot.
    const pending = 'revoke1:all:1700000400:test';
    sync.trustStore.applyLocalRevoke('all',1700000400,pending);
    const delayed = {...snap, goalExpectationCredentials:[valid], goalSet:seal(3,[valid])};
    expect((sync as any).applyVerifiedSnapshot(delayed)).toBe(true);
    expect(sync.getSnapshot()?.goalExpectationCredentials).toEqual([]);
    const revocations = [crypto.createHash('sha256').update(pending).digest('hex')];
    const confirmed = {revision:4, revocations,
      signature:signText(keyPair.privateKey,goalSetPayload(4,revocations,[])!)};
    expect((sync as any).applyVerifiedSnapshot({...snap,goalExpectationCredentials:[],goalSet:confirmed})).toBe(true);
    expect(sync.trustStore.data.pendingGoalRevokes).toEqual([]);
    expect(sync.trustStore.data.goalSetRevision).toBe(4);
    sync.trustStore.applyLocalRevoke('all',1700000500,'revoke1:all:1700000500:evicted');
    const window = Array.from({length:256},(_,i)=>i.toString(16).padStart(64,'0'));
    const challenge = 'a'.repeat(32);
    const response = {revision:300,revocations:window,challenge,
      signature:signText(keyPair.privateKey,goalSetPayload(300,window,[valid],challenge)!)};
    const fresh = () => ({...snap,goalExpectationCredentials:[valid],goalSet:response});
    for (const wrong of [undefined,'b'.repeat(32)]) {
      (sync as any).applyVerifiedSnapshot(fresh(),wrong);
      expect(sync.getSnapshot()?.goalExpectationCredentials).toEqual([]);
      expect(sync.trustStore.data.pendingGoalRevokes).toHaveLength(1);
    }
    (sync as any).applyVerifiedSnapshot(fresh(),challenge);
    expect(sync.trustStore.data.pendingGoalRevokes).toEqual([]);
    expect(sync.getSnapshot()?.goalExpectationCredentials).toHaveLength(1);
    expect(sync.trustStore.data.goalSetRevision).toBe(300);
    sync.stop();
  });
});
