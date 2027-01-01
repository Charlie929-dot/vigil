import { describe, expect, it } from 'vitest';
import { createEmptyPolicy, normalizeProcessName, parseClockMinutes } from '../../engine/policy';
import type { AppGroup, PolicyConfig } from '../../types';
import {
  addAppToPolicyTarget,
  addDomainsToPolicy,
  candidateDomains,
  clampSimMinuteFromRatio,
  computeToggledSimDow,
  createAppGroupInPolicy,
  deleteAppGroupFromPolicy,
  getDirtyCategories,
  getGroupScheduleStatus,
  moveAppsToAllowed,
  moveAppsToGroup,
  moveAppsToPatterns,
  normalizeAppList,
  normalizeMinutesInput,
  removeAppsFromOrigin,
  splitProtectedApps,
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

function makeGroup(id: string, label: string, apps: string[]): AppGroup {
  return {
    id,
    label,
    apps,
    start: '19:00',
    end: '22:00',
    minutes: 30,
    usedMinutes: 0,
    color: '#2B6E5C',
  };
}

function assertMembershipInvariants(policy: PolicyConfig) {
  const allowedSet = new Set(policy.allowed.map(normalizeProcessName));
  const patternSet = new Set(policy.patterns.map(normalizeProcessName));
  for (const app of allowedSet) {
    expect(patternSet.has(app), `${app} should not be in both allowed and patterns`).toBe(false);
  }
  const seenInGroup = new Set<string>();
  for (const group of policy.appGroups) {
    for (const raw of group.apps) {
      const app = normalizeProcessName(raw);
      expect(allowedSet.has(app), `${app} should not be in both allowed and group ${group.id}`).toBe(false);
      expect(seenInGroup.has(app), `${app} should not belong to multiple groups`).toBe(false);
      seenInGroup.add(app);
    }
  }
}

describe('应用归属互斥不变量（rulesModel）', () => {
  it('normalizeAppList 与 splitProtectedApps 规范化、去重并分离受保护进程', () => {
    expect(normalizeAppList(['Steam.exe', 'steam', '  DISCORD.EXE ', ''])).toEqual(['steam', 'discord']);
    const split = splitProtectedApps(['Steam.exe', 'chrome.exe', 'explorer.exe', 'discord']);
    expect(split.valid).toEqual(['steam', 'discord']);
    expect(split.skipped).toEqual(['chrome', 'explorer']);
  });

  it('moveAppsToAllowed 将应用移入不限时，并同步从 patterns 与所有 appGroups 清除', () => {
    const base: PolicyConfig = {
      ...createEmptyPolicy(),
      allowed: ['obsidian'],
      patterns: ['steam', 'discord'],
      appGroups: [
        makeGroup('g1', '游戏', ['steam', 'epic']),
        makeGroup('g2', '社交', ['discord', 'wechat']),
      ],
    };
    const res = moveAppsToAllowed(base, ['Steam.exe', 'discord']);
    expect(res.changed).toBe(true);
    expect(res.policy.allowed).toEqual(['obsidian', 'steam', 'discord']);
    expect(res.policy.patterns).toEqual([]);
    expect(res.policy.appGroups[0].apps).toEqual(['epic']);
    expect(res.policy.appGroups[1].apps).toEqual(['wechat']);
    assertMembershipInvariants(res.policy);

    // 重复添加已在不限时且无残留的应用为 no-op
    const noop = moveAppsToAllowed(res.policy, ['steam']);
    expect(noop.changed).toBe(false);
    expect(noop.policy).toBe(res.policy);

    // 支持单应用 beforeApp 排序
    const reordered = moveAppsToAllowed(res.policy, ['discord'], 'obsidian');
    expect(reordered.changed).toBe(true);
    expect(reordered.policy.allowed).toEqual(['discord', 'obsidian', 'steam']);
    assertMembershipInvariants(reordered.policy);
  });

  it('moveAppsToAllowed 可清理历史残留（已在 allowed 中但同时存在于 patterns/group）', () => {
    const dirty: PolicyConfig = {
      ...createEmptyPolicy(),
      allowed: ['steam'],
      patterns: ['steam'],
      appGroups: [makeGroup('g1', '游戏', ['steam'])],
    };
    const cleaned = moveAppsToAllowed(dirty, ['steam']);
    expect(cleaned.changed).toBe(true);
    expect(cleaned.policy.allowed).toEqual(['steam']);
    expect(cleaned.policy.patterns).toEqual([]);
    expect(cleaned.policy.appGroups[0].apps).toEqual([]);
    assertMembershipInvariants(cleaned.policy);
  });

  it('moveAppsToPatterns 跳过受保护进程并从 allowed 移除有效应用', () => {
    const base: PolicyConfig = {
      ...createEmptyPolicy(),
      allowed: ['steam', 'obsidian', 'chrome'],
      patterns: ['wechat'],
    };
    const res = moveAppsToPatterns(base, ['steam', 'chrome', 'discord']);
    expect(res.changed).toBe(true);
    expect(res.valid).toEqual(['steam', 'discord']);
    expect(res.skipped).toEqual(['chrome']);
    expect(res.policy.allowed).toEqual(['obsidian', 'chrome']);
    expect(res.policy.patterns).toEqual(['wechat', 'steam', 'discord']);
    assertMembershipInvariants(res.policy);

    // 全是受保护进程时不修改策略
    const onlyProtected = moveAppsToPatterns(res.policy, ['chrome', 'explorer']);
    expect(onlyProtected.changed).toBe(false);
    expect(onlyProtected.valid).toEqual([]);
    expect(onlyProtected.skipped).toEqual(['chrome', 'explorer']);
    expect(onlyProtected.policy).toBe(res.policy);

    // 支持 beforeApp 排序
    const reordered = moveAppsToPatterns(res.policy, ['discord'], 'wechat');
    expect(reordered.changed).toBe(true);
    expect(reordered.policy.patterns).toEqual(['discord', 'wechat', 'steam']);
  });

  it('moveAppsToGroup 从 allowed 和其他应用组移出，跳过受保护进程与不存在的组', () => {
    const base: PolicyConfig = {
      ...createEmptyPolicy(),
      allowed: ['steam', 'obsidian'],
      appGroups: [
        makeGroup('g1', '游戏', ['epic']),
        makeGroup('g2', '社交', ['discord', 'wechat']),
      ],
    };
    const res = moveAppsToGroup(base, 'g1', ['steam', 'discord', 'chrome']);
    expect(res.changed).toBe(true);
    expect(res.valid).toEqual(['steam', 'discord']);
    expect(res.skipped).toEqual(['chrome']);
    expect(res.policy.allowed).toEqual(['obsidian']);
    expect(res.policy.appGroups[0].apps).toEqual(['epic', 'steam', 'discord']);
    expect(res.policy.appGroups[1].apps).toEqual(['wechat']);
    assertMembershipInvariants(res.policy);

    // 组内排序
    const reordered = moveAppsToGroup(res.policy, 'g1', ['discord'], 'epic');
    expect(reordered.changed).toBe(true);
    expect(reordered.policy.appGroups[0].apps).toEqual(['discord', 'epic', 'steam']);
    assertMembershipInvariants(reordered.policy);

    // 不存在的分组不修改策略
    const missing = moveAppsToGroup(res.policy, 'nonexistent', ['wechat']);
    expect(missing.changed).toBe(false);
    expect(missing.policy).toBe(res.policy);
  });

  it('removeAppsFromOrigin 按来源清理，移出应用组时同步清理不再属于任何组的 patterns', () => {
    const base: PolicyConfig = {
      ...createEmptyPolicy(),
      allowed: ['obsidian', 'code'],
      patterns: ['steam', 'discord', 'standalone'],
      appGroups: [
        makeGroup('g1', '游戏', ['steam', 'discord']),
        makeGroup('g2', '社交', ['discord']),
      ],
    };

    const fromAllowed = removeAppsFromOrigin(base, ['obsidian'], { kind: 'allowed' });
    expect(fromAllowed.changed).toBe(true);
    expect(fromAllowed.policy.allowed).toEqual(['code']);

    const fromPatterns = removeAppsFromOrigin(base, ['standalone'], { kind: 'patterns' });
    expect(fromPatterns.changed).toBe(true);
    expect(fromPatterns.policy.patterns).toEqual(['steam', 'discord']);

    // 从 g1 移出 steam 和 discord：steam 不再属于任何组故从 patterns 移除，discord 仍在 g2 故保留在 patterns
    const fromGroup = removeAppsFromOrigin(base, ['steam', 'discord'], { kind: 'group', groupId: 'g1' });
    expect(fromGroup.changed).toBe(true);
    expect(fromGroup.policy.appGroups[0].apps).toEqual([]);
    expect(fromGroup.policy.appGroups[1].apps).toEqual(['discord']);
    expect(fromGroup.policy.patterns).toEqual(['discord', 'standalone']);

    // 从 detected 批量移除会清空 allowed、patterns 和所有 appGroups 中的对应应用
    const fromDetected = removeAppsFromOrigin(base, ['code', 'discord'], { kind: 'detected' });
    expect(fromDetected.changed).toBe(true);
    expect(fromDetected.policy.allowed).toEqual(['obsidian']);
    expect(fromDetected.policy.patterns).toEqual(['steam', 'standalone']);
    expect(fromDetected.policy.appGroups[0].apps).toEqual(['steam']);
    expect(fromDetected.policy.appGroups[1].apps).toEqual([]);
  });

  it('createAppGroupInPolicy 与 deleteAppGroupFromPolicy 维持互斥并正确清理 patterns', () => {
    const base: PolicyConfig = {
      ...createEmptyPolicy(),
      allowed: ['steam', 'obsidian'],
      patterns: ['discord', 'epic', 'standalone'],
      appGroups: [makeGroup('g1', '旧组', ['discord', 'epic'])],
    };

    const created = createAppGroupInPolicy(base, makeGroup('g2', '新组', ['Steam.exe', 'discord', 'steam']));
    expect(created.allowed).toEqual(['obsidian']);
    expect(created.appGroups[0].apps).toEqual(['epic']);
    expect(created.appGroups[1].apps).toEqual(['steam', 'discord']);
    assertMembershipInvariants(created);

    // 删除 g1：epic 不再属于任何组，从 patterns 清除；discord 仍在 g2，保留；standalone 无关，保留
    const deleted = deleteAppGroupFromPolicy(created, 'g1');
    expect(deleted.appGroups.map((g) => g.id)).toEqual(['g2']);
    expect(deleted.patterns).toEqual(['discord', 'standalone']);
    assertMembershipInvariants(deleted);

    // 删除不存在的组返回原引用
    expect(deleteAppGroupFromPolicy(deleted, 'missing')).toBe(deleted);
  });

  it('连续执行多种迁移操作后始终满足全局互斥不变量', () => {
    let policy: PolicyConfig = {
      ...createEmptyPolicy(),
      allowed: ['obsidian', 'code'],
      patterns: ['bilibili'],
      appGroups: [makeGroup('g1', '游戏', ['steam'])],
    };
    assertMembershipInvariants(policy);

    policy = createAppGroupInPolicy(policy, makeGroup('g2', '社交', ['wechat', 'code']));
    assertMembershipInvariants(policy);

    policy = moveAppsToAllowed(policy, ['steam', 'bilibili']).policy;
    assertMembershipInvariants(policy);

    policy = moveAppsToPatterns(policy, ['obsidian']).policy;
    assertMembershipInvariants(policy);

    policy = moveAppsToGroup(policy, 'g1', ['wechat', 'steam']).policy;
    assertMembershipInvariants(policy);

    policy = deleteAppGroupFromPolicy(policy, 'g2');
    assertMembershipInvariants(policy);

    policy = removeAppsFromOrigin(policy, ['steam'], { kind: 'group', groupId: 'g1' }).policy;
    assertMembershipInvariants(policy);
  });
});
