import { cleanExpectedApps, cleanExpectedDomains } from './goal-expectation.js';
import { GOAL_ALLOWANCE_MAX_GRANTS, GOAL_ALLOWANCE_MAX_TARGETS } from './limits.js';

const cleanApps = (raw) => cleanExpectedApps(raw) ?? [];
const cleanDomains = (raw) => cleanExpectedDomains(raw) ?? [];

/**
 * Plan the goal expectation credential changes implied by an authenticated goal write
 * request. Create IDs follow preorder, including all children in each batch row. Pass
 * `null` before enqueue (precheck), where create rows use `@row:<i>` keys.
 * @param {any} request
 * @param {unknown[] | null} goalIds
 * @param {Map<string, { apps: string[]; domains: string[] }>} existing
 * @returns {Array<{ key: string; goalId: string | null; apps: string[]; domains: string[] }>}
 */
export function planGoalCredentialUpdates(request, goalIds = null, existing = new Map()) {
  const roots = Array.isArray(request?.batch) ? request.batch : [request];
  // Match the desktop's preorder traversal. Public goalIds still contains roots only.
  const flatten = row => [row, ...(Array.isArray(row?.children) ? row.children.flatMap(flatten) : [])];
  const rows = request?.action === 'vigil_create_goal' ? roots.flatMap(flatten) : roots;
  const action = request?.action;
  const boundIds = Array.isArray(goalIds) ? goalIds : null;
  if (boundIds && action === 'vigil_create_goal' &&
      (boundIds.length !== rows.length || new Set(boundIds).size !== rows.length ||
       boundIds.some(id => typeof id !== 'string' || !id || id !== id.trim()))) {
    throw new Error('Missing or ambiguous created goal IDs');
  }
  const working = new Map();
  if (existing instanceof Map) {
    for (const [goalId, value] of existing) {
      if (typeof goalId !== 'string' || !goalId) continue;
      working.set(goalId, {
        apps: Array.isArray(value?.apps) ? [...value.apps] : [],
        domains: Array.isArray(value?.domains) ? [...value.domains] : [],
      });
    }
  }
  const updates = [];
  rows.forEach((row, index) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return;
    if (action === 'vigil_create_goal') {
      const hasApps = Object.hasOwn(row, 'expectedApps');
      const hasDomains = Object.hasOwn(row, 'expectedDomains');
      if (!hasApps && !hasDomains) return;
      const apps = hasApps ? cleanApps(row.expectedApps) : [];
      const domains = hasDomains ? cleanDomains(row.expectedDomains) : [];
      if (!apps.length && !domains.length) return;
      let goalId = null;
      let key = `@row:${index}`;
      if (boundIds) {
        goalId = typeof boundIds[index] === 'string' ? boundIds[index].trim() : '';
        if (!goalId) return;
        key = goalId;
      }
      updates.push({ key, goalId, apps, domains });
      if (goalId) working.set(goalId, { apps: [...apps], domains: [...domains] });
      return;
    }
    if (action === 'vigil_update_goal') {
      const patch = row.patch;
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return;
      const hasApps = Object.hasOwn(patch, 'expectedApps');
      const hasDomains = Object.hasOwn(patch, 'expectedDomains');
      if (!hasApps && !hasDomains) return;
      const goalId = typeof row.goalId === 'string' ? row.goalId.trim() : '';
      if (!goalId) return;
      const previous = working.get(goalId) || { apps: [], domains: [] };
      const apps = hasApps ? cleanApps(patch.expectedApps) : [...previous.apps];
      const domains = hasDomains ? cleanDomains(patch.expectedDomains) : [...previous.domains];
      working.set(goalId, { apps: [...apps], domains: [...domains] });
      updates.push({ key: goalId, goalId, apps, domains });
    }
  });
  return updates;
}

/**
 * Check the post-update credential count and total target count against shared limits.
 * @param {Array<{ goalId?: string; apps?: string[]; domains?: string[] }>} records
 * @param {Array<{ key: string; goalId: string | null; apps: string[]; domains: string[] }>} updates
 * @returns {string | null}
 */
export function goalCredentialUsageError(records, updates) {
  const merged = new Map();
  for (const record of Array.isArray(records) ? records : []) {
    const goalId = typeof record?.goalId === 'string' ? record.goalId : '';
    if (!goalId) continue;
    const apps = Array.isArray(record.apps) ? record.apps : [];
    const domains = Array.isArray(record.domains) ? record.domains : [];
    if (apps.length || domains.length) merged.set(`goal:${goalId}`, { apps, domains });
  }
  for (const update of Array.isArray(updates) ? updates : []) {
    const rawKey = typeof update?.key === 'string' ? update.key : '';
    const goalId = typeof update?.goalId === 'string' ? update.goalId : '';
    const key = rawKey.startsWith('@row:') ? `row:${rawKey}` : goalId ? `goal:${goalId}` : '';
    if (!key) continue;
    const apps = Array.isArray(update.apps) ? update.apps : [];
    const domains = Array.isArray(update.domains) ? update.domains : [];
    if (apps.length || domains.length) merged.set(key, { apps, domains });
    else merged.delete(key);
  }
  if (merged.size > GOAL_ALLOWANCE_MAX_GRANTS) {
    return `目标预期放行凭据数量超出上限（最多 ${GOAL_ALLOWANCE_MAX_GRANTS} 个）`;
  }
  let targets = 0;
  for (const entry of merged.values()) targets += entry.apps.length + entry.domains.length;
  if (targets > GOAL_ALLOWANCE_MAX_TARGETS) {
    return `目标预期放行凭据目标总数超出上限（最多 ${GOAL_ALLOWANCE_MAX_TARGETS} 项）`;
  }
  return null;
}
