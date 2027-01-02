import { describe, expect, it } from 'vitest';
import { latest, migrateGoals, updateGoals } from './goals';
import { goalDays, localDay } from './goalDays';
import { dueAlerts } from './planAlerts';
import {
  computeAllTaskTreesTodaySummary,
  computeTaskTreeStats,
  goalTreeMode,
  parseTaskTreeDraft,
  parseTaskUnitTag,
  previewTreeModeSwitch,
  TASK_TREE_MAX_BATCHES_PER_TREE,
  TASK_TREE_MAX_BATCH_UNITS,
} from './taskTree';

const DAY1 = +new Date('2027-01-02T10:00:00');
const DAY2 = +new Date('2027-01-03T10:00:00');

describe('task tree lifecycle, progress stats, mode switch, and sibling append', () => {
  it('defaults legacy goals to goal mode and supports creating task trees with deadline and cap', () => {
    const s = migrateGoals([], DAY1);
    updateGoals(s, { type: 'add', id: 'g1', name: '普通目标' }, DAY1);
    updateGoals(s, { type: 'add', id: 't1', name: '论文推进', treeMode: 'task', deadline: '2027-01-01', targetUnits: 5 }, DAY1);

    const g1 = s.goals.find((g) => g.id === 'g1')!;
    const t1 = s.goals.find((g) => g.id === 't1')!;
    expect(goalTreeMode(g1)).toBe('goal');
    expect(goalTreeMode(t1)).toBe('task');
    expect(t1.deadline).toBe('2027-01-01');
    expect(latest(t1).items[0].targetUnits).toBe(5);

    // Overdue deadline on task tree does NOT trigger goalDays.overdue or autoDay rollover
    const taskTreeIds = new Set(latest(t1).items.map((t) => t.id));
    const cal = goalDays([...latest(g1).items, ...latest(t1).items], DAY1, taskTreeIds);
    expect(cal.overdue.has('t1')).toBe(false);
    expect(cal.eligible.has('t1')).toBe(true);
  });

  it('derives nested stats cleanly (2 + 3 + 5 = 10), ignores empty children, trash, and history snapshots', () => {
    const s = migrateGoals([], DAY1);
    updateGoals(s, { type: 'add', id: 'root', name: '父项', treeMode: 'task' }, DAY1);
    updateGoals(s, { type: 'add', id: 'c1', name: '子项 A', parentId: 'root', append: true }, DAY1);
    updateGoals(s, { type: 'add', id: 'c2', name: '子项 B', parentId: 'root', append: true }, DAY1);

    updateGoals(s, { type: 'recordProgress', id: 'root', units: 2, note: '父项推进' }, DAY1);
    updateGoals(s, { type: 'recordProgress', id: 'c1', units: 3 }, DAY1);
    updateGoals(s, { type: 'recordProgress', id: 'c2', units: 5 }, DAY1);

    const goal = s.goals.find((g) => g.id === 'root')!;
    const stats1 = computeTaskTreeStats(goal, localDay(DAY1));
    expect(stats1.byNode.get('root')?.ownUnits).toBe(2);
    expect(stats1.byNode.get('c1')?.ownUnits).toBe(3);
    expect(stats1.byNode.get('c2')?.ownUnits).toBe(5);
    expect(stats1.totalUnits).toBe(10);
    expect(stats1.todayUnits).toBe(10);

    // Adding an empty child keeps total at 10
    updateGoals(s, { type: 'add', id: 'c3', name: '空子项', parentId: 'root', append: true }, DAY1);
    expect(computeTaskTreeStats(goal, localDay(DAY1)).totalUnits).toBe(10);

    // Cross-day updates today stats to 0 while preserving total 10
    const statsDay2 = computeTaskTreeStats(goal, localDay(DAY2));
    expect(statsDay2.totalUnits).toBe(10);
    expect(statsDay2.todayUnits).toBe(0);

    // Deleting c2 moves it to trash -> excluded from stats (10 - 5 = 5)
    updateGoals(s, { type: 'remove', id: 'c2' }, DAY2);
    expect(computeTaskTreeStats(goal, localDay(DAY1)).totalUnits).toBe(5);

    // Restoring c2 counts it once again -> back to 10 (no double-counting from history)
    updateGoals(s, { type: 'restore', id: 'c2' }, DAY2);
    expect(computeTaskTreeStats(goal, localDay(DAY1)).totalUnits).toBe(10);
  });

  it('enforces quantitative auto-completion, parent waiting for descendants, early finish, undo, and reopen rules', () => {
    const s = migrateGoals([], DAY1);
    updateGoals(s, { type: 'add', id: 'root', name: '定量根', treeMode: 'task', targetUnits: 2 }, DAY1);
    updateGoals(s, { type: 'add', id: 'child', name: '定量子', parentId: 'root', targetUnits: 3, append: true }, DAY1);

    // Over-quota rejected
    expect(() => updateGoals(s, { type: 'recordProgress', id: 'root', units: 3 }, DAY1)).toThrow(/超出目标上限/);

    // Fill root's own quota -> root still NOT done because child is unfinished
    updateGoals(s, { type: 'recordProgress', id: 'root', units: 2 }, DAY1);
    const goal = s.goals.find((g) => g.id === 'root')!;
    expect(latest(goal).items.find((t) => t.id === 'root')?.done).toBe(false);

    // Root stops accepting more units once own quota is full
    expect(() => updateGoals(s, { type: 'recordProgress', id: 'root', units: 1 }, DAY1)).toThrow(/超出目标上限/);

    // Fill child -> child auto-completes AND root auto-completes!
    updateGoals(s, { type: 'recordProgress', id: 'child', recordId: 'rec-c1', units: 3 }, DAY1);
    expect(latest(goal).items.find((t) => t.id === 'child')?.done).toBe(true);
    expect(latest(goal).items.find((t) => t.id === 'root')?.done).toBe(true);

    // Adding a child to completed node requires reopenParent: true
    expect(() => updateGoals(s, { type: 'add', id: 'child2', name: '新子项', parentId: 'root', append: true }, DAY1))
      .toThrow(/已封顶/);

    // Undo child batch -> reopens child AND reopens auto-completed root!
    updateGoals(s, { type: 'undoProgress', id: 'child', recordId: 'rec-c1' }, DAY1);
    expect(latest(goal).items.find((t) => t.id === 'child')?.done).toBe(false);
    expect(latest(goal).items.find((t) => t.id === 'root')?.done).toBe(false);

    // Quantitative early finish requires confirmation; with 0 effort, counts 1 unit!
    expect(() => updateGoals(s, { type: 'completeTaskNode', id: 'child' }, DAY1)).toThrow(/提前结束需要确认/);
    updateGoals(s, { type: 'completeTaskNode', id: 'child', confirmEarly: true }, DAY1);
    expect(latest(goal).items.find((t) => t.id === 'child')?.done).toBe(true);
    expect(computeTaskTreeStats(goal, localDay(DAY1)).byNode.get('child')?.ownUnits).toBe(1);
    // Root auto-completes again because own quota (2/2) is met and child is done!
    expect(latest(goal).items.find((t) => t.id === 'root')?.done).toBe(true);

    // Full-quota reopen requires raising cap or removing cap
    expect(() => updateGoals(s, { type: 'reopenTaskNode', id: 'root' }, DAY1)).toThrow(/提高上限/);
    updateGoals(s, { type: 'reopenTaskNode', id: 'root', newTargetUnits: 4 }, DAY1);
    expect(latest(goal).items.find((t) => t.id === 'root')?.done).toBe(false);
    expect(latest(goal).items.find((t) => t.id === 'root')?.targetUnits).toBe(4);
    expect(computeTaskTreeStats(goal, localDay(DAY1)).byNode.get('root')?.ownUnits).toBe(2);
  });

  it('handles unlimited node direct finish (0->1 unit, >0->pure cap) and idempotent duplicate submissions', () => {
    const s = migrateGoals([], DAY1);
    updateGoals(s, { type: 'add', id: 'u1', name: '无限零投入', treeMode: 'task' }, DAY1);
    updateGoals(s, { type: 'add', id: 'u2', name: '无限已有投入', treeMode: 'task' }, DAY1);

    updateGoals(s, { type: 'completeTaskNode', id: 'u1' }, DAY1);
    const g1 = s.goals.find((g) => g.id === 'u1')!;
    expect(latest(g1).items[0].done).toBe(true);
    expect(computeTaskTreeStats(g1, localDay(DAY1)).totalUnits).toBe(1);

    // Idempotent duplicate submission with same clientRequestId
    updateGoals(s, { type: 'recordProgress', id: 'u2', clientRequestId: 'req-dup', units: 4 }, DAY1);
    updateGoals(s, { type: 'recordProgress', id: 'u2', clientRequestId: 'req-dup', units: 4 }, DAY1);
    const g2 = s.goals.find((g) => g.id === 'u2')!;
    expect(computeTaskTreeStats(g2, localDay(DAY1)).totalUnits).toBe(4);

    // Completing u2 with existing effort caps without adding units, recorded as todayCompletion
    updateGoals(s, { type: 'completeTaskNode', id: 'u2' }, DAY1);
    const summary = computeAllTaskTreesTodaySummary(s.goals, localDay(DAY1));
    expect(summary.todayUnits).toBe(5); // 1 from u1 + 4 from u2
    expect(summary.todayCompletions).toBe(1); // pure cap from u2
  });

  it('enforces batch size (100) and tree batch count (3000) limits without truncating old records', () => {
    const s = migrateGoals([], DAY1);
    updateGoals(s, { type: 'add', id: 'lim', name: '边界测试', treeMode: 'task' }, DAY1);
    expect(() => updateGoals(s, { type: 'recordProgress', id: 'lim', units: TASK_TREE_MAX_BATCH_UNITS + 1 }, DAY1))
      .toThrow(/1–100/);

    const g = s.goals.find((x) => x.id === 'lim')!;
    g.progressRecords = Array.from({ length: TASK_TREE_MAX_BATCHES_PER_TREE }, (_, i) => ({
      id: `r-${i}`,
      nodeId: 'lim',
      at: DAY1,
      localDate: localDay(DAY1),
      units: 1,
      kind: 'progress' as const,
    }));
    expect(() => updateGoals(s, { type: 'recordProgress', id: 'lim', units: 1 }, DAY1)).toThrow(/3000/);
    expect(g.progressRecords.length).toBe(TASK_TREE_MAX_BATCHES_PER_TREE);
  });

  it('switches modes safely, pauses/resumes only future reminders, and blocks invalid switches or cross-mode drag', () => {
    const s = migrateGoals([], DAY1);
    const planAt = +new Date('2027-01-02T11:00:00');
    const planEnd = +new Date('2027-01-02T12:00:00');
    updateGoals(s, { type: 'add', id: 'g', name: '可切换目标', plan: planAt, planEnd }, DAY1);
    updateGoals(s, { type: 'tree', op: 'edit', ids: ['g'], patch: { remind: [120, 0] } }, DAY1);
    // At 10:00, remind=120 (09:00) is past, remind=0 (11:00) is future.

    // Switch goal -> task: reminders paused
    const g = s.goals.find((x) => x.id === 'g')!;
    const previewToTask = previewTreeModeSwitch(g, 'task', DAY1);
    expect(previewToTask.allowed).toBe(true);
    expect(previewToTask.pausedReminderCount).toBe(1);

    updateGoals(s, { type: 'switchTreeMode', id: 'g', mode: 'task' }, DAY1);
    expect(dueAlerts(latest(g).items, {}, planAt)).toEqual([]);

    // Record progress while in task mode
    updateGoals(s, { type: 'recordProgress', id: 'g', units: 2 }, DAY1);

    // Switch back task -> goal at 10:30: 09:00 reminder stripped (no backfill), 11:00 reminder preserved!
    const at1030 = +new Date('2027-01-02T10:30:00');
    updateGoals(s, { type: 'switchTreeMode', id: 'g', mode: 'goal' }, at1030);
    expect(goalTreeMode(g)).toBe('goal');
    expect(latest(g).items[0].remind).toBe(0);
    expect(g.progressRecords?.length).toBe(1); // preserved read-only

    // Re-entering task mode restores progress records
    updateGoals(s, { type: 'switchTreeMode', id: 'g', mode: 'task' }, at1030);
    expect(computeTaskTreeStats(g, localDay(DAY1)).totalUnits).toBe(2);

    // Cross-mode drag rejected
    updateGoals(s, { type: 'add', id: 'normal', name: '普通目标' }, DAY1);
    expect(() => updateGoals(s, { type: 'tree', op: 'move', id: 'normal', target: 'g', place: 'inside' }, DAY1))
      .toThrow(/不能在目标树与任务树之间直接拖动/);

    // Assistant-managed, repeating, and backlog trees rejected from switching to task mode
    g.owner = 'assistant-1';
    expect(previewTreeModeSwitch({ ...g, treeMode: 'goal' }, 'task', DAY1).allowed).toBe(false);
  });

  it('explicit sibling append inserts after the complete subtree of the last sibling', () => {
    const s = migrateGoals([], DAY1);
    updateGoals(s, { type: 'add', id: 'root', name: '根目标' }, DAY1);
    updateGoals(s, { type: 'add', id: 'a', name: '子项 A', parentId: 'root', append: true }, DAY1);
    updateGoals(s, { type: 'add', id: 'a1', name: '孙项 A1', parentId: 'a', append: true }, DAY1);
    updateGoals(s, { type: 'add', id: 'b', name: '子项 B', parentId: 'root', append: true }, DAY1);
    updateGoals(s, { type: 'add', id: 'b1', name: '孙项 B1', parentId: 'b', append: true }, DAY1);
    // Now explicitly append sibling C under root -> must land after B1, not before A!
    updateGoals(s, { type: 'add', id: 'c', name: '子项 C', parentId: 'root', append: true }, DAY1);

    const ids = latest(s.goals[0]).items.map((t) => t.id);
    expect(ids).toEqual(['root', 'a', 'a1', 'b', 'b1', 'c']);

    // Normal add (without append) still prepends to top of children
    updateGoals(s, { type: 'add', id: 'top', name: '置顶子项', parentId: 'root' }, DAY1);
    const idsAfterPrepend = latest(s.goals[0]).items.map((t) => t.id);
    expect(idsAfterPrepend).toEqual(['root', 'top', 'a', 'a1', 'b', 'b1', 'c']);
  });

  it('parses [8u] unit tags cleanly and creates/appends multi-level task trees via addTaskNodes', () => {
    expect(parseTaskUnitTag('刷算法题 [8u]')).toEqual({ name: '刷算法题', targetUnits: 8 });
    expect(parseTaskUnitTag('[12U] 阅读论文')).toEqual({ name: '阅读论文', targetUnits: 12 });
    expect(parseTaskUnitTag('整理笔记 【3u】')).toEqual({ name: '整理笔记', targetUnits: 3 });
    expect(parseTaskUnitTag('无上限任务')).toEqual({ name: '无上限任务' });
    expect(parseTaskUnitTag('[0u] 零无效')).toEqual({ name: '[0u] 零无效' });
    expect(parseTaskUnitTag('[8u]')).toEqual({ name: '[8u]' });

    const draft = parseTaskTreeDraft('论文写作 [4u]\n  文献综述 [8u]\n    精读核心论文 [5u]\n  实验复现');
    expect(draft.map((d) => ({ name: d.name, depth: d.depth, parentIndex: d.parentIndex, targetUnits: d.targetUnits }))).toEqual([
      { name: '论文写作', depth: 0, parentIndex: undefined, targetUnits: 4 },
      { name: '文献综述', depth: 1, parentIndex: 0, targetUnits: 8 },
      { name: '精读核心论文', depth: 2, parentIndex: 1, targetUnits: 5 },
      { name: '实验复现', depth: 1, parentIndex: 0, targetUnits: undefined },
    ]);

    const s = migrateGoals([], DAY1);
    updateGoals(s, {
      type: 'addTaskNodes',
      deadline: '2027-02-01',
      nodes: draft.map((d, i) => ({
        id: `n-${i}`,
        name: d.name,
        parentIndex: d.parentIndex,
        targetUnits: d.targetUnits,
      })),
    }, DAY1);

    const g = s.goals.find((x) => x.id === 'n-0')!;
    expect(goalTreeMode(g)).toBe('task');
    expect(g.deadline).toBe('2027-02-01');
    const items = latest(g).items;
    expect(items.map((t) => [t.id, t.name, t.parentId, t.targetUnits])).toEqual([
      ['n-0', '论文写作', undefined, 4],
      ['n-1', '文献综述', 'n-0', 8],
      ['n-2', '精读核心论文', 'n-1', 5],
      ['n-3', '实验复现', 'n-0', undefined],
    ]);

    // Append nested subtasks under n-3 via addTaskNodes
    updateGoals(s, {
      type: 'addTaskNodes',
      parentId: 'n-3',
      nodes: [
        { id: 's-0', name: '搭建环境 [2u]' },
        { id: 's-1', name: '跑通基线', parentIndex: 0, targetUnits: 6 },
      ],
    }, DAY1);
    const updated = latest(g).items;
    expect(updated.find((t) => t.id === 's-0')?.targetUnits).toBe(2);
    expect(updated.find((t) => t.id === 's-0')?.parentId).toBe('n-3');
    expect(updated.find((t) => t.id === 's-1')?.targetUnits).toBe(6);
    expect(updated.find((t) => t.id === 's-1')?.parentId).toBe('s-0');
  });

  it('lets local toggle and round complete finish task nodes, and rejects assistant checkbox toggles', () => {
    const s = migrateGoals([], DAY1);
    updateGoals(s, { type: 'add', id: 'root', name: '无限任务树', treeMode: 'task' }, DAY1);
    updateGoals(s, { type: 'add', id: 'leaf', name: '叶子', parentId: 'root', append: true }, DAY1);

    updateGoals(s, { type: 'toggle', id: 'leaf' }, DAY1);
    const goal = s.goals.find((g) => g.id === 'root')!;
    expect(latest(goal).items.find((t) => t.id === 'leaf')?.done).toBe(true);
    expect(computeTaskTreeStats(goal, localDay(DAY1)).byNode.get('leaf')?.ownUnits).toBe(1);

    updateGoals(s, { type: 'toggle', id: 'leaf' }, DAY1);
    expect(latest(goal).items.find((t) => t.id === 'leaf')?.done).toBe(false);

    updateGoals(s, { type: 'leaveRound', id: 'leaf', complete: true }, DAY1);
    expect(latest(goal).items.find((t) => t.id === 'leaf')?.done).toBe(true);

    expect(() => updateGoals(s, { type: 'toggle', id: 'root' }, DAY1, 'assistant'))
      .toThrow(/任务树/);
    expect(latest(goal).items.find((t) => t.id === 'root')?.done).toBe(false);
  });

  it('restores tree mode, paused reminders, and task-tree completion after a full history rollback', () => {
    const s = migrateGoals([], DAY1);
    const planAt = +new Date('2027-01-02T11:00:00');
    updateGoals(s, { type: 'add', id: 'g', name: '可回退目标', plan: planAt, planEnd: planAt + 3600000 }, DAY1);
    updateGoals(s, { type: 'tree', op: 'edit', ids: ['g'], patch: { remind: 0 } }, DAY1);
    const goal = s.goals.find((x) => x.id === 'g')!;
    const goalVersion = goal.versions.length - 1;

    updateGoals(s, { type: 'switchTreeMode', id: 'g', mode: 'task' }, DAY1);
    updateGoals(s, { type: 'recordProgress', id: 'g', units: 2 }, DAY1);
    expect(goalTreeMode(goal)).toBe('task');
    expect(latest(goal).items[0].remindersPaused).toBe(true);

    updateGoals(s, {
      type: 'rollback',
      id: 'g',
      expected: goal.revision!,
      version: goalVersion,
      full: true,
    }, DAY1);
    expect(goalTreeMode(goal)).toBe('goal');
    expect(latest(goal).items[0].remindersPaused).toBeUndefined();
    expect(dueAlerts(latest(goal).items, {}, planAt).length).toBeGreaterThan(0);

    const taskVersion = (() => {
      updateGoals(s, { type: 'switchTreeMode', id: 'g', mode: 'task' }, DAY1);
      return goal.versions.length - 1;
    })();
    updateGoals(s, { type: 'switchTreeMode', id: 'g', mode: 'goal' }, DAY1);
    updateGoals(s, {
      type: 'rollback',
      id: 'g',
      expected: goal.revision!,
      version: taskVersion,
      full: true,
    }, DAY1);
    expect(goalTreeMode(goal)).toBe('task');
    expect(latest(goal).items[0].remindersPaused).toBe(true);
    expect(dueAlerts(latest(goal).items, {}, planAt)).toEqual([]);
    expect(computeTaskTreeStats(goal, localDay(DAY1)).totalUnits).toBe(2);
  });
});
