import { parseTasks } from './devSimSchema';
import { buildDevGoals } from './devGoalSeed';
import { activeTasks } from './goals';
import { describe, expect, it, vi } from 'vitest';
import type { DesktopRuntimeStatus, FocusPresenceEvent, VerifiedServerSnapshot } from '../types';
import { createVigilClient, type VigilClient } from './client';
import { createPreviewSnapshot } from './preview';
import {
  DEV_PRESET_EXPECTATION_GOAL_ID, DevSimStore, _mergeSnapshotForTest, buildPresetInjection, createDevSimClient,
  type DevSimController,
} from './devDesktopSim';
import { simulatedGoalExpectationCredential } from './devSimCredentials';
import { foregroundForMockApp, resetMockStageState } from './simulatedFocus';
import { createFocusStudyPolicy } from '../../server/policy.js';

function runtimeFixture(): DesktopRuntimeStatus {
  return {
    isDesktop: false,
    connectionMode: 'local',
    serverUrl: 'http://127.0.0.1:47820',
    paired: true,
    serverOnline: true,
    relayConnected: false,
    agentOnline: false,
    agentTyping: false,
    agentActivity: '',
    authorityMode: 'server',
    dpapiProtected: false,
    signatureValid: true,
    watcherReady: false,
    extensionConnected: false,
    launchOnBoot: false,
    privacyMode: false,
    hasBridgeToken: false,
    activeProcess: '',
    activeWindowTitle: '',
    extensionPath: 'extension/',
  };
}

function focusPolicy() {
  const policy = createFocusStudyPolicy('PA');
  policy.mode = 'whitelist';
  policy.allowed = ['code', 'winword'];
  policy.allowedDomains = [];
  policy.blockedApps = ['steam'];
  policy.blockedDomains = ['bilibili.com'];
  policy.dailyLimitMinutes = 0;
  policy.curfew = { enabled: false, weekdayStart: '23:30', weekendStart: '00:30', end: '06:30' };
  return policy;
}

function baseSnapshot() {
  const snap = createPreviewSnapshot({ fingerprint: 'dev-test-device', publicKeyPem: '' });
  snap.onboardingDone = true;
  snap.signedPolicy.revision = 3;
  snap.policy = focusPolicy();
  return snap;
}

function setup(initial: VerifiedServerSnapshot = baseSnapshot()) {
  const store = new DevSimStore();
  let snapshot: VerifiedServerSnapshot | null = structuredClone(initial);
  const runtime = runtimeFixture();
  const base = {
    connectLocalTrial: async () => {
      snapshot = baseSnapshot();
      return structuredClone(snapshot);
    },
    copyText: async () => {},
  } as unknown as VigilClient;
  const controller: DevSimController = {
    base,
    getRuntimeStatus: async () => {
      const merged = store.mergeRuntime(runtime);
      return { ...merged };
    },
    getSnapshot: async () => (snapshot ? structuredClone(snapshot) : null),
    replaceSnapshot: (next) => {
      snapshot = structuredClone(next);
      return structuredClone(next);
    },
  };
  store.attach(controller);
  store.setLatestSnapshot(structuredClone(initial));
  return {
    store,
    controller,
    runtime,
    get snapshot() { return snapshot; },
    set snapshot(next: VerifiedServerSnapshot | null) { snapshot = next; },
  };
}

describe('开发预览桌面模拟', () => {
  it('完整工作日通过目标 reducer 写入排期、归档、预期和子步骤，日期能跨年', async () => {
    const now = new Date(2026, 11, 31, 15).getTime();
    const data = buildPresetInjection('workday', now);
    const tasks = activeTasks(buildDevGoals(parseTasks(data.tasks), now));
    expect(tasks).toHaveLength(14);
    expect(tasks).toContainEqual(expect.objectContaining({ plannedDay: '2027-01-01' }));
    expect(tasks).toContainEqual(expect.objectContaining({ repeat: 'weekly', remind: [10] }));
    expect(tasks).toContainEqual(expect.objectContaining({ id: DEV_PRESET_EXPECTATION_GOAL_ID, repeat: 'daily', remind: [10, 0] }));
    expect(tasks.some(t => t.ordered && t.note)).toBe(true);
    expect(tasks.filter(t => t.backlog)).toHaveLength(3);
    expect(tasks.some(t => t.done && !t.parentId)).toBe(true);
    expect(tasks.some(t => t.done && t.parentId)).toBe(true);
    expect(new Set(data.snapshot!.sessions!.map(row => row.date)).size).toBeGreaterThan(20);
    expect(data.snapshot!.sessions!.every(row => row.completedAt <= now)).toBe(true);
    const { store } = setup();
    await store.applyPreset('workday');
    expect(store.listDevices()).toHaveLength(2);
    expect(store.getDeskSnapshot().history.some(r => r.decision === 'need_info')).toBe(true);
    expect(store.getCompanionSnapshot().pending[0].name).toBe('阅读助手');
    expect(store.getDeskSnapshot().ruleProposals?.[0].status).toBe('pending');
    expect(store.getAppChanges()).toHaveLength(2);
  });

  it('无效排期、重复编号和过长备注均在替换前拒绝', async () => {
    const { store } = setup();
    const before = await store.currentRuntime();
    for (const fields of [
      { plan: 10, planEnd: 5 }, { plannedDay: '2027-02-29' }, { remind: [5] },
      { note: 'a'.repeat(2001) }, { backlog: true, plannedDay: '2027-01-01' },
      { id: 'task1', children: [{ id: 'task1', name: '二' }] },
    ]) {
      await expect(store.applyInjection({ runtime: { serverOnline: !before.serverOnline },
        tasks: [{ name: '一', ...fields }] })).rejects.toThrow();
      expect((await store.currentRuntime()).serverOnline).toBe(before.serverOnline);
    }
  });

  it('助手事件按实际授权、心跳、撤销与重置限制投递', async () => {
    const { store } = setup();
    expect(store.canWriteGoals('study')).toBe(false);
    await store.addStudyPeer();
    expect(store.canWriteGoals('study')).toBe(true);
    store.setPresence('offline_5m');
    expect(store.canWriteGoals('study')).toBe(false);
    store.setPresence('online');
    await store.manageCompanions({ action: 'disable_goals', id: 'study' });
    await store.addStudyPeer();
    expect(store.canWriteGoals('study')).toBe(false);
    await store.manageCompanions({ action: 'enable_all_goals', id: 'study' });
    await store.manageCompanions({ action: 'revoke', id: 'study' });
    expect(store.canWriteGoals('study')).toBe(false);
  });

  it('设备撤销后不能轮换，重置清除注入设备', () => {
    const { store } = setup();
    store.injectDevices();
    const [first] = store.listDevices();
    store.changeDevice(first.id, true);
    expect(store.listDevices()).toHaveLength(1);
    expect(() => store.changeDevice(first.id, false)).toThrow('已撤销');
    store.reset();
    expect(store.listDevices()).toEqual([]);
  });

  it('遮罩快捷申请进入申请记录，重试同一编号不重复扣费', async () => {
    const { store } = setup();
    const request = { action: 'submit', id: 'quick-test', app: 'code', reason: '查阅参考资料', minutes: 5 };
    const first = await store.shieldRequest(request);
    expect(first.key).toBeTruthy();
    expect(await store.shieldRequest(request)).toEqual(first);
    expect((await store.guardianRequest({ action: 'overview' })).history[0].key).toBe(first.key);
    await expect(store.shieldRequest({ action: 'unknown' })).rejects.toThrow();
  });

  it('应急等待送达时不提前开始审批计时，隐私模式不暴露用量', async () => {
    const { store } = setup();
    const { emergency } = await store.applySnapshotPatch({ emergency: { phase: 'waiting', waitEndsAt: 0 } });
    expect(emergency.receivedAt).toBeFalsy();
    expect(emergency.waitEndsAt).toBe(0);
    store.patchRuntime({ privacyMode: true });
    expect((await store.currentRuntime()).usageDays).toBeUndefined();
  });

  it('默认模拟桌面运行时，并允许按字段切换覆盖', async () => {
    const { store, runtime } = setup();
    const effective = await store.currentRuntime();
    expect(effective.isDesktop).toBe(true);
    expect(effective.watcherReady).toBe(true);
    expect(effective.hasBridgeToken).toBe(true);
    expect(effective.autoDetectAppChanges).toBe(true);
    expect(effective.serverOnline).toBe(runtime.serverOnline);
    expect(effective.privacyMode).toBe(false);

    store.patchRuntime({ watcherReady: false, extensionConnected: true });
    const next = await store.currentRuntime();
    expect(next.watcherReady).toBe(false);
    expect(next.extensionConnected).toBe(true);

    store.patchRuntime({ extensionConnected: null });
    expect((await store.currentRuntime()).extensionConnected).toBe(false);

    store.resetRuntime();
    expect((await store.currentRuntime()).watcherReady).toBe(true);
  });

  it('合并快照时校验字段、重算统计并保持其他数据', () => {
    const current = baseSnapshot();
    const today = new Date().toLocaleDateString('sv-SE');
    const merged = _mergeSnapshotForTest(current, {
      agentName: '测试守护者',
      policy: {
        dailyLimitMinutes: 45,
        appGroups: [{ id: 'video', label: '影音', apps: ['bilibili'], minutes: 30, usedMinutes: 4 }] as never,
      },
      sessions: [
        { id: 's1', date: today, minutes: 25, taskName: '整理笔记', completedAt: Date.now() },
        { id: 's2', date: today, minutes: 15, taskName: '复习听力', completedAt: Date.now() },
      ],
      messages: [{ id: 'm1', role: 'guardian', text: '测试消息', timestamp: 1700000000000 }],
      emergency: { phase: 'waiting' },
      agentBrain: { mode: 'mcp_inbox', localGuardian: true },
    });
    expect(merged.agentName).toBe('测试守护者');
    expect(merged.policy.agentName).toBe('测试守护者');
    expect(merged.policy.dailyLimitMinutes).toBe(45);
    expect(merged.policy.appGroups[0]).toMatchObject({
      id: 'video', label: '影音', apps: ['bilibili'], minutes: 30, usedMinutes: 4, start: '00:00', color: '#C85A32',
    });
    expect(merged.stats.todayFocusMinutes).toBe(40);
    expect(merged.stats.todayRounds).toBe(2);
    expect(merged.messages).toHaveLength(1);
    expect(merged.emergency.phase).toBe('waiting');
    expect(merged.emergency.waitEndsAt).toBeGreaterThan(Date.now());
    expect(merged.agentBrain).toMatchObject({ mode: 'mcp_inbox', localGuardian: true });

    expect(() => _mergeSnapshotForTest(current, { policy: { bogus: true } as never })).toThrow('不支持');
    expect(() => _mergeSnapshotForTest(current, { policy: { mode: 'allow-all' } as never })).toThrow('policy.mode');
    expect(() => _mergeSnapshotForTest(current, { sessions: [{ date: today }] as never })).toThrow('sessions[0]');
    expect(() => _mergeSnapshotForTest(current, { unknownField: true } as never)).toThrow('不支持的 snapshot 字段');
  });

  it('预设场景生成可用快照、应用目标与运行时，并允许注入 JSON', async () => {
    const ctx = setup();
    const store = ctx.store;
    const getOpenSnapshot = () => ctx.snapshot;
    const daily = buildPresetInjection('daily', Date.now());
    expect(daily.snapshot?.sessions?.length).toBeGreaterThan(10);
    expect(daily.tasks?.length).toBeGreaterThan(1);
    expect(daily.tasks).toContainEqual(expect.objectContaining({
      id: DEV_PRESET_EXPECTATION_GOAL_ID,
      expectedApps: ['code'],
      expectedDomains: ['mooc.example'],
    }));
    expect(daily.snapshot?.goalExpectationCredentials).toMatchObject([{
      goalId: DEV_PRESET_EXPECTATION_GOAL_ID, apps: ['code'], domains: ['mooc.example'],
    }]);
    const parsedDaily = _mergeSnapshotForTest(baseSnapshot(), daily.snapshot!);
    expect(parsedDaily.goalExpectationCredentials).toMatchObject([{
      goalId: DEV_PRESET_EXPECTATION_GOAL_ID, apps: ['code'], domains: ['mooc.example'],
    }]);
    const summary = await store.applyPreset('daily');
    expect(summary).toContain('页面快照');
    expect(summary).toContain('项目标');
    const snap = getOpenSnapshot()!;
    expect(snap.onboardingDone).toBe(true);
    expect(snap.goalExpectationCredentials).toMatchObject([{
      goalId: DEV_PRESET_EXPECTATION_GOAL_ID, apps: ['code'], domains: ['mooc.example'],
    }]);
    expect(snap.policy.appGroups.map((group) => group.label)).toEqual(['影音放松', '晚间游戏', 'AI 助手']);
    expect(snap.stats.todayFocusMinutes).toBeGreaterThan(0);
    expect(store.getCompanionSnapshot().active[0]).toMatchObject({ name: '学习助手', goals: true, rules: true });
    expect(store.getDeskSnapshot().remaining).toBe(35);
    expect((await store.currentRuntime()).extensionConnected).toBe(true);

    const assistant = await store.applyPreset('assistant');
    expect(assistant).toContain('助手状态');
    const assistantSnap = getOpenSnapshot()!;
    const proposal = store.getDeskSnapshot().ruleProposals![0];
    expect(proposal.revision).toBe(assistantSnap.signedPolicy.revision);
    expect(proposal.status).toBe('pending');

    await store.applyInjection({
      runtime: { watcherReady: false },
      windows: [{ hwnd: 5, pid: 50, process: 'obsidian', title: '笔记' }],
      installedApps: [{ process: 'obsidian', label: 'Obsidian' }],
      appChanges: [{ id: 'c1', kind: 'installed', process: 'obsidian', label: 'Obsidian', source: 'installed', detectedAt: 1 }],
      snapshot: { policy: { dailyLimitMinutes: 90 }, sessions: [{ date: new Date().toLocaleDateString('sv-SE'), minutes: 30, taskName: '注入' }] },
    });
    expect((await store.currentRuntime()).watcherReady).toBe(false);
    expect(store.getWindows()).toEqual([{ hwnd: 5, pid: 50, process: 'obsidian', title: '笔记' }]);
    expect(store.getInstalledApps()[0].label).toBe('Obsidian');
    expect(store.getAppChanges()).toHaveLength(1);
    expect(getOpenSnapshot()!.policy.dailyLimitMinutes).toBe(90);
    expect(getOpenSnapshot()!.stats.todayFocusMinutes).toBe(30);
  });

  it('非法注入不会部分修改运行时或场景数据', async () => {
    const { store } = setup();
    await store.applyPreset('daily');
    const before = await store.currentRuntime();
    const windowsBefore = store.getWindows();
    await expect(store.applyInjection({
      runtime: { watcherReady: false },
      windows: [],
      snapshot: { policy: { unknown: true } },
    })).rejects.toThrow('不支持');
    const after = await store.currentRuntime();
    expect(after.watcherReady).toBe(before.watcherReady);
    expect(store.getWindows()).toEqual(windowsBefore);
    await expect(store.applyInjection({ bogus: 1 })).rejects.toThrow('不支持的注入字段');
    await expect(store.applyInjection({ runtime: { isDesktop: 'yes' } })).rejects.toThrow('布尔值');
  });

  it('模拟 MCP 使用真实路径，不在 URL 附加邀请信息', async () => {
    const { store } = setup();
    const result = await store.manageCompanions({ action: 'invite', transport: 'mcp', name: '学习助手' });
    expect(result.prompt).toContain('/mcp，');
    expect(result.prompt).not.toContain('?invite=');
  });

  it('外部助手配对、权限开关与目标批次可完整模拟', async () => {
    const { store } = setup();
    const invited = await store.manageCompanions({ action: 'invite', name: '学习助手' });
    expect(invited.pending).toHaveLength(1);
    expect(invited.prompt).toContain('开发演示');
    expect(invited.prompt).toContain('/api/companion/pair');
    expect(invited.expires).toBeGreaterThan(Date.now());
    expect((await store.manageCompanions({ action: 'list' })).expires).toBe(invited.expires);
    const id = invited.pending[0].id;
    const paired = await store.manageCompanions({ action: 'approve', id, goalScope: 'all', rules: false, attachments: false });
    expect(paired.active[0]).toMatchObject({ name: '学习助手', goals: true, emergency: true, rules: false, attachments: false });
    const peerId = paired.active[0].id;
    const upgrade = await store.manageCompanions({action:'upgrade_prompt', id:peerId});
    expect(upgrade.prompt).toContain('预览示例');
    // The preview refreshes lastSeen on every read, even without a permission change.
    expect(upgrade.active).toEqual([{ ...paired.active[0], lastSeen: expect.any(Number) }]);
    expect(paired.active[0].goalScope).toBe('all');
    expect((await store.manageCompanions({ action: 'enable_all_goals', id: peerId })).active[0].goalScope).toBe('all');
    expect((await store.manageCompanions({ action: 'disable_goals', id: peerId })).active[0].goals).toBe(false);
    expect((await store.manageCompanions({ action: 'enable_rules', id: peerId })).active[0].rules).toBe(true);
    expect((await store.manageCompanions({ action: 'relay_start' })).relay?.phase).toBe('online');
    expect((await store.manageCompanions({ action: 'relay_demo' })).relay?.phase).toBe('retry');
    expect((await store.manageCompanions({ action: 'revoke', id: peerId })).active).toHaveLength(0);
  });

  it('本机申请会扣减额度、签发许可，并可提交和签署规则提案', async () => {
    const ctx = setup();
    const { store } = ctx;
    await store.applyPreset('assistant');
    const peerId = store.getCompanionSnapshot().active[0].id;
    const before = store.getDeskSnapshot();
    const needInfo = await store.guardianRequest({ action: 'submit', id: 'req-a', app: 'bilibili', minutes: 15, reason: '学习' });
    expect(needInfo.history[0].decision).toBe('need_info');
    const decided = await store.guardianRequest({ action: 'supplement', id: 'req-a', reason: '查阅公开课字幕' });
    expect(decided.history[0].decision).toBe('approved');
    expect(decided.remaining).toBe(before.remaining - 15);
    expect(ctx.snapshot!.tempGrants?.some((grant) => grant.kind === 'app' && grant.targets.includes('bilibili'))).toBe(true);

    const proposal = await store.guardianRequest({
      action: 'propose_rules', peerId, baseDigest: ctx.snapshot!.signedPolicy.digest, patch: { dailyLimitMinutes: 20 },
    });
    const deviceRow = proposal.ruleProposals!.find((row) => row.from === 'device')!;
    await store.guardianRequest({ action: 'dismiss_rules', id: deviceRow.id });
    const agentRow = store.getDeskSnapshot().ruleProposals!.find((row) => row.id === 'dev-rule-proposal')!;
    await store.guardianRequest({ action: 'approve_rules', id: agentRow.id });
    const after = store.getDeskSnapshot().ruleProposals!.find((row) => row.id === agentRow.id)!;
    expect(after.status).toBe('applied');
    expect(ctx.snapshot!.signedPolicy.revision).toBeGreaterThan(3);
    expect(ctx.snapshot!.policy.appGroups.find((group) => group.id === 'video')?.minutes).toBe(20);
  });

  it('开发演示可模拟额度不限、长时与规则外目标申请', async () => {
    const { store } = setup();
    await store.applyInjection({ desk: { daily: 0, unlimited: true, remaining: 1440 } });
    const first = await store.guardianRequest({ action: 'submit', id: 'long-1', app: 'spotify', minutes: 600, reason: '整理歌单' });
    expect(first).toMatchObject({ unlimited: true, maxMinutes: 1440, remaining: 1440 });
    expect(first.history[0]).toMatchObject({ decision: 'approved', minutes: 600, app: 'spotify' });
    expect(first.history[0].grantUntil! - first.history[0].issuedAt!).toBe(600 * 60000);
    const second = await store.guardianRequest({ action: 'submit', id: 'long-2', domain: 'example.org', minutes: 1440, reason: '长期资料' });
    expect(second.history[0]).toMatchObject({ decision: 'approved', minutes: 1440, kind: 'domain' });
    expect(second.remaining).toBe(1440);
    await store.saveLocalGuardianConfig({ ...store.getLocalGuardianConfig(), dailyMinutes: 90 });
    const afterSave = await store.guardianRequest({ action: 'submit', id: 'lim-1', app: 'steam', minutes: 45, reason: '核对资料' });
    expect(afterSave).toMatchObject({ unlimited: true, daily: 0, remaining: 1440 });
    expect(afterSave.history[0]).toMatchObject({ decision: 'approved', minutes: 45 });
    await store.applyInjection({ companion: { active: [{ id: 'demo-auto', name: '演示助手', rules: true, ruleScope: 'collab' }] } });
    const autoPeer = (await store.manageCompanions({ action: 'enable_auto_rules', id: 'demo-auto' })).active.find((p) => p.id === 'demo-auto');
    expect(autoPeer).toMatchObject({ rules: true, ruleScope: 'auto' });
  });

  it('模拟前台与锁屏驱动同一个专注预期状态机', () => {
    const { store } = setup();
    const events: FocusPresenceEvent[] = [];
    const stop = store.onFocusEvent((event) => events.push(event));
    store.setSimulatedForeground({ process: 'code' }, 1000);
    const initial = store.setFocusExpectation({ processes: ['code'], domains: ['mooc.example'] }, 1000);
    expect(initial).toMatchObject({ token: 1, at: 1000, state: 'match', systemPaused: false });
    expect(events).toContainEqual(expect.objectContaining({ kind: 'state', state: 'match', at: 1000, token: 1 }));

    store.setSimulatedForeground({ process: 'chrome', host: 'bilibili.com' }, 2000);
    store.tickFocus(16999);
    expect(events.some((event) => event.kind === 'pause')).toBe(false);
    store.tickFocus(17000);
    expect(events.some((event) => event.kind === 'pause' && event.reason === 'offTarget' && event.at === 17000)).toBe(true);

    store.setSimulatedForeground({ process: 'code' }, 18000);
    expect(events.some((event) => event.kind === 'resume' && event.at === 18000)).toBe(true);

    store.setSimulatedSystemPaused(true, 19000);
    expect(events.at(-1)).toMatchObject({
      kind: 'pause', reason: 'device', at: 19000, token: 1, systemPaused: true, state: 'devicePaused',
    });
    expect(store.getFocusState()).toMatchObject({ systemPaused: true, state: 'devicePaused', reason: 'device' });

    store.setSimulatedSystemPaused(false, 20000);
    expect(events.some((event) => event.kind === 'resume' && event.at === 20000)).toBe(false);
    store.tickFocus(20000);
    expect(events.at(-1)).toMatchObject({
      kind: 'resume', at: 20000, token: 1, systemPaused: false, state: 'match',
    });
    expect(store.getFocusState()).toMatchObject({ systemPaused: false, state: 'match' });
    stop();
  });

  it('有匹配模拟凭据的目标预期可放行被拦截应用与网站，全局允许项继续', () => {
    const snap = baseSnapshot();
    snap.policy = focusPolicy();
    snap.policy.mode = 'whitelist';
    snap.policy.allowed = ['winword'];
    snap.policy.blockedApps = ['steam'];
    snap.policy.blockedDomains = ['mooc.example', 'bilibili.com'];
    snap.policy.dailyLimitMinutes = 0;
    snap.goalExpectationCredentials = [
      simulatedGoalExpectationCredential('g1', ['code', 'steam'], ['mooc.example'])!,
    ];
    const { store } = setup(snap);
    store.setSimulatedForeground({ process: 'steam' }, 1000);
    expect(store.setFocusExpectation({
      processes: ['code', 'steam'], domains: ['mooc.example'], goalIds: ['g1'],
    }, 1000)).toMatchObject({ state: 'match' });

    // Credential-backed expected blocked domain is allowed through the goal expectation allowance.
    store.setSimulatedForeground({ process: 'chrome', host: 'mooc.example' }, 2000);
    expect(store.getFocusState(2000)).toMatchObject({ state: 'match' });

    // Globally allowed app that is not in the expectation keeps counting.
    store.setSimulatedForeground({ process: 'winword' }, 3000);
    expect(store.getFocusState(3000)).toMatchObject({ state: 'match' });

    // Blocked item outside the credential goes off-target and pauses after about 15 seconds.
    store.setSimulatedForeground({ process: 'chrome', host: 'bilibili.com' }, 4000);
    expect(store.getFocusState(4000)).toMatchObject({ state: 'offTargetPending', detail: 'browser' });
    store.tickFocus(18999);
    expect(store.getFocusState(18999)).toMatchObject({ state: 'offTargetPending' });
    store.tickFocus(19000);
    expect(store.getFocusState(19000)).toMatchObject({
      state: 'offTargetPaused', reason: 'offTarget', detail: 'browser',
    });
  });

  it('无匹配模拟凭据的预期字段不会额外放行被拦截项，全局允许项继续', () => {
    const snap = baseSnapshot();
    snap.policy = focusPolicy();
    snap.policy.mode = 'whitelist';
    snap.policy.allowed = ['winword'];
    snap.policy.blockedApps = ['steam'];
    snap.policy.blockedDomains = ['mooc.example', 'bilibili.com'];
    snap.policy.dailyLimitMinutes = 0;
    const { store } = setup(snap);
    store.setSimulatedForeground({ process: 'steam' }, 1000);
    expect(store.setFocusExpectation({
      processes: ['code', 'steam'], domains: ['mooc.example'], goalIds: ['g-uncred'],
    }, 1000)).toMatchObject({ state: 'offTargetPending', detail: 'app' });

    store.setSimulatedForeground({ process: 'winword' }, 2000);
    expect(store.getFocusState(2000)).toMatchObject({ state: 'match' });

    store.setSimulatedForeground({ process: 'chrome', host: 'mooc.example' }, 3000);
    expect(store.getFocusState(3000)).toMatchObject({ state: 'offTargetPending', detail: 'browser' });
    store.tickFocus(18000);
    expect(store.getFocusState(18000)).toMatchObject({
      state: 'offTargetPaused', reason: 'offTarget', detail: 'browser',
    });
  });

  it('重置会清理模拟凭据', async () => {
    const ctx = setup();
    await ctx.store.applyInjection({
      snapshot: {
        goalExpectationCredentials: [
          { goalId: 'g1', apps: ['code'], domains: ['mooc.example'] },
        ] as never,
      },
    });
    expect(ctx.snapshot!.goalExpectationCredentials).toEqual([
      expect.objectContaining({ goalId: 'g1', apps: ['code'], domains: ['mooc.example'] }),
    ]);
    ctx.store.reset();
    expect(ctx.snapshot!.goalExpectationCredentials).toEqual([]);
  });

  it('取消订阅后不再收到事件，其他订阅者不受影响', () => {
    const { store } = setup();
    const first: FocusPresenceEvent[] = [];
    const second: FocusPresenceEvent[] = [];
    const stopFirst = store.onFocusEvent((event) => first.push(event));
    const stopSecond = store.onFocusEvent((event) => second.push(event));
    store.setFocusExpectation({ processes: ['code'], domains: [] }, 1000);
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    stopFirst();
    stopFirst();
    store.setSimulatedForeground({ process: 'steam' }, 2000);
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(2);
    expect(second.at(-1)).toMatchObject({ kind: 'state', state: 'offTargetPending', detail: 'app' });
    stopSecond();
  });

  it('没有注册预期时锁屏也推送设备暂停与解锁事件，且重复暂停被忽略', () => {
    const { store } = setup();
    const events: FocusPresenceEvent[] = [];
    const stop = store.onFocusEvent((event) => events.push(event));
    store.setSimulatedSystemPaused(true, 1000);
    expect(events).toEqual([
      expect.objectContaining({
        kind: 'pause', reason: 'device', at: 1000, token: 0, systemPaused: true, state: 'devicePaused',
      }),
    ]);
    expect(store.getFocusState()).toMatchObject({ systemPaused: true, state: 'devicePaused', reason: 'device' });
    store.setSimulatedSystemPaused(true, 1500);
    expect(events).toHaveLength(1);
    store.setSimulatedSystemPaused(false, 2000);
    expect(events.at(-1)).toMatchObject({
      kind: 'resume', at: 2000, token: 0, systemPaused: false, state: 'inactive',
    });
    expect(events).toHaveLength(2);
    stop();
  });

  it('解锁到偏离前台时保持暂停并切回 offTarget 原因，不发出恢复事件', () => {
    const { store } = setup();
    const events: FocusPresenceEvent[] = [];
    const stop = store.onFocusEvent((event) => events.push(event));
    store.setSimulatedForeground({ process: 'code' }, 1000);
    store.setFocusExpectation({ processes: ['code'], domains: ['mooc.example'] }, 1000);
    store.setSimulatedForeground({ process: 'chrome', host: 'bilibili.com' }, 2000);
    store.setSimulatedSystemPaused(true, 3000);
    expect(events.at(-1)).toMatchObject({
      kind: 'pause', reason: 'device', at: 3000, token: 1, systemPaused: true, state: 'devicePaused',
    });
    store.setSimulatedSystemPaused(false, 4000);
    expect(events.some((event) => event.kind === 'resume' && event.at === 4000)).toBe(false);
    store.tickFocus(4000);
    expect(events.at(-1)).toMatchObject({
      kind: 'state', state: 'offTargetPaused', systemPaused: false, reason: 'offTarget', at: 4000,
      token: 1, detail: 'browser', current: { process: 'chrome', host: 'bilibili.com' },
    });
    expect(events.some((event) => event.kind === 'resume' && event.at === 4000)).toBe(false);
    expect(store.getFocusState()).toMatchObject({
      state: 'offTargetPaused', systemPaused: false, reason: 'offTarget', detail: 'browser',
    });
    stop();
  });

  it('隐私模式下采样与事件不泄露进程名和域名', () => {
    const { store } = setup();
    store.patchRuntime({ privacyMode: true });
    const events: FocusPresenceEvent[] = [];
    const stop = store.onFocusEvent((event) => events.push(event));
    store.setSimulatedForeground({ process: 'chrome', host: 'bilibili.com' }, 1000);
    const snapshot = store.setFocusExpectation({ processes: ['code'], domains: ['mooc.example'] }, 1000);
    expect(snapshot).toMatchObject({ state: 'offTargetPending', detail: 'browser' });
    expect(snapshot).not.toHaveProperty('current');
    store.tickFocus(16000);
    const state = store.getFocusState();
    expect(state).toMatchObject({ state: 'offTargetPaused', reason: 'offTarget' });
    expect(state).not.toHaveProperty('current');
    store.setSimulatedSystemPaused(true, 17000);
    expect(events.some((event) => event.kind === 'pause' && event.reason === 'offTarget' && event.at === 16000)).toBe(true);
    const serialized = JSON.stringify({ snapshot, state, events });
    expect(serialized).not.toContain('chrome');
    expect(serialized).not.toContain('bilibili');
    stop();
  });

  it('隐私模式开启前缓存的前台名称不会泄漏到偏离、锁屏与解锁事件中', () => {
    const { store } = setup();
    const events: FocusPresenceEvent[] = [];
    const stop = store.onFocusEvent((event) => events.push(event));
    store.setSimulatedForeground({ process: 'chrome', host: 'bilibili.com' }, 1000);
    store.setFocusExpectation({ processes: ['code'], domains: ['mooc.example'] }, 1000);
    expect(events.at(-1)).toMatchObject({
      kind: 'state', state: 'offTargetPending', current: { process: 'chrome', host: 'bilibili.com' },
    });
    const publicEventCount = events.length;
    store.patchRuntime({ privacyMode: true });
    store.tickFocus(16000);
    const offTargetPause = events.at(-1);
    expect(offTargetPause).toMatchObject({
      kind: 'pause', reason: 'offTarget', at: 16000, detail: 'browser', token: 1,
    });
    expect(offTargetPause).not.toHaveProperty('current');
    store.setSimulatedSystemPaused(true, 17000);
    const lock = events.at(-1);
    expect(lock).toMatchObject({
      kind: 'pause', reason: 'device', at: 17000, systemPaused: true, state: 'devicePaused',
    });
    expect(lock).not.toHaveProperty('current');
    store.setSimulatedSystemPaused(false, 18000);
    store.tickFocus(18000);
    const unlock = events.at(-1);
    expect(unlock).toMatchObject({
      kind: 'state', state: 'offTargetPaused', systemPaused: false, reason: 'offTarget', at: 18000,
      detail: 'browser',
    });
    expect(unlock).not.toHaveProperty('current');
    const serialized = JSON.stringify({
      privateEvents: events.slice(publicEventCount),
      state: store.getFocusState(),
    });
    expect(serialized).not.toContain('chrome');
    expect(serialized).not.toContain('bilibili');
    stop();
  });

  it('base 隐私模式在重置运行时覆盖后仍然生效（重载/持久隐私）', async () => {
    const store = new DevSimStore({ now: () => 1000 });
    const runtime: DesktopRuntimeStatus = { ...runtimeFixture(), privacyMode: true };
    const controller: DevSimController = {
      base: {
        getPrivacyMode: async () => true,
        connectLocalTrial: async () => baseSnapshot(),
        copyText: async () => {},
      } as unknown as VigilClient,
      getRuntimeStatus: async () => ({ ...store.mergeRuntime(runtime) }),
      getSnapshot: async () => structuredClone(baseSnapshot()),
      replaceSnapshot: (next) => structuredClone(next),
    };
    store.attach(controller);
    store.setLatestSnapshot(baseSnapshot());
    await Promise.resolve();
    await Promise.resolve();
    store.resetRuntime();
    expect(store.getRuntimeOverrides().privacyMode).toBeUndefined();
    expect(store.getEffectivePrivacyMode()).toBe(true);
    const events: FocusPresenceEvent[] = [];
    const stop = store.onFocusEvent((event) => events.push(event));
    store.setSimulatedForeground({ process: 'chrome', host: 'bilibili.com' }, 1000);
    const snapshot = store.setFocusExpectation({ processes: ['code'], domains: ['mooc.example'] }, 1000);
    expect(snapshot).toMatchObject({ state: 'offTargetPending', detail: 'browser' });
    expect(snapshot).not.toHaveProperty('current');
    store.tickFocus(16000);
    store.setSimulatedSystemPaused(true, 17000);
    store.setSimulatedSystemPaused(false, 18000);
    store.tickFocus(18000);
    expect(events.at(-1)).toMatchObject({
      kind: 'state', state: 'offTargetPaused', systemPaused: false, reason: 'offTarget',
    });
    const serialized = JSON.stringify({ snapshot, events, state: store.getFocusState() });
    expect(serialized).not.toContain('chrome');
    expect(serialized).not.toContain('bilibili');
    stop();
  });

  it('模拟客户端重置运行时后沿用 base 隐私模式，重置本地状态后恢复', async () => {
    const base = createVigilClient();
    await base.setPrivacyMode(true);
    await base.connectLocalTrial();
    base.devReplaceSnapshot!(baseSnapshot());
    const store = new DevSimStore();
    const client = createDevSimClient(base, store);
    store.setLatestSnapshot(baseSnapshot());
    await Promise.resolve();
    store.resetRuntime();
    expect(await client.getPrivacyMode()).toBe(true);
    store.setSimulatedForeground({ process: 'chrome', host: 'bilibili.com' }, 1000);
    const hidden = await client.setFocusExpectation!({ processes: ['code'], domains: ['mooc.example'] });
    expect(hidden).toMatchObject({ state: 'offTargetPending', detail: 'browser' });
    expect(hidden).not.toHaveProperty('current');
    await client.resetLocalState();
    expect(await client.getPrivacyMode()).toBe(false);
    await base.connectLocalTrial();
    base.devReplaceSnapshot!(baseSnapshot());
    store.setLatestSnapshot(baseSnapshot());
    store.setSimulatedForeground({ process: 'chrome', host: 'bilibili.com' }, 2000);
    const visible = await client.setFocusExpectation!({ processes: ['code'], domains: ['mooc.example'] });
    expect(visible).toMatchObject({
      state: 'offTargetPending', detail: 'browser', current: { process: 'chrome', host: 'bilibili.com' },
    });
  });

  it('拒绝非法或超限预期设置且不影响已有注册', () => {
    const { store } = setup();
    const events: FocusPresenceEvent[] = [];
    const stop = store.onFocusEvent((event) => events.push(event));
    store.setSimulatedForeground({ process: 'code' }, 1000);
    expect(store.setFocusExpectation({ processes: ['code'], domains: ['mooc.example'] }, 1000)).toMatchObject({
      token: 1, state: 'match',
    });
    const eventCount = events.length;
    const badInputs: unknown[] = [
      undefined,
      'code',
      [],
      {},
      { processes: ['code'] },
      { domains: ['mooc.example'] },
      { processes: 'code', domains: [] },
      { processes: [], domains: 'mooc.example' },
      { processes: [1], domains: [] },
      { processes: ['bad\nname'], domains: [] },
      { processes: ['a'.repeat(129)], domains: [] },
      { processes: Array.from({ length: 301 }, (_, i) => `p${i}`), domains: [] },
      { processes: [], domains: ['not a domain'] },
      { processes: [], domains: ['ftp://mooc.example'] },
      { processes: [], domains: Array.from({ length: 65 }, (_, i) => `site${i}.example`) },
    ];
    for (const bad of badInputs) {
      expect(() => store.setFocusExpectation(bad as never, 2000)).toThrow(/预期/);
    }
    expect(store.getFocusState()).toMatchObject({ token: 1, state: 'match' });
    expect(events).toHaveLength(eventCount);
    stop();
  });

  it('运行时 watcherReady 覆盖在采样时生效，恢复后就绪会重新判定', () => {
    const { store } = setup();
    store.patchRuntime({ watcherReady: false });
    const events: FocusPresenceEvent[] = [];
    const stop = store.onFocusEvent((event) => events.push(event));
    const unavailable = store.setFocusExpectation({ processes: ['code'], domains: [] }, 1000);
    expect(unavailable).toMatchObject({ state: 'unavailable' });
    store.tickFocus(30000);
    expect(events.some((event) => event.kind === 'pause')).toBe(false);
    store.patchRuntime({ watcherReady: true });
    store.tickFocus(31000);
    expect(events.at(-1)).toMatchObject({ kind: 'state', state: 'match', at: 31000 });
    expect(store.getFocusState()).toMatchObject({ state: 'match' });
    stop();
  });

  it('重置会清理模拟前台、锁屏与专注注册，通知阶段同步并支持注入 now', () => {
    let time = 500;
    const store = new DevSimStore({ now: () => time });
    store.setLatestSnapshot(baseSnapshot());
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    const events: FocusPresenceEvent[] = [];
    const stop = store.onFocusEvent((event) => events.push(event));
    const epoch = store.getResetEpoch();
    store.setSimulatedForeground(foregroundForMockApp('mooc'));
    store.setSimulatedSystemPaused(true);
    store.setFocusExpectation({ processes: ['code'], domains: [] });
    store.setSimulatedForeground({ process: 'steam' });
    expect(store.getFocusState()).toMatchObject({ systemPaused: true, state: 'devicePaused', token: 1 });
    store.reset();
    expect(store.getResetEpoch()).toBe(epoch + 1);
    expect(listener).toHaveBeenCalled();
    expect(store.getFocusState()).toMatchObject({ state: 'inactive', systemPaused: false, token: 0 });
    // The stage resets its local mockApp/lock state from the reset epoch and reapplies the default foreground.
    const stage = resetMockStageState();
    expect(stage).toEqual({ mockApp: 'vscode', mockWinMinimized: false, simSystemPaused: false });
    store.setSimulatedForeground(foregroundForMockApp(stage.mockApp));
    store.setSimulatedSystemPaused(stage.simSystemPaused);
    expect(store.getFocusState()).toMatchObject({ state: 'inactive', systemPaused: false });
    const before = events.length;
    time = 40000;
    store.tickFocus();
    expect(events).toHaveLength(before);
    time = 41000;
    store.setFocusExpectation({ processes: ['code'], domains: [] });
    expect(store.getFocusState()).toMatchObject({ state: 'match', at: 41000, token: 1 });
    expect(events.at(-1)).toMatchObject({ kind: 'state', state: 'match', at: 41000, token: 1 });
    stop();
    unsubscribe();
  });

  it('浏览器环境仅在注册且有订阅者时运行一个 1 秒采样定时器，注销/重置/取消订阅都会清理', () => {
    const intervalId = 7;
    const setInterval = vi.fn((_handler: () => void, _delay: number) => intervalId);
    const clearInterval = vi.fn();
    vi.stubGlobal('window', { setInterval, clearInterval });
    let time = 1000;
    try {
      const store = new DevSimStore({ now: () => time });
      store.setLatestSnapshot(baseSnapshot());
      // Registered without subscribers: no interval yet.
      store.setFocusExpectation({ processes: ['code'], domains: [] });
      expect(setInterval).not.toHaveBeenCalled();

      const first: FocusPresenceEvent[] = [];
      const stopFirst = store.onFocusEvent((event) => first.push(event));
      expect(setInterval).toHaveBeenCalledTimes(1);
      expect(setInterval.mock.calls[0][1]).toBe(1000);

      store.setFocusExpectation({ processes: ['code'], domains: ['mooc.example'] }, 1500);
      expect(setInterval).toHaveBeenCalledTimes(1);

      time = 2000;
      store.setSimulatedForeground({ process: 'chrome', host: 'bilibili.com' });
      expect(first.at(-1)).toMatchObject({ kind: 'state', state: 'offTargetPending', pendingSince: 2000 });

      // Unsubscribing everyone stops the interval; resubscribing catches up immediately.
      stopFirst();
      expect(clearInterval).toHaveBeenCalledTimes(1);
      expect(clearInterval).toHaveBeenCalledWith(intervalId);
      time = 17000;
      const second: FocusPresenceEvent[] = [];
      const stopSecond = store.onFocusEvent((event) => second.push(event));
      expect(setInterval).toHaveBeenCalledTimes(2);
      expect(second).toContainEqual(expect.objectContaining({
        kind: 'pause', reason: 'offTarget', at: 17000, token: 2,
      }));

      // Cleared when the expectation is unregistered.
      store.setFocusExpectation(null);
      expect(clearInterval).toHaveBeenCalledTimes(2);

      // Restarted on re-registration and cleaned on reset.
      store.setFocusExpectation({ processes: ['code'], domains: [] });
      expect(setInterval).toHaveBeenCalledTimes(3);
      store.reset();
      expect(clearInterval).toHaveBeenCalledTimes(3);
      stopSecond();
      expect(clearInterval).toHaveBeenCalledTimes(3);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('模拟应用映射前台进程与域名，并确保模拟客户端暴露专注预期接口', async () => {
    expect(foregroundForMockApp('vscode')).toEqual({ process: 'code', host: null });
    expect(foregroundForMockApp('bilibili')).toEqual({ process: 'chrome', host: 'www.bilibili.com' });
    expect(foregroundForMockApp('mooc')).toEqual({ process: 'chrome', host: 'mooc.example' });
    expect(foregroundForMockApp('clean')).toEqual({ process: 'explorer' });

    const store = new DevSimStore();
    const base = createVigilClient();
    await base.connectLocalTrial();
    base.devReplaceSnapshot!(baseSnapshot());
    const client = createDevSimClient(base, store);
    store.setLatestSnapshot(baseSnapshot());
    expect(typeof client.setFocusExpectation).toBe('function');
    expect(typeof client.getFocusState).toBe('function');
    expect(typeof client.onFocusEvent).toBe('function');
    const events: FocusPresenceEvent[] = [];
    const stop = client.onFocusEvent!((event) => events.push(event));
    store.setSimulatedForeground({ process: 'code' }, 1000);
    const snapshot = await client.setFocusExpectation!({ processes: ['code'], domains: ['mooc.example'] });
    expect(snapshot.state).toBe('match');
    expect((await client.getFocusState!()).state).toBe('match');
    expect(events.some((event) => event.kind === 'state' && event.state === 'match')).toBe(true);
    store.setSimulatedSystemPaused(true, 2000);
    expect(events.at(-1)).toMatchObject({ kind: 'pause', reason: 'device', token: snapshot.token });
    stop();
    await client.resetLocalState();
  });

  it('包装真实预览客户端后暴露模拟桌面能力', async () => {
    const store = new DevSimStore();
    const base = createVigilClient();
    await base.connectLocalTrial();
    const client = createDevSimClient(base, store);
    expect(client.isDesktop).toBe(true);
    const runtime = await client.getRuntimeStatus();
    expect(runtime.isDesktop).toBe(true);
    expect(runtime.watcherReady).toBe(true);
    expect(runtime.hasBridgeToken).toBe(true);
    expect((await client.listVisibleWindows())[0].process).toBe('code');
    expect((await client.listInstalledApps!()).some((app) => app.process === 'bilibili')).toBe(true);
    expect(await client.getBridgeToken()).toContain('NOT-A-CREDENTIAL');
    expect((await client.manageCompanions!({ action: 'list' })).enabled).toBe(true);
    const getConfig = client.getLocalGuardianConfig!;
    const saveConfig = client.saveLocalGuardianConfig!;
    const currentConfig = await getConfig();
    expect(currentConfig?.enabled).toBe(true);
    const saved = await saveConfig({ ...currentConfig!, enabled: true });
    expect(saved.enabled).toBe(true);
    expect((await client.getSnapshot())?.agentBrain?.localGuardian).toBe(true);
    const updates = await client.setPrivacyMode(true);
    expect(updates.privacyMode).toBe(true);
    expect((await client.getRuntimeStatus()).privacyMode).toBe(true);
    const chat = await client.sendChat('测试消息');
    expect(chat.messages.at(-1)).toMatchObject({ role: 'user', text: '测试消息' });
    await client.resetLocalState();
    expect(await client.getSnapshot()).toBeNull();
    expect((await client.getRuntimeStatus()).connectionMode).toBe('unconfigured');
  });

  it('独立功能演示中不读写 localStorage', async () => {
    vi.resetModules();
    const storage = { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn(), clear: vi.fn() };
    vi.stubGlobal('localStorage', storage);
    vi.doMock('./tourFrame', () => ({
      inTour: true,
      tourId: 'updates',
      preferences: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      readTourClipboard: () => '',
      sendTourCommand: () => {},
      copyBrowserText: async () => {},
    }));
    try {
      const { devSim } = await import('./devDesktopSim');
      expect(storage.getItem).not.toHaveBeenCalled();
      devSim.patchRuntime({ watcherReady: true });
      expect(storage.setItem).not.toHaveBeenCalled();
      devSim.reset();
      expect(storage.removeItem).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock('./tourFrame');
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});
