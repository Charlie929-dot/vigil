import { describe, expect, it } from 'vitest';
import { resolveGoalExpectationAllowances } from './goalExpectationAllowances';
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
