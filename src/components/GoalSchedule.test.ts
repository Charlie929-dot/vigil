import { it, expect } from 'vitest';
import {
  ancestorIdsOf,
  chooseSpan,
  dropRange,
  nestDayEvents,
  nestedChildLayout,
  resizeRange,
  scheduleEditorKey,
  scheduledAncestorRange,
  sequentialRanges,
  subtaskSlices,
} from './GoalSchedule';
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

it('同一天有排期的子任务内嵌到所属父任务卡片中，独立排期的子任务保留父路径', () => {
  const parent = { id: 'p', name: '写周报', done: false } as unknown as FocusTask;
  const child = { id: 'c', parentId: 'p', name: '汇总数据', done: false } as unknown as FocusTask;
  const grand = { id: 'g', parentId: 'c', name: '导出图表', done: false } as unknown as FocusTask;
  const unscheduledParent = { id: 'up', name: '运动', done: false } as unknown as FocusTask;
  const soloChild = { id: 'sc', parentId: 'up', name: '跑步', done: false } as unknown as FocusTask;
  const tasks = [parent, child, grand, unscheduledParent, soloChild];
  const day = new Date(2026, 11, 26);
  const { cards } = nestDayEvents(
    [
      { day, start: 540, end: 660, t: parent },
      { day, start: 540, end: 600, t: child },
      { day, start: 600, end: 630, t: grand },
      { day, start: 1080, end: 1110, t: soloChild },
    ],
    tasks,
  );
  expect(cards.map(c => c.t.id)).toEqual(['p', 'sc']);
  expect(cards[0].nested.map(n => n.t.id)).toEqual(['c', 'g']);
  expect(cards[1].parentPath).toBe('运动');
  expect(cards[1].nested).toEqual([]);
});

it('批量依次顺排与父时段子任务平分在跨午夜时安全截断', () => {
  const day = new Date(2026, 11, 26);
  expect(sequentialRanges({ day, start: 540, end: 570 }, 3)).toEqual([
    { day, start: 540, end: 570 },
    { day, start: 570, end: 600 },
    { day, start: 600, end: 630 },
  ]);
  const nearMidnight = sequentialRanges({ day, start: 1410, end: 1440 }, 3);
  expect(nearMidnight).toEqual([
    { day, start: 1410, end: 1440 },
    { day, start: 1439, end: 1440 },
    { day, start: 1439, end: 1440 },
  ]);
  expect(subtaskSlices({ day, start: 540, end: 630 }, 3)).toEqual([
    { day, start: 540, end: 570 },
    { day, start: 570, end: 600 },
    { day, start: 600, end: 630 },
  ]);
  expect(subtaskSlices({ day, start: 540, end: 540 }, 2)).toEqual([
    { day, start: 540, end: 540 },
    { day, start: 540, end: 540 },
  ]);
});

it('编辑子任务时能识别所属祖先并定位到已排期父时段', () => {
  const plan = +new Date(2026, 11, 26, 9, 0);
  const planEnd = +new Date(2026, 11, 26, 11, 0);
  const root = { id: 'r', name: '写报告', done: false, plan, planEnd } as unknown as FocusTask;
  const mid = { id: 'm', parentId: 'r', name: '数据', done: false } as unknown as FocusTask;
  const leaf = { id: 'l', parentId: 'm', name: '核对', done: false } as unknown as FocusTask;
  const tasks = [root, mid, leaf];

  expect([...ancestorIdsOf(tasks, leaf)]).toEqual(['m', 'r']);
  expect(scheduledAncestorRange(tasks, leaf)).toMatchObject({ start: 540, end: 660 });
});

it('父容器内子任务按真实起止时间比例定位，过矮父卡片自动折叠为步数胶囊', () => {
  const layout = nestedChildLayout(
    { start: 540, end: 660 },
    [
      { start: 540, end: 600 },
      { start: 600, end: 660 },
    ],
    120,
    24,
  );
  expect(layout.collapsed).toBe(false);
  expect(layout.items).toHaveLength(2);
  expect(layout.items[0].top).toBe(24);
  expect(layout.items[1].top).toBeGreaterThan(layout.items[0].top);
  expect(layout.items[1].top + layout.items[1].height).toBeLessThanOrEqual(116);

  const tiny = nestedChildLayout({ start: 540, end: 570 }, [{ start: 540, end: 555 }], 30, 24);
  expect(tiny.collapsed).toBe(true);
});
