import { describe, expect, it } from 'vitest';
import { classifyAuditEntry, filterAuditEntries } from './reviewFilter';
import type { AuditEntry } from '../types';

const sampleEntries: AuditEntry[] = [
  { id: '1', timestamp: 1, kind: 'focus', title: '完成一轮专注', detail: '25 分钟 · 写方案' },
  { id: '2', timestamp: 2, kind: 'grant', title: '批准 Bilibili 延时', detail: '临时放行 10 分钟' },
  { id: '3', timestamp: 3, kind: 'sign', title: '已导入 config.txt', detail: '重新签名并生效' },
  { id: '4', timestamp: 4, kind: 'emergency', title: '应急放行已恢复', detail: '恢复常规守护' },
  { id: '5', timestamp: 5, kind: 'group_edit', title: '编辑应用分组', detail: '影音娱乐' },
];

describe('reviewFilter 守护动态分类与筛选', () => {
  it('优先依据 kind 稳定归类，缺少 kind 时按文案降级归类且未知安全归为 other', () => {
    expect(classifyAuditEntry(sampleEntries[0])).toBe('focus');
    expect(classifyAuditEntry(sampleEntries[1])).toBe('access');
    expect(classifyAuditEntry(sampleEntries[2])).toBe('rules');
    expect(classifyAuditEntry(sampleEntries[3])).toBe('access');
    expect(classifyAuditEntry(sampleEntries[4])).toBe('rules');
    expect(classifyAuditEntry({ title: '未知历史事件', detail: '' })).toBe('other');
    expect(classifyAuditEntry({ title: '拦截 Bilibili', detail: '今日额度已用完' })).toBe('shield');
  });

  it('自动重置、配对与安全事件不属于授权与应急', () => {
    const records: AuditEntry[] = [
      { id: 'reset', timestamp: 1, kind: 'sign', title: '新的一天开始 · 自动重置今日使用额度', detail: '' },
      { id: 'pair', timestamp: 2, kind: 'sign', title: '已配对新设备 · 应急授权', detail: '' },
      { id: 'token', timestamp: 3, kind: 'security', title: '已撤销设备令牌', detail: '' },
      { id: 'recover', timestamp: 4, kind: 'recovery', title: '密钥接续', detail: '' },
      { id: 'tamper', timestamp: 5, kind: 'tamper', title: '配对码作废', detail: '' },
    ];
    expect(filterAuditEntries(records, 'access')).toEqual([]);
    expect(filterAuditEntries(records, 'rules')).toEqual(records.slice(0, 2));
    expect(filterAuditEntries(records, 'shield')).toEqual(records.slice(2));
  });

  it('按筛选器返回精确子集，all 保留全部条目', () => {
    const withLegacy = [
      ...sampleEntries,
      { id: '6', timestamp: 6, kind: 'unknown' as AuditEntry['kind'], title: '未知历史事件', detail: '' },
    ];
    expect(filterAuditEntries(withLegacy, 'all')).toHaveLength(6);
    expect(filterAuditEntries(withLegacy, 'focus').map((e) => e.id)).toEqual(['1']);
    expect(filterAuditEntries(withLegacy, 'shield')).toEqual([]);
    expect(filterAuditEntries(withLegacy, 'rules').map((e) => e.id)).toEqual(['3', '5']);
    expect(filterAuditEntries(withLegacy, 'access').map((e) => e.id)).toEqual(['2', '4']);
    expect(filterAuditEntries([], 'focus')).toEqual([]);
  });
});
