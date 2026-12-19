import { expect, it } from 'vitest';
import { createEmptyPolicy } from './policy';
import { ruleChanges, rulePatch } from './ruleChanges';

it('reviews net changes across categories and ignores live usage', () => {
  const base = createEmptyPolicy('Guard');
  base.appGroups = [{ id: 'a', label: 'Games', apps: ['game'], minutes: 20,
    start: '18:00', end: '21:00', usedMinutes: 2, color: '#123456' }];
  const next = structuredClone(base);
  next.appGroups[0].usedMinutes++;
  next.legacyUsedMinutes++;
  next.graceUsedToday++;
  next.tasks = ['private'];
  expect(ruleChanges(base, next)).toEqual([]);
  expect(rulePatch(base, next)).toEqual({});
  next.appGroups[0].minutes = 35;
  next.curfew.enabled = !base.curfew.enabled;
  next.blockedDomains.push('example.org');
  expect(ruleChanges(base, next)).toEqual([
    expect.stringContaining('夜间宵禁'),
    expect.stringContaining('example.org'),
    expect.stringContaining('35 分钟'),
  ]);
  const patch = rulePatch(base, next);
  expect(Object.keys(patch).sort()).toEqual(['appGroups', 'blockedDomains', 'curfew']);
  expect(patch.appGroups[0]).not.toHaveProperty('usedMinutes');
  expect(base.appGroups[0].minutes).toBe(20);

  const reordered = structuredClone(base);
  reordered.allowed = ['obsidian', 'code'];
  const reorderedNext = structuredClone(reordered);
  reorderedNext.allowed = ['code', 'obsidian'];
  expect(ruleChanges(reordered, reorderedNext)).toEqual(['不限时应用 · 调整顺序']);
});
