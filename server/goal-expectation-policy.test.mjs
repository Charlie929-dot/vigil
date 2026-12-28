import { describe, expect, it } from 'vitest';
import { createAgentLockPolicy, createFocusStudyPolicy, evaluatePolicy } from './policy.mjs';
import { runtimePolicyInput } from '../electron/policyEval';

const day = { minuteOfDay: 720, dayOfWeek: 3 };
const goal = (apps, domains) => ({ goalExpectationAllowances: { apps, domains } });

describe('goal expectation allowance priority', () => {
  it('allows blocked apps/domains and whitelist-missing items but never bypasses curfew', () => {
    const cfg = createFocusStudyPolicy('PA');
    cfg.curfew.enabled = true;
    cfg.blockedApps = ['steam'];
    cfg.blockedDomains = ['bilibili.com'];
    expect(evaluatePolicy(cfg, { ...day, processName: 'steam', ...goal(['steam'], []) })).toMatchObject({
      verdict: 'ALLOW',
      matchedRule: 'goal_expectation_app',
      chargesQuota: false,
    });
    expect(evaluatePolicy(cfg, { ...day, processName: 'steam' }).verdict).toBe('SHIELD');
    expect(evaluatePolicy(cfg, { ...day, processName: 'chrome', url: 'www.bilibili.com', ...goal([], ['bilibili.com']) })).toMatchObject({
      verdict: 'ALLOW',
      matchedRule: 'goal_expectation_domain',
      chargesQuota: false,
    });
    expect(evaluatePolicy(cfg, { ...day, processName: 'chrome', url: 'www.bilibili.com' }).verdict).toBe('SHIELD');
    expect(evaluatePolicy(cfg, { ...day, processName: 'chrome', url: 'docs.bilibili.com', ...goal([], ['bilibili.com']) }).matchedRule)
      .toBe('goal_expectation_domain');
    expect(evaluatePolicy(cfg, { ...day, processName: 'game', ...goal(['game'], []) }).matchedRule).toBe('goal_expectation_app');
    expect(evaluatePolicy(cfg, { ...day, processName: 'game', ...goal([], []) }).matchedRule).not.toBe('goal_expectation_app');
    const night = { minuteOfDay: 120, dayOfWeek: 3, ...goal(['steam'], ['bilibili.com']) };
    expect(evaluatePolicy(cfg, { ...night, processName: 'steam' }).verdict).toBe('CURFEW');
    expect(evaluatePolicy(cfg, { ...night, processName: 'chrome', url: 'www.bilibili.com' }).verdict).toBe('CURFEW');
  });

  it('does not unlock a browser locked by blockedApps or change other branches', () => {
    const cfg = createFocusStudyPolicy('PA');
    cfg.blockedApps = ['chrome'];
    expect(evaluatePolicy(cfg, { ...day, processName: 'chrome', url: 'mooc.example', ...goal([], ['mooc.example']) }).verdict).toBe('SHIELD');
    expect(evaluatePolicy(cfg, { ...day, processName: 'code', ...goal([], []) }).matchedRule).not.toBe('goal_expectation_app');
  });

  it('never allows assistant domains or local addresses through goal allowances', () => {
    const cfg = createFocusStudyPolicy('PA');
    cfg.assistantDomains = ['assistant.example'];
    cfg.blockedDomains = ['assistant.example', 'videos.assistant.example', '127.0.0.1'];
    expect(evaluatePolicy(cfg, {
      ...day, processName: 'chrome', url: 'videos.assistant.example', ...goal([], ['videos.assistant.example']),
    }).verdict).toBe('SHIELD');
    expect(evaluatePolicy(cfg, {
      ...day, processName: 'chrome', url: 'assistant.example', ...goal([], ['assistant.example']),
    }).matchedRule).not.toBe('goal_expectation_domain');
    expect(evaluatePolicy(cfg, {
      ...day, processName: 'chrome', url: '127.0.0.1', ...goal([], ['127.0.0.1']),
    }).verdict).toBe('SHIELD');
  });

  it('keeps GRACE for blocked items without a goal allowance and returns ALLOW when expected', () => {
    const cfg = createFocusStudyPolicy('PA');
    cfg.blockedApps = ['steam'];
    expect(evaluatePolicy(cfg, { ...day, processName: 'steam', graceActive: true }).verdict).toBe('GRACE');
    expect(evaluatePolicy(cfg, { ...day, processName: 'steam', graceActive: true, ...goal(['steam'], []) }).verdict).toBe('ALLOW');
  });

  it('overrides app group exhaustion/outside hours and shared pool exhaustion', () => {
    const cfg = createAgentLockPolicy('PA');
    cfg.appGroups[0].usedMinutes = cfg.appGroups[0].minutes;
    expect(evaluatePolicy(cfg, { ...day, processName: cfg.appGroups[0].apps[0] }).verdict).toBe('SHIELD');
    expect(evaluatePolicy(cfg, { ...day, processName: cfg.appGroups[0].apps[0], ...goal([cfg.appGroups[0].apps[0]], []) }).verdict).toBe('ALLOW');
    cfg.legacyUsedMinutes = 30;
    expect(evaluatePolicy(cfg, { ...day, processName: 'unknownapp' }).verdict).toBe('SHIELD');
    expect(evaluatePolicy(cfg, { ...day, processName: 'unknownapp', ...goal(['unknownapp'], []) }).verdict).toBe('ALLOW');
  });
});

describe('runtimePolicyInput goal expectation allowance', () => {
  it('includes goal expectation allowances only when provided and non-empty', () => {
    const snap = { policy: createFocusStudyPolicy('PA'), onboardingDone: true };
    expect(runtimePolicyInput(snap, true, false)).not.toHaveProperty('goalExpectationAllowances');
    expect(runtimePolicyInput(snap, true, false, null)).not.toHaveProperty('goalExpectationAllowances');
    expect(runtimePolicyInput(snap, true, false, { apps: [], domains: [] })).not.toHaveProperty('goalExpectationAllowances');
    const apps = ['steam'];
    const domains = ['mooc.example'];
    const withGoal = runtimePolicyInput(snap, true, false, { apps, domains });
    expect(withGoal.goalExpectationAllowances).toEqual({ apps: ['steam'], domains: ['mooc.example'] });
    apps.push('mutated');
    expect(withGoal.goalExpectationAllowances.apps).toEqual(['steam']);
  });
});
