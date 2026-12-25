import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Activity, Clock, Compass, Inbox, LifeBuoy, Settings } from 'lucide-react';
import { Orbit } from './Orbit';
import { GuardianOrbit } from './Workbench';
import { OnboardingWizard } from './OnboardingWizard';
import { CountdownClock } from './CountdownClock';
import { GuardianRequests } from './GuardianRequests';
import { RuleInbox } from './RuleInbox';
import { ReviewView } from './ReviewView';
import { createEmptyPolicy } from '../engine/policy';
import { freshTimer } from '../engine/focusTimer';

beforeEach(() => {
  vi.stubGlobal('window', {});
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function readProjectFile(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

describe('UI/UX 设计系统与基础控件契约', () => {
  it('main.tsx 在基础样式之后引入独立设计系统样式表', () => {
    const main = readProjectFile('../main.tsx');
    const appIdx = main.indexOf("./styles/app.css");
    const workbenchIdx = main.indexOf("./styles/workbench.css");
    const interactionsIdx = main.indexOf("./styles/interactions.css");
    const dsIdx = main.indexOf("./styles/design-system.css");
    expect(appIdx).toBeGreaterThan(-1);
    expect(workbenchIdx).toBeGreaterThan(-1);
    expect(interactionsIdx).toBeGreaterThan(-1);
    expect(dsIdx).toBeGreaterThan(interactionsIdx);
  });

  it('theme.css 定义统一的焦点环与浮层表面 Token', () => {
    const theme = readProjectFile('../../extension/theme.css');
    expect(theme).toContain('--focus-ring:');
    expect(theme).toContain('--surface-elevated:');
    expect(theme).toContain('--glass-surface:');
  });

  it('design-system.css 提供无障碍定制开关、复选框、下拉框与动效降级', () => {
    const ds = readProjectFile('../styles/design-system.css');
    expect(ds).toContain('input.switch-input[type="checkbox"]');
    expect(ds).toContain('select.text-input');
    expect(ds).toContain('prefers-reduced-motion: reduce');
  });
});

describe('悬浮球与收拢顶部导航栏', () => {
  it('收拢导航保持 DOM 与 data-tour 顺序，并用 --dock-side/--dock-slot 维持左到右自然顺序', () => {
    const html = renderToStaticMarkup(createElement(Orbit, {
      panel: true,
      active: 0,
      onBack: () => {},
      status: '守护中',
      actions: [
        ['今日专注', '25:00', Clock, () => {}],
        ['申请与记录', '1 条待补充', Inbox, () => {}, true],
        ['守护规则', '1 条待确认', Compass, () => {}, true],
        ['专注回顾', '52 分钟', Activity, () => {}],
        ['紧急恢复', '应急放行', LifeBuoy, () => {}],
        ['偏好设置', '助手与外观', Settings, () => {}],
      ] as any,
    }));
    expect(html).toContain('data-tour="orbit-action-0"');
    expect(html).toContain('data-tour="orbit-action-5"');
    expect(html).toContain('--dock-side:-1;--dock-slot:3');
    expect(html).toContain('--dock-side:-1;--dock-slot:2');
    expect(html).toContain('--dock-side:-1;--dock-slot:1');
    expect(html).toContain('--dock-side:1;--dock-slot:1');
    expect(html).toContain('--dock-side:1;--dock-slot:2');
    expect(html).toContain('--dock-side:1;--dock-slot:3');
    expect(html).toContain('class="satellite-badge"');
  });

  it('右上工具栏提供一键日/夜主题切换入口', () => {
    const baseProps = {
      openQuota: () => {},
      openUpdates: () => {},
      page: 'today' as const,
      go: () => {},
      local: true,
      needsSetup: false,
      runtime: {
        isDesktop: false,
        connectionMode: 'local' as const,
        serverUrl: 'http://127.0.0.1:47820',
        paired: true,
        serverOnline: true,
        relayConnected: false,
        agentOnline: true,
        agentTyping: false,
        agentActivity: '',
        authorityMode: 'server' as const,
        dpapiProtected: false,
        signatureValid: true,
        watcherReady: true,
        extensionConnected: false,
        launchOnBoot: false,
        privacyMode: false,
        hasBridgeToken: false,
        activeProcess: '',
        activeWindowTitle: '',
        extensionPath: 'extension/',
      },
      settings: () => {},
      explore: () => {},
      rescue: () => {},
      theme: () => {},
      timer: freshTimer('focus'),
      actOnTimer: () => {},
      clock: '25:00',
      pending: 0,
      modal: false,
      desk: {
        data: undefined,
        peers: undefined,
        selection: { app: '', key: '' },
        choose: () => {},
        refresh: async () => {},
        run: async () => {},
        busy: false,
        failure: '',
        drafts: { current: new Map() },
      } as any,
      config: createEmptyPolicy('外部助手'),
      focus: 30,
      rounds: 2,
      goalUnread: false,
      tasks: 1,
      emergency: false,
      connected: true,
      progress: 0.4,
    };
    const dayHtml = renderToStaticMarkup(createElement(GuardianOrbit, { ...baseProps, night: false }));
    const nightHtml = renderToStaticMarkup(createElement(GuardianOrbit, { ...baseProps, night: true }));
    expect(dayHtml).toContain('aria-label="切换到夜间模式"');
    expect(nightHtml).toContain('aria-label="切换到日间模式"');
    expect(dayHtml).toContain('class="finder-search-bar"');
    expect(dayHtml).toContain('class="finder-group-title"');
    expect(dayHtml).toContain('页面导航');
    expect(dayHtml).toContain('快捷操作');
  });
});

describe('首次引导第 2 步总览', () => {
  it('展示即将生效的初始规则总览并保持既有文案与边界', () => {
    const html = renderToStaticMarkup(createElement(OnboardingWizard, {
      runtime: {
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
      },
      snapshot: null,
      initialStep: 2,
      onConnectLocal: async () => {},
      onFinish: () => {},
      onCompleteOnboarding: async () => {},
    }));
    expect(html).toContain('立即开始守护');
    expect(html).toContain('onboarding-summary-grid');
    expect(html).toContain('专注学习');
    expect(html).toContain('30 分钟');
    expect(html).toContain('暂缓网站');
    expect(html).not.toContain('云端 API');
    expect(html).not.toContain('允许附图审核');
  });
});

describe('今日专注倒计时可发现性', () => {
  it('可编辑态提供清晰提示且不向 .ag-time 注入额外文本，不可编辑态隐藏按钮', () => {
    const editableHtml = renderToStaticMarkup(createElement(CountdownClock, {
      mode: 'focus',
      seconds: 1500,
      editable: true,
      onSave: () => {},
      onSetDeadline: () => {},
    }));
    expect(editableHtml).toContain('data-editable="true"');
    expect(editableHtml).toContain('data-tour="timer-edit"');
    expect(editableHtml).toContain('title="点击数字调整时长"');
    const plainText = editableHtml.replace(/<[^>]+>/g, '');
    expect(plainText).toBe('25:00');

    const lockedHtml = renderToStaticMarkup(createElement(CountdownClock, {
      mode: 'focus',
      seconds: 1500,
      editable: false,
      onSave: () => {},
      onSetDeadline: () => {},
    }));
    expect(lockedHtml).not.toContain('ag-time-edit');
    expect(lockedHtml).not.toContain('data-editable="true"');
  });
});

describe('申请与审批记录工作台', () => {
  it('列表展示草稿徽标与状态胶囊，详情采用时间线卡片并保留受限应用原生 select', () => {
    const now = Date.now();
    const policy = createEmptyPolicy('外部助手');
    policy.blockedApps = ['steam', 'discord'];
    const runtime = {
      isDesktop: true,
      connectionMode: 'local' as const,
      serverUrl: 'http://127.0.0.1:47820',
      paired: true,
      serverOnline: true,
      relayConnected: false,
      agentOnline: true,
      agentTyping: false,
      agentActivity: '',
      authorityMode: 'server' as const,
      dpapiProtected: false,
      signatureValid: true,
      watcherReady: true,
      extensionConnected: false,
      launchOnBoot: false,
      privacyMode: false,
      hasBridgeToken: false,
      activeProcess: '',
      activeWindowTitle: '',
      extensionPath: 'extension/',
    };
    const drafts = new Map([['new:steam', { id: 'd1', preset: '15', custom: '', reason: '临时测试' }]]);
    const row = {
      key: 'row-0',
      id: 'ex-0',
      app: 'discord',
      decision: 'need_info' as const,
      minutes: 0,
      requested: 15,
      reason: '请补充具体任务。',
      own: true,
      source: '本设备',
      availableChars: 179,
      createdAt: now - 60_000,
      decidedAt: now - 55_000,
      expires: now + 240_000,
    };
    const detailHtml = renderToStaticMarkup(createElement(GuardianRequests, {
      policy,
      runtime,
      grants: [],
      desk: {
        data: { remaining: 18, daily: 30, fresh: true, background: true, history: [row] },
        peers: undefined,
        selection: { app: '', key: 'row-0' },
        choose: () => {},
        refresh: async () => {},
        run: async () => {},
        busy: false,
        failure: '',
        drafts: { current: drafts },
      } as any,
    }));
    expect(detailHtml).toContain('class="desk-draft-tag"');
    expect(detailHtml).toContain('class="desk-status-pill"');
    expect(detailHtml).toContain('class="record-detail-head"');
    expect(detailHtml).toContain('class="record-timeline"');

    const newReqHtml = renderToStaticMarkup(createElement(GuardianRequests, {
      policy,
      runtime,
      grants: [],
      desk: {
        data: { remaining: 18, daily: 30, fresh: true, background: true, history: [row] },
        peers: undefined,
        selection: { app: 'steam', key: '' },
        choose: () => {},
        refresh: async () => {},
        run: async () => {},
        busy: false,
        failure: '',
        drafts: { current: drafts },
      } as any,
    }));
    expect(newReqHtml).toContain('id="guardian-target"');
    expect(newReqHtml).toContain('aria-label="受限应用或网站"');
    expect(newReqHtml).toContain('提交申请');
  });
});

describe('守护规则协作条双态展示', () => {
  it('无待签提案时呈紧凑静默态，有待签提案时直接展开提案卡', () => {
    const now = Date.now();
    const quietHtml = renderToStaticMarkup(createElement(RuleInbox, {
      desk: {
        data: { remaining: 18, daily: 30, fresh: true, background: true, history: [], rulePartners: [{ id: 'p1', name: 'Muse' }], ruleProposals: [] },
        peers: undefined,
        selection: { app: '', key: '' },
        choose: () => {},
        refresh: async () => {},
        run: async () => {},
        busy: false,
        failure: '',
        drafts: { current: new Map() },
      } as any,
      copy: async () => {},
      hasDraft: false,
      now,
    }));
    expect(quietHtml).toContain('data-pending="false"');

    const pendingHtml = renderToStaticMarkup(createElement(RuleInbox, {
      desk: {
        data: {
          remaining: 18, daily: 30, fresh: true, background: true, history: [],
          rulePartners: [{ id: 'p1', name: 'Muse' }],
          ruleProposals: [{
            id: 'prop-1', peerId: 'p1', name: 'Muse', from: 'agent', revision: 1,
            reason: '给晚间阅读留一点时间。', changes: ['共享额度（分钟） · 30 → 45'],
            status: 'pending', expires: now + 600_000,
          }],
        },
        peers: undefined,
        selection: { app: '', key: '' },
        choose: () => {},
        refresh: async () => {},
        run: async () => {},
        busy: false,
        failure: '',
        drafts: { current: new Map() },
      } as any,
      copy: async () => {},
      hasDraft: false,
      now,
    }));
    expect(pendingHtml).toContain('data-pending="true"');
    expect(pendingHtml).toContain('提出了修改');
    expect(pendingHtml).toContain('同意并应用');
    expect(pendingHtml).toContain('拒绝');
  });
});

describe('专注回顾图表与动态筛选', () => {
  it('保留 28 天热力图格子并展示强度图例、KPI 卡片与动态分类筛选', () => {
    const html = renderToStaticMarkup(createElement(ReviewView, {
      runtime: {
        isDesktop: false,
        connectionMode: 'local',
        serverUrl: 'http://127.0.0.1:47820',
        paired: true,
        serverOnline: true,
        relayConnected: false,
        agentOnline: true,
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
      },
      config: createEmptyPolicy('外部助手'),
      sessions: [{ id: 's1', date: '2026-12-25', minutes: 45, taskName: '写方案', completedAt: Date.now() }],
      auditLog: [
        { id: 'a1', timestamp: Date.now(), kind: 'focus', title: '完成专注轮次', detail: '45 分钟' },
        { id: 'a2', timestamp: Date.now(), kind: 'sign', title: '更新夜间宵禁规则', detail: '23:30–06:30' },
      ],
      stats: { todayFocusMinutes: 45, todayRounds: 2, blockedAttemptsToday: 3, streakDays: 5, trustScore: 98 },
      nowMs: new Date('2026-12-25T12:00:00').getTime(),
    }));
    expect((html.match(/class="heat-cell/g) || []).length).toBe(28);
    expect(html).toContain('class="heatmap-legend"');
    expect(html).toContain('class="review-metric"');
    expect(html).toContain('class="audit-filter-bar"');
    expect(html).toContain('全部');
    expect(html).toContain('专注');
    expect(html).toContain('守护');
    expect(html).toContain('规则');
  });
});
