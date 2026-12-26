import { describe, expect, it } from 'vitest';
import type { FocusTask } from '../types';
import { buildTodayTimeline, formatSlotDelta, sortChronologically, taskTimeWindow } from './goalTimeline';

function makeTask(id: string, name: string, overrides: Partial<FocusTask> = {}): FocusTask {
  return {
    id,
    name,
    done: false,
    estimatedRounds: 1,
    completedRounds: 0,
    createdAt: 1000,
    ...overrides,
  };
}

function at(hour: number, minute = 0): number {
  return new Date(2026, 11, 26, hour, minute, 0, 0).getTime();
}

describe('goalTimeline', () => {
  it('按安排时间先后排序，未安排时间项保持原序并排在时间轴之后', () => {
    const tLate = makeTask('late', '晚间复盘', { plan: at(20, 0), planEnd: at(21, 0) });
    const tEarly = makeTask('early', '晨间阅读', { plan: at(9, 0), planEnd: at(10, 0) });
    const tMid = makeTask('mid', '深度编码', { plan: at(14, 0), planEnd: at(16, 0) });
    const tFree1 = makeTask('free1', '回邮件', { plan: 'none' });
    const tFree2 = makeTask('free2', '买咖啡');

    const timeline = buildTodayTimeline([tFree1, tLate, tEarly, tFree2, tMid], new Set(), at(14, 30));

    expect(timeline.timed.map((e) => e.task.id)).toEqual(['early', 'mid', 'late']);
    expect(timeline.timed.map((e) => e.window.phase)).toEqual(['past', 'now', 'upcoming']);
    expect(timeline.untimed.map((t) => t.id)).toEqual(['free1', 'free2']);
    expect(timeline.focusSlot?.kind).toBe('active');
    expect(timeline.focusSlot?.task.id).toBe('mid');
    expect(timeline.focusSlot?.deltaMinutes).toBe(90);
    expect(timeline.focusSlot?.progress).toBeCloseTo(0.25, 2);
    expect(timeline.nowDividerIndex).toBeNull();
  });

  it('重叠时段优先定位未完成的目标', () => {
    const doneSlot = makeTask('a', '已完成例会', { done: true, plan: at(14, 0), planEnd: at(15, 0) });
    const activeSlot = makeTask('b', '核心开发', { done: false, plan: at(14, 0), planEnd: at(15, 30) });

    const timeline = buildTodayTimeline([doneSlot, activeSlot], new Set(), at(14, 20));
    expect(timeline.focusSlot?.kind).toBe('active');
    expect(timeline.focusSlot?.task.id).toBe('b');
  });

  it('当前处于时段空隙时定位下一时段并在正确位置插入现在分隔线', () => {
    const morning = makeTask('m', '上午会议', { plan: at(9, 0), planEnd: at(10, 0) });
    const afternoon = makeTask('a', '下午评审', { plan: at(15, 0), planEnd: at(16, 0) });

    const timeline = buildTodayTimeline([afternoon, morning], new Set(), at(12, 30));
    expect(timeline.focusSlot?.kind).toBe('next');
    expect(timeline.focusSlot?.task.id).toBe('a');
    expect(timeline.nowDividerIndex).toBe(1);
    expect(formatSlotDelta(timeline.focusSlot!)).toBe('2 小时 30 分后开始');
  });

  it('全部时段均已结束时定位最近一个已过时段，分隔线在末尾', () => {
    const morning = makeTask('m', '上午会议', { plan: at(9, 0), planEnd: at(10, 0) });
    const afternoon = makeTask('a', '下午评审', { plan: at(15, 0), planEnd: at(16, 0) });

    const timeline = buildTodayTimeline([morning, afternoon], new Set(), at(18, 15));
    expect(timeline.focusSlot?.kind).toBe('recent');
    expect(timeline.focusSlot?.task.id).toBe('a');
    expect(timeline.nowDividerIndex).toBe(2);
    expect(formatSlotDelta(timeline.focusSlot!)).toBe('已结束 2 小时 15 分');
  });

  it('点状时间目标默认提供 30 分钟当前时段窗口且仅展示起始时刻', () => {
    const pointTask = makeTask('p', '打卡', { plan: at(14, 0) });
    const winInside = taskTimeWindow(pointTask, at(14, 15));
    expect(winInside?.isPoint).toBe(true);
    expect(winInside?.rangeLabel).toBe('14:00');
    expect(winInside?.phase).toBe('now');

    const winAfter = taskTimeWindow(pointTask, at(14, 35));
    expect(winAfter?.phase).toBe('past');
  });

  it('仅存在未排期目标时不产生当前时段定位', () => {
    const timeline = buildTodayTimeline([makeTask('u', '随手记')], new Set(), at(10, 0));
    expect(timeline.timed).toHaveLength(0);
    expect(timeline.untimed).toHaveLength(1);
    expect(timeline.focusSlot).toBeNull();
    expect(timeline.nowDividerIndex).toBeNull();
  });

  it('逾期目标与今日排期分离，且逾期目标内部按时间先后排序', () => {
    const yLate = makeTask('yl', '昨夜未完', { plan: at(19, 0) - 86400_000 });
    const yEarly = makeTask('ye', '昨早未完', { plan: at(9, 0) - 86400_000 });
    const todayTask = makeTask('t', '今日任务', { plan: at(10, 0), planEnd: at(11, 0) });

    const timeline = buildTodayTimeline([yLate, todayTask, yEarly], new Set(['yl', 'ye']), at(10, 15));
    expect(timeline.overdue.map((t) => t.id)).toEqual(['ye', 'yl']);
    expect(timeline.timed.map((e) => e.task.id)).toEqual(['t']);
    expect(timeline.focusSlot?.task.id).toBe('t');
  });

  it('sortChronologically 在时间相同或无时间时保持稳定顺序', () => {
    const a = makeTask('a', 'A');
    const b = makeTask('b', 'B', { plan: at(11, 0) });
    const c = makeTask('c', 'C');
    const d = makeTask('d', 'D', { plan: at(9, 0) });
    expect(sortChronologically([a, b, c, d], at(10, 0)).map((t) => t.id)).toEqual(['d', 'b', 'a', 'c']);
  });
});
