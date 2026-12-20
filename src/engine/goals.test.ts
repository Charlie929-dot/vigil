import { describe, expect, it } from 'vitest';
import type { FocusTask, GoalEvent } from '../types';
import { activeTasks, latest, migrateGoals, retentionMs, rollbackItems, updateGoals } from './goals';

const now = new Date(2026, 10, 20, 12).getTime();
const root: FocusTask = { id: 'mine', name: '背 50 个单词', createdAt: 1, done: false,
  estimatedRounds: 2, completedRounds: 1 };
const step = { ...root, name: '复习', id: 'step', parentId: 'mine', done: true };
const add: GoalEvent = { action: 'add_goal', goalId: 'one', actor: 'Helper', name: root.name, seq: 1, peerId: 'a', at: now };
const rename: GoalEvent = { ...add, seq: 2, action: 'rename_goal', name: '背 30 个单词' };

function setup(tasks: FocusTask[] = []) {
  const state = migrateGoals(tasks, now);
  const send = (...events: GoalEvent[]) => updateGoals(state, { type: 'receive', batch: { stream: 's', events } }, now);
  const decide = (event: GoalEvent, accept: boolean) => updateGoals(state, {
    type: 'decide', event, accept, expected: state.goals.find(g => g.id === event.goalId)?.versions.length ?? 0,
  }, now);
  return { state, send, decide };
}

describe('今日小目标', () => {
  it('preserves migrated order, namesakes and completed steps without fabricating past actions', () => {
    const tasks = [root, step, { ...root, id: 'second' }];
    const { state, send } = setup(tasks);
    expect(activeTasks(state)).toEqual(tasks);
    expect(state.goals[0].versions).toHaveLength(1);
    send(add, rename);
    expect(state.selected).toBe('mine');
    expect(activeTasks(state).slice(1)).toEqual(tasks);
    const orphan = setup([step]).state;
    expect(activeTasks(orphan)).toEqual([{ ...step, parentId: undefined }]);
  });

  it('does not select remote goals, lose intermediate changes or repeat a batch on restart', () => {
    const { state, send } = setup();
    const events = [add, rename, { ...rename, name: '背 20 个单词', seq: 3 }];
    send(...events);
    expect(state.selected).toBeNull();
    expect(state.goals[0].versions.map(v => v.items[0].name)).toEqual(events.map(e => e.name));
    const reopened = structuredClone(state);
    updateGoals(reopened, { type: 'receive', batch: { stream: 's', events } }, now + 1);
    expect(reopened).toEqual(state);
    updateGoals(state, { type: 'read' }, now);
    expect(state.goals[0].versions.every(v => !v.unread)).toBe(true);
    expect(state.goals[0].versions).toHaveLength(3);
  });

  it('keeps a separate decision for each delayed edit, including edits to an unconfirmed addition', () => {
    const { state, send, decide } = setup();
    const late = { ...add, at: now - 86400000 };
    const other = { ...late, goalId: 'other', seq: 3 };
    send(late, rename, other);
    expect(state.pending).toHaveLength(3);
    expect(activeTasks(state)).toEqual([]);
    decide(rename, true);
    expect(activeTasks(state)).toEqual([]);
    decide(other, true);
    decide(late, false);
    expect(state.pending).toEqual([]);
    expect(activeTasks(state).map(t => t.id)).toEqual(['other']);
    send({ ...rename, seq: 4 });
    expect(state.goals).toHaveLength(1);
  });

  it.each([false, true])('previews and restores the chosen scope, full=%s, with persistent review', full => {
    const { state, send, decide } = setup();
    send(add, rename);
    const goal = state.goals[0];
    updateGoals(state, { type: 'add', id: 'child', parentId: 'one', name: '复习' }, now);
    updateGoals(state, { type: 'toggle', id: 'child' }, now);
    updateGoals(state, { type: 'toggle', id: 'one' }, now);
    const prior = latest(goal).items;
    const preview = rollbackItems(goal, 0, full);
    updateGoals(state, { type: 'rollback', id: 'one', expected: 5, version: 0, full }, now);
    expect(activeTasks(state)).toEqual(preview);
    expect(preview[0]).toMatchObject({ name: add.name, done: !full });
    expect(preview.length).toBe(full ? 1 : 2);
    if (!full) expect(preview[1].done).toBe(true);
    expect(goal.versions[4].items).toEqual(prior);
    expect(goal.versions).toHaveLength(6);
    const later = { ...rename, seq: 3 };
    send(rename, later);
    expect(state.pending).toHaveLength(1);
    expect(latest(goal).items[0].name).toBe(add.name);
    decide(later, false);
    expect(latest(goal).items[0].name).toBe(add.name);
    updateGoals(state, { type: 'rollback', id: 'one', expected: 7, version: 4, full: true }, now);
    expect(activeTasks(state)).toEqual(prior);
    const last = { ...rename, seq: 4, name: '背 10 个单词', at: now - 86400000 };
    send(last);
    decide(last, true);
    expect(state.pending).toEqual([]);
    expect(latest(goal).items[0].name).toBe(last.name);
    send({ ...last, seq: 5, at: now });
    expect(state.pending).toHaveLength(1);
  });

  it('will not apply a stale preview after local progress changes', () => {
    const { state } = setup([root, step]);
    updateGoals(state, { type: 'toggle', id: 'step' }, now);
    expect(() => updateGoals(state, { type: 'rollback', id: 'mine', expected: 1, version: 0, full: true }, now))
      .toThrow('重新预览');
    expect(activeTasks(state)[1].done).toBe(false);
  });

  it('restores a removed group and its history before expiry and forgets it on day 30', () => {
    const { state, send } = setup();
    send(add);
    updateGoals(state, { type: 'add', id: 'child', parentId: 'one', name: '复习' }, now);
    const original = activeTasks(state);
    updateGoals(state, { type: 'remove', id: 'one' }, now);
    send(rename);
    expect(activeTasks(state)).toEqual([]);
    updateGoals(state, { type: 'restore', id: 'one' }, now + retentionMs - 1);
    expect(activeTasks(state)).toEqual(original);
    expect(state.goals[0].versions).toHaveLength(4);
    updateGoals(state, { type: 'remove', id: 'one' }, now + retentionMs);
    updateGoals(state, { type: 'expire' }, now + 2 * retentionMs);
    send(add, rename, { ...rename, seq: 3 });
    expect(state.goals).toEqual([]);
    expect(state.trash).toEqual([]);
  });

  it('removes purged step content from old versions as well as the bin', () => {
    const { state } = setup([root, step]);
    updateGoals(state, { type: 'remove', id: 'step' }, now);
    updateGoals(state, { type: 'purge', id: 'step' }, now);
    expect(JSON.stringify(state)).not.toContain(step.name);
    expect(activeTasks(state)).toEqual([root]);
  });
});
