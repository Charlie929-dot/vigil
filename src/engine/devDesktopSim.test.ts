import { describe, expect, it } from 'vitest';
import type { DesktopRuntimeStatus, VerifiedServerSnapshot } from '../types';
import { createVigilClient, type VigilClient } from './client';
import { createPreviewSnapshot } from './preview';
import {
  DevSimStore, _mergeSnapshotForTest, buildPresetInjection, createDevSimClient, type DevSimController,
} from './devDesktopSim';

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

function baseSnapshot() {
  const snap = createPreviewSnapshot({ fingerprint: 'dev-test-device', publicKeyPem: '' });
  snap.onboardingDone = true;
  snap.signedPolicy.revision = 3;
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
  return {
    store,
    controller,
    runtime,
    get snapshot() { return snapshot; },
    set snapshot(next: VerifiedServerSnapshot | null) { snapshot = next; },
  };
}

describe('开发预览桌面模拟', () => {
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
    const summary = await store.applyPreset('daily');
    expect(summary).toContain('页面快照');
    expect(summary).toContain('项目标');
    const snap = getOpenSnapshot()!;
    expect(snap.onboardingDone).toBe(true);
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

  it('外部助手配对、权限开关与目标批次可完整模拟', async () => {
    const { store } = setup();
    const invited = await store.manageCompanions({ action: 'invite', name: '学习助手' });
    expect(invited.pending).toHaveLength(1);
    expect(invited.prompt).toContain('开发演示');
    expect(invited.expires).toBeGreaterThan(Date.now());
    expect((await store.manageCompanions({ action: 'list' })).expires).toBe(invited.expires);
    const id = invited.pending[0].id;
    const paired = await store.manageCompanions({ action: 'approve', id });
    expect(paired.active[0]).toMatchObject({ name: '学习助手', goals: true, emergency: true });
    const peerId = paired.active[0].id;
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
});
