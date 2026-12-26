import os from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import { COMPANION_EMERGENCY_MAX_ACKS } from '../server/limits';
import { attachDisplayMachineAcks } from './sync';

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
