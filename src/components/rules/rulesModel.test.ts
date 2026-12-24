import { describe, expect, it } from 'vitest';
import { createEmptyPolicy } from '../../engine/policy';
import { addAppToPolicyTarget, addDomainsToPolicy, candidateDomains } from './rulesModel';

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
