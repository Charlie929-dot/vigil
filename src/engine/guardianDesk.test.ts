import { describe, it, expect } from 'vitest';
import {
  compatibleOverview,
  createDraft,
  draftKey,
  matchRecord,
  grantLabel,
  decisionLabel,
  type Entry,
} from './guardianDesk';
import type { TempGrant } from '../types';

const row: Entry = {
  key: 'row1',
  id: 'shared',
  app: 'discord',
  decision: 'partial',
  minutes: 3,
  requested: 15,
  source: '外部助手 · Muse',
  createdAt: 123,
  expires: 2000,
  grantUntil: 5000,
  grantId: 'g',
  reason: '允许',
  own: false,
  error: false,
  availableChars: 0,
};
const grant: TempGrant = {
  id: 'g',
  targets: ['discord'],
  kind: 'app',
  expiresAt: 5000,
  signature: 'sample',
  token: 'sample',
};

describe('Guardian desktop state', () => {
  it('distinguishes the assistant deadline from the supplement deadline', () => {
    const waiting = { ...row, decision: 'need_info' as const, confirmExpiresAt: 9000 };
    expect(decisionLabel(waiting, 2000)).toBe('待助手确认');
    expect(decisionLabel(waiting, 9000)).toBe('确认已过期');
  });
  it('partitions text drafts by target and opaque record key, not by a caller-chosen id', () => {
    expect(draftKey('Steam.exe')).toBe(draftKey('steam'));
    expect(draftKey('Steam.exe')).not.toBe(draftKey('Discord'));
    expect(draftKey('Steam', 'a')).not.toBe(draftKey('Steam', 'b'));
    expect(draftKey('steam', 'a')).not.toBe(draftKey('steam'));
    expect(createDraft().id).not.toBe(createDraft().id);
  });
  it('keeps records from an older running service selectable without using the expired request window as a license', () => {
    const past = { ...row, grantId: undefined, grantUntil: undefined };
    const result = compatibleOverview({
      daily: 30,
      remaining: 10,
      history: [past, { ...past, own: true }].map((r) => ({ ...r, key: '', source: '' })),
    });
    expect(result.history[0].key).not.toBe(result.history[1].key);
    expect(grantLabel(result.history[0], [grant], 999, true)).toContain('未知');
  });
  it('finds application, source and decision while excluding private text', () => {
    expect(matchRecord(row, 'muse DISCORD 部分批准', 3000)).toBe(true);
    expect(matchRecord(row, '允许', 3000)).toBe(false);
    expect(decisionLabel({ ...row, decision: 'need_info' }, 2000)).toBe('补充已过期');
    expect(decisionLabel(row, 5001)).toBe('部分批准');
  });
  it('checks a specific verified grant, its target and the actual license deadline', () => {
    expect(grantLabel(row, [grant], 3000, true)).toContain('本机已验签');
    expect(grantLabel(row, [grant], 5000, true)).toBe('授权已到期');
    expect(grantLabel(row, [], 3000, true)).toContain('未检测到');
    expect(grantLabel(row, [{ ...grant, targets: ['other'] }], 3000, true)).toContain('未检测到');
    expect(grantLabel(row, [grant], 3000, false)).toContain('未就绪');
    expect(grantLabel({ ...row, grantUntil: undefined }, [grant], 3000, true)).toContain('未知');
  });
});
