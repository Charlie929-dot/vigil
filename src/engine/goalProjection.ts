import { latest, type GoalState } from './goals';

export function visibleGoalIds(state: GoalState, peerId: string, scope: 'off' | 'all') {
  if (!peerId || scope !== 'all') return new Set<string>();
  return new Set(state.goals.flatMap(g => latest(g).items.map(t => t.id)));
}
