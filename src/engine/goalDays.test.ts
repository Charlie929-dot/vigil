import { describe, expect, it } from 'vitest';
import { activeTasks, isArchivedGoal, latest, migrateGoals, updateGoals } from './goals';
import { selection } from './goalTree';
import { goalDays, localDay, overdueLabel } from './goalDays';

const now = +new Date(2026, 11, 31, 23, 59);
const tomorrow = +new Date(2027, 0, 1, 9);

describe('按本地日历归类目标', () => {
  it('跨年自动转入今日，保留已有专注选择和树形结构', () => {
    const state = migrateGoals([], now);
    updateGoals(state, { type: 'add', id: 'a', name: '当前' }, now);
    expect(state.selected).toBeNull();
    updateGoals(state, { type: 'select', id: 'a' }, now);
    updateGoals(state, { type: 'add', id: 'b', name: '明天', plan: 'none', plannedDay: '2027-01-01' }, now);
    updateGoals(state, { type: 'add', id: 'c', name: '会议', plan: tomorrow, planEnd: tomorrow + 60000 }, now);
    expect(state.selected).toBe('a');
    updateGoals(state, { type: 'tree', op: 'import', text: '项目\n  步骤', destination: 'today', plannedDay: '2027-01-01' }, now);
    const tasks = activeTasks(state);
    expect(goalDays(tasks, now).later.size).toBe(4);
    expect(goalDays(tasks, now).pending.map(t => t.id)).toEqual(['a']);
    expect(goalDays(tasks, tomorrow).later.size).toBe(0);
    const nextDay = goalDays(tasks, tomorrow + 86400000);
    expect(nextDay.overdue.size).toBe(3);
    expect(nextDay.pending.length).toBe(4);
    expect(nextDay.eligible.has('a')).toBe(true);
    expect(overdueLabel('2027-01-01', nextDay.today)).toBe('昨天');
    expect(overdueLabel('2026-12-31', nextDay.today)).toBe('前天');
    expect(overdueLabel('2026-12-30', nextDay.today)).toBe('3 天前');
    expect(localDay(now, 1)).toBe('2027-01-01');
  });

  it('修改具体时段后清除旧日期，取消时段保留新日期', () => {
    const s = migrateGoals([], now);
    updateGoals(s, { type: 'add', id: 'a', name: '预约', plan: 'none', plannedDay: '2027-01-03' }, now);
    updateGoals(s, { type: 'tree', op: 'edit', ids: ['a'], patch: { plan: tomorrow, planEnd: tomorrow + 60000 } }, now);
    expect(activeTasks(s)[0].plannedDay).toBeUndefined();
    updateGoals(s, { type: 'tree', op: 'edit', ids: ['a'], patch: { plan: 'none', planEnd: undefined } }, now);
    expect(activeTasks(s)[0].plannedDay).toBe('2027-01-01');
  });

  it('拒绝无效日期，重复日程按当前发生日显示', () => {
    const s = migrateGoals([], now);
    expect(() => updateGoals(s, { type: 'add', id: 'invalid', name: '错误日期', plan: 'none', plannedDay: '2027-02-29' }, now)).toThrow('日期');
    expect(activeTasks(s)).toHaveLength(0);
    updateGoals(s, { type: 'add', id: 'a', name: '每日', plan: tomorrow, planEnd: tomorrow + 60000 }, now);
    updateGoals(s, { type: 'tree', op: 'edit', ids: ['a'], patch: { repeat: 'daily' } }, now);
    expect(goalDays(activeTasks(s), now).later.has('a')).toBe(true);
    expect(goalDays(activeTasks(s), tomorrow + 86400000).days.get('a')).toBe('2027-01-02');
  });

  it('已结束的重复日程不再设置提醒，最后一次仍可专注且不算积压', () => {
    const s = migrateGoals([], now);
    updateGoals(s, { type: 'add', id: 'a', name: '例会', plan: tomorrow, planEnd: tomorrow + 60000 }, now);
    updateGoals(s, { type: 'tree', op: 'edit', ids: ['a'], patch: { repeat: 'daily' } }, now);
    const dayAfter = tomorrow + 86400000;
    updateGoals(s, { type: 'tree', op: 'edit', ids: ['a'], patch: { repeatUntil: tomorrow + 1000 } }, dayAfter);
    const calendar = goalDays(activeTasks(s), dayAfter);
    expect(calendar.days.get('a')).toBe('2027-01-01');
    expect(calendar.overdue.has('a')).toBe(false);
    expect(calendar.later.has('a')).toBe(false);
    expect(calendar.eligible.has('a')).toBe(true);
  });
});

describe('跨日处理', () => {
  const day = +new Date(2026, 11, 24, 10);
  const yesterday = '2026-12-23';
  const today = '2026-12-24';

  it('已完成步骤、延期和暂存的目标退出专注选择，跨日后清理过期选择', () => {
    const s = migrateGoals([], day);
    updateGoals(s, { type: 'add', id: 'p', name: '项目', plan: 'none', plannedDay: today }, day);
    updateGoals(s, { type: 'add', id: 'c1', parentId: 'p', name: '步骤一' }, day);
    updateGoals(s, { type: 'add', id: 'c2', parentId: 'p', name: '步骤二' }, day);
    expect(s.selected).toBeNull();
    updateGoals(s, { type: 'select', id: 'c2' }, day);
    updateGoals(s, { type: 'tree', op: 'pick', id: 'c1' }, day);
    expect(selection(s, day).chosen.map(t => t.id)).toEqual(['c2', 'c1']);
    updateGoals(s, { type: 'toggle', id: 'c1' }, day);
    expect(s.selected).toBe('c2');
    expect(selection(s, day).chosen.map(t => t.id)).toEqual(['c2']);
    expect(selection(s, day).ids).not.toContain('c1');
    updateGoals(s, { type: 'reschedule', ids: ['p'], destination: '2026-12-25' }, day);
    expect(selection(s, day).chosen).toEqual([]);
    expect(s.selected).toBeNull();
    expect(goalDays(activeTasks(s), day).eligible.has('c2')).toBe(false);
    expect(goalDays(activeTasks(s), day).later.has('p')).toBe(true);
    const next = +new Date(2026, 11, 25, 10);
    expect(selection(s, next).chosen).toEqual([]);
    updateGoals(s, { type: 'reschedule', ids: ['p'], destination: 'waiting' }, day);
    expect(activeTasks(s)[0].backlog).toBe(true);
    expect(goalDays(activeTasks(s), day).eligible.has('p')).toBe(false);
  });

  it('跨午夜未完成目标自动留在今日，可继续专注并保留原日期标记', () => {
    const s = migrateGoals([], day);
    updateGoals(s, { type: 'add', id: 'a', name: '今天', plan: 'none', plannedDay: today }, day);
    updateGoals(s, { type: 'select', id: 'a' }, day);
    expect(selection(s, day).chosen.map(t => t.id)).toEqual(['a']);
    const next = +new Date(2026, 11, 25, 0, 5);
    const calendar = goalDays(activeTasks(s), next);
    expect(calendar.overdue.has('a')).toBe(true);
    expect(calendar.eligible.has('a')).toBe(true);
    expect(calendar.pending.map(t => t.id)).toEqual(['a']);
    expect(overdueLabel(calendar.days.get('a')!, calendar.today)).toBe('昨天');
    updateGoals(s, { type: 'expire' }, next);
    expect(selection(s, next).chosen.map(t => t.id)).toEqual(['a']);
    expect(s.selected).toBe('a');
  });

  it('改期保留时段、提醒、备注、子树进度和历史投入，撤销恢复原日期', () => {
    const s = migrateGoals([], day);
    updateGoals(s, {
      type: 'add', id: 'a', name: '方案',
      plan: +new Date(2026, 11, 24, 15), planEnd: +new Date(2026, 11, 24, 15, 45),
    }, day);
    updateGoals(s, { type: 'split', parentId: 'a', names: ['查资料', '写提纲'], ordered: true }, day);
    const [c1] = activeTasks(s).filter(t => t.parentId === 'a');
    updateGoals(s, { type: 'toggle', id: c1.id }, day);
    updateGoals(s, { type: 'tree', op: 'edit', ids: ['a'], patch: { note: '保留备注', remind: [15, 0] } }, day);
    s.totals = new Map([['a', 600]]);
    updateGoals(s, { type: 'select', id: 'a' }, day);
    updateGoals(s, { type: 'reschedule', ids: ['a'], destination: '2026-12-25' }, day);
    expect(latest(s.goals[0]).items[0]).toMatchObject({
      plan: +new Date(2026, 11, 25, 15), planEnd: +new Date(2026, 11, 25, 15, 45),
      note: '保留备注', remind: [15, 0],
    });
    expect(latest(s.goals[0]).items[0].plannedDay).toBeUndefined();
    expect(latest(s.goals[0]).items.slice(1).map(t => [t.name, t.done])).toEqual([['查资料', true], ['写提纲', false]]);
    expect(s.totals.get('a')).toBe(600);
    expect(s.dayUndo).toHaveLength(1);
    updateGoals(s, { type: 'undoDay' }, day);
    expect(latest(s.goals[0]).items[0]).toMatchObject({
      plan: +new Date(2026, 11, 24, 15), planEnd: +new Date(2026, 11, 24, 15, 45),
      note: '保留备注', remind: [15, 0],
    });
    expect(latest(s.goals[0]).items.slice(1).map(t => [t.name, t.done])).toEqual([['查资料', true], ['写提纲', false]]);
    expect(s.totals.get('a')).toBe(600);
    expect(s.dayUndo).toBeUndefined();
  });

  it('今天继续、暂存、放弃和完成均可撤销，放弃需填写原因', () => {
    const s = migrateGoals([], day);
    for (const id of ['a', 'b']) {
      updateGoals(s, { type: 'add', id, name: id, plan: 'none', plannedDay: yesterday }, day);
    }
    const overdue = goalDays(activeTasks(s), day).overdue;
    expect([...overdue].sort()).toEqual(['a', 'b']);
    expect(goalDays(activeTasks(s), day).pending.map(t => t.id).sort()).toEqual(['a', 'b']);
    expect(goalDays(activeTasks(s), day).eligible.has('a')).toBe(true);
    expect(goalDays(activeTasks(s), day).eligible.has('b')).toBe(true);

    updateGoals(s, { type: 'reschedule', ids: ['a', 'b'], destination: today }, day);
    expect(activeTasks(s).every(t => t.plannedDay === today)).toBe(true);
    expect(goalDays(activeTasks(s), day).overdue.size).toBe(0);
    expect(goalDays(activeTasks(s), day).pending.map(t => t.id).sort()).toEqual(['a', 'b']);
    updateGoals(s, { type: 'undoDay' }, day);
    expect(activeTasks(s).every(t => t.plannedDay === yesterday)).toBe(true);

    updateGoals(s, { type: 'reschedule', ids: ['a'], destination: 'waiting' }, day);
    const stored = latest(s.goals.find(g => g.id === 'a')!).items[0];
    expect(stored).toMatchObject({ backlog: true, linked: false, plannedDay: yesterday });
    updateGoals(s, { type: 'undoDay' }, day);
    const restored = latest(s.goals.find(g => g.id === 'a')!).items[0];
    expect(restored).toMatchObject({ plannedDay: yesterday });
    expect(restored.backlog).toBeFalsy();
    expect(restored.linked).toBeFalsy();

    const snapshot = structuredClone(s);
    expect(() => updateGoals(s, { type: 'reschedule', ids: ['a'], destination: 'abandon' }, day)).toThrow('原因');
    expect(() => updateGoals(s, { type: 'reschedule', ids: ['a'], destination: 'abandon', reason: '   ' }, day)).toThrow('原因');
    expect(() => updateGoals(s, { type: 'reschedule', ids: ['a'], destination: '2026-02-30' }, day)).toThrow('日期');
    expect(() => updateGoals(s, { type: 'reschedule', ids: ['a', 'missing'], destination: today }, day)).toThrow('状态');
    expect(s).toEqual(snapshot);

    updateGoals(s, { type: 'reschedule', ids: ['a'], destination: 'abandon', reason: '方向调整' }, day);
    const goalA = s.goals.find(g => g.id === 'a')!;
    expect(isArchivedGoal(goalA)).toBe(true);
    expect(goalDays(activeTasks(s), day).pending.map(t => t.id)).not.toContain('a');
    updateGoals(s, { type: 'undoDay' }, day);
    expect(isArchivedGoal(goalA)).toBe(false);
    expect(latest(goalA).items[0].abandoned).toBeUndefined();
    expect(latest(goalA).items[0].plannedDay).toBe(yesterday);

    updateGoals(s, { type: 'reschedule', ids: ['a', 'b'], destination: 'complete' }, day);
    expect(s.goals.filter(isArchivedGoal).map(g => g.id).sort()).toEqual(['a', 'b']);
    updateGoals(s, { type: 'undoDay' }, day);
    expect(s.goals.some(isArchivedGoal)).toBe(false);
    expect(activeTasks(s).every(t => !t.done)).toBe(true);
  });

  it('跨日操作后目标有新变化时拒绝覆盖撤销，重复目标不能改期', () => {
    const s = migrateGoals([], day);
    updateGoals(s, { type: 'add', id: 'a', name: '旧', plan: 'none', plannedDay: yesterday }, day);
    updateGoals(s, { type: 'add', id: 'r', name: '重复', plan: day, planEnd: day + 60000 }, day);
    updateGoals(s, { type: 'tree', op: 'edit', ids: ['r'], patch: { repeat: 'daily' } }, day);
    updateGoals(s, { type: 'reschedule', ids: ['a'], destination: today }, day);
    expect(() => updateGoals(s, { type: 'reschedule', ids: ['r'], destination: today }, day)).toThrow('状态');
    updateGoals(s, { type: 'tree', op: 'edit', ids: ['a'], patch: { note: '新变化' } }, day);
    expect(() => updateGoals(s, { type: 'undoDay' }, day)).toThrow('新变化');
    expect(latest(s.goals.find(g => g.id === 'a')!).items[0]).toMatchObject({ plannedDay: today, note: '新变化' });
  });
});

it('自动顺延不复用旧时段，跨日重开不重复，撤销当天有效', () => {
  const s = migrateGoals([], now);
  updateGoals(s, { type: 'add', id: 'a', name: '昨晚', plan: now - 60000, planEnd: now }, now);
  const roll = () => updateGoals(s, { type: 'autoDay' }, tomorrow);
  roll();
  expect(activeTasks(s)[0]).toMatchObject({ plan: 'none', plannedDay: '2027-01-01' });
  const revision = s.goals[0].revision;
  roll();
  expect(s.goals[0].revision).toBe(revision);
  updateGoals(s, { type: 'undoDay' }, tomorrow);
  roll();
  expect(activeTasks(s)[0].plan).toBe(now - 60000);
  updateGoals(s, { type: 'autoDay' }, tomorrow + 3 * 86400000);
  expect(activeTasks(s)[0].plannedDay).toBe('2027-01-04');
});
