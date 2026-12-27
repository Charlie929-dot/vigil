import { expect, it } from 'vitest';
import { expectationEditors } from './GoalExpectationDetails';
import { migrateGoals, updateGoals } from '../engine/goals';
import type { CompanionStatus } from '../types';

it('按当前目标的归属路径列出可修改助手，排除禁用和已撤销的助手', () => {
  const state = migrateGoals([], 1);
  updateGoals(state, { type: 'add', id: 'root', name: '阅读' }, 2);
  updateGoals(state, { type: 'add', id: 'child', parentId: 'root', name: '笔记' }, 3);
  const goal = state.goals[0];
  goal.owner = 'a';
  const peers: CompanionStatus = { enabled: true, pending: [], active: [
    { id: 'a', name: '学习助手', goals: true, goalScope: 'own' },
    { id: 'b', name: '规划助手', goals: true, goalScope: 'all' },
    { id: 'c', name: '已禁用', goals: false, goalScope: 'all' },
    { id: 'd', name: '其他助手', goals: true, goalScope: 'own' },
  ] };
  expect(expectationEditors(goal, 'root', peers)).toBe('学习助手、规划助手');
  expect(expectationEditors(goal, 'child', peers)).toBe('规划助手');
  peers.active.splice(1, 1);
  expect(expectationEditors(goal, 'child', peers)).toBe('暂无');
  expect(expectationEditors(goal, 'root', { ...peers, enabled: false })).toBe('助手已停用');
  expect(expectationEditors(goal, 'root')).toBe('权限信息不可用');
});
