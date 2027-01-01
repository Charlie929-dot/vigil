import { describe, expect, it } from 'vitest';
import { targetRows } from './ScheduleTargetPicker';
import type { FocusTask } from '../types';

const task = (id: string, name: string, parentId?: string) => ({ id, name, parentId }) as FocusTask;

describe('targetRows', () => {
  const tasks = [
    task('a', '开发经验'),
    task('b', '版本更新维护', 'a'),
    task('c', '对齐基线', 'b'),
    task('d', 'vigil'),
  ];

  it('keeps tree order with depth and ancestor path', () => {
    expect(targetRows(tasks, '').map((r) => [r.task.id, r.depth, r.path])).toEqual([
      ['a', 0, ''],
      ['b', 1, '开发经验'],
      ['c', 2, '开发经验 › 版本更新维护'],
      ['d', 0, ''],
    ]);
  });

  it('matches names and ancestor names case-insensitively', () => {
    expect(targetRows(tasks, '基线').map((r) => r.task.id)).toEqual(['c']);
    expect(targetRows(tasks, '版本').map((r) => r.task.id)).toEqual(['b', 'c']);
    expect(targetRows(tasks, 'VIGIL').map((r) => r.task.id)).toEqual(['d']);
  });

  it('survives parent cycles', () => {
    const rows = targetRows([task('x', 'X', 'y'), task('y', 'Y', 'x')], '');
    expect(rows.map((r) => r.depth)).toEqual([1, 1]);
  });
});
