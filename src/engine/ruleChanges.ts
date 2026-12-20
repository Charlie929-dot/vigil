import { editableRules } from '../../server/rule-changes';
import type { PolicyConfig } from '../types';

export function rulePatch(base: PolicyConfig, next: PolicyConfig) {
  const before = editableRules(base);
  const after = editableRules(next);
  return Object.fromEntries(Object.keys(after)
    .filter(key => JSON.stringify(before[key]) !== JSON.stringify(after[key]))
    .map(key => [key, after[key]]));
}

export { ruleChanges } from '../../server/rule-changes';
