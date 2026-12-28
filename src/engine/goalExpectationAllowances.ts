import type { VerifiedServerSnapshot } from '../types';
import {
  FOCUS_EXPECTED_MAX_DOMAINS,
  FOCUS_EXPECTED_MAX_PROCESSES,
} from '../../server/limits.js';
import { normalizeDomainList, normalizeProcessName } from './policy';
import { isFocusAppProcess } from './focusExpectation';

export interface ResolvedGoalAllowance {
  active: boolean;
  tooLarge: boolean;
  apps: string[];
  domains: string[];
  key: string;
}

function inactive(tooLarge = false): ResolvedGoalAllowance {
  return { active: false, tooLarge, apps: [], domains: [], key: '' };
}

export function resolveGoalExpectationAllowances(
  snapshot: Pick<VerifiedServerSnapshot, 'goalExpectationCredentials'> | null | undefined,
  goalIds: string[] | null | undefined,
): ResolvedGoalAllowance {
  const credentials = Array.isArray(snapshot?.goalExpectationCredentials)
    ? snapshot.goalExpectationCredentials
    : [];
  const ids = new Set(
    (Array.isArray(goalIds) ? goalIds : []).filter(
      (id): id is string => typeof id === 'string' && id.length > 0,
    ),
  );
  if (!credentials.length || !ids.size) return inactive();

  const apps = new Set<string>();
  const domains = new Set<string>();
  let matched = false;
  for (const credential of credentials) {
    if (!credential || typeof credential.goalId !== 'string' || !ids.has(credential.goalId)) continue;
    matched = true;
    for (const raw of Array.isArray(credential.apps) ? credential.apps : []) {
      if (typeof raw !== 'string') continue;
      const proc = normalizeProcessName(raw);
      if (!proc || !isFocusAppProcess(proc)) continue;
      apps.add(proc);
    }
    for (const domain of normalizeDomainList(
      Array.isArray(credential.domains) ? credential.domains : [],
    )) {
      domains.add(domain);
    }
  }
  if (!matched) return inactive();

  const sortedApps = [...apps].sort();
  const sortedDomains = [...domains].sort();
  if (
    sortedApps.length > FOCUS_EXPECTED_MAX_PROCESSES ||
    sortedDomains.length > FOCUS_EXPECTED_MAX_DOMAINS
  ) {
    return inactive(true);
  }
  const active = sortedApps.length > 0 || sortedDomains.length > 0;
  return {
    active,
    tooLarge: false,
    apps: sortedApps,
    domains: sortedDomains,
    key: active ? JSON.stringify({ apps: sortedApps, domains: sortedDomains }) : '',
  };
}
