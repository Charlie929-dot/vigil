import type {
  CompanionStatus,
  DesktopRuntimeStatus,
  DetectedAppInfo,
  FocusSessionRecord,
  GuardianOverview,
  LocalGuardianConfig,
  TempGrant,
  VerifiedServerSnapshot,
  VisibleWindowInfo,
} from '../types';
import type { DevTaskInput } from './devDesktopBridge';
import { localDay } from './goalDays';
import { createPolicyFromPreset } from './policy';
import { clone, DEFAULT_EMERGENCY, type DevSimInjection } from './devSimSchema';
import { simulatedGoalExpectationCredential } from './devSimCredentials';
import { GUARDIAN_TEMP_MAX_MINUTES } from '../../server/limits.js';

export const DEV_PRESET_EXPECTATION_GOAL_ID = 'dev-goal-listening';

export const DEV_PRESETS = [
  { id: 'workday', title: '完整工作日', desc: '排期、重复提醒、微步骤、待安排与归档、助手提案、设备和四周回顾' },
  { id: 'daily', title: '日常专注', desc: '已有目标、专注记录、应用额度与审批记录' },
  { id: 'assistant', title: '外部助手', desc: '连接助手、同步目标、规则提案与审批历史' },
  { id: 'localGuardian', title: '本机守护者', desc: '内部审批记录与补报追问，不依赖外部助手' },
  { id: 'emergency', title: '应急与夜间', desc: '夜间主题与全局应急放行生效中' },
  { id: 'faults', title: '服务异常', desc: '断网、验签与执行器未就绪的故障状态' },
  { id: 'fresh', title: '首次使用', desc: '清空演示数据并回到初始引导' },
] as const;

export type DevPresetId = (typeof DEV_PRESETS)[number]['id'];


export const DEFAULT_RUNTIME_OVERRIDES: Partial<DesktopRuntimeStatus> = {
  isDesktop: true,
  watcherReady: true,
  hasBridgeToken: true,
  autoDetectAppChanges: true,
};

export const DEFAULT_WINDOWS: VisibleWindowInfo[] = [
  { hwnd: 101, pid: 2200, process: 'code', title: 'VIGIL — src/App.tsx' },
  { hwnd: 102, pid: 3310, process: 'chrome', title: 'MDN Web Docs — 前端文档' },
  { hwnd: 103, pid: 4420, process: 'bilibili', title: '哔哩哔哩 · 动态首页' },
];

export const DEFAULT_INSTALLED_APPS: DetectedAppInfo[] = [
  { process: 'code', label: 'VS Code', source: 'installed', sources: ['installed', 'running'] },
  { process: 'chrome', label: 'Chrome', source: 'installed', sources: ['installed', 'running'] },
  { process: 'msedge', label: 'Edge', source: 'installed' },
  { process: 'bilibili', label: '哔哩哔哩', source: 'installed', sources: ['installed', 'running'] },
  { process: 'douyin', label: '抖音', source: 'installed' },
  { process: 'steam', label: 'Steam', source: 'installed' },
  { process: 'epicgameslauncher', label: 'Epic Games', source: 'installed' },
  { process: 'figma', label: 'Figma', source: 'installed' },
  { process: 'spotify', label: 'Spotify', source: 'installed' },
  { process: 'wechat', label: '微信', source: 'installed' },
  { process: 'obsidian', label: 'Obsidian', source: 'installed' },
  { process: 'notion', label: 'Notion', source: 'installed' },
];

export const DEFAULT_LOCAL_GUARDIAN: LocalGuardianConfig = {
  enabled: true,
  dailyMinutes: 45,
  backgroundService: false,
  companionEnabled: true,
  companionPort: 47829,
};



export interface SimDesk {
  data: GuardianOverview;
  patches: Map<string, Partial<VerifiedServerSnapshot['policy']>>;
}

export function defaultDesk(): SimDesk {
  return {
    data: {
      fresh: true, daily: 45, remaining: 45, unlimited: false, maxMinutes: GUARDIAN_TEMP_MAX_MINUTES,
      history: [], ruleProposals: [], rulePartners: [],
    },
    patches: new Map(),
  };
}


export function countTasks(tasks: DevTaskInput[]): number {
  return tasks.reduce((sum, task) => sum + 1 + (typeof task === 'string' ? 0 : countTasks(task.children ?? [])), 0);
}

export function buildPresetInjection(id: Exclude<DevPresetId, 'fresh'>, now = Date.now()): DevSimInjection {
  if (id === 'workday') return buildWorkday(now, buildPresetInjection('assistant', now));
  const daily = buildDailyFixture(now);
  if (id === 'daily') return daily;
  if (id === 'faults') {
    return {
      ...daily,
      runtime: {
        isDesktop: true,
        watcherReady: false,
        serverOnline: false,
        signatureValid: false,
        extensionConnected: false,
        agentOnline: false,
        agentTyping: false,
        hasBridgeToken: true,
        autoDetectAppChanges: true,
      },
    };
  }
  if (id === 'emergency') {
    return {
      ...daily,
      theme: 'night',
      runtime: { ...daily.runtime, agentOnline: true },
      snapshot: {
        ...daily.snapshot,
        emergency: {
          phase: 'approved', target: '*', requestId: 'EMG-DEV',
          startedAt: now - 120000, waitEndsAt: now - 60000, releaseEndsAt: now + 30 * 60000,
          reason: '突发紧急事务 · 示例放行', decidedBy: 'guardian',
        },
      },
    };
  }
  const assistant = id === 'assistant';
  const dailySnapshot = daily.snapshot!;
  const peer = {
    id: 'study', name: '学习助手', upgradeAvailable: true, goals: true, goalScope: 'all' as const, rules: true, emergency: true,
    lastSeen: now - 500, reportedRoute: 'loopback' as const,
  };
  const baseCompanion = {
    enabled: true,
    localUrl: 'http://127.0.0.1:47829',
    relay: {
      phase: 'off' as const, demo: true, address: 'relay.example', expiry: now + 14 * 86400000,
      fingerprint: '示例助手指纹', hostFingerprint: '示例主机指纹',
    },
    pending: [] as CompanionStatus['pending'],
  };
  if (assistant) {
    return {
      ...daily,
      runtime: { ...daily.runtime, agentOnline: true, agentTyping: false },
      companion: { ...baseCompanion, active: [peer] },
      snapshot: {
        ...dailySnapshot,
        agentBrain: {
          ...dailySnapshot.agentBrain,
          mode: 'mcp_inbox',
          relayOnline: true,
          lastAgentSeenAt: now - 12000,
        },
        messages: [
          { id: 'dev-assistant-1', role: 'user', text: '帮我把今晚的娱乐时间减少一些，并提醒我复习单词。', timestamp: now - 240000, receipt: 'delivered' },
          { id: 'dev-assistant-2', role: 'guardian', text: '已收到。学习助手已配对，并提交了规则提案与今日目标。', timestamp: now - 230000, receipt: 'seen' },
        ],
      },
      desk: {
        daily: 45,
        remaining: 25,
        fresh: true,
        history: dailyDeskHistory(now),
        ruleProposals: [
          {
            id: 'dev-rule-proposal', peerId: 'study', name: '学习助手', from: 'agent', revision: 3,
            changes: ['「影音放松」每日 30 分钟 → 20 分钟'],
            reason: '考试周减少短视频时间', expires: now + 15 * 60000, status: 'pending',
          },
        ],
      },
    };
  }
  // Local guardian preset.
  return {
    ...daily,
    runtime: { ...daily.runtime, agentOnline: true },
    companion: { ...baseCompanion, active: [] },
    snapshot: {
      ...dailySnapshot,
      agentBrain: {
        ...dailySnapshot.agentBrain,
        mode: 'mcp_inbox',
        localGuardian: true,
        relayOnline: false,
        lastAgentSeenAt: now - 60000,
      },
    },
    desk: {
      daily: 45,
      remaining: 35,
      fresh: true,
      history: dailyDeskHistory(now),
      ruleProposals: [],
    },
  };
}

function buildWorkday(now: number, base: DevSimInjection): DevSimInjection {
  const at = (offset: number, hour: number, minute = 0) => {
    const d = new Date(now);
    d.setDate(d.getDate() + offset);
    return d.setHours(hour, minute, 0, 0);
  };
  const sessions: FocusSessionRecord[] = [];
  const subjects = ['整理访谈笔记', '复习英语听力', '编写项目周报', '核对调研数据'];
  for (let day = 27; day >= 0; day--) {
    if (day % 7 === 5) continue;
    for (let n = 0; n < 1 + (day * 3 + 2) % 5; n++) {
      const completedAt = at(-day, 9 + n * 2, 30);
      if (completedAt > now) continue;
      sessions.push({ id: `dev-focus-${day}-${n}`, date: localDay(completedAt),
        minutes: [25, 40, 15, 30][n % 4], completedAt, taskName: subjects[(day + n) % subjects.length] });
    }
  }
  return {
    ...base,
    tasks: [
      { id: DEV_PRESET_EXPECTATION_GOAL_ID, name: '完成英语听力练习', note: '先听第 3 段，标出漏听的关键词，再核对原文。',
        expectedApps: ['code'], expectedDomains: ['mooc.example'], plan: at(0, 9), planEnd: at(0, 9, 30), repeat: 'daily', remind: [10, 0] },
      { name: '整理访谈笔记', ordered: true, note: '按访谈主题归类，保留受访者原话。',
        children: ['提炼三个发现', { name: '核对原始记录', done: true }, { name: '整理反馈', children: ['归类意见', '标注优先级'] }] },
      { name: '核对调研数据', plan: at(0, 14), planEnd: at(0, 14, 45), remind: [15, 0],
        expectedApps: ['excel'], expectedDomains: ['docs.example'] },
      { name: '准备明日评审', plannedDay: localDay(now, 1), note: '整理待确认的问题和备选方案。' },
      { name: '编写项目周报', plan: at(1, 16), planEnd: at(1, 16, 40), repeat: 'weekly', remind: [10] },
      { name: '梳理下周阅读清单', backlog: true, children: ['筛选资料', '预估阅读时间'] },
      { name: '归档上周会议纪要', done: true, note: '已核对负责人和截止时间。' },
    ],
    appChanges: [
      { id: 'dev-installed-figma', kind: 'installed', process: 'figma', label: 'Figma', source: 'installed', detectedAt: now - 120000 },
      { id: 'dev-removed-player', kind: 'uninstalled', process: 'oldplayer', label: '旧版播放器', source: 'installed', detectedAt: now - 240000 },
    ],
    companion: {
      ...base.companion,
      pending: [{ id: 'dev-reading', name: '阅读助手', code: '416208', expires: now + 600000, status: 'pending' }],
    },
    desk: {
      ...base.desk,
      history: [
        { key: 'dev-req-info', source: '本设备', id: 'req-info', kind: 'domain', app: 'example.org', requested: 15,
          minutes: 0, createdAt: now - 60000, decidedAt: now - 30000, expires: now + 900000,
          confirmExpiresAt: now + 900000, decision: 'need_info', question: '需要查阅哪份资料？',
          reason: '请补充具体用途', own: true, error: false, availableChars: 180 },
        ...dailyDeskHistory(now),
        { key: 'dev-req-approved', source: '本设备', id: 'req-approved', kind: 'app', app: 'steam', requested: 10,
          minutes: 10, createdAt: now - 86400000, decidedAt: now - 86340000, expires: now - 85000000,
          decision: 'approved', reason: '已完成当日计划', own: true, error: false, availableChars: 180 },
      ],
    },
    snapshot: {
      ...base.snapshot, sessions,
      auditLog: [
        { id: 'dev-work-recovered', timestamp: now - 360000, kind: 'recovery', title: '守护服务已恢复', detail: '本机执行器已重新连接' },
        { id: 'dev-work-emergency', timestamp: now - 720000, kind: 'emergency', title: '紧急恢复结束', detail: '已恢复日常规则' },
        { id: 'dev-work-group', timestamp: now - 1200000, kind: 'group_edit', title: '调整应用分组', detail: '将 Steam 加入晚间游戏' },
        ...(base.snapshot?.auditLog ?? []),
      ],
    },
  };
}

function dailyDeskHistory(now: number): GuardianOverview['history'] {
  return [
    {
      key: 'dev-history-1', source: '本设备', id: 'req-1001', kind: 'app', app: 'bilibili',
      requested: 30, minutes: 20, createdAt: now - 3600000, decidedAt: now - 3540000,
      expires: now + 7200000, decision: 'partial', reason: '按今日剩余额度批准', own: true, error: false,
      availableChars: 180, grantId: 'dev-grant-seed', grantUntil: now + 1200000,
      issuedAt: now - 3540000, observedSeconds: 95,
    },
    {
      key: 'dev-history-2', source: '本设备', id: 'req-1002', kind: 'domain', app: 'example.org',
      requested: 15, minutes: 0, createdAt: now - 7200000, decidedAt: now - 7150000,
      expires: now + 3600000, decision: 'denied', reason: '今日额度已用完', own: true, error: false,
      availableChars: 180,
    },
  ];
}

function buildDailyFixture(now: number): DevSimInjection {
  const policy = createPolicyFromPreset('focus_study', '外部助手', {
    dailyLimitMinutes: 60,
    allowedDomains: ['developer.mozilla.org', 'github.com', 'docs.python.org'],
    blockedDomains: ['bilibili.com', 'douyin.com', 'zhihu.com', 'weibo.com', 'youtube.com', 'mooc.example'],
  });
  policy.appGroups = [
    {
      id: 'video', label: '影音放松', apps: ['bilibili', 'douyin'], start: '12:00', end: '22:30',
      minutes: 30, usedMinutes: 18, color: '#C85A32',
    },
    {
      id: 'games', label: '晚间游戏', apps: ['steam', 'epicgameslauncher'], start: '19:00', end: '22:30',
      minutes: 45, usedMinutes: 12, color: '#427c72',
    },
    {
      id: 'agents', label: 'AI 助手', apps: ['codex', 'claude', 'cursor'], start: '00:00', end: '00:00',
      minutes: 30, usedMinutes: 6, color: '#7D5BA6',
    },
  ];
  policy.curfew = { enabled: true, weekdayStart: '23:30', weekendStart: '00:30', end: '07:00' };
  const tasks = ['整理访谈笔记', '复习英语听力', '完善项目演示稿'];
  const sessions: FocusSessionRecord[] = [];
  for (let day = 9; day >= 0; day--) {
    const date = new Date(now);
    date.setDate(date.getDate() - day);
    const dateStr = date.toLocaleDateString('sv-SE');
    const rounds = day === 0 ? 2 : 1 + ((day + 1) % 3);
    for (let i = 0; i < rounds; i++) {
      sessions.push({
        id: `dev-session-${day}-${i}`,
        date: dateStr,
        minutes: i === 0 ? 25 : 20,
        taskName: tasks[(day + i) % tasks.length],
        completedAt: day === 0 ? now - (i + 1) * 1200000 : date.getTime() - i * 3600000,
      });
    }
  }
  const grant: TempGrant = {
    id: 'dev-grant-seed', kind: 'app', targets: ['bilibili'], expiresAt: now + 1200000,
    token: '', signature: '',
  };
  const expectationCredential = simulatedGoalExpectationCredential(
    DEV_PRESET_EXPECTATION_GOAL_ID,
    ['code'],
    ['mooc.example'],
  );
  return {
    theme: 'day',
    runtime: {
      isDesktop: true,
      watcherReady: true,
      serverOnline: true,
      signatureValid: true,
      extensionConnected: true,
      agentOnline: true,
      agentTyping: false,
      privacyMode: false,
      launchOnBoot: false,
      autoDetectAppChanges: true,
      hasBridgeToken: true,
    },
    windows: clone(DEFAULT_WINDOWS),
    installedApps: clone(DEFAULT_INSTALLED_APPS),
    appChanges: [],
    companion: {
      enabled: true,
      localUrl: 'http://127.0.0.1:47829',
      relay: {
        phase: 'off', demo: true, address: 'relay.example', expiry: now + 14 * 86400000,
        fingerprint: '示例助手指纹', hostFingerprint: '示例主机指纹',
      },
      active: [
        { id: 'study', name: '学习助手', upgradeAvailable: true, goals: true, goalScope: 'all' as const, rules: true, emergency: true, lastSeen: now - 500, reportedRoute: 'loopback' },
      ],
      pending: [],
    },
    desk: {
      daily: 45,
      remaining: 35,
      fresh: true,
      history: dailyDeskHistory(now),
      ruleProposals: [],
    },
    tasks: [
      { name: '整理本周学习笔记', children: ['梳理重点', '补充示例'] },
      {
        id: DEV_PRESET_EXPECTATION_GOAL_ID,
        name: '完成英语听力练习',
        expectedApps: ['code'],
        expectedDomains: ['mooc.example'],
      },
      '完成项目周报',
    ],
    snapshot: {
      agentName: '外部助手',
      onboardingDone: true,
      policy,
      sessions,
      messages: [
        { id: 'dev-msg-1', role: 'guardian', text: '今日专注已同步。完成 25 分钟专注后，可以休息一下。', timestamp: now - 5400000, receipt: 'seen' },
        { id: 'dev-msg-2', role: 'user', text: '把娱乐应用放到晚间时段。', timestamp: now - 5300000, receipt: 'delivered' },
      ],
      auditLog: [
        { id: 'dev-audit-1', timestamp: now - 5400000, kind: 'focus', title: '完成 25 分钟专注', detail: '整理访谈笔记' },
        { id: 'dev-audit-2', timestamp: now - 7200000, kind: 'sign', title: '更新影音放松额度', detail: '每日 45 分钟 → 30 分钟', signaturePreview: '示例 · dev-sim' },
        { id: 'dev-audit-3', timestamp: now - 86400000, kind: 'grant', title: '批准临时延时', detail: '影音放松 · 额外 20 分钟' },
      ],
      emergency: { ...DEFAULT_EMERGENCY },
      agentBrain: {
        localGuardian: true, mode: 'mcp_inbox', authorityMode: 'server',
        relayOnline: true, lastAgentSeenAt: now - 20000,
        online: true,
      },
      activeGrant: null,
      bonusGrant: null,
      tempGrants: [grant],
      goalExpectationCredentials: expectationCredential ? [expectationCredential] : [],
      pendingChat: null,
      streamingReply: null,
    },
  };
}

