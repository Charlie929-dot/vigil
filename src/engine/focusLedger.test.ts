import { describe, expect, it } from 'vitest';
import {
  aggregateGoalFocusBreakdown,
  buildDayFocusEntries,
  computeLiveGoalTotals,
  createFocusLedger,
  deriveRoundGoalIds,
  deriveRoundTaskName,
  formatFocusCompact,
  formatFocusVerbose,
  freezeLedgerSegment,
  goalRoundsForTask,
  markLedgerFlushed,
  resolveSessionDisplayName,
  snapshotLiveRound,
} from './focusLedger';
import { migrateGoals, updateGoals } from './goals';
import { readGoalPage } from './assistantQuery';
import type { FocusTask } from '../types';

const now = new Date(2026, 11, 31, 14, 0, 0).getTime();

function mkTask(id: string, name: string, parentId?: string): FocusTask {
  return { id, name, parentId, done: false, createdAt: now - 10000 };
}

describe('focusLedger 实时归因与幂等落盘', () => {
  it('轮中增删目标实时分段归因，且祖先去重不重复累加', () => {
    const root = mkTask('root', '完成毕业论文');
    const c1 = mkTask('c1', '写引言', 'root');
    const c2 = mkTask('c2', '整理数据', 'root');
    const other = mkTask('other', '回邮件');

    const ledger = createFocusLedger('r1', now, ['c1', 'root'], [c1]);
    // 0..120s on c1 (and ancestor root)
    let snap = snapshotLiveRound(ledger, 120);
    expect(snap.seconds).toBe(120);
    expect(snap.credits.get('c1')).toBe(120);
    expect(snap.credits.get('root')).toBe(120);

    // At 120s, add c2 alongside c1 (both share root -> root should still only accrue once per second)
    freezeLedgerSegment(ledger, 120, ['c1', 'c2', 'root'], [c1, c2]);
    snap = snapshotLiveRound(ledger, 200);
    expect(snap.credits.get('c1')).toBe(200);
    expect(snap.credits.get('c2')).toBe(80);
    expect(snap.credits.get('root')).toBe(200);

    // At 200s, switch to other
    freezeLedgerSegment(ledger, 200, ['other'], [other]);
    snap = snapshotLiveRound(ledger, 260);
    expect(snap.credits.get('c1')).toBe(200);
    expect(snap.credits.get('c2')).toBe(80);
    expect(snap.credits.get('root')).toBe(200);
    expect(snap.credits.get('other')).toBe(60);

    // Task name derives from direct participants with >0s credit, sorted by contribution
    const name = deriveRoundTaskName(snap, [root, c1, c2, other], ledger.memberNames);
    expect(name).toBe('写引言、整理数据、回邮件');
    expect(deriveRoundGoalIds(snap)).toEqual(['c1', 'c2', 'other']);
  });

  it('轮中立刻移出（0 秒投入）的目标不会残留在最终名称和 goalIds 中', () => {
    const a = mkTask('a', '误选目标');
    const b = mkTask('b', '真正做的目标');
    const ledger = createFocusLedger('r2', now, ['a'], [a]);
    freezeLedgerSegment(ledger, 0, ['b'], [b]);
    const snap = snapshotLiveRound(ledger, 180);
    expect(deriveRoundTaskName(snap, [a, b], ledger.memberNames)).toBe('真正做的目标');
    expect(deriveRoundGoalIds(snap)).toEqual(['b']);
  });

  it('同一 roundId 多次实时落盘与结束结算完全幂等，无重复计账', () => {
    const root = mkTask('root', '高数复习');
    const state = migrateGoals([root], now);
    const ledger = createFocusLedger('r-live', now, ['root'], [root]);

    // Checkpoint 1 at 30s
    const snap1 = snapshotLiveRound(ledger, 30);
    updateGoals(state, {
      type: 'tree',
      op: 'round',
      roundId: ledger.roundId,
      startedAt: ledger.startedAt,
      inProgress: true,
      seconds: snap1.seconds,
      ids: snap1.ids,
      credits: snap1.credits,
      name: '高数复习',
    }, now + 30_000);
    markLedgerFlushed(ledger, snap1);
    expect(state.totals?.get('root')).toBe(30);
    expect(state.rounds).toHaveLength(1);
    expect(state.rounds?.[0].inProgress).toBe(true);

    // Live totals at 45s (30 flushed + 15 unflushed = 45, no double count)
    const liveAt45 = computeLiveGoalTotals(state.totals, ledger, 45);
    expect(liveAt45.get('root')).toBe(45);

    // Assistant vigil_focus_history skips inProgress rounds
    const histWhileRunning = readGoalPage(state, { action: 'vigil_focus_history' }, { peerId: 'p1', scope: 'all' }, now + 45_000);
    expect(histWhileRunning.items).toHaveLength(0);

    // Duplicate checkpoint with same 30s does not add again
    updateGoals(state, {
      type: 'tree',
      op: 'round',
      roundId: ledger.roundId,
      startedAt: ledger.startedAt,
      inProgress: true,
      seconds: snap1.seconds,
      ids: snap1.ids,
      credits: snap1.credits,
      name: '高数复习',
    }, now + 35_000);
    expect(state.totals?.get('root')).toBe(30);

    // Final flush at 90s marks finished
    const snap2 = snapshotLiveRound(ledger, 90);
    updateGoals(state, {
      type: 'tree',
      op: 'round',
      roundId: ledger.roundId,
      startedAt: ledger.startedAt,
      inProgress: false,
      seconds: snap2.seconds,
      ids: snap2.ids,
      credits: snap2.credits,
      name: '高数复习',
    }, now + 90_000);
    expect(state.totals?.get('root')).toBe(90);
    expect(state.rounds).toHaveLength(1);
    expect(state.rounds?.[0].inProgress).toBeUndefined();

    const histAfterFinish = readGoalPage(state, { action: 'vigil_focus_history' }, { peerId: 'p1', scope: 'all' }, now + 95_000);
    expect(histAfterFinish.items).toHaveLength(1);
    expect(histAfterFinish.items[0].seconds).toBe(90);
  });

  it('按目标聚合不重复计算父子，且目标改名后自动反映最新名称', () => {
    const root = mkTask('root', '旧名称');
    const child = mkTask('child', '子步骤', 'root');
    const state = migrateGoals([root, child], now);

    updateGoals(state, {
      type: 'tree',
      op: 'round',
      roundId: 'r-1',
      startedAt: now,
      seconds: 600,
      ids: ['child', 'root'],
      credits: new Map([['child', 600], ['root', 600]]),
      name: '子步骤',
    }, now);
    updateGoals(state, {
      type: 'tree',
      op: 'round',
      roundId: 'r-2',
      startedAt: now + 1000,
      seconds: 300,
      ids: [],
      credits: new Map(),
      name: '自由专注',
    }, now + 1000);

    // Rename root goal
    updateGoals(state, { type: 'tree', op: 'edit', ids: ['root'], patch: { name: '新名称' } }, now + 2000);

    const breakdown = aggregateGoalFocusBreakdown(state, '7d', now + 3000);
    expect(breakdown.totalSeconds).toBe(900);
    expect(breakdown.items).toHaveLength(2);
    expect(breakdown.items[0]).toMatchObject({ goalId: 'root', name: '新名称', seconds: 600, rounds: 1 });
    expect(breakdown.items[1]).toMatchObject({ isFree: true, name: '自由专注', seconds: 300, rounds: 1 });

    // resolveSessionDisplayName uses latest name via goalIds
    const resolved = resolveSessionDisplayName({
      id: 's1', date: '2026-12-31', minutes: 10, taskName: '旧名称', completedAt: now, goalIds: ['root'],
    }, state);
    expect(resolved).toBe('新名称');

    const dayEntries = buildDayFocusEntries('2026-12-31', state, []);
    expect(dayEntries).toHaveLength(2);
    expect(dayEntries[1].label).toBe('子步骤');

    expect(goalRoundsForTask(state, 'root')).toHaveLength(1);
    expect(formatFocusCompact(45)).toBe('45秒');
    expect(formatFocusCompact(3720)).toBe('1h 2m');
    expect(formatFocusVerbose(3720)).toBe('1 小时 2 分钟');
  });
});
