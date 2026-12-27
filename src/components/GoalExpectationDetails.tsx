import type { CompanionStatus, FocusTask, PolicyConfig } from '../types';
import { ownedPathIds, type Goal } from '../engine/goals';
import {
  formatAppLabel,
  RECOGNIZED_BROWSERS,
  normalizeProcessName,
} from '../engine/policy';

import { isFocusAppProcess } from '../engine/focusExpectation';

export function expectationEditors(goal: Goal | undefined, taskId: string, peers?: CompanionStatus) {
  if (!peers || !goal) return '权限信息不可用';
  if (peers.enabled === false) return '助手已停用';
  const names = peers.active.filter(peer => peer.id && peer.goals === true && (
    peer.goalScope === 'all' ||
    ((peer.goalScope === 'own' || peer.goalScope === undefined) && ownedPathIds(goal, peer.id).has(taskId))
  )).map(peer => peer.name);
  return names.join('、') || '暂无';
}

export function GoalExpectationDetails({ task, appGroups, goal, peers }: {
  task: FocusTask;
  goal?: Goal;
  peers?: CompanionStatus;
  appGroups: PolicyConfig['appGroups'];
}) {
  const group = appGroups.find(g => g.id === task.expectedAppGroupId);
  const processes = group?.apps.map(normalizeProcessName) ?? [];
  const hasApps = processes.some(isFocusAppProcess);
  const hasBrowsers = processes.some(proc => RECOGNIZED_BROWSERS.has(proc));
  return (
    <div className="gt-expect-details" data-tour="goal-expect-details">
      <dl>
        {!!task.expectedApps?.length && <><dt>预期应用</dt><dd>{task.expectedApps.map(app => formatAppLabel(app)).join('、')}</dd></>}
        <dt>预期应用组</dt>
        <dd>{group ? group.label || group.id : task.expectedAppGroupId ? '预期应用组已不存在' : '未设置'}</dd>
        <dt>预期网站</dt>
        <dd>{task.expectedDomains?.join('、') || '未设置'}</dd>
        <dt>可修改助手</dt>
        <dd>{expectationEditors(goal, task.id, peers)}</dd>
      </dl>
      {group && !hasApps && <small>{hasBrowsers ? '浏览器仅按预期网站匹配' : '该组没有可用于校验的应用'}</small>}
    </div>
  );
}
