import { expect, it } from 'vitest';
import { cleanExpectedAppGroupId, cleanExpectedDomains } from '../../server/goal-expectation.js';
import {
  FOCUS_EXPECTED_MAX_DOMAINS,
  FOCUS_EXPECTED_MAX_PROCESSES,
  GOAL_EXPECTED_APP_GROUP_MAX_LENGTH,
  GOAL_EXPECTED_DOMAIN_MAX_LENGTH,
  GOAL_EXPECTED_MAX_DOMAINS,
} from '../../server/limits.js';
import { evaluateForeground, resolveExpectation, resolveRoundExpectation } from './focusExpectation';

const group = (id: string, label: string, apps: string[]) => ({
  id, label, apps, start: '00:00', end: '00:00', minutes: 30, usedMinutes: 0, color: '#000',
});

it('rejects invalid expected app group ids and cleans surrounding whitespace', () => {
  expect(cleanExpectedAppGroupId(undefined)).toBeUndefined();
  expect(cleanExpectedAppGroupId(null)).toBeUndefined();
  expect(cleanExpectedAppGroupId('')).toBeUndefined();
  expect(cleanExpectedAppGroupId('   ')).toBeUndefined();
  expect(cleanExpectedAppGroupId('  study  ')).toBe('study');
  const max = 'a'.repeat(GOAL_EXPECTED_APP_GROUP_MAX_LENGTH);
  expect(cleanExpectedAppGroupId(max)).toBe(max);
  for (const bad of [42, true, {}, ['study'], 'a'.repeat(GOAL_EXPECTED_APP_GROUP_MAX_LENGTH + 1), 'stu\ndy', 'stu\u0000dy', 'study\t']) {
    expect(() => cleanExpectedAppGroupId(bad)).toThrow('应用组编号无效');
  }
});

it('validates, normalizes, deduplicates and sorts expected domains', () => {
  expect(cleanExpectedDomains(undefined)).toBeUndefined();
  expect(cleanExpectedDomains(null)).toBeUndefined();
  expect(cleanExpectedDomains([])).toBeUndefined();
  expect(cleanExpectedDomains(['https://www.Mooc.Example/a', 'docs.example', 'MOOC.example', 'www.docs.example']))
    .toEqual(['docs.example', 'mooc.example']);
  expect(cleanExpectedDomains(['sub.mooc.example', ' mooc.example '])).toEqual(['mooc.example', 'sub.mooc.example']);
  const maxList = Array.from({ length: GOAL_EXPECTED_MAX_DOMAINS }, (_, i) => `s${i}.example`);
  expect(cleanExpectedDomains(maxList)).toHaveLength(GOAL_EXPECTED_MAX_DOMAINS);
  for (const bad of [
    'mooc.example', 42, {}, [42], [''], ['   '],
    ['not a domain'], ['bad_domain.example'], ['mooc..example'], ['http://'],
    ['ftp://example.com'], ['www.'], ['http://a/b'],
  ]) {
    expect(() => cleanExpectedDomains(bad)).toThrow('请输入 1–16 个有效域名');
  }
  expect(() => cleanExpectedDomains([...maxList, 'overflow.example'])).toThrow('请输入 1–16 个有效域名');
  const tooLong = Array.from({ length: 4 }, () => 'a'.repeat(63)).join('.');
  expect(tooLong.length).toBeGreaterThan(GOAL_EXPECTED_DOMAIN_MAX_LENGTH);
  expect(() => cleanExpectedDomains([tooLong])).toThrow('请输入 1–16 个有效域名');
});

it('unions member expectations, filters browser/system apps, normalizes domains and records missing groups', () => {
  const r = resolveExpectation(
    [{ expectedAppGroupId: 'study' }, { expectedDomains: ['https://www.mooc.example/a', 'docs.example'] }],
    { appGroups: [group('study', '学习工具', ['Code.exe', 'chrome', 'explorer'])] },
  );
  expect(r).toMatchObject({ active: true, processes: ['code'], domains: ['docs.example', 'mooc.example'], groupLabels: ['学习工具'], missingGroups: [], tooLarge: false });
  expect(resolveExpectation([{ expectedAppGroupId: 'gone' }], { appGroups: [] })).toMatchObject({ active: false, missingGroups: ['gone'] });
  expect(resolveExpectation([{ expectedAppGroupId: 'gone' }, { expectedDomains: ['mooc.example'] }], { appGroups: [] })).toMatchObject({ active: true, missingGroups: ['gone'], domains: ['mooc.example'] });
});

it('disables verification when the round union exceeds process or domain caps, and builds a stable canonical key', () => {
  const many = Array.from({ length: 301 }, (_, i) => `app${i}`);
  expect(resolveExpectation([{ expectedAppGroupId: 'big' }], { appGroups: [{ id: 'big', label: '大组', apps: many, start: '00:00', end: '00:00', minutes: 1, usedMinutes: 0, color: '#000' }] })).toMatchObject({ active: false, tooLarge: true, key: '' });
  const domains = Array.from({ length: 65 }, (_, i) => `site${i}.example`);
  expect(resolveExpectation([{ expectedDomains: domains }], null)).toMatchObject({ active: false, tooLarge: true });
  const a = resolveExpectation([{ expectedDomains: ['b.example', 'a.example'] }], null);
  const b = resolveExpectation([{ expectedDomains: ['a.example', 'b.example'] }], null);
  expect(a.key).toBe(b.key);
});

it('keeps exactly-at-cap round unions active and returns an empty inactive shape without expectations', () => {
  const appsAtCap = Array.from({ length: FOCUS_EXPECTED_MAX_PROCESSES }, (_, i) => `app${i}`);
  const atProcessCap = resolveExpectation([{ expectedAppGroupId: 'cap' }], { appGroups: [group('cap', '上限', appsAtCap)] });
  expect(atProcessCap).toMatchObject({ active: true, tooLarge: false });
  expect(atProcessCap.processes).toHaveLength(FOCUS_EXPECTED_MAX_PROCESSES);
  expect(resolveExpectation([{ expectedAppGroupId: 'cap' }], { appGroups: [group('cap', '上限', [...appsAtCap, 'overflow'])] }))
    .toMatchObject({ active: false, tooLarge: true, key: '' });

  const domainsAtCap = Array.from({ length: FOCUS_EXPECTED_MAX_DOMAINS }, (_, i) => `site${i}.example`);
  const atDomainCap = resolveExpectation([{ expectedDomains: domainsAtCap }], null);
  expect(atDomainCap).toMatchObject({ active: true, tooLarge: false });
  expect(atDomainCap.domains).toHaveLength(FOCUS_EXPECTED_MAX_DOMAINS);
  expect(resolveExpectation([{ expectedDomains: domainsAtCap }, { expectedDomains: ['overflow.example'] }], null))
    .toMatchObject({ active: false, tooLarge: true, key: '' });

  expect(resolveExpectation([], null)).toEqual({
    active: false, processes: [], domains: [], groupLabels: [], missingGroups: [], tooLarge: false, key: '',
  });
  expect(resolveExpectation([{ expectedAppGroupId: 'empty', expectedDomains: ['bad domain'] }], { appGroups: [group('empty', '空组', ['chrome', 'explorer'])] }))
    .toEqual({ active: false, processes: [], domains: [], groupLabels: ['空组'], missingGroups: [], tooLarge: false, key: '' });
});

it('normalizes and deduplicates group members across members while keeping order-stable keys', () => {
  const r = resolveExpectation(
    [{ expectedAppGroupId: 'study' }, { expectedAppGroupId: 'study' }, { expectedAppGroupId: 'gone' }],
    { appGroups: [group('study', '学习工具', ['C:\\Apps\\Code.exe', 'code', 'chrome', 'explorer', 'lockapp', 'msedge'])] },
  );
  expect(r).toEqual({
    active: true,
    processes: ['code'],
    domains: [],
    groupLabels: ['学习工具'],
    missingGroups: ['gone'],
    tooLarge: false,
    key: JSON.stringify({ processes: ['code'], domains: [] }),
  });

  const a = resolveExpectation(
    [{ expectedAppGroupId: 'g' }, { expectedDomains: ['b.example', 'a.example'] }],
    { appGroups: [group('g', 'G', ['code', 'obsidian'])] },
  );
  const b = resolveExpectation(
    [{ expectedDomains: ['a.example', 'b.example'] }, { expectedAppGroupId: 'g' }],
    { appGroups: [group('g', 'G', ['obsidian', 'code'])] },
  );
  expect(a.key).toBe(b.key);
  expect(a.key).toBe(JSON.stringify({ processes: ['code', 'obsidian'], domains: ['a.example', 'b.example'] }));
  expect(resolveExpectation([{ expectedDomains: ['c.example'] }], null).key).not.toBe(a.key);
  expect(resolveExpectation([{ expectedAppGroupId: 'missing' }], null).key).toBe('');
});

it('re-resolves round members from current task fields and falls back to snapshots for missing tasks', () => {
  const round = [
    { id: 'a', expectedAppGroupId: 'old', expectedDomains: ['stale.example'] },
    { id: 'b', expectedDomains: ['old-b.example'] },
    { id: 'gone', expectedDomains: ['kept.example'] },
  ];
  const current = [
    { id: 'a', expectedAppGroupId: 'study', expectedDomains: ['new.example'] },
    { id: 'b', expectedDomains: ['new-b.example'] },
  ];
  const r = resolveRoundExpectation(round, current, {
    appGroups: [group('study', '学习工具', ['Code.exe', 'chrome'])],
  });
  expect(r).toMatchObject({
    active: true,
    processes: ['code'],
    domains: ['kept.example', 'new-b.example', 'new.example'],
    groupLabels: ['学习工具'],
    missingGroups: [],
    tooLarge: false,
  });
  expect(round[0].expectedDomains).toEqual(['stale.example']);
  expect(resolveRoundExpectation(round, [], null)).toMatchObject({
    active: true,
    domains: ['kept.example', 'old-b.example', 'stale.example'],
    missingGroups: ['old'],
  });
});

it('classifies unavailable, neutral, browser domain and non-browser process cases', () => {
  const expected = { active: true, processes: ['code'], domains: ['mooc.example'] };
  expect(evaluateForeground(expected, { watcherReady: false, process: 'code', host: null, self: false })).toEqual({ kind: 'unavailable' });
  expect(evaluateForeground(expected, { watcherReady: true, process: 'unknown', host: null, self: false })).toEqual({ kind: 'unavailable' });
  expect(evaluateForeground(expected, { watcherReady: true, process: 'code', host: null, self: true })).toEqual({ kind: 'neutral' });
  expect(evaluateForeground(expected, { watcherReady: true, process: 'explorer', host: null, self: false })).toEqual({ kind: 'neutral' });
  expect(evaluateForeground(expected, { watcherReady: true, process: 'code', host: null, self: false })).toEqual({ kind: 'match' });
  expect(evaluateForeground(expected, { watcherReady: true, process: 'chrome', host: 'sub.mooc.example', self: false })).toEqual({ kind: 'match' });
  expect(evaluateForeground(expected, { watcherReady: true, process: 'chrome', host: 'bilibili.com', self: false })).toEqual({ kind: 'offTarget', reason: 'browser' });
  expect(evaluateForeground(expected, { watcherReady: true, process: 'chrome', host: null, self: false })).toEqual({ kind: 'offTarget', reason: 'browser-unknown' });
  expect(evaluateForeground(expected, { watcherReady: true, process: 'steam', host: null, self: false })).toEqual({ kind: 'offTarget', reason: 'app' });
});

it('treats inactive expectations and empty processes as unavailable, and normalizes inputs', () => {
  expect(evaluateForeground({ active: false, processes: ['code'], domains: ['mooc.example'] }, { watcherReady: true, process: 'code', host: null, self: false })).toEqual({ kind: 'unavailable' });
  expect(evaluateForeground({ active: true, processes: ['code'], domains: [] }, { watcherReady: true, process: '', host: null, self: false })).toEqual({ kind: 'unavailable' });
  expect(evaluateForeground({ active: true, processes: ['code'], domains: [] }, { watcherReady: true, process: '   ', host: null, self: false })).toEqual({ kind: 'unavailable' });
  expect(evaluateForeground({ active: true, processes: ['code'], domains: [] }, { watcherReady: false, process: 'code', host: null, self: true })).toEqual({ kind: 'unavailable' });
  expect(evaluateForeground({ active: true, processes: ['code'], domains: [] }, { watcherReady: true, process: 'C:\\Apps\\Code.exe', host: null, self: false })).toEqual({ kind: 'match' });
  expect(evaluateForeground({ active: true, processes: ['code'], domains: ['mooc.example'] }, { watcherReady: true, process: 'chrome', host: 'https://WWW.Mooc.Example/a', self: false })).toEqual({ kind: 'match' });
  expect(evaluateForeground({ active: true, processes: ['code'], domains: ['mooc.example'] }, { watcherReady: true, process: 'chrome', host: 'mooc.example.', self: false })).toEqual({ kind: 'match' });
  expect(evaluateForeground({ active: true, processes: ['code'], domains: ['mooc.example'] }, { watcherReady: true, process: 'chrome', host: 'about:blank', self: false })).toEqual({ kind: 'offTarget', reason: 'browser-unknown' });
  expect(evaluateForeground({ active: true, processes: ['code'], domains: ['mooc.example'] }, { watcherReady: true, process: 'chrome', host: '', self: false })).toEqual({ kind: 'offTarget', reason: 'browser-unknown' });
  expect(evaluateForeground({ active: true, processes: ['code'], domains: ['sub.mooc.example'] }, { watcherReady: true, process: 'chrome', host: 'mooc.example', self: false })).toEqual({ kind: 'offTarget', reason: 'browser' });
});

it('never matches browsers by process and treats system or self windows as neutral', () => {
  expect(evaluateForeground({ active: true, processes: ['chrome'], domains: [] }, { watcherReady: true, process: 'chrome', host: 'mooc.example', self: false })).toEqual({ kind: 'offTarget', reason: 'browser' });
  expect(evaluateForeground({ active: true, processes: ['code'], domains: ['mooc.example'] }, { watcherReady: true, process: 'chrome', host: 'mooc.example', self: true })).toEqual({ kind: 'neutral' });
  expect(evaluateForeground({ active: true, processes: ['code'], domains: ['mooc.example'] }, { watcherReady: true, process: 'lockapp', host: null, self: false })).toEqual({ kind: 'neutral' });
  expect(evaluateForeground({ active: true, processes: ['code'], domains: [] }, { watcherReady: true, process: 'msedge.exe', host: null, self: false })).toEqual({ kind: 'offTarget', reason: 'browser-unknown' });
});

it('resolves the unlimited apps list without creating a quota group', () => {
  const policy = { appGroups: [], allowed: ['notepad.exe'] };
  expect(resolveExpectation([{ expectedAppGroupId: '@allowed' }], policy).processes).toEqual(['notepad']);
  expect(policy.appGroups).toEqual([]);
});

it('matches a specific app without any policy group', () => {
  expect(resolveExpectation([{ expectedApps: ['Code.exe', 'code'] }], { appGroups: [] }))
    .toMatchObject({ active: true, processes: ['code'], groupLabels: ['VS Code'] });
});
