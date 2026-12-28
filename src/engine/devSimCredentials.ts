import type { GoalExpectationCredential } from '../types';
import { cleanExpectedApps, cleanExpectedDomains } from '../../server/goal-expectation.js';
import {
  GOAL_ALLOWANCE_MAX_GRANTS,
  GOAL_ALLOWANCE_MAX_TARGETS,
  GOAL_ID_MAX_LENGTH,
} from '../../server/limits.js';

// Development-preview only. These credentials are deliberately unsigned, obvious
// placeholders and never grant production permissions or leave the dev simulator.
export const DEV_SIM_GOAL_ID_PATTERN = new RegExp(`^[A-Za-z0-9:_-]{1,${GOAL_ID_MAX_LENGTH}}$`);
export const DEV_SIM_CREDENTIAL_TOKEN_PREFIX = 'dev-sim-goal1:';
export const DEV_SIM_CREDENTIAL_SIGNATURE = 'DEV-SIM-NOT-A-CREDENTIAL';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function credentialId(goalId: string): string {
  let hash = 2166136261;
  for (let i = 0; i < goalId.length; i++) {
    hash ^= goalId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `dev${(hash >>> 0).toString(36).padStart(6, '0')}`.slice(0, 32);
}

export function simulatedGoalExpectationCredential(
  goalId: unknown,
  rawApps: unknown,
  rawDomains: unknown,
): GoalExpectationCredential | null {
  if (typeof goalId !== 'string' || !DEV_SIM_GOAL_ID_PATTERN.test(goalId)) return null;
  try {
    const apps = cleanExpectedApps(Array.isArray(rawApps) ? rawApps : []) ?? [];
    const domains = cleanExpectedDomains(Array.isArray(rawDomains) ? rawDomains : []) ?? [];
    if (!apps.length && !domains.length) return null;
    return {
      id: credentialId(goalId),
      goalId,
      apps,
      domains,
      token: `${DEV_SIM_CREDENTIAL_TOKEN_PREFIX}${goalId}`,
      signature: DEV_SIM_CREDENTIAL_SIGNATURE,
    };
  } catch {
    return null;
  }
}

export function updateSimulatedGoalCredential(
  credentials: GoalExpectationCredential[],
  goalId: string,
  rawApps: unknown,
  rawDomains: unknown,
): GoalExpectationCredential[] {
  const rest = (Array.isArray(credentials) ? credentials : [])
    .filter((item) => item && item.goalId !== goalId);
  const credential = simulatedGoalExpectationCredential(goalId, rawApps, rawDomains);
  return credential ? [...rest, credential] : rest;
}

export function parseSimulatedGoalExpectationCredentials(raw: unknown): GoalExpectationCredential[] {
  if (!Array.isArray(raw)) throw new Error('snapshot.goalExpectationCredentials 必须是数组');
  if (raw.length > GOAL_ALLOWANCE_MAX_GRANTS) {
    throw new Error(`goalExpectationCredentials 最多 ${GOAL_ALLOWANCE_MAX_GRANTS} 项`);
  }
  const allowedKeys = new Set(['id', 'goalId', 'apps', 'domains', 'token', 'signature']);
  const byGoal = new Map<string, GoalExpectationCredential>();
  let targetCount = 0;
  raw.forEach((item, index) => {
    if (!isRecord(item)) throw new Error(`goalExpectationCredentials[${index}] 必须是对象`);
    for (const key of Object.keys(item)) {
      if (!allowedKeys.has(key)) {
        throw new Error(`goalExpectationCredentials[${index}] 不支持的字段：${key}`);
      }
    }
    for (const key of ['id', 'token', 'signature'] as const) {
      if (item[key] !== undefined && typeof item[key] !== 'string') {
        throw new Error(`goalExpectationCredentials[${index}].${key} 必须是字符串`);
      }
    }
    if (typeof item.goalId !== 'string' || !DEV_SIM_GOAL_ID_PATTERN.test(item.goalId)) {
      throw new Error(`goalExpectationCredentials[${index}] goalId 无效`);
    }
    if (item.apps !== undefined && item.apps !== null && !Array.isArray(item.apps)) {
      throw new Error(`goalExpectationCredentials[${index}] 预期应用无效`);
    }
    if (item.domains !== undefined && item.domains !== null && !Array.isArray(item.domains)) {
      throw new Error(`goalExpectationCredentials[${index}] 预期网站无效`);
    }
    let apps: string[];
    let domains: string[];
    try {
      apps = cleanExpectedApps(item.apps ?? []) ?? [];
    } catch {
      throw new Error(`goalExpectationCredentials[${index}] 预期应用无效`);
    }
    try {
      domains = cleanExpectedDomains(item.domains ?? []) ?? [];
    } catch {
      throw new Error(`goalExpectationCredentials[${index}] 预期网站无效`);
    }
    if (!apps.length && !domains.length) {
      throw new Error(`goalExpectationCredentials[${index}] 需要预期应用或预期网站`);
    }
    const credential = simulatedGoalExpectationCredential(item.goalId, apps, domains)!;
    const previous = byGoal.get(item.goalId);
    if (previous) targetCount -= previous.apps.length + previous.domains.length;
    targetCount += credential.apps.length + credential.domains.length;
    if (targetCount > GOAL_ALLOWANCE_MAX_TARGETS) {
      throw new Error(`goalExpectationCredentials 目标总数最多 ${GOAL_ALLOWANCE_MAX_TARGETS} 项`);
    }
    byGoal.set(item.goalId, credential);
  });
  return [...byGoal.values()];
}
