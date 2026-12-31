import { describe, expect, it, vi } from 'vitest';
import type {
  AppChangeEvent,
  AppUpdateState,
  CompanionStatus,
  EmergencyState,
  FocusTask,
  GuardianOverview,
} from '../types';
import { buildLauncherThoughts, sanitizeLauncherThoughts, thoughtActions, thoughtKinds, thoughtNavigation, type LauncherThoughtInput } from './thoughts';
import { guardianWork } from './guardianWork';

import { migrateGoals } from './goals';
import { locateThought } from './thoughtTarget';
import { consumeThought, emptyThoughtQueue, reconcileThoughts, restoreThoughtQueue } from './thoughtQueue';

vi.mock('./planAlertStore', () => ({ readPlanAlerts: () => ({}) }));

const NOW = 1_700_000_000_000;

function task(overrides: Partial<FocusTask> = {}): FocusTask {
  return {
    id: 'task-1',
    name: '整理访谈笔记',
    createdAt: NOW - 600_000,
    done: false,
    plan: NOW - 60_000,
    planEnd: NOW + 30 * 60_000,
    remind: [0],
    ...overrides,
  };
}

function pendingRow(overrides: Partial<GuardianOverview['history'][number]> = {}): GuardianOverview['history'][number] {
  return {
    key: 'device:req-1',
    source: '本设备',
    createdAt: NOW - 60_000,
    id: 'req-1',
    kind: 'app',
    app: 'bilibili',
    requested: 15,
    minutes: 0,
    expires: NOW + 600_000,
    decision: 'pending',
    reason: '看会儿视频',
    own: true,
    error: false,
    availableChars: 180,
    ...overrides,
  };
}

const idleEmergency: EmergencyState = {
  phase: 'idle', requestId: '', startedAt: 0, waitEndsAt: 0, releaseEndsAt: 0, reason: '',
};

function baseInput(overrides: Partial<LauncherThoughtInput> = {}): LauncherThoughtInput {
  return {
    now: NOW,
    privacy: false,
    tasks: [],
    alerts: {},
    goalUnread: [],
    timer: { mode: 'focus', seconds: 25 * 60, endsAt: 0 },
    timerNotice: null,
    update: { phase: 'idle', currentVersion: '2.13.0', isPortable: false },
    emergency: idleEmergency,
    guardian: { busy: false, pendingProposals: 0, needsSetup: false },
    runtime: {
      signatureValid: true,
      serverOnline: true,
      watcherReady: true,
      extensionConnected: true,
      isDesktop: true,
      hasBridgeToken: true,
    },
    appChanges: [],
    ...overrides,
  };
}

function textOf(input: LauncherThoughtInput) {
  return buildLauncherThoughts(input).map((thought) => thought.text).join('\n');
}

describe('launcher thoughts builder', () => {
  it('目标的新版本和同数量的不同提案不会沿用旧提醒编号', () => {
    const goalId = (revision: number) => buildLauncherThoughts(baseInput({
      goalUnread: [{ id: 'goal', name: '目标', label: '修改', revision }],
    })).find(item => item.kind === 'goal')!.id;
    const proposalId = (id: string) => buildLauncherThoughts(baseInput({
      guardian: { busy: false, needsSetup: false, pendingProposals: 1, proposalIds: [id] },
    })).find(item => item.id.startsWith('guardian:proposals:'))!.id;
    expect(goalId(1)).not.toBe(goalId(2));
    expect(proposalId('a')).not.toBe(proposalId('b'));
  });

  it('已归档的未读目标不在活动列表时仍保留定位编号', () => {
    const goals = migrateGoals([task({ done: true })], NOW);
    goals.goals[0].versions[0].unread = true;
    const target = locateThought({ id: 'goal:unread:1', kind: 'goal', text: '', action: 'today' }, [], goals);
    expect(target.task).toBe('task-1');
  });

  it('同名计划按提醒编号定位，已撤回的计划不会误选另一条', () => {
    const tasks = [task(), task({ id: 'task-2' })];
    const second = buildLauncherThoughts(baseInput({ tasks }))[1];
    expect(locateThought(second, tasks).task).toBe('task-2');
    expect(locateThought(second, tasks.slice(0, 1)).task).toBeUndefined();
  });

  it('等待补充与审批中分别定位到对应记录', () => {
    const data = { history: [
      pendingRow({ expires: Date.now() + 60000 }),
      pendingRow({
        key: 'missing', decision: 'need_info', own: true, expires: Date.now() + 60000,
      }),
    ] } as GuardianOverview;
    const notice = { kind: 'guardian', action: 'guardian', text: '' } as const;
    expect(locateThought({ ...notice, id: 'guardian:missing:1' }, [], undefined, data).record).toBe('missing');
    expect(locateThought({ ...notice, id: 'guardian:pending:1' }, [], undefined, data).record).toBe('device:req-1');
  });
  it.each(['single', 'privacy', 'more'])('refreshes a dismissed %s reminder when a child becomes due', mode => {
    const earlier = mode === 'more'
      ? Array.from({ length: 4 }, (_, i) => task({ id: 'earlier-' + i, plan: NOW - 120_000 }))
      : [];
    const parent = task();
    const child = task({ id: 'child', parentId: parent.id, plan: NOW + 60_000 });
    const input = baseInput({ tasks: [...earlier, parent, child], privacy: mode === 'privacy' });
    const idAt = (now: number) => buildLauncherThoughts({ ...input, now })[earlier.length].id;
    const dismissed = idAt(NOW);
    expect(idAt(NOW + 59_999)).toBe(dismissed);
    expect(idAt(NOW + 60_000)).not.toBe(dismissed);
    const refreshed = buildLauncherThoughts({ ...input, now: NOW + 60_000 })[earlier.length];
    expect(locateThought(refreshed, input.tasks).task).toBe(parent.id);
  });

  it('把到点的计划变成具体目标名，并在隐私模式下改为通用摘要', () => {
    const input = baseInput({ tasks: [task()] });
    expect(textOf(input)).toContain('计划时间到了：「整理访谈笔记」');
    expect(buildLauncherThoughts(input)[0]).toMatchObject({ kind: 'plan', action: 'today' });

    const plans = [task(), task({ id: 'second' })];
    const ids = (privacy: boolean) => buildLauncherThoughts(baseInput({tasks: plans, privacy})).map(t => t.id);
    expect(ids(true)).toEqual(ids(false));
    const privateText = textOf(baseInput({ tasks: [task()], privacy: true }));
    expect(privateText).toContain('有 1 项计划到点提醒');
    expect(privateText).not.toContain('整理访谈笔记');
  });

  it('提前提醒显示开始时刻，已忽略或稍后的提醒不再出现', () => {
    const planned = task({ plan: NOW + 15 * 60_000, remind: [15] });
    expect(textOf(baseInput({ tasks: [planned] }))).toContain('将在');
    expect(textOf(baseInput({ tasks: [planned] }))).toContain('开始');

    const alertId = `${planned.id}:${planned.plan}:15`;
    expect(buildLauncherThoughts(baseInput({
      tasks: [planned],
      alerts: { [alertId]: -1 },
    })).some((thought) => thought.kind === 'plan')).toBe(false);
    expect(buildLauncherThoughts(baseInput({
      tasks: [planned],
      alerts: { [alertId]: NOW + 60_000 },
    })).some((thought) => thought.kind === 'plan')).toBe(false);
  });

  it('计划气泡按真实时间区分即将开始 / 到点 / 已过期，并同步隐私文案与定位', () => {
    // 有 planEnd
    const withEnd = task({ plan: NOW + 10 * 60_000, planEnd: NOW + 40 * 60_000, remind: [15, 0] });
    const upcoming = buildLauncherThoughts(baseInput({ tasks: [withEnd], now: NOW }))[0];
    expect(upcoming.text).toMatch(/^「整理访谈笔记」将在 \d{2}:\d{2} 开始$/);
    expect(textOf(baseInput({ tasks: [withEnd], now: NOW, privacy: true }))).toContain('有 1 项计划即将开始');

    const due = buildLauncherThoughts(baseInput({ tasks: [withEnd], now: NOW + 10 * 60_000 }))[0];
    expect(due.text).toBe('计划时间到了：「整理访谈笔记」');
    expect(textOf(baseInput({ tasks: [withEnd], now: NOW + 10 * 60_000, privacy: true }))).toContain('有 1 项计划到点提醒');

    const overdue = buildLauncherThoughts(baseInput({ tasks: [withEnd], now: NOW + 40 * 60_000 }))[0];
    expect(overdue.text).toBe('计划已过期：「整理访谈笔记」');
    expect(textOf(baseInput({ tasks: [withEnd], now: NOW + 40 * 60_000, privacy: true }))).toContain('有 1 项计划已过期');

    // 无 planEnd：+14m59s 仍为 due，+15m 为 overdue
    const noEnd = task({ plan: NOW, planEnd: undefined, remind: [0] });
    expect(textOf(baseInput({ tasks: [noEnd], now: NOW + 14 * 60_000 + 59_000 }))).toContain('计划时间到了：「整理访谈笔记」');
    expect(textOf(baseInput({ tasks: [noEnd], now: NOW + 15 * 60_000 }))).toContain('计划已过期：「整理访谈笔记」');

    // 仅提前提醒 remind: [15] 过点后自动转为到点与过期
    const advanceOnly = task({ plan: NOW + 15 * 60_000, planEnd: undefined, remind: [15] });
    expect(textOf(baseInput({ tasks: [advanceOnly], now: NOW }))).toMatch(/将在 \d{2}:\d{2} 开始/);
    expect(textOf(baseInput({ tasks: [advanceOnly], now: NOW + 15 * 60_000 }))).toContain('计划时间到了：「整理访谈笔记」');
    expect(textOf(baseInput({ tasks: [advanceOnly], now: NOW + 30 * 60_000 }))).toContain('计划已过期：「整理访谈笔记」');

    // 重复任务携带 planEnd 时次日准确判断 due / overdue
    const day1Start = +new Date(2026, 1, 1, 9, 0);
    const day1End = +new Date(2026, 1, 1, 9, 45);
    const recurring = task({ plan: day1Start, planEnd: day1End, repeat: 'daily', remind: [0] });
    expect(textOf(baseInput({ tasks: [recurring], now: +new Date(2026, 1, 2, 9, 30) }))).toContain('计划时间到了：「整理访谈笔记」');
    expect(textOf(baseInput({ tasks: [recurring], now: +new Date(2026, 1, 2, 9, 45) }))).toContain('计划已过期：「整理访谈笔记」');

    // 各阶段均可通过 locateThought 正确定位到任务
    expect(locateThought(upcoming, [withEnd]).task).toBe(withEnd.id);
    expect(locateThought(due, [withEnd]).task).toBe(withEnd.id);
    expect(locateThought(overdue, [withEnd]).task).toBe(withEnd.id);
  });

  it.each([
    ['提前+准时', [15, 0]],
    ['仅提前', [15]],
  ])('两档去重（%s）：叉掉即将开始后到点仍提醒，叉掉到点后过期不重播', (_, remind) => {
    const planned = task({ plan: NOW + 15 * 60_000, planEnd: undefined, remind });
    const plansAt = (now: number) =>
      buildLauncherThoughts(baseInput({ tasks: [planned], now })).filter(t => t.kind === 'plan');

    // 未叉掉时从 upcoming -> due -> overdue 持续展示并自动更新文案
    const tUpcoming = plansAt(NOW);
    const q1 = reconcileThoughts(emptyThoughtQueue, tUpcoming);
    expect(q1.pending).toEqual([tUpcoming[0].id]);
    const tDue = plansAt(NOW + 15 * 60_000);
    const q2 = reconcileThoughts(q1, tDue);
    expect(q2.pending).toEqual([tDue[0].id]);
    const tOverdue = plansAt(NOW + 30 * 60_000);
    const q3 = reconcileThoughts(q2, tOverdue);
    expect(q3.pending).toEqual([tOverdue[0].id]);
    expect(tOverdue[0].id).toBe(tDue[0].id);

    // 叉掉 upcoming 后，进入 due 时再次提醒一次
    const dismissedUpcoming = consumeThought(q1, tUpcoming[0].id, tUpcoming);
    expect(dismissedUpcoming.pending).toEqual([]);
    const wokenAtDue = reconcileThoughts(dismissedUpcoming, tDue);
    expect(wokenAtDue.pending).toEqual([tDue[0].id]);

    // 叉掉 due 后，进入 overdue 不再重播
    const dismissedDue = consumeThought(wokenAtDue, tDue[0].id, tDue);
    expect(dismissedDue.pending).toEqual([]);
    expect(reconcileThoughts(dismissedDue, tOverdue).pending).toEqual([]);
  });

  it('guardianWork 与悬浮球过滤已过期的 pending 审批记录', () => {
    const expired = pendingRow({ key: 'device:expired', id: 'expired', expires: NOW });
    const active = pendingRow({ key: 'device:active', id: 'active', app: 'steam', expires: NOW + 60_000 });
    const data = { daily: 45, remaining: 30, fresh: true, history: [expired, active] } as GuardianOverview;

    const work = guardianWork(data, undefined, false, NOW);
    expect(work.pendingRows.map(r => r.key)).toEqual(['device:active']);

    const onlyExpired = { daily: 45, remaining: 30, fresh: true, history: [expired] } as GuardianOverview;
    expect(guardianWork(onlyExpired, undefined, false, NOW).pendingRows).toEqual([]);
    expect(buildLauncherThoughts(baseInput({
      guardian: { data: onlyExpired, busy: false, pendingProposals: 0, needsSetup: false },
    })).some(t => t.id.startsWith('guardian:pending:'))).toBe(false);
  });

  it('分组新增子任务时提醒，关闭后缩组、重启和切换隐私模式均不重播', () => {
    const parent = task({ id: 'parent' });
    const child = task({ id: 'child', parentId: parent.id });
    const plans = (tasks: FocusTask[], privacy = false) =>
      buildLauncherThoughts(baseInput({ tasks, privacy })).filter(t => t.kind === 'plan');
    const single = plans([parent]);
    const first = consumeThought(reconcileThoughts(emptyThoughtQueue, single), single[0].id, single);
    const pair = plans([parent, child]);
    const next = reconcileThoughts(first, pair);
    expect(next.pending).toEqual([pair[0].id]);
    const closed = consumeThought(next, pair[0].id, pair);
    const restored = restoreThoughtQueue(JSON.stringify(closed.handled));
    expect(reconcileThoughts(restored, plans([parent], true)).pending).toEqual([]);
    expect(reconcileThoughts(restored, plans([child])).pending).toEqual([]);
    expect(reconcileThoughts(restored, plans([parent, { ...child, id: 'new' }])).pending).toHaveLength(1);
  });

  it('重复计划跨日提前提醒超过 3000 条时，关闭汇总后重启不重播', () => {
    const tasks = Array.from({ length: 1512 }, (_, i) => task({
      id: 'repeat-' + i, repeat: 'daily', remind: [1440, 0],
    }));
    const plans = buildLauncherThoughts(baseInput({ tasks })).filter(t => t.kind === 'plan');
    const summary = plans.find(t => t.id.startsWith('plan:more:'))!;
    const queue = reconcileThoughts(emptyThoughtQueue, [summary]);
    const closed = consumeThought(queue, summary.id, plans);
    expect(closed.handled.length).toBeGreaterThan(3012);
    const restored = restoreThoughtQueue(JSON.stringify(closed.handled));
    expect(reconcileThoughts(restored, [summary]).pending).toEqual([]);
  });

  it('子任务合并到父任务提醒，并展示到点整理', () => {
    const parent = task({ id: 'parent', name: '写周报' });
    const child = task({ id: 'child', name: '整理数据', parentId: 'parent', plan: NOW - 30_000 });
    const thoughts = buildLauncherThoughts(baseInput({ tasks: [parent, child] }));
    expect(thoughts.some((thought) => thought.text === '计划时间到了：「写周报」等 2 项')).toBe(true);
  });

  it('计时完成不会过期，支持自动暂停', () => {
    const withNotice = buildLauncherThoughts(baseInput({
      timerNotice: { id: 'timer:done:1', kind: 'timer', text: '专注完成 · 25 分钟', action: 'today' },
    }));
    expect(withNotice[0]?.text).toBe('专注完成 · 25 分钟');
    expect(buildLauncherThoughts(baseInput({
      now: NOW + 86_400_000,
      timerNotice: { id: 'timer:done:1', kind: 'timer', text: '专注完成 · 25 分钟', action: 'today' },
    }))).toEqual(withNotice);

    expect(textOf(baseInput({ timer: { mode: 'focus', seconds: 100, endsAt: 0, autoPaused: 'offTarget' } })))
      .toContain('已离开预期应用或网站');
    expect(textOf(baseInput({ timer: { mode: 'focus', seconds: 100, endsAt: 0, autoPaused: 'device' } })))
      .toContain('设备已锁定');
  });

  it('覆盖应用更新、助手目标变动、守护审批、系统故障和应用变动', () => {
    const update: AppUpdateState = {
      phase: 'available', currentVersion: '2.13.0', latestVersion: '2.13.1', isPortable: false,
    };
    expect(textOf(baseInput({ update }))).toContain('发现新版本 v2.13.1');
    expect(textOf(baseInput({ update: { ...update, phase: 'ready' } }))).toContain('已下载，待安装');
    expect(textOf(baseInput({ update: { ...update, phase: 'error', error: 'network' } }))).toContain('更新失败');
    expect(textOf(baseInput({ update: { ...update, phase: 'up_to_date', justUpdated: { fromVersion: '2.12.0', toVersion: '2.13.0', installedAt: NOW } } })))
      .toContain('已更新到 v2.13.0');

    expect(textOf(baseInput({ goalUnread: [{ id: 'g1', name: '整理本周笔记', label: '新增目标' }] })))
      .toContain('外部助手新增目标：整理本周笔记');

    const data: GuardianOverview = {
      daily: 45, remaining: 30, fresh: true,
      history: [
        pendingRow(),
        pendingRow({ key: 'device:req-2', id: 'req-2', app: 'steam', decision: 'need_info', expires: NOW + 600_000 }),
      ],
      ruleProposals: [{
        id: 'rule-1', peerId: 'study', name: '学习助手', from: 'agent', revision: 3,
        changes: ['影音放松每日 30 → 20 分钟'], expires: NOW + 600_000, status: 'pending',
      }],
    };
    const peers = {
      pending: [{ id: 'peer-1', name: '新助手', code: '123456', expires: NOW + 600_000, status: 'pending' }],
      active: [],
    } as CompanionStatus;
    const guardianText = textOf(baseInput({
      guardian: { data, peers, busy: false, pendingProposals: 1, needsSetup: false },
    }));
    expect(guardianText).toContain('「bilibili」的申请正在审批中');
    expect(guardianText).toContain('有 1 条助手提案待确认');
    expect(guardianText).toContain('「学习助手」提交了规则修改，待你确认');
    expect(guardianText).toContain('「Steam」的申请需要补充说明');
    expect(guardianText).toContain('「新助手」请求配对外部助手');

    const faults = textOf(baseInput({
      runtime: { signatureValid: false, serverOnline: false, watcherReady: false, extensionConnected: false, isDesktop: true, hasBridgeToken: true },
      guardian: { busy: false, pendingProposals: 0, needsSetup: true },
      appChanges: [
        { id: 'ev-1', kind: 'installed', process: 'steam', label: 'Steam', source: 'installed', detectedAt: NOW },
        { id: 'ev-2', kind: 'uninstalled', process: 'figma', label: 'Figma', source: 'installed', detectedAt: NOW },
      ] as AppChangeEvent[],
    }));
    for (const fragment of ['验签异常', '服务未连接', '窗口执行器未就绪', '浏览器扩展未连接', '尚未连接守护者', '检测到 2 项应用变动']) {
      expect(faults).toContain(fragment);
    }
  });

  it('审批读取失败不改变连接提示，断线和恢复跟随运行状态', () => {
    const input = baseInput();
    const guardian = { ...input.guardian, failure: '审批数据读取失败' };
    for (const serverOnline of [true, false, true]) {
      const runtime = { ...input.runtime, serverOnline };
      const messages = buildLauncherThoughts({ ...input, runtime, guardian });
      expect(messages.some(m => m.id === 'system:server')).toBe(!serverOnline);
      expect(messages.some(m => m.id === 'system:approval')).toBe(false);
    }
  });

  it('隐私模式隐藏目标名、应用名、助手名与待审批对象', () => {
    const data: GuardianOverview = {
      daily: 45, remaining: 30, fresh: true,
      history: [pendingRow()],
      ruleProposals: [{
        id: 'rule-1', peerId: 'study', name: '学习助手', from: 'agent', revision: 3,
        changes: ['影音放松每日 30 → 20 分钟'], expires: NOW + 600_000, status: 'pending',
      }],
    };
    const peers = {
      pending: [{ id: 'peer-1', name: '新助手', code: '123456', expires: NOW + 600_000, status: 'pending' }],
      active: [],
    } as CompanionStatus;
    const text = textOf(baseInput({
      privacy: true,
      tasks: [task()],
      goalUnread: [{ id: 'g1', name: '整理本周笔记', label: '新增目标' }],
      guardian: { data, peers, busy: false, pendingProposals: 1, needsSetup: false },
      appChanges: [{ id: 'ev-1', kind: 'installed', process: 'steam', label: 'Steam', source: 'installed', detectedAt: NOW }],
    }));
    expect(text).toContain('有 1 项计划到点提醒');
    expect(text).toContain('外部助手更新了 1 个目标');
    expect(text).toContain('有 1 条申请正在审批中');
    expect(text).toContain('有 1 条规则修改待确认');
    expect(text).toContain('有 1 个助手请求配对');
    expect(text).toContain('检测到 1 项应用安装/卸载变动');
    for (const secret of ['整理访谈笔记', '整理本周笔记', 'bilibili', '学习助手', '新助手', 'Steam']) {
      expect(text).not.toContain(secret);
    }
  });

  it('应急放行给出对应脱敏文案与紧急入口', () => {
    const emergency: EmergencyState = {
      ...idleEmergency, phase: 'approved', target: '*', releaseEndsAt: NOW + 60_000,
    };
    expect(buildLauncherThoughts(baseInput({ emergency }))[0]).toMatchObject({
      text: '全局应急放行生效中', action: 'emergency',
    });
    const self = buildLauncherThoughts(baseInput({
      emergency: { ...emergency, selfGranted: true, target: 'steam' },
    }));
    expect(self[0]?.text).toBe('离线自律放行生效中 · 仅限 steam');
    const privateSelf = buildLauncherThoughts(baseInput({
      privacy: true,
      emergency: { ...emergency, selfGranted: true, target: 'steam' },
    }));
    expect(privateSelf[0]?.text).toBe('离线自律放行生效中');
  });

  it('限制最多 12 条并保持稳定 id 去重', () => {
    const tasks = Array.from({ length: 12 }, (_, index) => task({
      id: `task-${index}`,
      name: `任务 ${index}`,
      plan: NOW - 60_000 - index * 1000,
    }));
    const thoughts = buildLauncherThoughts(baseInput({ tasks }));
    expect(thoughts.length).toBeLessThanOrEqual(12);
    expect(new Set(thoughts.map((thought) => thought.id)).size).toBe(thoughts.length);
  });
});

describe('launcher thought allowlist', () => {
  it('只保留白名单字段，丢弃非法动作、ID 与超量文本', () => {
    const longText = '很长'.repeat(80);
    const raw = sanitizeLauncherThoughts([
      { id: 'ok:1', kind: 'plan', text: `  任务\n完成  `, action: 'today', secret: 'sensitive' },
      { id: 'ok:1', kind: 'plan', text: '重复', action: 'today' },
      { id: 'bad id', kind: 'plan', text: '空格', action: 'today' },
      { id: 'bad:kind', kind: 'unknown', text: '未知', action: 'today' },
      { id: 'bad:action', kind: 'plan', text: '未知动作', action: 'javascript:alert(1)' },
      { id: 'short', kind: 'plan', text: '   ', action: 'today' },
      { id: 'long', kind: 'update', text: longText, action: 'updates' },
    ]);
    expect(raw[0]).toEqual({ id: 'ok:1', kind: 'plan', text: '任务 完成', action: 'today' });
    expect(JSON.stringify(raw)).not.toContain('sensitive');
    expect(raw.some((item) => item.id === 'long' && Array.from(item.text).length <= 96)).toBe(true);
    expect(raw.map((item) => item.id)).not.toContain('bad id');
    expect(raw.map((item) => item.id)).not.toContain('bad:kind');
    expect(raw.map((item) => item.id)).not.toContain('bad:action');
    expect(raw.map((item) => item.id)).not.toContain('short');
    expect(sanitizeLauncherThoughts(null)).toEqual([]);
  });

  it('每个 kind 与 action 都映射到固定导航且带入快捷跳转标记', () => {
    expect(thoughtKinds.every(Boolean)).toBe(true);
    for (const action of thoughtActions) {
      const nav = thoughtNavigation(action);
      expect(nav.fromThought).toBe(true);
      expect(Object.keys(nav).every((key) => ['tab', 'openUpdates', 'openEmergency', 'rulesCategory', 'openAppChangesModal', 'settingsTab', 'fromThought'].includes(key))).toBe(true);
    }
    expect(thoughtNavigation('appChanges')).toMatchObject({ tab: 'rules', rulesCategory: 1, openAppChangesModal: true });
    expect(thoughtNavigation('extension')).toMatchObject({ settingsTab: 'extension' });
  });
});
