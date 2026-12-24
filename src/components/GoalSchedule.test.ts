import { it, expect } from 'vitest';
import { chooseSpan, dropRange, resizeRange, scheduleEditorKey } from './GoalSchedule';
import type { FocusTask } from '../types';

it('单击只选时刻，拖动按分钟计算，反向拖动保留边界', () => {
  const day = new Date(2026, 11, 21);
  expect(chooseSpan(day, 1194, 1194)).toEqual({ day, start: 1194, end: 1194 });
  expect(chooseSpan(day, 1194, 1193)).toEqual({ day, start: 1193, end: 1194 });
  expect(chooseSpan(day, 1439, 1440)).toEqual({ day, start: 1439, end: 1440 });
  expect(dropRange(day, 1194, 0)).toEqual({ day, start: 1194, end: 1194 });
});
it('拖入目标按刻度吸附，保留时长且不超出当天', () => {
  const day = new Date(2026, 11, 21);
  expect(dropRange(day, 60 * 10 + 13, 30)).toEqual({ day, start: 613, end: 643 });
  expect(dropRange(day, 60 * 24, 90)).toEqual({ day, start: 1350, end: 1440 });
  expect(dropRange(day, -50, 30).start).toBe(0);
});
it('调整边缘保留另一端，限制最短时长与跨日', () => {
  const slot = { day: new Date(), start: 600, end: 660 };
  expect(resizeRange(slot, 'start', 690)).toMatchObject({ start: 659, end: 660 });
  expect(resizeRange(slot, 'end', 580)).toMatchObject({ start: 600, end: 601 });
  expect(resizeRange(slot, 'end', 1500).end).toBe(1440);
  expect(resizeRange(slot, 'start', -15).start).toBe(0);
});
it('目标或排期被外部修改、删除时编辑键会变化', () => {
  const base = { id: 'g1', name: '写报告', done: false } as unknown as FocusTask;
  const first = scheduleEditorKey(['g1'], [{ ...base, plan: 1000, remind: [15] }]);
  const moved = scheduleEditorKey(['g1'], [{ ...base, plan: 2000, remind: [15] }]);
  const remind = scheduleEditorKey(['g1'], [{ ...base, plan: 1000, remind: [] }]);
  const deleted = scheduleEditorKey(['g1'], []);
  const cleared = scheduleEditorKey([], []);
  expect(moved).not.toBe(first);
  expect(remind).not.toBe(first);
  expect(deleted).not.toBe(first);
  expect(cleared).not.toBe(first);
});
