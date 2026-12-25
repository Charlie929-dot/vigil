import { describe, expect, it } from 'vitest';
import { createEmptyPolicy, parseClockMinutes } from '../../engine/policy';
import {
  addAppToPolicyTarget,
  addDomainsToPolicy,
  candidateDomains,
  clampSimMinuteFromRatio,
  computeToggledSimDow,
  getDirtyCategories,
  getGroupScheduleStatus,
  normalizeMinutesInput,
} from './rulesModel';

describe('规则录制合并', () => {
  it('连续录制的域名依次累积，不覆盖前一次结果', () => {
    let policy = createEmptyPolicy();
    const first = addDomainsToPolicy(policy, 'blocked', ['bilibili.com']);
    policy = first.policy;
    const second = addDomainsToPolicy(policy, 'blocked', ['douyin.com']);
    policy = second.policy;
    expect(first.added).toEqual(['bilibili.com']);
    expect(second.added).toEqual(['douyin.com']);
    expect(policy.blockedDomains).toEqual(['bilibili.com', 'douyin.com']);
    const duplicate = addDomainsToPolicy(policy, 'blocked', ['bilibili.com']);
    expect(duplicate.added).toEqual([]);
    expect(duplicate.policy).toBe(policy);
  });

  it('同一域名改录到其他清单时从原清单移除', () => {
    let policy = createEmptyPolicy();
    policy = addDomainsToPolicy(policy, 'blocked', ['docs.example.org']).policy;
    const moved = addDomainsToPolicy(policy, 'allowed', ['docs.example.org']);
    expect(moved.added).toEqual(['docs.example.org']);
    expect(moved.policy.blockedDomains).toEqual([]);
    expect(moved.policy.allowedDomains).toEqual(['docs.example.org']);
  });

  it('连续录制的应用依次进入同一清单，跳过重复项', () => {
    let policy = createEmptyPolicy();
    const first = addAppToPolicyTarget(policy, { kind: 'patterns' }, 'steam');
    policy = first.policy;
    const second = addAppToPolicyTarget(policy, { kind: 'patterns' }, 'discord');
    policy = second.policy;
    expect(first.added).toBe(true);
    expect(second.added).toBe(true);
    expect(policy.patterns).toEqual(['steam', 'discord']);
    const duplicate = addAppToPolicyTarget(policy, { kind: 'patterns' }, 'steam');
    expect(duplicate.added).toBe(false);
    expect(duplicate.policy).toBe(policy);
    expect(addAppToPolicyTarget(policy, { kind: 'patterns' }, 'chrome').added).toBe(false);
  });

  it('应用改录到不限时或应用组时从其他位置移出', () => {
    let policy = createEmptyPolicy();
    policy = addAppToPolicyTarget(policy, { kind: 'patterns' }, 'steam').policy;
    const allowed = addAppToPolicyTarget(policy, { kind: 'allowed' }, 'steam');
    expect(allowed.added).toBe(true);
    expect(allowed.policy.allowed).toContain('steam');
    expect(allowed.policy.patterns).toEqual([]);
    policy = {
      ...allowed.policy,
      appGroups: [{
        id: 'games', label: '游戏', apps: [], start: '19:00', end: '22:00',
        minutes: 30, usedMinutes: 0, color: '#2B6E5C',
      }],
    };
    const grouped = addAppToPolicyTarget(policy, { kind: 'group', groupId: 'games' }, 'steam');
    expect(grouped.added).toBe(true);
    expect(grouped.policy.allowed).not.toContain('steam');
    expect(grouped.policy.appGroups[0].apps).toEqual(['steam']);
  });
});

describe('常访站点候选', () => {
  it('规范化主机名、去重并排除已有规则和本机地址', () => {
    const policy = {
      ...createEmptyPolicy(),
      allowedDomains: ['docs.python.org'],
      blockedDomains: ['bilibili.com'],
    };
    const hosts = candidateDomains(
      ['www.zhihu.com', 'https://www.zhihu.com/x', 'ZHIHU.com', 'bilibili.com', 'docs.python.org', 'localhost', '127.0.0.1', 'bad'],
      policy,
    );
    expect(hosts).toEqual(['zhihu.com']);
  });

  it('最多返回 10 个候选', () => {
    const hosts = Array.from({ length: 15 }, (_, i) => `site${i}.example.com`);
    expect(candidateDomains(hosts, createEmptyPolicy())).toHaveLength(10);
  });
});

describe('时间推演与脏状态辅助函数', () => {
  const isWeekendAt = (dow: number, minute: number, curfewEnd: string) => {
    const endMin = parseClockMinutes(curfewEnd);
    const eveDow = endMin >= 0 && minute < endMin ? (dow + 6) % 7 : dow;
    return eveDow === 5 || eveDow === 6;
  };

  it('凌晨时段（00:00–curfew.end）切换工作日与周末作息时正确切到周六凌晨（继承周五晚宵禁）', () => {
    // 01:00 (minute 60) with curfew.end = 07:00
    const nextWeekendDow = computeToggledSimDow(false, 60, '07:00');
    expect(nextWeekendDow).toBe(6);
    expect(isWeekendAt(nextWeekendDow, 60, '07:00')).toBe(true);

    // Switching back from weekend to weekday at 01:00
    const nextWeekdayDow = computeToggledSimDow(true, 60, '07:00');
    expect(nextWeekdayDow).toBe(3);
    expect(isWeekendAt(nextWeekdayDow, 60, '07:00')).toBe(false);
  });

  it('日间与夜间（>= curfew.end）切换周末作息时使用周五（5）并正确判定周末', () => {
    const nextWeekendDow = computeToggledSimDow(false, 23 * 60, '07:00');
    expect(nextWeekendDow).toBe(5);
    expect(isWeekendAt(nextWeekendDow, 23 * 60, '07:00')).toBe(true);
    expect(computeToggledSimDow(true, 23 * 60, '07:00')).toBe(3);
  });

  it('应用分组模拟状态芯片正确区分放行中、宵禁拦截与未到时段', () => {
    expect(getGroupScheduleStatus(true, false)).toEqual({ status: 'allowed', label: '放行中' });
    expect(getGroupScheduleStatus(true, true)).toEqual({ status: 'curfew', label: '宵禁拦截' });
    expect(getGroupScheduleStatus(false, true)).toEqual({ status: 'curfew', label: '宵禁拦截' });
    expect(getGroupScheduleStatus(false, false)).toEqual({ status: 'outside', label: '未到时段' });
  });

  it('时间轴拖拽比例按 5 分钟步进并限制在 0..1435', () => {
    expect(clampSimMinuteFromRatio(-0.2)).toBe(0);
    expect(clampSimMinuteFromRatio(0.5)).toBe(720);
    expect(clampSimMinuteFromRatio(1.5)).toBe(1435);
  });

  it('分钟数输入规范化支持空串回退与范围限制', () => {
    expect(normalizeMinutesInput('', 30)).toBe(30);
    expect(normalizeMinutesInput('   ', 45)).toBe(45);
    expect(normalizeMinutesInput('0', 30)).toBe(0);
    expect(normalizeMinutesInput('9999', 30)).toBe(1440);
    expect(normalizeMinutesInput('-10', 30)).toBe(0);
    expect(normalizeMinutesInput('abc', 30)).toBe(30);
  });

  it('分类脏状态正确区分时间安排、应用分组与网站访问，并忽略实时已用时长', () => {
    const base = createEmptyPolicy();
    base.appGroups = [{
      id: 'g1', label: '游戏', apps: ['steam'], start: '19:00', end: '22:00',
      minutes: 30, usedMinutes: 5, color: '#2B6E5C',
    }];
    const same = structuredClone(base);
    same.appGroups[0].usedMinutes = 12;
    expect(getDirtyCategories(base, same)).toEqual([false, false, false]);

    const scheduleChanged = structuredClone(base);
    scheduleChanged.curfew.enabled = !base.curfew.enabled;
    expect(getDirtyCategories(base, scheduleChanged)).toEqual([true, false, false]);

    const appsChanged = structuredClone(base);
    appsChanged.appGroups[0].label = '娱乐';
    expect(getDirtyCategories(base, appsChanged)).toEqual([false, true, false]);

    const domainsChanged = structuredClone(base);
    domainsChanged.blockedDomains.push('example.com');
    expect(getDirtyCategories(base, domainsChanged)).toEqual([false, false, true]);
  });
});
