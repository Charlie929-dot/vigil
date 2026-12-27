import { describe, expect, it } from 'vitest';
import type { GoalEvent } from '../types';
import { latest, migrateGoals, updateGoals } from './goals';
import { buildGoalVersionRows, fitGoalVersionPayload, type GoalVersionRow } from './goalProjection';

function setup() {
  const state = migrateGoals([], 1);
  const add: GoalEvent = {
    action: 'add_goal', goalId: 'g', peerId: 'peer', actor: '助手', at: 1, seq: 1, name: '',
    rows: [
      { name: '根目标', expectedApps: ['code'], expectedAppGroupId: 'study', expectedDomains: ['mooc.example'] },
      { name: '助手子项', parent: 0 },
    ],
  };
  updateGoals(state, { type: 'receive', batch: { stream: 's', events: [add] } }, 1);
  updateGoals(state, { type: 'add', id: 'user-child', parentId: 'g', name: '用户子项' }, 1);
  return state;
}

const sizeOf = (rows: GoalVersionRow[]) =>
  new TextEncoder().encode(JSON.stringify({ action: 'goal_versions', rows })).length;

describe('目标投影', () => {
  it('hides assistant items under a manual parent and protects mixed branches', () => {
    const s = setup();
    updateGoals(s,{type:'tree',op:'move',id:'g:1',target:'user-child',place:'inside'},2);
    expect(buildGoalVersionRows(s).map(row=>row.goalId)).toEqual(['g']);
    const event: GoalEvent = {action:'delete_goal',goalId:'g',peerId:'peer',actor:'助手',at:3,seq:2,
      name:'',baseRevision:s.goals[0].revision};
    updateGoals(s,{type:'receive',batch:{stream:'s',events:[event]}},3);
    expect(s.trash).toHaveLength(0);
  });
  it('projects only assistant-owned rows with normalized expectations', () => {
    const state = setup();
    const rows = buildGoalVersionRows(state);
    expect(rows).toEqual([
      expect.objectContaining({
        goalId: 'g', rootId: 'g', missingTime: false, name: '根目标', owner: 'peer',
        expectedApps: ['code'], expectedAppGroupId: 'study', expectedDomains: ['mooc.example'],
      }),
      expect.objectContaining({
        goalId: 'g:1', rootId: 'g', missingTime: false, name: '助手子项', parentId: 'g', owner: 'peer',
      }),
    ]);
    expect(rows[1]).not.toHaveProperty('expectedAppGroupId');
    expect(rows[1]).not.toHaveProperty('expectedDomains');
    expect(rows.some(row => row.goalId === 'user-child')).toBe(false);

    rows[0].expectedDomains!.push('extra.example');
    expect(latest(state.goals[0]).items[0].expectedDomains).toEqual(['mooc.example']);
  });

  it('omits user-created goals without an owner', () => {
    const state = migrateGoals([{
      id: 'mine', name: '我的目标', createdAt: 1, done: false, estimatedRounds: 1, completedRounds: 0,
    }], 1);
    expect(buildGoalVersionRows(state)).toEqual([]);
  });

  it('keeps rows unchanged when the payload fits under the byte limit', () => {
    const state = setup();
    const full = buildGoalVersionRows(state);
    expect(fitGoalVersionPayload(full, 100000)).toEqual({ rows: full, expectationsComplete: true });
  });

  it('drops domains first then all expectation fields when over the byte limit', () => {
    const state = setup();
    const full = buildGoalVersionRows(state);
    const degraded = fitGoalVersionPayload(full, 80);
    expect(degraded.expectationsComplete).toBe(false);
    expect(degraded.rows.every(row => !('expectedDomains' in row) && !('expectedAppGroupId' in row))).toBe(true);
    expect(full[0]).toMatchObject({ expectedApps: ['code'], expectedAppGroupId: 'study', expectedDomains: ['mooc.example'] });
  });

  it('keeps expectedAppGroupId when only domains push the payload over', () => {
    const state = setup();
    const full = buildGoalVersionRows(state);
    const groupOnly = full.map(row => {
      const next = { ...row };
      delete next.expectedDomains;
      return next;
    });
    const fullSize = sizeOf(full);
    const groupSize = new TextEncoder().encode(JSON.stringify({
      action: 'goal_versions', rows: groupOnly, expectationsComplete: false,
    })).length;
    expect(fullSize).toBeGreaterThan(groupSize);

    const mid = fitGoalVersionPayload(full, groupSize);
    expect(mid.expectationsComplete).toBe(false);
    expect(mid.rows).toEqual(groupOnly);
    expect(mid.rows[0]).toHaveProperty('expectedAppGroupId', 'study');
    expect('expectedDomains' in mid.rows[0]).toBe(false);

    const tight = fitGoalVersionPayload(full, groupSize - 1);
    expect(tight.expectationsComplete).toBe(false);
    expect(tight.rows.every(row => !('expectedDomains' in row) && !('expectedAppGroupId' in row))).toBe(true);
  });

  it('reserves the degraded flag bytes when fitting a fallback payload', () => {
    const state = setup();
    const full = buildGoalVersionRows(state);
    const groupOnly = full.map(row => {
      const next = { ...row };
      delete next.expectedDomains;
      return next;
    });
    const flagSize = new TextEncoder().encode(JSON.stringify({
      action: 'goal_versions', rows: groupOnly, expectationsComplete: false,
    })).length;
    const exact = fitGoalVersionPayload(full, flagSize);
    expect(exact.expectationsComplete).toBe(false);
    expect(exact.rows).toEqual(groupOnly);
    const tight = fitGoalVersionPayload(full, flagSize - 1);
    expect(tight.rows.every(row => !('expectedAppGroupId' in row))).toBe(true);
  });

  it('uses the shared 256 KiB cap by default', () => {
    const huge: GoalVersionRow[] = [{
      goalId: 'g', rootId: 'g', revision: 1, missingTime: false,
      name: 'n'.repeat(260 * 1024), expectedAppGroupId: 'study',
    }];
    const fitted = fitGoalVersionPayload(huge);
    expect(fitted.expectationsComplete).toBe(false);
    expect(fitted.rows[0]).toEqual({
      goalId: 'g', rootId: 'g', revision: 1, missingTime: false, name: 'n'.repeat(260 * 1024),
    });
  });
});
