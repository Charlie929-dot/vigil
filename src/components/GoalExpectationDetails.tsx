import type {
  CompanionStatus,
  FocusTask,
  GoalExpectationCredential,
} from '../types';
import { type Goal } from '../engine/goals';
import { describeGoalAllowance } from '../engine/goalExpectationAllowances';
import { formatAppLabel } from '../engine/policy';

export function expectationEditors(goal: Goal | undefined, _taskId: string, peers?: CompanionStatus) {
  if (!peers || !goal) return '权限信息不可用';
  if (peers.enabled === false) return '助手已停用';
  const names = peers.active.filter(peer => peer.id && peer.goals === true && peer.goalScope === 'all').map(peer => peer.name);
  return names.join('、') || '暂无';
}

export function GoalExpectationDetails({ task, goal, peers, credentials }: {
  task: FocusTask;
  goal?: Goal;
  peers?: CompanionStatus;
  credentials?: GoalExpectationCredential[];
}) {
  const allowance = describeGoalAllowance(task, credentials);
  const legacyGroupId = (task as { expectedAppGroupId?: unknown }).expectedAppGroupId;
  return (
    <div className="gt-expect-details" data-tour="goal-expect-details">
      <dl>
        {!!task.expectedApps?.length && <><dt>预期应用</dt><dd>{task.expectedApps.map(app => formatAppLabel(app)).join('、')}</dd></>}
        <dt>预期网站</dt>
        <dd>{task.expectedDomains?.join('、') || '未设置'}</dd>
        {allowance === 'authorized' && (
          <><dt>放行</dt><dd>已授权：专注本轮时会在全局规则之上额外放行（宵禁仍生效）</dd></>
        )}
        {allowance === 'unauthorized' && (
          <><dt>放行</dt><dd>未授权：不产生额外放行，专注计时只在全局规则允许时继续；需助手重新设置预期后才会放行</dd></>
        )}
        <dt>可修改助手</dt>
        <dd>{expectationEditors(goal, task.id, peers)}</dd>
      </dl>
      {!!legacyGroupId && <small>旧版预期应用组已停用，请让助手重新设置预期应用或预期网站</small>}
    </div>
  );
}
