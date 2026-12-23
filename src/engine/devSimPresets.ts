import type {
  CompanionStatus,
  DesktopRuntimeStatus,
  DetectedAppInfo,
  FocusSessionRecord,
  GuardianOverview,
  LocalGuardianConfig,
  PublicLlmConfig,
  TempGrant,
  VerifiedServerSnapshot,
  VisibleWindowInfo,
} from '../types';
import type { DevTaskInput } from './devDesktopBridge';
import { createPolicyFromPreset } from './policy';
import { clone, DEFAULT_EMERGENCY, type DevSimInjection } from './devSimSchema';

export const DEV_PRESETS = [
  { id: 'daily', title: '日常专注', desc: '已有目标、专注记录、应用额度与审批记录' },
  { id: 'assistant', title: '外部助手', desc: '配对助手、同步目标、规则提案与审批历史' },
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
  inference: 'local',
  enabled: true,
  url: 'http://127.0.0.1:11434/v1/chat/completions',
  model: 'qwen3:8b',
  dailyMinutes: 45,
  backgroundService: false,
  companionEnabled: true,
  companionPort: 47829,
  windowEvidence: { enabled: false, url: 'http://127.0.0.1:11434/v1/chat/completions', model: '' },
};

export const DEFAULT_LLM: PublicLlmConfig = {
  mode: 'llm',
  provider: 'Ollama',
  baseUrl: 'http://127.0.0.1:11434/v1',
  hasApiKey: false,
  apiKeyMasked: '',
  model: 'qwen3:8b',
  guardianName: 'Vigil 守护者',
  persona: 'gentle',
  dpapiProtected: false,
};



export interface SimDesk {
  data: GuardianOverview;
  patches: Map<string, Partial<VerifiedServerSnapshot['policy']>>;
}

export function defaultDesk(): SimDesk {
  return {
    data: {
      fresh: true, daily: 45, remaining: 45, inference: 'local',
      history: [], ruleProposals: [], rulePartners: [],
    },
    patches: new Map(),
  };
}


export function countTasks(tasks: DevTaskInput[]): number {
  return tasks.reduce((sum, task) => sum + 1 + (typeof task === 'string' ? 0 : countTasks(task.children ?? [])), 0);
}

export function buildPresetInjection(id: Exclude<DevPresetId, 'fresh'>, now = Date.now()): DevSimInjection {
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
    id: 'study', name: '学习助手', goals: true, rules: true, emergency: true,
    lastSeen: now - 20000, reportedRoute: 'loopback' as const,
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
      runtime: { ...daily.runtime, agentOnline: true, agentTyping: false, llmConfigured: false },
      companion: { ...baseCompanion, active: [peer] },
      snapshot: {
        ...dailySnapshot,
        agentBrain: {
          ...dailySnapshot.agentBrain,
          mode: 'mcp_inbox',
          relayOnline: true,
          lastAgentSeenAt: now - 12000,
          llmConfigured: false,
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
        inference: 'local',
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
        mode: 'llm',
        llmConfigured: true,
        relayOnline: false,
        lastAgentSeenAt: now - 60000,
      },
    },
    desk: {
      daily: 45,
      remaining: 35,
      fresh: true,
      inference: 'local',
      history: dailyDeskHistory(now),
      ruleProposals: [],
    },
  };
}

function dailyDeskHistory(now: number): GuardianOverview['history'] {
  return [
    {
      key: 'dev-history-1', source: '本设备', id: 'req-1001', kind: 'app', app: 'bilibili',
      requested: 30, minutes: 20, createdAt: now - 3600000, decidedAt: now - 3540000,
      expires: now + 7200000, decision: 'partial', reason: '按今日剩余额度批准', own: true, error: false,
      availableChars: 180, inference: 'local', grantId: 'dev-grant-seed', grantUntil: now + 1200000,
      issuedAt: now - 3540000, observedSeconds: 95,
    },
    {
      key: 'dev-history-2', source: '本设备', id: 'req-1002', kind: 'domain', app: 'example.org',
      requested: 15, minutes: 0, createdAt: now - 7200000, decidedAt: now - 7150000,
      expires: now + 3600000, decision: 'denied', reason: '今日额度已用完', own: true, error: false,
      availableChars: 180, inference: 'local',
    },
  ];
}

function buildDailyFixture(now: number): DevSimInjection {
  const policy = createPolicyFromPreset('focus_study', '外部助手', {
    dailyLimitMinutes: 60,
    allowedDomains: ['developer.mozilla.org', 'github.com', 'docs.python.org'],
    blockedDomains: ['bilibili.com', 'douyin.com', 'zhihu.com', 'weibo.com', 'youtube.com'],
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
      llmConfigured: true,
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
        { id: 'study', name: '学习助手', goals: true, rules: true, emergency: true, lastSeen: now - 20000, reportedRoute: 'loopback' },
      ],
      pending: [],
    },
    desk: {
      daily: 45,
      remaining: 35,
      fresh: true,
      inference: 'local',
      history: dailyDeskHistory(now),
      ruleProposals: [],
    },
    tasks: [
      { name: '整理本周学习笔记', children: ['梳理重点', '补充示例'] },
      '完成英语听力练习',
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
        localGuardian: true, mode: 'llm', authorityMode: 'server', webhookConfigured: false,
        webhookUrlMasked: '', llmConfigured: true, relayOnline: true, lastAgentSeenAt: now - 20000,
        online: true, llmModel: 'qwen3:8b',
      },
      activeGrant: null,
      bonusGrant: null,
      tempGrants: [grant],
      pendingChat: null,
      streamingReply: null,
    },
  };
}

