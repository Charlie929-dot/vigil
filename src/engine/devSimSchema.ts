import { checkDay } from './goalDays';
import { validRange } from './goals';
import { goalNoteLimit } from './goalTree';
import type {
  AgentBrainInfo,
  AppChangeEvent,
  AppGroup,
  BonusGrant,
  CompanionStatus,
  DetectedAppInfo,
  EmergencyState,
  FocusSessionRecord,
  GoalBatch,
  GoalExpectationCredential,
  GroupGrant,
  GuardianMessage,
  GuardianOverview,
  TempDomainBlock,
  TempGrant,
  VerifiedServerSnapshot,
  VisibleWindowInfo,
} from '../types';
import type { DevTaskInput } from './devDesktopBridge';
import { cleanExpectedApps, cleanExpectedDomains } from '../../server/goal-expectation.js';
import {
  DEV_SIM_GOAL_ID_PATTERN,
  parseSimulatedGoalExpectationCredentials,
} from './devSimCredentials';

export type BoolRuntimeKey =
  | 'isDesktop'
  | 'watcherReady'
  | 'serverOnline'
  | 'signatureValid'
  | 'extensionConnected'
  | 'agentOnline'
  | 'agentTyping'
  | 'privacyMode'
  | 'launchOnBoot'
  | 'autoDetectAppChanges'
  | 'hasBridgeToken'
  | 'relayConnected';

export const RUNTIME_BOOL_KEYS: readonly BoolRuntimeKey[] = [
  'isDesktop', 'watcherReady', 'serverOnline', 'signatureValid', 'extensionConnected',
  'agentOnline', 'agentTyping', 'privacyMode', 'launchOnBoot',
  'autoDetectAppChanges', 'hasBridgeToken', 'relayConnected',
];

export const DEFAULT_EMERGENCY: EmergencyState = {
  phase: 'idle',
  requestId: '',
  startedAt: 0,
  waitEndsAt: 0,
  releaseEndsAt: 0,
  reason: '',
};

export interface DevSnapshotPatch {
  agentName?: string;
  onboardingDone?: boolean;
  policy?: Partial<VerifiedServerSnapshot['policy']>;
  sessions?: FocusSessionRecord[];
  messages?: GuardianMessage[];
  auditLog?: VerifiedServerSnapshot['auditLog'];
  emergency?: Partial<EmergencyState>;
  agentBrain?: Partial<AgentBrainInfo>;
  activeGrant?: GroupGrant | null;
  bonusGrant?: BonusGrant | null;
  tempGrants?: TempGrant[];
  tempDomainBlocks?: TempDomainBlock[];
  goalExpectationCredentials?: GoalExpectationCredential[];
  pendingChat?: VerifiedServerSnapshot['pendingChat'];
  streamingReply?: VerifiedServerSnapshot['streamingReply'];
  relayPresence?: VerifiedServerSnapshot['relayPresence'];
  discipline?: VerifiedServerSnapshot['discipline'];
  usage?: VerifiedServerSnapshot['usage'];
}

export interface DevSimInjection {
  theme?: 'day' | 'night';
  runtime?: Record<string, unknown>;
  snapshot?: DevSnapshotPatch;
  tasks?: DevTaskInput[];
  windows?: VisibleWindowInfo[];
  installedApps?: DetectedAppInfo[];
  appChanges?: AppChangeEvent[];
  companion?: Partial<SimCompanion>;
  desk?: Partial<GuardianOverview>;
  enterApp?: boolean;
}


export interface SimCompanion {
  enabled: boolean;
  localUrl: string;
  remote?: string;
  relay: NonNullable<CompanionStatus['relay']>;
  active: CompanionStatus['active'];
  pending: CompanionStatus['pending'];
  joinUntil?: number;
  goalBatch?: GoalBatch;
  goalPlaybook?: CompanionStatus['goalPlaybook'];
}

export function defaultCompanion(now = Date.now()): SimCompanion {
  return {
    enabled: true,
    localUrl: 'http://127.0.0.1:47829',
    relay: {
      phase: 'off', demo: true, address: 'relay.example', expiry: now + 14 * 86400000,
      fingerprint: '示例助手指纹', hostFingerprint: '示例主机指纹',
    },
    active: [],
    pending: [],
  };
}


export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function clone<T>(value: T): T {
  return structuredClone(value);
}

export function todayIso(now = Date.now()): string {
  return new Date(now).toLocaleDateString('sv-SE');
}

export function code6(): string {
  return String(Math.floor(100000 + Math.random() * 900000));
}

export function recomputeStats(snapshot: VerifiedServerSnapshot, now = Date.now()): void {
  const blocked = snapshot.stats?.blockedAttemptsToday ?? 0;
  const stats = computeFocusStatsSafe(snapshot.sessions, todayIso(now), snapshot.emergency?.phase);
  snapshot.stats = { ...stats, blockedAttemptsToday: blocked };
}

function computeFocusStatsSafe(
  sessions: FocusSessionRecord[],
  today: string,
  phase?: string,
): VerifiedServerSnapshot['stats'] {
  const todayRows = sessions.filter((s) => s.date === today);
  const dates = new Set(sessions.map((s) => s.date));
  let streakDays = 0;
  const startOffset = dates.has(today) ? 0 : 1;
  const base = Date.parse(today + 'T00:00:00Z');
  for (let i = startOffset; Number.isFinite(base) && i < 365; i++) {
    const iso = new Date(base - i * 86_400_000).toISOString().slice(0, 10);
    if (dates.has(iso)) streakDays++;
    else break;
  }
  const todayFocusMinutes = todayRows.reduce((sum, s) => sum + s.minutes, 0);
  const trustScore = Math.max(25, Math.min(100, 70 + Math.min(22, Math.round(todayFocusMinutes * 0.3)) + Math.min(8, streakDays) - (phase === 'auto_released' ? 8 : 0)));
  return {
    todayFocusMinutes,
    todayRounds: todayRows.length,
    streakDays,
    trustScore,
    blockedAttemptsToday: 0,
  };
}


export function parseRuntimePatch(raw: unknown): Record<string, unknown> {
  if (!isRecord(raw)) throw new Error('runtime 必须是对象');
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'connectionMode') {
      if (value !== null && value !== 'local' && value !== 'remote' && value !== 'unconfigured') {
        throw new Error('connectionMode 只能是 local / remote / unconfigured 或 null');
      }
      next[key] = value;
      continue;
    }
    if (key === 'authorityMode') {
      if (value !== null && value !== 'server' && value !== 'external_pa') {
        throw new Error('authorityMode 只能是 server / external_pa 或 null');
      }
      next[key] = value;
      continue;
    }
    if (!RUNTIME_BOOL_KEYS.includes(key as BoolRuntimeKey)) {
      throw new Error(`不支持的 runtime 字段：${key}`);
    }
    if (value !== null && typeof value !== 'boolean') {
      throw new Error(`runtime.${key} 必须是布尔值或 null`);
    }
    next[key] = value;
  }
  return next;
}

export function parseWindows(raw: unknown): VisibleWindowInfo[] {
  if (!Array.isArray(raw)) throw new Error('windows 必须是数组');
  return raw.map((item, index) => {
    if (!isRecord(item) || typeof item.process !== 'string' || typeof item.title !== 'string') {
      throw new Error(`windows[${index}] 需要 process 和 title 字符串`);
    }
    return {
      hwnd: Number.isFinite(Number(item.hwnd)) ? Number(item.hwnd) : index + 1,
      pid: Number.isFinite(Number(item.pid)) ? Number(item.pid) : 4000 + index,
      process: item.process,
      title: item.title,
    };
  });
}

export function parseInstalledApps(raw: unknown): DetectedAppInfo[] {
  if (!Array.isArray(raw)) throw new Error('installedApps 必须是数组');
  return raw.map((item, index) => {
    if (!isRecord(item) || typeof item.process !== 'string') {
      throw new Error(`installedApps[${index}] 需要 process 字符串`);
    }
    const source = item.source === 'running' || item.source === 'system' ? item.source : 'installed';
    const sources = Array.isArray(item.sources)
      ? item.sources.filter((s): s is 'running' | 'installed' | 'system' => s === 'running' || s === 'installed' || s === 'system')
      : undefined;
    return {
      process: item.process,
      label: typeof item.label === 'string' && item.label.trim() ? item.label : item.process,
      ...(typeof item.title === 'string' ? { title: item.title } : {}),
      source,
      ...(typeof item.path === 'string' ? { path: item.path } : {}),
      ...(sources?.length ? { sources } : {}),
    };
  });
}

export function parseAppChanges(raw: unknown, now: number): AppChangeEvent[] {
  if (!Array.isArray(raw)) throw new Error('appChanges 必须是数组');
  return raw.map((item, index) => {
    if (!isRecord(item) || typeof item.process !== 'string') {
      throw new Error(`appChanges[${index}] 需要 process 字符串`);
    }
    const kind = item.kind === 'uninstalled' ? 'uninstalled' : 'installed';
    const source = item.source === 'running' || item.source === 'system' ? item.source : 'installed';
    return {
      id: typeof item.id === 'string' && item.id ? item.id : `dev-change-${now}-${index}`,
      kind,
      process: item.process,
      label: typeof item.label === 'string' && item.label ? item.label : item.process,
      source,
      ...(typeof item.path === 'string' ? { path: item.path } : {}),
      detectedAt: Number.isFinite(Number(item.detectedAt)) ? Number(item.detectedAt) : now,
    };
  });
}

export function parseTasks(raw: unknown, depth = 0, ids = new Set<string>()): DevTaskInput[] {
  if (!Array.isArray(raw)) throw new Error('tasks 必须是字符串或对象数组');
  if (depth > 8) throw new Error('tasks 嵌套层级过深（最多 8 层）');
  return raw.map((item, index) => {
    if (typeof item === 'string') {
      const name = item.trim();
      if (!name || name.length > 500) throw new Error(`tasks[${index}] 名称需为 1–500 字`);
      return name;
    }
    if (!isRecord(item) || typeof item.name !== 'string') {
      throw new Error(`tasks[${index}] 需要字符串或 { name, done, children } 对象`);
    }
    const name = item.name.trim();
    if (!name || name.length > 500) throw new Error(`tasks[${index}] 名称需为 1–500 字`);
    let id: string | undefined;
    if (item.id !== undefined) {
      if (typeof item.id !== 'string' || !DEV_SIM_GOAL_ID_PATTERN.test(item.id)) {
        throw new Error(`tasks[${index}].id 无效`);
      }
      id = item.id;
      if (ids.has(id)) throw Error('任务编号重复');
      ids.add(id);
    }
    if (item.note !== undefined && (typeof item.note !== 'string' || item.note.length > goalNoteLimit))
      throw Error('目标备注格式或长度无效');
    if (item.plannedDay !== undefined) {
      if (typeof item.plannedDay !== 'string') throw Error('目标日期无效');
      checkDay(item.plannedDay);
    }
    if (item.plan !== undefined || item.planEnd !== undefined) {
      if (typeof item.plan !== 'number' || typeof item.planEnd !== 'number' || !validRange(item.plan, item.planEnd))
        throw Error('目标起止时间必须在同一天且结束晚于开始');
      if (item.plannedDay !== undefined) throw Error('日期与时段不能同时指定');
    }
    if ((item.backlog !== undefined && typeof item.backlog !== 'boolean') ||
      (item.ordered !== undefined && typeof item.ordered !== 'boolean')) throw Error('backlog 和 ordered 必须是布尔值');
    if (item.backlog && (item.plan !== undefined || item.plannedDay !== undefined))
      throw Error('待安排目标不能同时指定日期或时段');
    if (item.repeat !== undefined && (item.plan === undefined || (item.repeat !== 'daily' && item.repeat !== 'weekly')))
      throw Error('重复目标需指定时段和 daily 或 weekly');
    if (item.remind !== undefined && (item.plan === undefined || !Array.isArray(item.remind) || item.remind.length > 8 ||
      item.remind.some(n => !Number.isInteger(n) || n < 0 || n > 1440))) throw Error('提醒需指定时段及有效提前分钟数');
    let expectedApps: string[] | undefined;
    let expectedDomains: string[] | undefined;
    try {
      expectedApps = cleanExpectedApps(item.expectedApps);
    } catch {
      throw new Error(`tasks[${index}] 预期应用无效`);
    }
    try {
      expectedDomains = cleanExpectedDomains(item.expectedDomains);
    } catch {
      throw new Error(`tasks[${index}] 预期网站无效`);
    }
    const children = item.children === undefined ? undefined : parseTasks(item.children, depth + 1, ids);
    return {
      name,
      ...(id ? { id } : {}),
      ...(typeof item.note === 'string' ? { note: item.note } : {}),
      ...(item.ordered === true ? { ordered: true } : {}),
      ...(item.backlog === true ? { backlog: true } : {}),
      ...(typeof item.plannedDay === 'string' ? { plannedDay: item.plannedDay } : {}),
      ...(typeof item.plan === 'number' ? { plan: item.plan, planEnd: item.planEnd as number } : {}),
      ...(item.repeat === 'daily' || item.repeat === 'weekly' ? { repeat: item.repeat } : {}),
      ...(Array.isArray(item.remind) ? { remind: [...item.remind] } : {}),
      ...(item.done === true ? { done: true } : {}),
      ...(children ? { children } : {}),
      ...(expectedApps ? { expectedApps } : {}),
      ...(expectedDomains ? { expectedDomains } : {}),
    };
  });
}

export function parseCompanionPatch(raw: unknown): Partial<SimCompanion> {
  if (!isRecord(raw)) throw new Error('companion 必须是对象');
  const next: Partial<SimCompanion> = {};
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== 'boolean') throw new Error('companion.enabled 必须是布尔值');
    next.enabled = raw.enabled;
  }
  for (const key of ['localUrl', 'remote', 'joinUntil'] as const) {
    if (raw[key] !== undefined) {
      if (key === 'joinUntil' ? (raw[key] !== null && !Number.isFinite(Number(raw[key]))) : raw[key] !== null && typeof raw[key] !== 'string') {
        throw new Error(`companion.${key} 类型不正确`);
      }
      (next as Record<string, unknown>)[key] = raw[key] === null ? undefined : (key === 'joinUntil' ? Number(raw[key]) : raw[key]);
    }
  }
  if (raw.relay !== undefined) {
    if (!isRecord(raw.relay)) throw new Error('companion.relay 必须是对象');
    next.relay = { ...defaultCompanion().relay, ...(raw.relay as NonNullable<CompanionStatus['relay']>) };
  }
  if (raw.active !== undefined) {
    if (!Array.isArray(raw.active)) throw new Error('companion.active 必须是数组');
    next.active = raw.active.map((item, index) => {
      if (!isRecord(item) || typeof item.id !== 'string' || typeof item.name !== 'string') {
        throw new Error(`companion.active[${index}] 需要 id 和 name`);
      }
      return {
        id: item.id,
        name: item.name,
        ...(typeof item.goals === 'boolean' ? { goals: item.goals } : {}),
        ...(item.goalScope === 'all' ? {goalScope:'all' as const} : {goalScope:'off' as const,goals:false}),
        ...(typeof item.attachments === 'boolean' ? { attachments: item.attachments } : {}),
        ...(typeof item.rules === 'boolean' ? { rules: item.rules } : {}),
        ...(item.ruleScope === 'off' || item.ruleScope === 'collab' || item.ruleScope === 'auto' ? { ruleScope: item.ruleScope } : {}),
        ...(typeof item.emergency === 'boolean' ? { emergency: item.emergency } : {}),
        ...(typeof item.lastSeen === 'number' ? { lastSeen: item.lastSeen } : {}),
        ...(item.upgradeAvailable === true ? { upgradeAvailable: true } : {}),
        ...(item.reportedRoute === 'serve' || item.reportedRoute === 'loopback' ? { reportedRoute: item.reportedRoute } : {}),
      };
    });
  }
  if (raw.pending !== undefined) {
    if (!Array.isArray(raw.pending)) throw new Error('companion.pending 必须是数组');
    next.pending = raw.pending.map((item, index) => {
      if (!isRecord(item) || typeof item.id !== 'string' || typeof item.name !== 'string') {
        throw new Error(`companion.pending[${index}] 需要 id 和 name`);
      }
      return {
        id: item.id,
        name: item.name,
        code: typeof item.code === 'string' ? item.code : '628413',
        expires: Number.isFinite(Number(item.expires)) ? Number(item.expires) : Date.now() + 180000,
        status: typeof item.status === 'string' ? item.status : 'pending',
        ...(item.reverse === true ? { reverse: true } : {}),
      };
    });
  }
  if (raw.goalBatch !== undefined) {
    if (raw.goalBatch !== null && (!isRecord(raw.goalBatch) || typeof raw.goalBatch.stream !== 'string' || !Array.isArray(raw.goalBatch.events))) {
      throw new Error('companion.goalBatch 需要 { stream, events } 或 null');
    }
    next.goalBatch = raw.goalBatch === null ? undefined : clone(raw.goalBatch as unknown as GoalBatch);
  }
  return next;
}

export function parseDeskPatch(raw: unknown): Partial<GuardianOverview> {
  if (!isRecord(raw)) throw new Error('desk 必须是对象');
  const next: Partial<GuardianOverview> = {};
  if (raw.fresh !== undefined) {
    if (typeof raw.fresh !== 'boolean') throw new Error('desk.fresh 必须是布尔值');
    next.fresh = raw.fresh;
  }
  for (const key of ['daily', 'remaining'] as const) {
    if (raw[key] !== undefined) {
      if (!Number.isFinite(Number(raw[key])) || Number(raw[key]) < 0) throw new Error(`desk.${key} 必须是非负数`);
      next[key] = Number(raw[key]);
    }
  }
  if (raw.unlimited !== undefined) {
    if (typeof raw.unlimited !== 'boolean') throw new Error('desk.unlimited 必须是布尔值');
    next.unlimited = raw.unlimited;
  }
  if (raw.maxMinutes !== undefined) {
    if (!Number.isInteger(raw.maxMinutes) || (raw.maxMinutes as number) < 1) throw new Error('desk.maxMinutes 必须是正整数');
    next.maxMinutes = raw.maxMinutes as number;
  }
  if (raw.history !== undefined) {
    if (!Array.isArray(raw.history)) throw new Error('desk.history 必须是数组');
    next.history = raw.history.map((item, index) => {
      if (!isRecord(item) || typeof item.id !== 'string' || typeof item.app !== 'string' || typeof item.decision !== 'string') {
        throw new Error(`desk.history[${index}] 需要 id、app 和 decision`);
      }
      return item as unknown as GuardianOverview['history'][number];
    });
  }
  if (raw.ruleProposals !== undefined) {
    if (!Array.isArray(raw.ruleProposals)) throw new Error('desk.ruleProposals 必须是数组');
    next.ruleProposals = raw.ruleProposals as GuardianOverview['ruleProposals'];
  }
  if (raw.rulePartners !== undefined) {
    if (!Array.isArray(raw.rulePartners)) throw new Error('desk.rulePartners 必须是数组');
    next.rulePartners = raw.rulePartners as GuardianOverview['rulePartners'];
  }
  return next;
}

function pickStringList(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new Error(`policy.${field} 必须是字符串数组`);
  }
  return [...value];
}

function mergePolicy(current: VerifiedServerSnapshot['policy'], raw: unknown): VerifiedServerSnapshot['policy'] {
  if (!isRecord(raw)) throw new Error('snapshot.policy 必须是对象');
  const next: VerifiedServerSnapshot['policy'] = clone(current);
  const allowedKeys = new Set([
    'presetName', 'agentName', 'mode', 'patterns', 'allowed', 'blockedApps', 'allowedTitles', 'allowedDomains',
    'assistantDomains', 'blockedDomains', 'allowedFrameDomains', 'dailyLimitMinutes', 'legacyUsedMinutes',
    'graceMinutes', 'gracePerDay', 'graceUsedToday', 'warnSeconds', 'alertMinutes', 'curfew', 'appGroups',
    'title', 'message', 'tasks',
  ]);
  for (const [key, value] of Object.entries(raw)) {
    if (!allowedKeys.has(key)) throw new Error(`不支持的 policy 字段：${key}`);
    if (value === undefined) continue;
    if (key === 'mode') {
      if (value !== 'whitelist' && value !== 'blacklist') throw new Error('policy.mode 只能是 whitelist / blacklist');
      next.mode = value;
    } else if (key === 'curfew') {
      if (!isRecord(value)) throw new Error('policy.curfew 必须是对象');
      const curfew = { ...next.curfew, ...(value as Partial<VerifiedServerSnapshot['policy']['curfew']>) };
      if (typeof curfew.enabled !== 'boolean' || typeof curfew.weekdayStart !== 'string' || typeof curfew.weekendStart !== 'string' || typeof curfew.end !== 'string') {
        throw new Error('policy.curfew 字段类型不正确');
      }
      next.curfew = curfew;
    } else if (key === 'appGroups') {
      if (!Array.isArray(value)) throw new Error('policy.appGroups 必须是数组');
      next.appGroups = value.map((item, index): AppGroup => {
        if (!isRecord(item)) throw new Error(`policy.appGroups[${index}] 必须是对象`);
        const id = typeof item.id === 'string' && item.id ? item.id : `group-${index + 1}`;
        const label = typeof item.label === 'string' && item.label ? item.label : id;
        const apps = pickStringList(item.apps ?? [], 'appGroups.apps') ?? [];
        const minutes = Number(item.minutes);
        return {
          id,
          label,
          apps,
          start: typeof item.start === 'string' ? item.start : '00:00',
          end: typeof item.end === 'string' ? item.end : '00:00',
          minutes: Number.isFinite(minutes) ? Math.max(0, Math.min(1440, Math.round(minutes))) : 30,
          usedMinutes: Number.isFinite(Number(item.usedMinutes)) ? Math.max(0, Math.round(Number(item.usedMinutes))) : 0,
          color: typeof item.color === 'string' && item.color ? item.color : '#C85A32',
        };
      });
    } else if (['patterns', 'allowed', 'blockedApps', 'allowedTitles', 'allowedDomains', 'assistantDomains', 'blockedDomains', 'allowedFrameDomains', 'tasks'].includes(key)) {
      const list = pickStringList(value, key);
      if (list) (next as unknown as Record<string, unknown>)[key] = list;
    } else if (['dailyLimitMinutes', 'legacyUsedMinutes', 'graceMinutes', 'gracePerDay', 'graceUsedToday', 'warnSeconds', 'alertMinutes'].includes(key)) {
      if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`policy.${key} 必须是数字`);
      (next as unknown as Record<string, unknown>)[key] = key === 'dailyLimitMinutes' ? Math.max(0, Math.min(1440, Math.round(value))) : value;
    } else {
      if (typeof value !== 'string') throw new Error(`policy.${key} 必须是字符串`);
      (next as unknown as Record<string, unknown>)[key] = value;
    }
  }
  return next;
}

function mergeEmergency(current: EmergencyState, raw: unknown, now: number): EmergencyState {
  if (!isRecord(raw)) throw new Error('snapshot.emergency 必须是对象');
  const merged = { ...DEFAULT_EMERGENCY, ...current, ...(raw as Partial<EmergencyState>) };
  if (!['idle', 'waiting', 'approved', 'auto_released', 'denied'].includes(merged.phase)) {
    throw new Error('emergency.phase 无效');
  }
  if (merged.phase === 'idle') return { ...DEFAULT_EMERGENCY };
  const next: EmergencyState = {
    ...merged,
    requestId: typeof merged.requestId === 'string' && merged.requestId ? merged.requestId : `EMG-DEV-${now}`,
    startedAt: Number.isFinite(merged.startedAt) && merged.startedAt > 0 ? merged.startedAt : now,
    waitEndsAt: Number.isFinite(merged.waitEndsAt) ? merged.waitEndsAt : 0,
    releaseEndsAt: Number.isFinite(merged.releaseEndsAt) ? merged.releaseEndsAt : 0,
    reason: typeof merged.reason === 'string' ? merged.reason : '',
  };
  if (next.phase === 'waiting' && !(raw.waitEndsAt === 0 && !raw.receivedAt)) {
    next.waitEndsAt = next.waitEndsAt > now ? next.waitEndsAt : now + 5000;
    next.receivedAt = next.receivedAt && next.receivedAt > 0 ? next.receivedAt : now;
  }
  if (next.phase === 'approved' || next.phase === 'auto_released') {
    next.releaseEndsAt = next.releaseEndsAt > now ? next.releaseEndsAt : now + 30 * 60000;
  }
  return next;
}

export function mergeSnapshot(current: VerifiedServerSnapshot, patch: DevSnapshotPatch, now = Date.now()): VerifiedServerSnapshot {
  const next = clone(current);
  const allowedKeys = new Set([
    'agentName', 'onboardingDone', 'policy', 'sessions', 'messages', 'auditLog', 'emergency',
    'agentBrain', 'activeGrant', 'bonusGrant', 'tempGrants', 'tempDomainBlocks',
    'goalExpectationCredentials', 'pendingChat', 'streamingReply', 'relayPresence', 'discipline', 'usage',
  ]);
  for (const key of Object.keys(patch)) {
    if (!allowedKeys.has(key)) throw new Error(`不支持的 snapshot 字段：${key}`);
  }
  if (patch.agentName !== undefined) {
    if (typeof patch.agentName !== 'string' || !patch.agentName.trim() || patch.agentName.length > 120) {
      throw new Error('snapshot.agentName 需为 1–120 字');
    }
    next.agentName = patch.agentName.trim();
    next.policy.agentName = next.agentName;
  }
  if (patch.onboardingDone !== undefined) {
    if (typeof patch.onboardingDone !== 'boolean') throw new Error('snapshot.onboardingDone 必须是布尔值');
    next.onboardingDone = patch.onboardingDone;
  }
  if (patch.policy !== undefined) next.policy = mergePolicy(next.policy, patch.policy);
  if (patch.sessions !== undefined) {
    if (!Array.isArray(patch.sessions)) throw new Error('snapshot.sessions 必须是数组');
    next.sessions = patch.sessions.map((item, index) => {
      if (!isRecord(item) || typeof item.date !== 'string' || !Number.isFinite(Number(item.minutes))) {
        throw new Error(`snapshot.sessions[${index}] 需要 date 和 minutes`);
      }
      return {
        id: typeof item.id === 'string' && item.id ? item.id : `dev-session-${now}-${index}`,
        date: item.date,
        minutes: Math.max(0, Math.round(Number(item.minutes))),
        taskName: typeof item.taskName === 'string' ? item.taskName : '自由专注',
        completedAt: Number.isFinite(Number(item.completedAt)) ? Number(item.completedAt) : now,
      };
    });
  }
  if (patch.messages !== undefined) {
    if (!Array.isArray(patch.messages)) throw new Error('snapshot.messages 必须是数组');
    next.messages = patch.messages.map((item, index) => {
      if (!isRecord(item) || !['user', 'guardian', 'activity'].includes(String(item.role)) || typeof item.text !== 'string') {
        throw new Error(`snapshot.messages[${index}] 需要 role 和 text`);
      }
      return {
        ...(item as unknown as GuardianMessage),
        id: typeof item.id === 'string' && item.id ? item.id : `dev-msg-${now}-${index}`,
        timestamp: Number.isFinite(Number(item.timestamp)) ? Number(item.timestamp) : now,
      };
    });
  }
  if (patch.auditLog !== undefined) {
    if (!Array.isArray(patch.auditLog)) throw new Error('snapshot.auditLog 必须是数组');
    next.auditLog = patch.auditLog.map((item, index) => {
      if (!isRecord(item) || typeof item.title !== 'string') {
        throw new Error(`snapshot.auditLog[${index}] 需要 title`);
      }
      return {
        id: typeof item.id === 'string' && item.id ? item.id : `dev-audit-${now}-${index}`,
        timestamp: Number.isFinite(Number(item.timestamp)) ? Number(item.timestamp) : now,
        kind: ['sign', 'grant', 'group_edit', 'emergency', 'tamper', 'recovery', 'focus'].includes(String(item.kind)) ? item.kind as VerifiedServerSnapshot['auditLog'][number]['kind'] : 'sign',
        title: item.title,
        detail: typeof item.detail === 'string' ? item.detail : '',
        ...(typeof item.signaturePreview === 'string' ? { signaturePreview: item.signaturePreview } : {}),
      };
    });
  }
  if (patch.emergency !== undefined) next.emergency = mergeEmergency(next.emergency, patch.emergency, now);
  if (patch.agentBrain !== undefined) {
    if (!isRecord(patch.agentBrain)) throw new Error('snapshot.agentBrain 必须是对象');
    const base: AgentBrainInfo = {
      mode: 'unconfigured',
      ...next.agentBrain, ...(patch.agentBrain as Partial<AgentBrainInfo>),
    };
    if (!['relay', 'mcp_inbox', 'unconfigured'].includes(base.mode)) {
      throw new Error('agentBrain.mode 无效');
    }
    next.agentBrain = base;
  }
  if (patch.activeGrant !== undefined) next.activeGrant = patch.activeGrant === null ? null : clone(patch.activeGrant);
  if (patch.bonusGrant !== undefined) next.bonusGrant = patch.bonusGrant === null ? null : clone(patch.bonusGrant);
  if (patch.tempGrants !== undefined) {
    if (!Array.isArray(patch.tempGrants)) throw new Error('snapshot.tempGrants 必须是数组');
    next.tempGrants = clone(patch.tempGrants);
  }
  if (patch.tempDomainBlocks !== undefined) {
    if (!Array.isArray(patch.tempDomainBlocks)) throw new Error('snapshot.tempDomainBlocks 必须是数组');
    next.tempDomainBlocks = clone(patch.tempDomainBlocks);
  }
  if (patch.goalExpectationCredentials !== undefined) {
    next.goalExpectationCredentials = parseSimulatedGoalExpectationCredentials(
      patch.goalExpectationCredentials,
    );
  }
  if (patch.pendingChat !== undefined) next.pendingChat = patch.pendingChat === null ? null : clone(patch.pendingChat);
  if (patch.streamingReply !== undefined) next.streamingReply = patch.streamingReply === null ? null : clone(patch.streamingReply);
  if (patch.relayPresence !== undefined) next.relayPresence = patch.relayPresence === undefined ? undefined : clone(patch.relayPresence);
  if (patch.discipline !== undefined) next.discipline = patch.discipline === undefined ? undefined : clone(patch.discipline);
  if (patch.usage !== undefined) next.usage = patch.usage === undefined ? undefined : clone(patch.usage);
  recomputeStats(next, now);
  return next;
}

export function parseSnapshotPatch(raw: unknown): DevSnapshotPatch {
  if (!isRecord(raw)) throw new Error('snapshot 必须是对象');
  return raw as DevSnapshotPatch;
}

