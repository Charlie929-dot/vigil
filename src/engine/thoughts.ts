import type {
  AppChangeEvent,
  AppUpdateState,
  CompanionStatus,
  DesktopNavigation,
  DesktopRuntimeStatus,
  EmergencyState,
  FocusTask,
  GuardianOverview,
} from '../types';
import type { Timer } from './focusTimer';
import { dueAlerts, groupDueAlerts, planAlertPhase, type DueAlert, type DueAlertGroup } from './planAlerts';
import { guardianWork, targetLabel } from './guardianWork';

export const thoughtKinds = ['plan', 'timer', 'goal', 'update', 'guardian', 'system', 'app'] as const;
export type ThoughtKind = (typeof thoughtKinds)[number];

export const thoughtActions = [
  'today', 'guardian', 'rules', 'updates', 'emergency', 'appChanges', 'companion', 'extension', 'home',
] as const;
export type ThoughtAction = (typeof thoughtActions)[number];

export type LauncherThought = {
  id: string;
  kind: ThoughtKind;
  text: string;
  action: ThoughtAction;
};

/** Transient reminder created when a focus/rest round completes. */
export type TimerThoughtNotice = {
  id: string;
  kind: 'timer';
  text: string;
  action: 'today';
};

export const MAX_LAUNCHER_THOUGHTS = 12;
export const MAX_THOUGHT_ID_LENGTH = 96;
export const MAX_THOUGHT_TEXT_LENGTH = 96;

export const MAX_PLAN_THOUGHTS = 4;
const THOUGHT_ID_PATTERN = /^[A-Za-z0-9_.:-]+$/;

export function thoughtHash(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

export function sanitizeThoughtText(raw: string): string {
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return Array.from(cleaned).slice(0, MAX_THOUGHT_TEXT_LENGTH).join('');
}

// Rebuild only allowlisted fields so IPC never forwards renderer objects verbatim.
export function sanitizeLauncherThoughts(raw: unknown): LauncherThought[] {
  if (!Array.isArray(raw)) return [];
  const result: LauncherThought[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (result.length >= MAX_LAUNCHER_THOUGHTS) break;
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const candidate = item as Record<string, unknown>;
    const id = typeof candidate.id === 'string' ? candidate.id : '';
    const text = typeof candidate.text === 'string' ? sanitizeThoughtText(candidate.text) : '';
    if (!id || id.length > MAX_THOUGHT_ID_LENGTH || !THOUGHT_ID_PATTERN.test(id)) continue;
    if (!text || typeof candidate.kind !== 'string' || !thoughtKinds.includes(candidate.kind as ThoughtKind)) continue;
    if (typeof candidate.action !== 'string' || !thoughtActions.includes(candidate.action as ThoughtAction)) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    result.push({
      id,
      kind: candidate.kind as ThoughtKind,
      text,
      action: candidate.action as ThoughtAction,
    });
  }
  return result;
}

export function thoughtActionLabel(action: ThoughtAction): string {
  switch (action) {
    case 'today': return '今日专注';
    case 'guardian': return '申请与审批';
    case 'rules': return '守护规则';
    case 'updates': return '应用更新';
    case 'emergency': return '紧急恢复';
    case 'appChanges': return '应用管控';
    case 'companion': return '外部助手';
    case 'extension': return '浏览器扩展';
    case 'home': return '主界面';
  }
}

// Fixed navigation targets only; overlay windows never supply arbitrary routes.
export function thoughtNavigation(action: ThoughtAction): DesktopNavigation {
  switch (action) {
    case 'today': return { tab: 'today', fromThought: true };
    case 'guardian': return { tab: 'guardian', fromThought: true };
    case 'rules': return { tab: 'rules', fromThought: true };
    case 'updates': return { openUpdates: true, fromThought: true };
    case 'emergency': return { tab: 'guardian', openEmergency: true, fromThought: true };
    case 'appChanges': return { tab: 'rules', rulesCategory: 1, openAppChangesModal: true, fromThought: true };
    case 'companion': return { settingsTab: 'companion', fromThought: true };
    case 'extension': return { settingsTab: 'extension', fromThought: true };
    case 'home': return { fromThought: true };
  }
}

export type LauncherThoughtGoal = { id: string; revision?: number; name: string; label: string };

export type LauncherThoughtInput = {
  now: number;
  privacy: boolean;
  tasks: FocusTask[];
  alerts: Record<string, number>;
  goalUnread: LauncherThoughtGoal[];
  timer: Timer;
  timerNotice?: TimerThoughtNotice | null;
  update: AppUpdateState;
  emergency?: EmergencyState;
  guardian: {
    data?: GuardianOverview;
    peers?: CompanionStatus;
    busy: boolean;
    pendingProposals: number;
    proposalIds?: string[];
    needsSetup: boolean;
  };
  runtime: Pick<
    DesktopRuntimeStatus,
    'signatureValid' | 'serverOnline' | 'watcherReady' | 'extensionConnected' | 'isDesktop' | 'hasBridgeToken'
  >;
  appChanges: AppChangeEvent[];
};

function shortClock(at: number): string {
  const date = new Date(at);
  if (!Number.isFinite(+date)) return '';
  return [date.getHours(), date.getMinutes()].map((n) => String(n).padStart(2, '0')).join(':');
}

function emergencyActiveAt(emergency: EmergencyState | undefined, now: number): boolean {
  return Boolean(
    emergency?.target &&
      emergency.releaseEndsAt > now &&
      (emergency.phase === 'approved' || emergency.phase === 'auto_released'),
  );
}

export type PlanThoughtBucket = 'upcoming' | 'started';

function alertBucket(alert: DueAlert, now: number): PlanThoughtBucket {
  return planAlertPhase(alert.task, now) === 'upcoming' ? 'upcoming' : 'started';
}

function alertEventId(alert: DueAlert, bucket: PlanThoughtBucket) {
  return `${alert.id}:${bucket}`;
}

function groupKey(group: DueAlertGroup, now: number) {
  const primary = alertEventId(group.primary, alertBucket(group.primary, now));
  return group.children.length
    ? JSON.stringify([primary, ...group.children.map(child => alertEventId(child, alertBucket(child, now)))])
    : primary;
}

function uniformBucketGroupKey(group: DueAlertGroup, bucket: PlanThoughtBucket) {
  const primary = alertEventId(group.primary, bucket);
  return group.children.length
    ? JSON.stringify([primary, ...group.children.map(child => alertEventId(child, bucket))])
    : primary;
}

export function planThoughtId(group: DueAlertGroup, now = Date.now()) {
  return eventKey(groupKey(group, now));
}

export function matchesPlanThoughtId(group: DueAlertGroup, id: string, now = Date.now()) {
  if (planThoughtId(group, now) === id) return true;
  if (
    eventKey(uniformBucketGroupKey(group, 'upcoming')) === id
    || eventKey(uniformBucketGroupKey(group, 'started')) === id
  ) {
    return true;
  }
  for (const dismissId of group.primary.dismissIds) {
    if (eventKey(`${dismissId}:upcoming`) === id || eventKey(`${dismissId}:started`) === id) {
      return true;
    }
  }
  return false;
}

function eventKey(id: string) {
  return `plan:${thoughtHash(id)}:${id.length}`;
}

// Renderer-only membership. Never send individual reminder IDs to the orb.
const members = new WeakMap<LauncherThought, string[]>();
export function thoughtEvents(item: LauncherThought) {
  return members.get(item) ?? [item.id];
}

function groupEvents(group: DueAlertGroup, now: number) {
  return [group.primary, ...group.children].map(alert => eventKey(alertEventId(alert, alertBucket(alert, now))));
}

export function buildLauncherThoughts(input: LauncherThoughtInput): LauncherThought[] {
  const now = input.now;
  const privacy = input.privacy;
  const result: LauncherThought[] = [];
  const groups = new Map<string, string[]>();
  const push = (thought: LauncherThought) => {
    result.push(thought);
  };

  if (input.timerNotice) {
    push({
      id: input.timerNotice.id,
      kind: 'timer',
      text: input.timerNotice.text,
      action: 'today',
    });
  }

  // Plan reminders respect the same snoozed/ignored alert store as the main window.
  const dueGroups = groupDueAlerts(input.tasks, dueAlerts(input.tasks, input.alerts, now));
  if (dueGroups.length) {
    for (const group of dueGroups.slice(0, MAX_PLAN_THOUGHTS)) {
      const item = group.primary;
      const total = 1 + group.children.length;
      const suffix = total > 1 ? `等 ${total} 项` : '';
      const phase = planAlertPhase(item.task, now);
      const clock = shortClock(Number(item.task.plan));
      const text = phase === 'upcoming'
        ? (privacy ? `有 ${total} 项计划即将开始` : clock ? `「${item.task.name}」${suffix}将在 ${clock} 开始` : `「${item.task.name}」${suffix}即将开始`)
        : phase === 'overdue'
          ? (privacy ? `有 ${total} 项计划已过期` : `计划已过期：「${item.task.name}」${suffix}`)
          : (privacy ? `有 ${total} 项计划到点提醒` : `计划时间到了：「${item.task.name}」${suffix}`);
      const id = planThoughtId(group, now);
      groups.set(id, groupEvents(group, now));
      push({
        id,
        kind: 'plan',
        text,
        action: 'today',
      });
    }
    const rest = dueGroups.length - MAX_PLAN_THOUGHTS;
    if (rest > 0) {
      const moreGroups = dueGroups.slice(MAX_PLAN_THOUGHTS);
      const more = moreGroups.map(group => groupKey(group, now)).join('|');
      const id = `plan:more:${rest}:${thoughtHash(more)}`;
      groups.set(id, moreGroups.flatMap(group => groupEvents(group, now)));
      push({
        id,
        kind: 'plan',
        text: `还有 ${rest} 项计划到点提醒`,
        action: 'today',
      });
    }
  }

  if (input.timer.autoPaused === 'offTarget') {
    push({
      id: 'timer:pause:offTarget',
      kind: 'timer',
      text: '已离开预期应用或网站，计时已暂停',
      action: 'today',
    });
  } else if (input.timer.autoPaused === 'device') {
    push({
      id: 'timer:pause:device',
      kind: 'timer',
      text: '设备已锁定，计时已暂停',
      action: 'today',
    });
  }

  // Guardian work items.
  const work = guardianWork(input.guardian.data, input.guardian.peers, input.guardian.busy, now);
  if (emergencyActiveAt(input.emergency, now)) {
    const emergency = input.emergency!;
    let text = '全局应急放行生效中';
    if (emergency.selfGranted) {
      text = '离线自律放行生效中';
      if (!privacy && emergency.target && emergency.target !== '*') text += ` · 仅限 ${emergency.target}`;
    }
    push({ id: `guardian:emergency:${emergency.releaseEndsAt}`, kind: 'guardian', text, action: 'emergency' });
  }
  if (work.pendingRows.length) {
    const count = work.pendingRows.length;
    const first = work.pendingRows[0];
    const target = targetLabel(first.app);
    const text = privacy
      ? `有 ${count} 条申请正在审批中`
      : count === 1
        ? `「${target}」的申请正在审批中`
        : `有 ${count} 条申请正在审批中（含「${target}」）`;
    push({
      id: `guardian:pending:${count}:${thoughtHash(work.pendingRows.map((r) => r.key || r.id).join('|'))}`,
      kind: 'guardian',
      text,
      action: 'guardian',
    });
  }
  if (input.guardian.pendingProposals > 0) {
    const count = input.guardian.pendingProposals;
    push({
      id: `guardian:proposals:${count}:${thoughtHash(input.guardian.proposalIds?.join('|') ?? '')}`,
      kind: 'guardian',
      text: `有 ${count} 条助手提案待确认`,
      action: 'guardian',
    });
  }
  if (work.awaiting > 0) {
    const proposals = input.guardian.data?.ruleProposals?.filter((r) => r.status === 'pending' && r.from === 'agent') ?? [];
    const first = proposals[0];
    const text = privacy
      ? `有 ${work.awaiting} 条规则修改待确认`
      : work.awaiting === 1 && first?.name
        ? `「${first.name}」提交了规则修改，待你确认`
        : `有 ${work.awaiting} 条规则修改待确认`;
    push({
      id: `guardian:rules:${work.awaiting}:${thoughtHash(proposals.map((r) => r.id).join('|'))}`,
      kind: 'guardian',
      text,
      action: 'rules',
    });
  }
  if (work.missing.length) {
    const count = work.missing.length;
    const first = work.missing[0];
    const text = privacy
      ? `有 ${count} 条申请等待补充说明`
      : count === 1
        ? `「${targetLabel(first.app)}」的申请需要补充说明`
        : `有 ${count} 条申请等待补充说明`;
    push({
      id: `guardian:missing:${count}:${thoughtHash(work.missing.map((r) => r.key || r.id).join('|'))}`,
      kind: 'guardian',
      text,
      action: 'guardian',
    });
  }
  if (work.pairing.length) {
    const count = work.pairing.length;
    const first = work.pairing[0];
    const text = privacy
      ? `有 ${count} 个助手请求配对`
      : count === 1
        ? `「${first.name}」请求配对外部助手`
        : `有 ${count} 个助手请求配对`;
    push({
      id: `guardian:pairing:${count}:${thoughtHash(work.pairing.map((r) => r.id).join('|'))}`,
      kind: 'guardian',
      text,
      action: 'companion',
    });
  }

  // App update lifecycle.
  const update = input.update;
  if (update.justUpdated) {
    push({
      id: `update:done:${update.justUpdated.toVersion}:${update.justUpdated.installedAt ?? 0}`,
      kind: 'update',
      text: `已更新到 v${update.justUpdated.toVersion}，点击查看更新内容`,
      action: 'updates',
    });
  }
  if (update.phase === 'available') {
    push({
      id: `update:available:${update.latestVersion ?? ''}`,
      kind: 'update',
      text: update.latestVersion
        ? update.downgradeId
          ? `可切换到稳定版 v${update.latestVersion}`
          : `发现新版本 v${update.latestVersion}`
        : '发现新版本，点击查看',
      action: 'updates',
    });
  } else if (update.phase === 'ready') {
    push({
      id: `update:ready:${update.latestVersion ?? ''}`,
      kind: 'update',
      text: update.latestVersion ? `v${update.latestVersion} 已下载，待安装` : '更新已下载，待安装',
      action: 'updates',
    });
  } else if (update.phase === 'error') {
    push({
      id: `update:error:${thoughtHash(update.error ?? '')}`,
      kind: 'update',
      text: '应用更新失败，点击查看',
      action: 'updates',
    });
  }

  // Unread assistant goal changes.
  if (input.goalUnread.length) {
    const count = input.goalUnread.length;
    const first = input.goalUnread[0];
    const text = privacy
      ? `外部助手更新了 ${count} 个目标`
      : count === 1
        ? first.label
          ? `外部助手${first.label}：${first.name}`
          : `外部助手更新了目标「${first.name}」`
        : `外部助手更新了 ${count} 个目标（含「${first.name}」）`;
    push({
      id: `goal:unread:${count}:${thoughtHash(input.goalUnread.map((g) => [g.id, g.revision].join(':')).join('|'))}`,
      kind: 'goal',
      text,
      action: 'today',
    });
  }

  // System health and setup notices.
  const rt = input.runtime;
  if (!rt.signatureValid) {
    push({ id: 'system:signature', kind: 'system', text: '验签异常，守护凭证未通过校验', action: 'home' });
  }
  if (!rt.serverOnline) {
    push({ id: 'system:server', kind: 'system', text: '服务未连接，守护状态可能无法同步', action: 'home' });
  }
  if (rt.isDesktop && !rt.watcherReady) {
    push({ id: 'system:watcher', kind: 'system', text: '窗口执行器未就绪，暂时无法监测前台应用', action: 'home' });
  }
  if (input.guardian.data && input.guardian.data.fresh === false) {
    push({ id: 'system:usage', kind: 'system', text: '用量数据待同步，剩余额度可能不是最新', action: 'home' });
  }
  // Detected application install/uninstall changes.
  if (input.appChanges.length) {
    const count = input.appChanges.length;
    const labels = input.appChanges.slice(0, 2).map((event) => event.label || event.process).filter(Boolean);
    const text = privacy
      ? `检测到 ${count} 项应用安装/卸载变动`
      : count === 1
        ? `检测到应用变动：${labels[0] ?? '未知应用'}`
        : `检测到 ${count} 项应用变动：${labels.join('、')}${count > labels.length ? ' 等' : ''}`;
    push({
      id: `app:changes:${count}:${thoughtHash(input.appChanges.map((event) => event.id).join('|'))}`,
      kind: 'app',
      text,
      action: 'appChanges',
    });
  }

  // Lower-priority setup and extension connection nudges.
  if (rt.isDesktop && rt.hasBridgeToken && rt.extensionConnected === false) {
    push({ id: 'system:extension', kind: 'system', text: '浏览器扩展未连接，网站规则可能无法生效', action: 'extension' });
  }
  if (input.guardian.needsSetup) {
    push({ id: 'system:setup', kind: 'system', text: '尚未连接守护者，点击完成设置', action: 'companion' });
  }

  const items = sanitizeLauncherThoughts(result);
  for (const item of items) {
    const events = groups.get(item.id);
    if (events) members.set(item, events);
  }
  return items;
}
