import { expect, it } from 'vitest';
import { cleanExpectedDomains } from '../../server/goal-expectation.js';
import {
  FOCUS_EXPECTED_MAX_DOMAINS,
  FOCUS_EXPECTED_MAX_PROCESSES,
  GOAL_EXPECTED_DOMAIN_MAX_LENGTH,
  GOAL_EXPECTED_MAX_DOMAINS,
} from '../../server/limits.js';
import { evaluateForeground, liveRoundMembers, resolveExpectation, resolveRoundExpectation } from './focusExpectation';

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

it('resolves explicit expected apps and domains only, filtering browsers/system and applying caps', () => {
  const r = resolveExpectation([
    { expectedApps: ['Code.exe', 'chrome', 'explorer'], expectedDomains: ['https://www.MOOC.example/a', 'docs.example'] },
    { expectedApps: ['code'], expectedDomains: ['docs.example'] },
  ]);
  expect(r).toMatchObject({ active: true, processes: ['code'], domains: ['docs.example', 'mooc.example'], tooLarge: false });
  expect(r.key).toBe(JSON.stringify({ processes: ['code'], domains: ['docs.example', 'mooc.example'] }));
  expect(resolveExpectation([])).toEqual({ active: false, processes: [], domains: [], tooLarge: false, key: '' });
  const domains = Array.from({ length: 65 }, (_, i) => `site${i}.example`);
  expect(resolveExpectation([{ expectedDomains: domains }])).toMatchObject({ active: false, tooLarge: true, key: '' });
});

it('disables verification when the round union exceeds process or domain caps, and builds a stable canonical key', () => {
  const many = Array.from({ length: 301 }, (_, i) => `app${i}`);
  expect(resolveExpectation([{ expectedApps: many }])).toMatchObject({ active: false, tooLarge: true, key: '' });
  const domains = Array.from({ length: 65 }, (_, i) => `site${i}.example`);
  expect(resolveExpectation([{ expectedDomains: domains }])).toMatchObject({ active: false, tooLarge: true });
  const a = resolveExpectation([{ expectedDomains: ['b.example', 'a.example'] }]);
  const b = resolveExpectation([{ expectedDomains: ['a.example', 'b.example'] }]);
  expect(a.key).toBe(b.key);
});

it('keeps exactly-at-cap round unions active and returns an empty inactive shape without expectations', () => {
  const appsAtCap = Array.from({ length: FOCUS_EXPECTED_MAX_PROCESSES }, (_, i) => `app${i}`);
  const atProcessCap = resolveExpectation([{ expectedApps: appsAtCap }]);
  expect(atProcessCap).toMatchObject({ active: true, tooLarge: false });
  expect(atProcessCap.processes).toHaveLength(FOCUS_EXPECTED_MAX_PROCESSES);
  expect(resolveExpectation([{ expectedApps: [...appsAtCap, 'overflow'] }]))
    .toMatchObject({ active: false, tooLarge: true, key: '' });

  const domainsAtCap = Array.from({ length: FOCUS_EXPECTED_MAX_DOMAINS }, (_, i) => `site${i}.example`);
  const atDomainCap = resolveExpectation([{ expectedDomains: domainsAtCap }]);
  expect(atDomainCap).toMatchObject({ active: true, tooLarge: false });
  expect(atDomainCap.domains).toHaveLength(FOCUS_EXPECTED_MAX_DOMAINS);
  expect(resolveExpectation([{ expectedDomains: domainsAtCap }, { expectedDomains: ['overflow.example'] }]))
    .toMatchObject({ active: false, tooLarge: true, key: '' });

  expect(resolveExpectation([])).toEqual({
    active: false, processes: [], domains: [], tooLarge: false, key: '',
  });
  expect(resolveExpectation([{ expectedDomains: ['bad domain'] }]))
    .toEqual({ active: false, processes: [], domains: [], tooLarge: false, key: '' });
});

it('normalizes and deduplicates members across tasks while keeping order-stable keys', () => {
  const r = resolveExpectation([
    { expectedApps: ['C:\\Apps\\Code.exe', 'code', 'chrome', 'explorer', 'lockapp', 'msedge'] },
    { expectedApps: ['code'] },
  ]);
  expect(r).toEqual({
    active: true,
    processes: ['code'],
    domains: [],
    tooLarge: false,
    key: JSON.stringify({ processes: ['code'], domains: [] }),
  });

  const a = resolveExpectation([
    { expectedApps: ['code', 'Obsidian'], expectedDomains: ['b.example', 'a.example'] },
  ]);
  const b = resolveExpectation([
    { expectedDomains: ['a.example', 'b.example'] },
    { expectedApps: ['obsidian', 'code'] },
  ]);
  expect(a.key).toBe(b.key);
  expect(a.key).toBe(JSON.stringify({ processes: ['code', 'obsidian'], domains: ['a.example', 'b.example'] }));
  expect(resolveExpectation([{ expectedDomains: ['c.example'] }]).key).not.toBe(a.key);
  expect(resolveExpectation([{ expectedDomains: ['bad domain'] }]).key).toBe('');
});

it('re-resolves round members from current task fields and falls back to snapshots for missing tasks', () => {
  const round = [
    { id: 'a', expectedApps: ['Old.exe'], expectedDomains: ['stale.example'] },
    { id: 'b', expectedDomains: ['old-b.example'] },
    { id: 'gone', expectedDomains: ['kept.example'] },
  ];
  const current = [
    { id: 'a', expectedApps: ['Code.exe'], expectedDomains: ['new.example'] },
    { id: 'b', expectedDomains: ['new-b.example'] },
  ];
  const r = resolveRoundExpectation(round, current);
  expect(r).toMatchObject({
    active: true,
    processes: ['code'],
    domains: ['kept.example', 'new-b.example', 'new.example'],
    tooLarge: false,
  });
  expect(round[0].expectedDomains).toEqual(['stale.example']);
  expect(resolveRoundExpectation(round, [])).toMatchObject({
    active: true,
    processes: ['old'],
    domains: ['kept.example', 'old-b.example', 'stale.example'],
  });
});

it('drops deleted or completed round members from live expectation resolution', () => {
  const members = [
    { id: 'a', name: 'A' },
    { id: 'b', name: 'B' },
    { id: 'c', name: 'C' },
  ];
  const current = [
    { id: 'a', done: false },
    { id: 'b', done: true },
    { id: 'd', done: false },
  ];
  expect(liveRoundMembers(members, current).map((member) => member.id)).toEqual(['a']);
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

it('matches a specific app without any policy group', () => {
  expect(resolveExpectation([{ expectedApps: ['Code.exe', 'code'] }]))
    .toMatchObject({ active: true, processes: ['code'] });
});
