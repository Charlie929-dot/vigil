import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { COMPANION_EMERGENCY_MAX_ACKS } from '../server/limits';
import { attachDisplayMachineAcks, HttpRequestError, SyncEngine } from './sync';
import { computePublicKeyFingerprint, type SafeStorageLike } from './trustStore';

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir() },
  safeStorage: null,
}));

const baseWaiting = {
  phase: 'waiting' as const,
  requestId: 'EMG-100',
  target: '*',
  startedAt: 1_700_000_000_000,
  waitEndsAt: 0,
  releaseEndsAt: 0,
  reason: '紧急事务',
};

describe('attachDisplayMachineAcks', () => {
  it('只透传校验后的 machineAcks，拒绝伪造的 phase 等安全关键字段', () => {
    const raw = {
      phase: 'approved',
      requestId: 'EMG-100',
      receivedAt: 1_700_000_005_000,
      waitEndsAt: 1_700_000_065_000,
      releaseEndsAt: 1_700_001_865_000,
      decidedBy: 'guardian',
      selfGranted: true,
      machineAcks: [
        {
          peerId: 'peer-a',
          peerName: 'kabubu',
          requestId: 'EMG-100',
          startedAt: 1_700_000_002_000, // differs from client startedAt
          ackedAt: 1_700_000_003_000,
          extra: 'ignored',
        },
      ],
    };
    const merged = attachDisplayMachineAcks(baseWaiting, raw);
    expect(merged.phase).toBe('waiting');
    expect(merged.waitEndsAt).toBe(0);
    expect(merged.releaseEndsAt).toBe(0);
    expect((merged as any).receivedAt).toBeUndefined();
    expect((merged as any).decidedBy).toBeUndefined();
    expect((merged as any).selfGranted).toBeUndefined();
    expect(merged.machineAcks).toEqual([
      {
        peerId: 'peer-a',
        peerName: 'kabubu',
        requestId: 'EMG-100',
        startedAt: 1_700_000_002_000,
        ackedAt: 1_700_000_003_000,
      },
    ]);
  });

  it('过滤 requestId 不匹配或字段类型非法的项，并截断超长 peerName', () => {
    const longName = 'A'.repeat(100);
    const raw = {
      requestId: 'EMG-100',
      machineAcks: [
        { peerId: 'wrong-req', requestId: 'EMG-999', startedAt: 1, ackedAt: 10 },
        { peerId: '', requestId: 'EMG-100', startedAt: 1, ackedAt: 10 },
        { peerId: 123, requestId: 'EMG-100', startedAt: 1, ackedAt: 10 },
        { peerId: 'bad-acked-zero', requestId: 'EMG-100', startedAt: 1, ackedAt: 0 },
        { peerId: 'bad-acked-nan', requestId: 'EMG-100', startedAt: 1, ackedAt: Number.NaN },
        { peerId: 'bad-acked-str', requestId: 'EMG-100', startedAt: 1, ackedAt: '100' },
        { peerId: 'bad-started-neg', requestId: 'EMG-100', startedAt: -1, ackedAt: 10 },
        { peerId: 'bad-started-nan', requestId: 'EMG-100', startedAt: Number.NaN, ackedAt: 10 },
        { peerId: 'bad-started-str', requestId: 'EMG-100', startedAt: '1', ackedAt: 10 },
        null,
        {
          peerId: 'ok-1',
          peerName: longName,
          requestId: 'EMG-100',
          startedAt: 0,
          ackedAt: 42,
        },
        {
          peerId: '  ok-2  ',
          peerName: '   ',
          requestId: 'EMG-100',
          startedAt: 5,
          ackedAt: 50,
        },
        {
          peerId: 'ok-2',
          peerName: 'dup',
          requestId: 'EMG-100',
          startedAt: 5,
          ackedAt: 55,
        },
        {
          peerId: 'P'.repeat(100),
          requestId: 'EMG-100',
          startedAt: 6,
          ackedAt: 60,
        },
      ],
    };
    const merged = attachDisplayMachineAcks(baseWaiting, raw);
    expect(merged.machineAcks).toEqual([
      { peerId: 'ok-1', peerName: 'A'.repeat(64), requestId: 'EMG-100', startedAt: 0, ackedAt: 42 },
      { peerId: 'ok-2', requestId: 'EMG-100', startedAt: 5, ackedAt: 50 },
      { peerId: 'P'.repeat(64), requestId: 'EMG-100', startedAt: 6, ackedAt: 60 },
    ]);
  });

  it('将 machineAcks 上限控制在 COMPANION_EMERGENCY_MAX_ACKS', () => {
    const raw = {
      requestId: 'EMG-100',
      machineAcks: Array.from({ length: COMPANION_EMERGENCY_MAX_ACKS + 10 }, (_, i) => ({
        peerId: `peer-${i}`,
        requestId: 'EMG-100',
        startedAt: 100,
        ackedAt: 200 + i,
      })),
    };
    const merged = attachDisplayMachineAcks(baseWaiting, raw);
    expect(merged.machineAcks).toHaveLength(COMPANION_EMERGENCY_MAX_ACKS);
    expect(merged.machineAcks?.[0].peerId).toBe('peer-0');
    expect(merged.machineAcks?.[COMPANION_EMERGENCY_MAX_ACKS - 1].peerId).toBe(
      `peer-${COMPANION_EMERGENCY_MAX_ACKS - 1}`,
    );
  });

  it('当本机非 waiting、已 receivedAt > 0 或 raw requestId 不匹配时剥离 machineAcks', () => {
    const raw = {
      requestId: 'EMG-100',
      machineAcks: [{ peerId: 'peer-a', requestId: 'EMG-100', startedAt: 1, ackedAt: 2 }],
    };
    const withStale = { ...baseWaiting, machineAcks: raw.machineAcks };

    expect(attachDisplayMachineAcks({ ...withStale, phase: 'idle' as const }, raw)).not.toHaveProperty('machineAcks');
    expect(attachDisplayMachineAcks({ ...withStale, phase: 'approved' as const }, raw)).not.toHaveProperty('machineAcks');
    expect(attachDisplayMachineAcks({ ...withStale, receivedAt: 1_700_000_009_000 }, raw)).not.toHaveProperty('machineAcks');
    expect(attachDisplayMachineAcks(withStale, { ...raw, requestId: 'EMG-OTHER' })).not.toHaveProperty('machineAcks');
    expect(attachDisplayMachineAcks(withStale, null)).not.toHaveProperty('machineAcks');
  });
});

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

function makeSignedSnapshot(keyPair: crypto.KeyPairKeyObjectResult, revision = 1, recovery?: any) {
  const pubPem = keyPair.publicKey.export({ type: 'spki', format: 'pem' }).toString().trim();
  const fp = computePublicKeyFingerprint(pubPem);
  const policy = {
    presetName: 'Test',
    agentName: 'Vigil',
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
  const payload = JSON.stringify({ revision, policy });
  const signature = crypto
    .sign('sha256', Buffer.from(payload, 'utf8'), { key: keyPair.privateKey, dsaEncoding: 'ieee-p1363' })
    .toString('base64');
  return {
    serverFingerprint: fp,
    serverPublicKeyPem: pubPem,
    authorityMode: 'external_pa' as const,
    agentName: 'Vigil',
    onboardingDone: true,
    policy,
    signedPolicy: {
      payload,
      digest: crypto.createHash('sha256').update(payload, 'utf8').digest('hex'),
      signature,
      fingerprint: fp,
      signedAt: Date.now(),
      revision,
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
    recovery: recovery ?? { step: 'idle', history: [] },
    sessions: [],
    stats: { todayFocusMinutes: 0, todayRounds: 0, streakDays: 0, trustScore: 100, blockedAttemptsToday: 0 },
    devices: [],
  } as any;
}

describe('SyncEngine.recoveryAction & syncWithOfflineFallback', () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length > 0) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  function setupSync() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-sync-recovery-'));
    dirs.push(dir);
    const keyPair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pubPem = keyPair.publicKey.export({ type: 'spki', format: 'pem' }).toString().trim();
    const sync = new SyncEngine(
      { wipeData: async () => {}, stop: () => {}, ensureStarted: async () => ({ url: 'http://127.0.0.1:47820' }) } as any,
      { userDataDir: dir, safeStorage: makeMockSafeStorage() },
    );
    sync.trustStore.pinAuthority(pubPem, 'external_pa');
    const initial = makeSignedSnapshot(keyPair, 1);
    expect((sync as any).applyVerifiedSnapshot(initial)).toBe(true);
    return { sync, keyPair };
  }

  it('mirrors server challenge on online success and falls back to local trust state on network failure', async () => {
    const { sync, keyPair } = setupSync();
    const onlineSnap = makeSignedSnapshot(keyPair, 2, { step: 'challenge', challenge: 'srv-chal:abc', history: [] });
    vi.spyOn(sync as any, 'requestJson').mockResolvedValueOnce({ ok: true, snapshot: onlineSnap });

    const resOnline = await sync.recoveryAction('challenge');
    expect(sync.trustStore.data.recovery.challenge).toBe('srv-chal:abc');
    expect(resOnline.recovery.step).toBe('challenge');

    // Offline network failure on challenge falls back to local challenge and emits snapshot-updated
    const { sync: offlineSync } = setupSync();
    const updates: any[] = [];
    offlineSync.on('snapshot-updated', (s) => updates.push(s));
    vi.spyOn(offlineSync as any, 'requestJson').mockRejectedValueOnce(new Error('ECONNREFUSED'));

    const resOffline = await offlineSync.recoveryAction('challenge');
    expect(resOffline.recovery.step).toBe('challenge');
    expect(offlineSync.trustStore.data.recovery.step).toBe('challenge');
    expect(updates.length).toBeGreaterThanOrEqual(1);

    // Offline cancel clears local trustStore recovery state and falls back cleanly
    vi.spyOn(offlineSync as any, 'requestJson').mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await offlineSync.recoveryAction('cancel');
    expect(offlineSync.trustStore.data.recovery.step).toBe('idle');

    sync.stop();
    offlineSync.stop();
  });

  it('rethrows HTTP 4xx errors instead of falling back to offline merge', async () => {
    const { sync } = setupSync();
    vi.spyOn(sync as any, 'requestJson').mockRejectedValueOnce(new HttpRequestError('Bad request', 400));

    await expect(sync.recoveryAction('challenge')).rejects.toThrow('Bad request');
    expect(sync.trustStore.data.recovery.step).toBe('idle');
    sync.stop();
  });
});
