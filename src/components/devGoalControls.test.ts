import { expect, it } from 'vitest';
import { buildDevGoals } from '../engine/devGoalSeed';
import { activeTasks, updateGoals } from '../engine/goals';
import { editPreviewField } from './devGoalControls';

it('only restores the injected note on the selected child', () => {
  const now = Date.now();
  const state = buildDevGoals([{ name: '调研', children: ['访谈', '复盘'] }], now);
  const [parent, child, sibling] = activeTasks(state);
  const id = child.id;
  const add = (text: string) => updateGoals(state, { type: 'tree', op: 'collabNote', id, text }, now);
  add('已有记录');
  const restore = editPreviewField(state, id, '备注', now);
  expect(activeTasks(state).find(t => t.id === id)?.collabNotes).toHaveLength(2);
  add('后续追加');
  restore(state);
  expect(activeTasks(state).find(t => t.id === id)?.collabNotes?.map(n => n.text)).toEqual(['已有记录', '后续追加']);
  for (const row of [parent, sibling]) expect(activeTasks(state).find(t => t.id === row.id)?.collabNotes ?? []).toEqual([]);
});

it('restores title and schedule independently without replacing existing children', () => {
  const now = Date.now();
  const state = buildDevGoals([{ name: '调研', children: ['访谈'] }], now);
  const { id, plan } = activeTasks(state)[0];
  const title = editPreviewField(state, id, '标题', now);
  const schedule = editPreviewField(state, id, '排期', now);
  const split = editPreviewField(state, id, '拆解', now);
  expect(activeTasks(state)).toHaveLength(4);
  title(state);
  expect(activeTasks(state)[0].plan).not.toBe(plan);
  split(state);
  schedule(state);
  expect(activeTasks(state).map(t => t.name)).toEqual(['调研', '访谈']);
  expect(activeTasks(state)[0].plan).toBe(plan);
});
