import { describe, expect, it, vi } from 'vitest';
import type { FocusPresenceEvent } from '../types';
import { createTourClient } from './tourClient';
import { activeTasks, migrateGoals, updateGoals } from './goals';
import { TOUR_FOCUS_EXPECT_GOAL_ID } from './tourLive';

describe('独立功能演示', () => {
  it('重新开始不保留偏好、规则、目标或服务状态', async () => {
    const first = createTourClient('privacy');
    const initial = (await first.getSnapshot())!;
    expect(initial.sessions.length).toBeGreaterThan(20);
    expect(initial.policy.appGroups.length).toBeGreaterThan(1);
    await first.setPrivacyMode(true);
    await first.updatePolicy({ ...initial.policy, dailyLimitMinutes: 5 });
    await first.completeFocusRound(15, '仅在演示中');
    await expect(first.pairRemoteServer('https://invalid.example', 'demo')).rejects.toThrow('未执行');
    await expect(first.resetLocalState()).rejects.toThrow('未执行');
    const fresh = createTourClient('privacy');
    expect(await fresh.getPrivacyMode()).toBe(false);
    expect((await fresh.getSnapshot())?.policy.dailyLimitMinutes).toBe(initial.policy.dailyLimitMinutes);
    expect((await fresh.getSnapshot())?.sessions.length).toBe(initial.sessions.length);
    expect((await first.getSnapshot())?.sessions.length).toBe(initial.sessions.length + 1);
  });

  it('申请支持补充、部分批准、重试去重和额度耗尽', async () => {
    const client = createTourClient('requests');
    const request = client.guardianRequest!;
    const input = { action: 'submit', app: 'bilibili', minutes: 30, id: 'demo', reason: '学习' };
    expect((await request(input)).history[0].decision).toBe('need_info');
    const result = await request({ ...input, action: 'supplement', reason: '查阅公开课字幕' });
    expect(result.history[0]).toMatchObject({ decision: 'partial', minutes: 20 });
    expect((await request(input)).remaining).toBe(0);
    expect((await client.getSnapshot())?.tempGrants).toHaveLength(1);
    expect((await request({ ...input, id: 'other', reason: '查阅公开课字幕' })).history[0].decision).toBe('denied');
  });

  it('配对、授权、撤销和目标历史使用独立实例', async () => {
    const manage = createTourClient('companion').manageCompanions!;
    const { pending } = await manage({ action: 'invite' });
    const id = pending[0].id;
    expect((await manage({ action: 'approve', id })).active[0].goals).toBe(true);
    expect((await manage({ action: 'disable_emergency', id })).active[0].emergency).toBe(false);
    const upgrade = await manage({ action: 'upgrade_prompt', id });
    expect(upgrade.prompt).toContain('预览示例');
    expect(upgrade.active[0].emergency).toBe(false);
    expect((await manage({ action: 'disable_goals', id })).active[0].goals).toBe(false);
    expect((await manage({ action: 'revoke', id })).active).toHaveLength(0);
    const sync = createTourClient('sync').manageCompanions!;
    const { goalBatch } = await sync({ action: 'list' });
    const state = migrateGoals([], Date.now());
    updateGoals(state, { type: 'receive', batch: goalBatch! }, Date.now());
    expect(activeTasks(state)[0].name).toContain('精听 2 段');
    expect(state.goals[0].versions).toHaveLength(2);
    expect((await sync({ action: 'ack_goals' })).goalBatch).toBeUndefined();
  });

  it('提案要确认后才改变示例额度，拒绝时保持原值', async () => {
    for (const accept of [false, true]) {
      const client = createTourClient('ruleCollab');
      const request = client.guardianRequest!;
      const { ruleProposals } = await request({ action: 'overview' });
      await request({ action: accept ? 'approve_rules' : 'dismiss_rules', id: ruleProposals![0].id });
      expect((await client.getSnapshot())?.policy.appGroups[0].minutes).toBe(accept ? 20 : 30);
    }
  });

  it('只有打开自动检测才投递应用变动，忽略后清空', async () => {
    const client = createTourClient('appDetect');
    const listener = vi.fn();
    const stop = client.onAppChanges!(listener);
    expect(listener).not.toHaveBeenCalled();
    await client.setAutoDetectAppChanges!(true);
    expect(listener.mock.calls[0][0][0].process).toBe('steam');
    await client.dismissAppChanges!();
    expect(listener).toHaveBeenLastCalledWith([]);
    stop();
  });

  it('专注回顾演示提供近 7 天示例用量，其他演示不携带用量数据', async () => {
    const now = Date.now();
    const runtime = await createTourClient('review').getRuntimeStatus();
    const today = new Date(now).toLocaleDateString('sv-SE');
    expect(runtime.usageDays?.[today]?.Code).toBeGreaterThan(0);
    expect(Object.keys(runtime.usageDays ?? {})).toHaveLength(7);
    expect((await createTourClient('privacy').getRuntimeStatus()).usageDays).toBeUndefined();
  });

  it('专注预期方法使用模拟前台 code，命中预期且不发起真实请求', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    try {
      const client = createTourClient('focusExpect');
      const initial = (await client.getSnapshot())!;
      expect(initial.goalExpectationCredentials).toMatchObject([{
        goalId: TOUR_FOCUS_EXPECT_GOAL_ID, apps: ['code'], domains: ['mooc.example'],
      }]);
      expect(initial.policy.appGroups).toContainEqual(expect.objectContaining({
        id: 'study', label: '学习工具', apps: ['code', 'obsidian'],
      }));
      expect(initial.policy.patterns).toEqual(expect.arrayContaining(['code', 'obsidian']));
      expect(initial.policy.allowed).not.toContain('code');
      expect(initial.policy.allowed).not.toContain('obsidian');
      expect(typeof client.setFocusExpectation).toBe('function');
      expect(typeof client.getFocusState).toBe('function');
      expect(typeof client.onFocusEvent).toBe('function');
      expect((await client.getFocusState!()).state).toBe('inactive');
      const events: FocusPresenceEvent[] = [];
      const stop = client.onFocusEvent!((event) => events.push(event));
      const snapshot = await client.setFocusExpectation!({ processes: ['code'], domains: ['mooc.example'] });
      expect(snapshot).toMatchObject({ state: 'match', systemPaused: false, token: 1 });
      expect(await client.getFocusState!()).toMatchObject({ state: 'match', systemPaused: false });
      expect(events).toContainEqual(expect.objectContaining({ kind: 'state', state: 'match', token: 1 }));
      stop();
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('tour 专注预期支持仅域名预期偏离与取消订阅', async () => {
    const client = createTourClient('focusExpect');
    const events: FocusPresenceEvent[] = [];
    const stop = client.onFocusEvent!((event) => events.push(event));
    // 模拟前台是 VS Code（code，无域名）：只设置预期网站时判定为偏离应用。
    const snapshot = await client.setFocusExpectation!({ processes: [], domains: ['mooc.example'] });
    expect(snapshot).toMatchObject({ state: 'offTargetPending', detail: 'app', systemPaused: false, token: 1 });
    expect(await client.getFocusState!()).toMatchObject({ state: 'offTargetPending', detail: 'app', token: 1 });
    expect(events.at(-1)).toMatchObject({ kind: 'state', state: 'offTargetPending', detail: 'app', token: 1 });
    stop();
    const before = events.length;
    const matched = await client.setFocusExpectation!({ processes: ['code'], domains: ['mooc.example'] });
    expect(matched).toMatchObject({ state: 'match', token: 2 });
    expect(events).toHaveLength(before);
    expect(await client.getFocusState!()).toMatchObject({ state: 'match', token: 2 });
  });

  it('取消应急不会被过期的倒计时重新放行', async () => {
    vi.useFakeTimers();
    try {
      const client = createTourClient('emergency');
      await client.startEmergency('示例', 'example.org');
      await client.cancelEmergency();
      vi.advanceTimersByTime(5000);
      expect((await client.getSnapshot())?.emergency.phase).toBe('idle');
      await client.startEmergency('示例', 'example.org');
      vi.advanceTimersByTime(5000);
      expect((await client.getSnapshot())?.emergency.phase).toBe('auto_released');
    } finally {
      vi.useRealTimers();
    }
  });
});
