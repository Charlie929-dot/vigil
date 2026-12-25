import { describe, expect, it } from 'vitest';
import { classifyAuditEntry, filterAuditEntries } from './reviewFilter';
import type { AuditEntry } from '../types';

const sampleEntries: AuditEntry[] = [
  { id: '1', timestamp: 1, title: '完成一轮专注', detail: '25 分钟 · 写方案' },
  { id: '2', timestamp: 2, title: '拦截 Bilibili', detail: '今日额度已用完' },
  { id: '3', timestamp: 3, title: '已导入 config.txt', detail: '重新签名并生效' },
  { id: '4', timestamp: 4, title: '应急放行已恢复', detail: '恢复常规守护' },
  { id: '5', timestamp: 5, title: '未知历史事件', detail: '' },
];

describe('reviewFilter 守护动态分类与筛选', () => {
  it('按标题与详情将日志稳定归类，未知标题安全归为 other', () => {
    expect(classifyAuditEntry(sampleEntries[0])).toBe('focus');
    expect(classifyAuditEntry(sampleEntries[1])).toBe('shield');
    expect(classifyAuditEntry(sampleEntries[2])).toBe('rules');
    expect(classifyAuditEntry(sampleEntries[3])).toBe('shield');
    expect(classifyAuditEntry(sampleEntries[4])).toBe('other');
  });

  it('按筛选器返回精确子集，all 保留全部含 other 条目', () => {
    expect(filterAuditEntries(sampleEntries, 'all')).toHaveLength(5);
    expect(filterAuditEntries(sampleEntries, 'focus').map((e) => e.id)).toEqual(['1']);
    expect(filterAuditEntries(sampleEntries, 'shield').map((e) => e.id)).toEqual(['2', '4']);
    expect(filterAuditEntries(sampleEntries, 'rules').map((e) => e.id)).toEqual(['3']);
    expect(filterAuditEntries([], 'focus')).toEqual([]);
  });
});
