import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ensureServerIdentity,
  signBonusGrant,
  signGoalExpectationCredential,
  signGroupGrant,
  signQuitPass,
  signRevokeToken,
  signTempGrant,
  signText,
  signTimedToken,
} from '../server/crypto.mjs';
import { goalSetPayload } from '../server/goal-expectation';
import { applyRevokeScopeCleanup, SignedTokenApplier, type TokenSnapshotView } from './signedTokenApplier';
import { TrustStore, type SafeStorageLike } from './trustStore';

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

function makeSignedRevoke(identity: { privateKey: crypto.KeyObject }, scope: string, issuedSec: number): string {
  const canonical = `revoke1:${scope}:${issuedSec}`;
  return `${canonical}:${signText(identity.privateKey, canonical)}`;
}

function makeSignedBonusAt(identity: { privateKey: crypto.KeyObject }, issuedMs: number, extraMinutes = 10): string {
  const id = crypto.randomBytes(6).toString('hex');
  const canonical = `bonus1:${id}:${extraMinutes}:${issuedMs}:`;
  return `${canonical}:${signText(identity.privateKey, canonical)}`;
}

function makeSignedGroupAt(
  identity: { privateKey: crypto.KeyObject },
  configDigest: string,
  groupId: string,
  issuedMs: number,
  extraMinutes = 10,
): string {
  const nonce = crypto.randomBytes(16).toString('hex');
  const canonical = `group2:${configDigest}:${groupId}:${extraMinutes}:${issuedMs}:0:${nonce}`;
  return `${canonical}:${signText(identity.privateKey, canonical)}`;
}

describe('SignedTokenApplier', () => {
  const tempDirs: string[] = [];

  function makeEnv() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-token-applier-'));
    tempDirs.push(dir);
    const idDir = path.join(dir, 'id');
    fs.mkdirSync(idDir, { recursive: true });
    const identity = ensureServerIdentity(idDir);
    const otherDir = path.join(dir, 'other');
    fs.mkdirSync(otherDir, { recursive: true });
    const otherIdentity = ensureServerIdentity(otherDir);
    const store = new TrustStore(path.join(dir, 'trust-vault.dat'), makeMockSafeStorage());
    store.pinAuthority(identity.publicKeyPem, 'external_pa');
    const applier = new SignedTokenApplier(store);
    return { dir, identity, otherIdentity, store, applier };
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('maintains WS and HTTP parity for temp1, bonus1, group1/2, curfew1, and quit1 tokens', () => {
    const { identity, store, applier } = makeEnv();
    const now = Date.now();
    const digest = 'a'.repeat(64);

    const temp = signTempGrant(identity, { kind: 'app', targets: ['steam'], minutes: 10 });
    const bonus = signBonusGrant(identity, { extraMinutes: 15, reason: 'good work' });
    const group = signGroupGrant(identity, { groupId: 'social', extraMinutes: 10, configDigest: digest });
    const curfewToken = signTimedToken(identity, 'curfew1', Math.floor((now + 20 * 60_000) / 1000));
    const quitToken = signQuitPass(identity, 10);

    // 1. Apply via WS verdict
    const wsSnap: TokenSnapshotView = { signedPolicy: { digest }, tempGrants: [] };
    expect(applier.applyWsVerdict(temp.token, identity.publicKeyPem, wsSnap, now)).toBe(true);
    expect(applier.applyWsVerdict(bonus.token, identity.publicKeyPem, wsSnap, now)).toBe(true);
    expect(applier.applyWsVerdict(group.token, identity.publicKeyPem, wsSnap, now)).toBe(true);
    expect(applier.applyWsVerdict(curfewToken, identity.publicKeyPem, wsSnap, now)).toBe(true);
    expect(applier.applyWsVerdict(quitToken, identity.publicKeyPem, wsSnap, now)).toBe(true);

    expect(wsSnap.tempGrants?.map((g) => g.id)).toEqual([temp.id]);
    expect(wsSnap.bonusGrant?.id).toBe(bonus.id);
    expect(wsSnap.activeGrant?.id).toBe(group.id);
    expect(wsSnap.curfewPassActive).toBe(true);
    expect(wsSnap.quitPassActive).toBe(true);
    expect(store.data.tempGrants.map((g) => g.id)).toEqual([temp.id]);
    expect(store.data.bonusGrant?.id).toBe(bonus.id);

    // 2. Apply same tokens via HTTP snapshot
    const httpSnap: TokenSnapshotView = {
      signedPolicy: { digest },
      tempGrants: [{ ...temp }],
      bonusGrant: { ...bonus },
      activeGrant: { ...group },
      curfewPassToken: curfewToken,
      quitPassToken: quitToken,
    };
    applier.clearTransientState();
    applier.applySnapshotTokens({
      rawSnap: httpSnap,
      pem: identity.publicKeyPem,
      policyDigest: digest,
      currentSnapshot: null,
      isPairing: false,
      now,
    });

    expect(httpSnap.tempGrants?.map((g) => g.id)).toEqual([temp.id]);
    expect(httpSnap.bonusGrant?.id).toBe(bonus.id);
    expect(httpSnap.activeGrant?.id).toBe(group.id);
    expect(httpSnap.curfewPassActive).toBe(true);
    expect(httpSnap.curfewPassUntil).toBe(wsSnap.curfewPassUntil);
    expect(httpSnap.quitPassActive).toBe(true);
    expect(httpSnap.quitPassUntil).toBe(wsSnap.quitPassUntil);
  });

  it('rejects replayed bonus1, group, and revoke1 tokens across both WS and HTTP', () => {
    const { identity, store, applier } = makeEnv();
    const now = Date.now();
    const nowSec = Math.floor(now / 1000);
    const digest = 'b'.repeat(64);
    const oldMs = (nowSec - 60) * 1000;

    const oldBonusToken = makeSignedBonusAt(identity, oldMs, 10);
    const oldGroupToken = makeSignedGroupAt(identity, digest, 'games', oldMs, 10);
    const revokeToken = makeSignedRevoke(identity, 'all', nowSec);

    const snap: TokenSnapshotView = { signedPolicy: { digest }, tempGrants: [] };
    expect(applier.applyWsVerdict(revokeToken, identity.publicKeyPem, snap, now)).toBe(true);
    // Exact duplicate revoke1 replay is rejected
    expect(applier.applyWsVerdict(revokeToken, identity.publicKeyPem, snap, now)).toBe(false);
    // Older revoke1 epoch is rejected
    const olderRevokeToken = makeSignedRevoke(identity, 'temp', nowSec - 10);
    expect(applier.applyWsVerdict(olderRevokeToken, identity.publicKeyPem, snap, now)).toBe(false);

    // Stale bonus1 and metered group grant issued before lastRevokeEpoch are rejected on WS
    expect(applier.applyWsVerdict(oldBonusToken, identity.publicKeyPem, snap, now)).toBe(false);
    expect(applier.applyWsVerdict(oldGroupToken, identity.publicKeyPem, snap, now)).toBe(false);
    expect(snap.bonusGrant).toBeNull();
    expect(snap.activeGrant).toBeNull();

    // And rejected on HTTP snapshot as well
    const httpSnap: TokenSnapshotView = {
      signedPolicy: { digest },
      bonusGrant: { token: oldBonusToken } as any,
      activeGrant: { token: oldGroupToken } as any,
    };
    applier.applySnapshotTokens({
      rawSnap: httpSnap,
      pem: identity.publicKeyPem,
      policyDigest: digest,
      currentSnapshot: null,
      isPairing: false,
      now,
    });
    expect(httpSnap.bonusGrant).toBeNull();
    expect(httpSnap.activeGrant).toBeNull();
    expect(store.data.bonusGrant).toBeNull();
  });

  it('uses unified revoke1 cleanup across TrustStore and snapshot for id:, temp, bonus, groups, and all', () => {
    const { identity, store, applier } = makeEnv();
    const now = Date.now();
    const nowSec = Math.floor(now / 1000);
    const digest = 'c'.repeat(64);
    const tg1 = signTempGrant(identity, { kind: 'app', targets: ['steam'], minutes: 10 });
    const tg2 = signTempGrant(identity, { kind: 'domain', targets: ['example.com'], minutes: 10 });
    const cred1 = signGoalExpectationCredential(identity, { goalId: 'g1', apps: ['code'], domains: [] });
    const cred2 = signGoalExpectationCredential(identity, { goalId: 'g2', apps: ['obsidian'], domains: [] });
    const bonus = signBonusGrant(identity, { extraMinutes: 10 });
    const group = signGroupGrant(identity, { groupId: 'video', extraMinutes: 10, configDigest: digest });
    const curfewToken = signTimedToken(identity, 'curfew1', nowSec + 900);
    const quitToken = signQuitPass(identity, 10);

    const snap: TokenSnapshotView = {
      signedPolicy: { digest },
      tempGrants: [tg1, tg2],
      goalExpectationCredentials: [cred1, cred2],
      bonusGrant: bonus,
      activeGrant: group,
      curfewPassToken: curfewToken,
      curfewPassActive: true,
      curfewPassUntil: (nowSec + 900) * 1000,
      quitPassToken: quitToken,
      quitPassActive: true,
      quitPassUntil: (nowSec + 600) * 1000,
    };
    store.setVerifiedTempGrants([tg1, tg2], now);
    store.setVerifiedGoalExpectationCredentials([cred1, cred2]);
    store.setVerifiedBonusGrant(bonus);

    // Revoke single id
    const revIdToken = makeSignedRevoke(identity, `id:${tg1.id}`, nowSec + 1);
    expect(applier.applyWsVerdict(revIdToken, identity.publicKeyPem, snap, now + 1_000)).toBe(true);
    expect(snap.tempGrants?.map((g) => g.id)).toEqual([tg2.id]);
    expect(store.data.tempGrants.map((g) => g.id)).toEqual([tg2.id]);
    expect(snap.goalExpectationCredentials?.map((c) => c.id)).toEqual([cred1.id, cred2.id]);

    // Revoke groups only
    const revGroupsToken = makeSignedRevoke(identity, 'groups', nowSec + 2);
    expect(applier.applyWsVerdict(revGroupsToken, identity.publicKeyPem, snap, now + 2_000)).toBe(true);
    expect(snap.activeGrant).toBeNull();
    expect(snap.bonusGrant?.id).toBe(bonus.id);

    // Revoke all clears everything in both snapshot and trustStore
    const revAllToken = signRevokeToken(identity, 'all');
    const revAllFuture = makeSignedRevoke(identity, 'all', nowSec + 3);
    expect(revAllToken.startsWith('revoke1:all:')).toBe(true);
    expect(applier.applyWsVerdict(revAllFuture, identity.publicKeyPem, snap, now + 3_000)).toBe(true);
    expect(snap.tempGrants).toEqual([]);
    expect(snap.goalExpectationCredentials).toEqual([]);
    expect(snap.bonusGrant).toBeNull();
    expect(snap.activeGrant).toBeNull();
    expect(snap.curfewPassActive).toBe(false);
    expect(snap.curfewPassToken).toBe('');
    expect(snap.quitPassActive).toBe(false);
    expect(snap.quitPassToken).toBe('');
    expect(store.data.tempGrants).toEqual([]);
    expect(store.data.goalExpectationCredentials).toEqual([]);
    expect(store.data.bonusGrant).toBeNull();
    expect(store.data.emergency.phase).toBe('idle');

    // Direct helper check for id: cleanup on goalExpectationCredentials
    const target: TokenSnapshotView = {
      tempGrants: [tg1],
      goalExpectationCredentials: [cred1, cred2],
    };
    applyRevokeScopeCleanup(`id:${cred1.id}`, target);
    expect(target.goalExpectationCredentials?.map((c) => c.id)).toEqual([cred2.id]);
    expect(target.tempGrants?.map((g) => g.id)).toEqual([tg1.id]);
  });

  it('fails closed on invalid, foreign-key, expired, or non-canonical Base64 signatures', () => {
    const { identity, otherIdentity, applier } = makeEnv();
    const now = Date.now();
    const nowSec = Math.floor(now / 1000);
    const digest = 'd'.repeat(64);
    const snap: TokenSnapshotView = { signedPolicy: { digest }, tempGrants: [] };

    const foreignTemp = signTempGrant(otherIdentity, { kind: 'app', targets: ['steam'], minutes: 10 });
    expect(applier.applyWsVerdict(foreignTemp.token, identity.publicKeyPem, snap, now)).toBe(false);

    // Strip Base64 padding '=' -> non-canonical encoding must fail closed
    const curfewToken = signTimedToken(identity, 'curfew1', nowSec + 900);
    const unpadded = curfewToken.replace(/=+$/, '');
    expect(unpadded).not.toBe(curfewToken);
    expect(applier.applyWsVerdict(unpadded, identity.publicKeyPem, snap, now)).toBe(false);
    expect(snap.curfewPassActive).toBeUndefined();

    // Quit pass exceeding MAX_QUIT_PASS_MINUTES (30m) must fail closed
    const longQuitToken = signTimedToken(identity, 'quit1', nowSec + 60 * 60);
    expect(applier.applyWsVerdict(longQuitToken, identity.publicKeyPem, snap, now)).toBe(false);
    expect(snap.quitPassActive).toBeUndefined();

    // Unknown prefix or empty key fails closed
    expect(applier.applyWsVerdict('unknown1:foo:bar', identity.publicKeyPem, snap, now)).toBe(false);
    expect(applier.applyWsVerdict(curfewToken, '', snap, now)).toBe(false);

    // HTTP snapshot with forged unsigned flags is stripped
    const forgedHttp: TokenSnapshotView = {
      signedPolicy: { digest },
      curfewPassActive: true,
      curfewPassUntil: now + 60_000,
      curfewPassToken: unpadded,
      quitPassActive: true,
      quitPassUntil: now + 60_000,
      quitPassToken: longQuitToken,
      goalExpectationCredentials: [
        signGoalExpectationCredential(identity, { goalId: 'g1', apps: ['code'], domains: [] }),
      ],
      goalSet: {
        revision: 1,
        revocations: [],
        signature: signText(otherIdentity.privateKey, goalSetPayload(1, [], [])!),
      },
    };
    applier.applySnapshotTokens({
      rawSnap: forgedHttp,
      pem: identity.publicKeyPem,
      policyDigest: digest,
      currentSnapshot: null,
      isPairing: false,
      now,
    });
    expect(forgedHttp.curfewPassActive).toBe(false);
    expect(forgedHttp.curfewPassUntil).toBe(0);
    expect(forgedHttp.quitPassActive).toBe(false);
    expect(forgedHttp.quitPassUntil).toBe(0);
    expect(forgedHttp.goalExpectationCredentials).toEqual([]);
    expect(forgedHttp.goalSet).toBeUndefined();
  });

  it('preserves freshly WS-delivered temp1/bonus1 across delayed HTTP snapshots for 15s', () => {
    const { identity, applier } = makeEnv();
    const now = Date.now();
    const digest = 'e'.repeat(64);
    const tg = signTempGrant(identity, { kind: 'app', targets: ['steam'], minutes: 10 });
    const bonus = signBonusGrant(identity, { extraMinutes: 10 });

    const wsSnap: TokenSnapshotView = { signedPolicy: { digest }, tempGrants: [] };
    expect(applier.applyWsVerdict(tg.token, identity.publicKeyPem, wsSnap, now)).toBe(true);
    expect(applier.applyWsVerdict(bonus.token, identity.publicKeyPem, wsSnap, now)).toBe(true);

    // Delayed HTTP snapshot 5s later omits both -> preserved from WS transient state
    const delayed: TokenSnapshotView = { signedPolicy: { digest }, tempGrants: [], bonusGrant: null };
    applier.applySnapshotTokens({
      rawSnap: delayed,
      pem: identity.publicKeyPem,
      policyDigest: digest,
      currentSnapshot: wsSnap,
      isPairing: false,
      now: now + 5_000,
    });
    expect(delayed.tempGrants?.map((g) => g.id)).toEqual([tg.id]);
    expect(delayed.bonusGrant?.id).toBe(bonus.id);

    // Snapshot after 16s drops unconfirmed WS transient state
    const expiredWindow: TokenSnapshotView = { signedPolicy: { digest }, tempGrants: [], bonusGrant: null };
    applier.applySnapshotTokens({
      rawSnap: expiredWindow,
      pem: identity.publicKeyPem,
      policyDigest: digest,
      currentSnapshot: delayed,
      isPairing: false,
      now: now + 16_000,
    });
    expect(expiredWindow.tempGrants).toEqual([]);
    expect(expiredWindow.bonusGrant).toBeNull();
  });
});
