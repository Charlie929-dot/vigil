import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { GoalChanges } from './GoalChanges';
import { ReviewView } from './ReviewView';
import { migrateGoals, updateGoals } from '../engine/goals';
import type { DesktopRuntimeStatus, PolicyConfig } from '../types';

const now = new Date(2026, 11, 31, 15, 0, 0).getTime();

const minRuntime: DesktopRuntimeStatus = {
  isDesktop: false,
  connectionMode: 'local',
  serverUrl: '',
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
  activeProcess: '',
  activeWindowTitle: '',
  extensionPath: '',
};

const minConfig: PolicyConfig = {
  presetName: 'default',
  agentName: '助手',
  mode: 'blacklist',
  patterns: [],
  allowed: [],
  allowedTitles: [],
  allowedDomains: [],
  blockedDomains: [],
  allowedFrameDomains: [],
  dailyLimitMinutes: 60,
  legacyUsedMinutes: 0,
  graceMinutes: 5,
  gracePerDay: 2,
  graceUsedToday: 0,
  warnSeconds: 30,
  alertMinutes: 5,
  curfew: { enabled: false, weekdayStart: '23:00', weekendStart: '23:30', end: '07:00' },
  appGroups: [],
  title: '',
  message: '',
};

describe('目标与专注时长展示', () => {
  it('GoalChanges 历史弹窗展示实时累计投入与关联专注轮次', () => {
    const state = migrateGoals([{ id: 'g1', name: '写设计稿', done: false, createdAt: now - 5000 }], now);
    updateGoals(state, {
      type: 'tree',
      op: 'round',
      roundId: 'r1',
      startedAt: now - 1500_000,
      seconds: 1500,
      ids: ['g1'],
      credits: new Map([['g1', 1500]]),
      name: '写设计稿',
    }, now);

    const html = renderToStaticMarkup(createElement(GoalChanges, {
      goals: { state, dispatch: async () => true, error: '' },
      panel: { kind: 'history', id: 'g1' },
      show: () => {},
      liveGoalTotals: new Map([['g1', 1560]]),
      activeRoundGoalIds: new Set(['g1']),
    }));

    expect(html).toContain('专注投入');
    expect(html).toContain('26 分钟');
    expect(html).toContain('专注中');
    expect(html).toContain('25 分钟');
  });

  it('ReviewView 展示目标投入分布并反映目标改名后的最新名称', () => {
    const state = migrateGoals([{ id: 'g1', name: '旧标题', done: false, createdAt: now - 5000 }], now);
    updateGoals(state, {
      type: 'tree',
      op: 'round',
      roundId: 'r1',
      startedAt: now - 1200_000,
      seconds: 1200,
      ids: ['g1'],
      credits: new Map([['g1', 1200]]),
      name: '旧标题',
    }, now);
    updateGoals(state, { type: 'tree', op: 'edit', ids: ['g1'], patch: { name: '新标题' } }, now + 1000);

    const html = renderToStaticMarkup(createElement(ReviewView, {
      runtime: minRuntime,
      config: minConfig,
      sessions: [{ id: 's1', date: '2026-12-31', minutes: 20, taskName: '旧标题', completedAt: now, goalIds: ['g1'] }],
      goalsState: state,
      auditLog: [],
      stats: { todayFocusMinutes: 20, todayRounds: 1, streakDays: 1, trustScore: 100, blockedAttemptsToday: 0 },
      nowMs: now + 2000,
    }));

    expect(html).toContain('目标投入分布');
    expect(html).toContain('新标题');
    expect(html).toContain('20 分钟 · 1 轮');
  });
});
