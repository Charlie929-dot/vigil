import { describe, expect, it } from 'vitest';
import { createAgentLockPolicy } from './policy.mjs';
import {
  applyAppRule,
  applyCurfewUpdate,
  applyDomainRule,
  applyGroupUpdate,
  applyMoveAppsToGroup,
  applyTasksUpdate,
} from './policy-mutations.mjs';

describe('server/policy-mutations.mjs shared mutation primitives', () => {
  it('rejects noncanonical actions and invalid group patches without partial writes', () => {
    const policy = createAgentLockPolicy('PA');
    const before = structuredClone(policy);
    for (const action of [' allow ', ['allow']]) {
      expect(applyAppRule(policy, { action, processName: 'steam.exe' }).ok).toBe(false);
      expect(applyDomainRule(policy, { action, domain: 'example.org' }).ok).toBe(false);
    }
    expect(applyGroupUpdate(policy, policy.appGroups[0].id, { minutes: 7, end: '25:00' }).ok).toBe(false);
    expect(policy).toEqual(before);
  });

  it('clears blockedApps when moving a non-browser app to a restricted group via block', () => {
    const policy = createAgentLockPolicy('PA');
    policy.blockedApps = ['steam'];
    const res = applyAppRule(policy, { action: 'block', processName: 'steam.exe' });
    expect(res.ok).toBe(true);
    expect(policy.blockedApps).not.toContain('steam');
    expect(policy.appGroups[0].apps).toContain('steam');
  });

  it('puts browsers into blockedApps on block and rejects moving browsers into appGroups', () => {
    const policy = createAgentLockPolicy('PA');
    expect(applyAppRule(policy, { action: 'block', processName: 'chrome.exe' }).ok).toBe(true);
    expect(policy.blockedApps).toContain('chrome');
    expect(applyMoveAppsToGroup(policy, { apps: ['chrome'], groupId: policy.appGroups[0].id }).ok).toBe(false);
  });

  it('handles double .exe suffix and rejects no-op moves in applyMoveAppsToGroup', () => {
    const policy = createAgentLockPolicy('PA');
    const targetGroup = policy.appGroups[0];
    const first = applyMoveAppsToGroup(policy, { apps: ['demo.exe.exe', 'demo.exe'], groupId: targetGroup.id });
    expect(first.ok).toBe(true);
    expect(targetGroup.apps.filter((a) => a.startsWith('demo'))).toHaveLength(1);
    const noop = applyMoveAppsToGroup(policy, { apps: ['demo.exe'], groupId: targetGroup.id });
    expect(noop.ok).toBe(false);
  });

  it('applies domain, group, curfew, and tasks mutations with strict validation', () => {
    const policy = createAgentLockPolicy('PA');
    expect(applyDomainRule(policy, { action: 'block', domain: 'https://www.Video.Example/watch' })).toMatchObject({
      ok: true,
      domain: 'video.example',
    });
    expect(policy.blockedDomains).toContain('video.example');
    expect(applyDomainRule(policy, { action: 'allow', domain: 'video.example' }).ok).toBe(true);
    expect(policy.blockedDomains).not.toContain('video.example');
    expect(policy.allowedDomains).toContain('video.example');
    expect(applyDomainRule(policy, { action: 'bad', domain: 'video.example' }).ok).toBe(false);

    expect(applyGroupUpdate(policy, policy.appGroups[0].id, { minutes: 45, start: '09:00', end: '21:00' }).ok).toBe(true);
    expect(applyGroupUpdate(policy, policy.appGroups[0].id, { minutes: -5 }).ok).toBe(false);
    expect(applyGroupUpdate(policy, policy.appGroups[0].id, { start: '25:00' }).ok).toBe(false);

    expect(applyCurfewUpdate(policy, { enabled: true, weekdayStart: '23:30', end: '07:00' }).ok).toBe(true);
    expect(policy.curfew.weekdayStart).toBe('23:30');
    expect(applyCurfewUpdate(policy, { end: '99:00' }).ok).toBe(false);

    expect(applyTasksUpdate(policy, ['写单测', '写单测', '  ']).tasks).toEqual(['写单测']);
  });
});
