import { describe, expect, it } from 'vitest';
import { describeGoalAllowance, resolveGoalExpectationAllowances } from './goalExpectationAllowances';
import { FOCUS_EXPECTED_MAX_DOMAINS } from '../../server/limits.js';

const cred = (goalId: string, apps: string[], domains: string[]) => ({
  id: 'a1b2c3', goalId, apps, domains, token: 't', signature: 's',
});

describe('resolveGoalExpectationAllowances', () => {
  it('unions only active round goals, filters browser/protected apps and normalizes domains', () => {
    const snap = { goalExpectationCredentials: [
      cred('g1', ['code', 'chrome', 'explorer'], ['MOOC.example']),
      cred('g2', ['obsidian'], ['docs.example']),
      cred('g3', ['steam'], ['other.example']),
    ] };
    const r = resolveGoalExpectationAllowances(snap, ['g1', 'g2']);
    expect(r).toMatchObject({ active: true, tooLarge: false, apps: ['code', 'obsidian'], domains: ['docs.example', 'mooc.example'] });
    expect(r.key).toBe(JSON.stringify({ apps: ['code', 'obsidian'], domains: ['docs.example', 'mooc.example'] }));
    expect(resolveGoalExpectationAllowances(snap, ['unknown-goal'])).toMatchObject({ active: false, apps: [], domains: [] });
  });
  it('fails closed when missing credentials, empty rounds, or union exceeds caps', () => {
    expect(resolveGoalExpectationAllowances({ goalExpectationCredentials: [] }, ['g1'])).toEqual({ active: false, tooLarge: false, apps: [], domains: [], key: '' });
    expect(resolveGoalExpectationAllowances(null, ['g1'])).toMatchObject({ active: false });
    expect(resolveGoalExpectationAllowances({ goalExpectationCredentials: [cred('g1', ['code'], [])] }, [])).toEqual({ active: false, tooLarge: false, apps: [], domains: [], key: '' });
    const many = Array.from({ length: FOCUS_EXPECTED_MAX_DOMAINS + 1 }, (_, i) => `s${i}.example`);
    expect(resolveGoalExpectationAllowances({ goalExpectationCredentials: [cred('g1', [], many)] }, ['g1']))
      .toMatchObject({ active: false, tooLarge: true, key: '' });
  });
});

describe('describeGoalAllowance', () => {
  it('classifies goal expectation authorization status against verified credentials', () => {
    const task = { id: 'g1', expectedApps: ['code'], expectedDomains: ['mooc.example'] };
    expect(describeGoalAllowance(task, [])).toBe('unauthorized');
    expect(describeGoalAllowance(task, [cred('g1', ['code'], ['mooc.example'])])).toBe('authorized');
    expect(describeGoalAllowance(task, [cred('g1', ['code'], ['other.example'])])).toBe('unauthorized');
    expect(describeGoalAllowance(task, [cred('g2', ['code'], ['mooc.example'])])).toBe('unauthorized');
    expect(describeGoalAllowance(task, null)).toBe('unauthorized');
    expect(describeGoalAllowance({ id: 'g1' }, [])).toBe('empty');
    expect(describeGoalAllowance({ id: 'g1', expectedApps: [], expectedDomains: [] }, [])).toBe('empty');
  });

  it('normalizes expected fields before comparing and guards malformed legacy values', () => {
    const task = {
      id: 'g1',
      expectedApps: ['Code.exe', 'code'],
      expectedDomains: ['https://www.MOOC.example/a', 'docs.example'],
    };
    expect(describeGoalAllowance(task, [cred('g1', ['code'], ['docs.example', 'mooc.example'])])).toBe('authorized');
    expect(describeGoalAllowance({ id: 'g1', expectedApps: ['chrome'] }, [cred('g1', [], [])])).toBe('unauthorized');
    expect(describeGoalAllowance({ id: 'g1', expectedApps: 'code' as never }, [cred('g1', [], [])])).toBe('unauthorized');
    expect(describeGoalAllowance({ id: 'g1', expectedDomains: ['bad domain'] }, [cred('g1', [], [])])).toBe('unauthorized');
  });
});
