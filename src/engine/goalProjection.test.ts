import { describe, expect, it } from 'vitest';
import type { GoalEvent } from '../types';
import { ownedPathIds, migrateGoals, updateGoals } from './goals';
import { visibleGoalIds } from './goalProjection';

function setup() {
  const state = migrateGoals([], 1);
  const add: GoalEvent = {
    action: 'add_goal', goalId: 'g', peerId: 'peer', actor: '助手', at: 1, seq: 1, name: '',
    rows: [
      { name: '根目标', expectedApps: ['Code.exe'], expectedDomains: ['mooc.example'] },
      { name: '助手子项', parent: 0 },
    ],
  };
  updateGoals(state, { type: 'receive', batch: { stream: 's', events: [add] } }, 1);
  updateGoals(state, { type: 'add', id: 'user-child', parentId: 'g', name: '用户子项' }, 1);
  return state;
}

describe('目标投影', () => {
  it('hides assistant items under a manual parent and protects mixed branches', () => {
    const s = setup();
    updateGoals(s,{type:'tree',op:'move',id:'g:1',target:'user-child',place:'inside'},2);
    expect([...ownedPathIds(s.goals[0], 'peer')]).toEqual(['g']);
    const event: GoalEvent = {action:'delete_goal',goalId:'g',peerId:'peer',actor:'助手',at:3,seq:2,
      name:'',baseRevision:s.goals[0].revision};
    updateGoals(s,{type:'receive',batch:{stream:'s',events:[event]}},3);
    expect(s.trash).toHaveLength(0);
  });
  it('requires a peer and explicit all scope to query mixed branches', () => {
    const state = setup();
    expect(visibleGoalIds(state, '', 'all').size).toBe(0);
    expect(visibleGoalIds(state, 'peer', 'off').size).toBe(0);
    expect(visibleGoalIds(state, 'peer', 'all')).toEqual(new Set(['g', 'g:1', 'user-child']));
  });
});
