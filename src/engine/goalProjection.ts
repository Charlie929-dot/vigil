import { GOAL_VERSIONS_MAX_BYTES } from '../../server/limits.js';
import { latest, ownedPathIds, type GoalState } from './goals';

export function visibleGoalIds(state: GoalState, peerId: string, scope: 'off' | 'all' | 'own') {
  if (!peerId || scope === 'off') return new Set<string>();
  return new Set(state.goals.flatMap(g => scope === 'all'
    ? latest(g).items.map(t => t.id) : [...ownedPathIds(g, peerId)]));
}

export interface GoalVersionRow {
  goalId: string;
  rootId: string;
  revision: number;
  missingTime: boolean;
  name?: string;
  parentId?: string;
  owner?: string;
  expectedAppGroupId?: string;
  expectedApps?: string[];
  expectedDomains?: string[];
}

export function buildGoalVersionRows(state: GoalState): GoalVersionRow[] {
  return state.goals.flatMap(g => {
    const visible = ownedPathIds(g, g.owner ?? '');
    return latest(g).items
    .filter(t => visible.has(t.id))
    .map(t => ({
      goalId: t.id, rootId: g.id, name: t.name, ...(t.parentId && { parentId: t.parentId }),
      ...((t.ownerId ?? g.owner) && { owner: t.ownerId ?? g.owner }),
      revision: g.revision ?? g.versions.length, missingTime: !!t.missingTime,
      ...(t.expectedAppGroupId && { expectedAppGroupId: t.expectedAppGroupId }),
      ...(t.expectedApps?.length && { expectedApps: [...t.expectedApps] }),
      ...(t.expectedDomains?.length && { expectedDomains: [...t.expectedDomains] }),
    }));
  });
}

const encoder = new TextEncoder();

function payloadSize(rows: GoalVersionRow[], degraded = false) {
  return encoder.encode(JSON.stringify({
    action: 'goal_versions', rows, ...(degraded ? { expectationsComplete: false } : {}),
  })).length;
}

function omitFields(
  rows: GoalVersionRow[],
  fields: Array<'expectedApps' | 'expectedDomains' | 'expectedAppGroupId'>,
): GoalVersionRow[] {
  return rows.map(row => {
    const next = { ...row };
    for (const field of fields) delete next[field];
    return next;
  });
}

export function fitGoalVersionPayload(
  rows: GoalVersionRow[],
  maxBytes = GOAL_VERSIONS_MAX_BYTES,
): { rows: GoalVersionRow[]; expectationsComplete: boolean } {
  if (payloadSize(rows) <= maxBytes) return { rows, expectationsComplete: true };
  const withoutDomains = omitFields(rows, ['expectedDomains']);
  if (payloadSize(withoutDomains, true) <= maxBytes) return { rows: withoutDomains, expectationsComplete: false };
  return { rows: omitFields(rows, ['expectedApps', 'expectedDomains', 'expectedAppGroupId']), expectationsComplete: false };
}
