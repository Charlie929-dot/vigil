import { expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expectationEditors, GoalExpectationDetails } from './GoalExpectationDetails';
import { migrateGoals, updateGoals } from '../engine/goals';
import type { CompanionStatus, FocusTask, GoalExpectationCredential } from '../types';

const baseTask: FocusTask = {
  id: 'g1', name: '写作业', done: false, estimatedRounds: 1, completedRounds: 0, createdAt: 1,
};

const cred = (goalId: string, apps: string[], domains: string[]): GoalExpectationCredential => ({
  id: 'a1b2c3', goalId, apps, domains, token: 't', signature: 's',
});

const html = (props: Record<string, unknown>) =>
  renderToStaticMarkup(createElement(GoalExpectationDetails, props as never));

it('展示放行授权、未授权与旧版预期应用组停用提示', () => {
  const task = { ...baseTask, expectedApps: ['Code.exe'], expectedDomains: ['https://www.MOOC.example/a'] };
  expect(html({ task })).toContain('未授权：不产生额外放行，专注计时只在全局规则允许时继续；需助手重新设置预期后才会放行');
  expect(html({ task, credentials: [] })).toContain('未授权');
  expect(html({ task, credentials: [cred('g1', ['code'], ['mooc.example'])] }))
    .toContain('已授权：专注本轮时会在全局规则之上额外放行（宵禁仍生效）');
  expect(html({ task, credentials: [cred('g1', ['code'], ['other.example'])] })).toContain('未授权');
  expect(html({ task: baseTask })).not.toContain('<dt>放行</dt>');
  expect(html({ task: { ...baseTask, expectedAppGroupId: 'study' } as FocusTask }))
    .toContain('旧版预期应用组已停用，请让助手重新设置预期应用或预期网站');
  expect(html({
    task: { ...baseTask, expectedAppGroupId: 'study', expectedApps: ['code'] } as FocusTask,
    credentials: [cred('g1', ['code'], [])],
  })).toContain('旧版预期应用组已停用');
});

it('按当前目标的归属路径列出可修改助手，排除禁用和已撤销的助手', () => {
  const state = migrateGoals([], 1);
  updateGoals(state, { type: 'add', id: 'root', name: '阅读' }, 2);
  updateGoals(state, { type: 'add', id: 'child', parentId: 'root', name: '笔记' }, 3);
  const goal = state.goals[0];
  goal.owner = 'a';
  const peers: CompanionStatus = { enabled: true, pending: [], active: [
    { id: 'a', name: '学习助手', goals: true },
    { id: 'b', name: '规划助手', goals: true, goalScope: 'all' },
    { id: 'c', name: '已禁用', goals: false, goalScope: 'all' },
    { id: 'd', name: '其他助手', goals: true },
  ] };
  expect(expectationEditors(goal, 'root', peers)).toBe('规划助手');
  expect(expectationEditors(goal, 'child', peers)).toBe('规划助手');
  peers.active.splice(1, 1);
  expect(expectationEditors(goal, 'child', peers)).toBe('暂无');
  expect(expectationEditors(goal, 'root', { ...peers, enabled: false })).toBe('助手已停用');
  expect(expectationEditors(goal, 'root')).toBe('权限信息不可用');
});
