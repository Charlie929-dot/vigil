import {
  normalizeProcessName,
  PROTECTED_SYSTEM_PROCS,
  RECOGNIZED_BROWSERS,
} from './policy';
import type { AppChangeEvent, AppGroup, PolicyConfig } from '../types';

export type AppChangeDecision =
  | 'ignore'
  | 'allowed'
  | 'patterns'
  | 'cleanup'
  | 'keep'
  | `group:${string}`
  | `new-group:${string}`;

export interface NewGroupDraft {
  tempId: string;
  label: string;
  start: string;
  end: string;
  minutes: number;
  color: string;
}

export function isProtectedRestrictedApp(proc: string): { protectedApp: boolean; reason: string } {
  const clean = normalizeProcessName(proc);
  if (RECOGNIZED_BROWSERS.has(clean)) {
    return { protectedApp: true, reason: '浏览器 · 请在网站访问管控' };
  }
  if (PROTECTED_SYSTEM_PROCS.has(clean)) {
    return { protectedApp: true, reason: '系统受保护进程' };
  }
  return { protectedApp: false, reason: '' };
}

export interface AppRuleReference {
  inAllowed: boolean;
  inPatterns: boolean;
  groups: Array<{ id: string; label: string }>;
  labels: string[];
}

export function findAppRuleReferences(
  config: PolicyConfig,
  processName: string,
): AppRuleReference {
  const proc = normalizeProcessName(processName);
  const inAllowed = (config.allowed || []).some((p) => normalizeProcessName(p) === proc);
  const inPatterns = (config.patterns || []).some((p) => normalizeProcessName(p) === proc);
  const groups = (config.appGroups || [])
    .filter((g) => (g.apps || []).some((a) => normalizeProcessName(a) === proc))
    .map((g) => ({ id: g.id, label: g.label || g.id }));

  const labels: string[] = [];
  if (inAllowed) labels.push('常驻放行');
  if (inPatterns) labels.push('受控拦截');
  for (const g of groups) {
    labels.push(`规则组「${g.label}」`);
  }
  return { inAllowed, inPatterns, groups, labels };
}

export function isAppChangeResolved(config: PolicyConfig | null | undefined, event: AppChangeEvent): boolean {
  if (!config || event.kind !== 'installed') return false;
  return findAppRuleReferences(config, event.process).labels.length > 0;
}

export function unresolvedAppChanges(
  config: PolicyConfig | null | undefined,
  events: AppChangeEvent[],
): AppChangeEvent[] {
  return events.filter((event) => !isAppChangeResolved(config, event));
}

function removeFromAll(
  allowed: string[],
  patterns: string[],
  appGroups: AppGroup[],
  proc: string,
): { allowed: string[]; patterns: string[]; appGroups: AppGroup[] } {
  return {
    allowed: allowed.filter((a) => normalizeProcessName(a) !== proc),
    patterns: patterns.filter((a) => normalizeProcessName(a) !== proc),
    appGroups: appGroups.map((g) => ({
      ...g,
      apps: (g.apps || []).filter((a) => normalizeProcessName(a) !== proc),
    })),
  };
}

export function applyAppChangeDecisions(
  config: PolicyConfig,
  decisions: Record<string, AppChangeDecision>,
  newGroups: NewGroupDraft[] = [],
): PolicyConfig {
  let allowed = [...(config.allowed || [])];
  let patterns = [...(config.patterns || [])];
  let appGroups: AppGroup[] = (config.appGroups || []).map((g) => ({
    ...g,
    apps: [...(g.apps || [])],
  }));

  // Track which temp new groups are actually referenced by at least one decision
  const createdGroupIdByTemp = new Map<string, string>();
  const ensureNewGroup = (tempId: string): string | null => {
    const existingId = createdGroupIdByTemp.get(tempId);
    if (existingId) return existingId;
    const draft = newGroups.find((g) => g.tempId === tempId);
    if (!draft) return null;
    const cleanLabel = draft.label.trim() || '新建规则组';
    const id = `grp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const mins = Math.max(0, Math.min(1440, Math.round(Number(draft.minutes) || 0)));
    appGroups.push({
      id,
      label: cleanLabel,
      apps: [],
      start: /^\d{2}:\d{2}$/.test(draft.start) ? draft.start : '09:00',
      end: /^\d{2}:\d{2}$/.test(draft.end) ? draft.end : '22:00',
      minutes: mins,
      usedMinutes: 0,
      color: draft.color || '#2B5B53',
    });
    createdGroupIdByTemp.set(tempId, id);
    return id;
  };

  for (const [rawProc, decision] of Object.entries(decisions)) {
    const proc = normalizeProcessName(rawProc);
    if (!proc || !decision || decision === 'ignore' || decision === 'keep') continue;

    if (decision === 'cleanup') {
      const cleaned = removeFromAll(allowed, patterns, appGroups, proc);
      allowed = cleaned.allowed;
      patterns = cleaned.patterns;
      appGroups = cleaned.appGroups;
      continue;
    }

    if (decision === 'allowed') {
      const cleaned = removeFromAll(allowed, patterns, appGroups, proc);
      allowed = [...cleaned.allowed, proc];
      patterns = cleaned.patterns;
      appGroups = cleaned.appGroups;
      continue;
    }

    const prot = isProtectedRestrictedApp(proc);
    if (prot.protectedApp) {
      // Never allow protected system processes or browsers into restricted targets
      continue;
    }

    if (decision === 'patterns') {
      const cleaned = removeFromAll(allowed, patterns, appGroups, proc);
      allowed = cleaned.allowed;
      patterns = [...cleaned.patterns, proc];
      appGroups = cleaned.appGroups;
      continue;
    }

    if (decision.startsWith('group:')) {
      const groupId = decision.slice('group:'.length);
      if (!appGroups.some((g) => g.id === groupId)) continue;
      const cleaned = removeFromAll(allowed, patterns, appGroups, proc);
      allowed = cleaned.allowed;
      patterns = cleaned.patterns;
      appGroups = cleaned.appGroups.map((g) =>
        g.id === groupId ? { ...g, apps: [...g.apps, proc] } : g,
      );
      continue;
    }

    if (decision.startsWith('new-group:')) {
      const tempId = decision.slice('new-group:'.length);
      const realId = ensureNewGroup(tempId);
      if (!realId) continue;
      const cleaned = removeFromAll(allowed, patterns, appGroups, proc);
      allowed = cleaned.allowed;
      patterns = cleaned.patterns;
      appGroups = cleaned.appGroups.map((g) =>
        g.id === realId ? { ...g, apps: [...g.apps, proc] } : g,
      );
    }
  }

  return {
    ...config,
    allowed,
    patterns,
    appGroups,
  };
}

export function buildGuardianChangeRequestText(
  events: AppChangeEvent[],
  decisions: Record<string, AppChangeDecision>,
  config: PolicyConfig,
  newGroups: NewGroupDraft[] = [],
): string {
  const lines: string[] = [];
  for (const ev of events) {
    const proc = normalizeProcessName(ev.process);
    const decision = decisions[proc];
    if (!decision || decision === 'ignore' || decision === 'keep') continue;
    const display = ev.label && ev.label !== proc ? `${ev.label} (${proc})` : proc;

    if (ev.kind === 'uninstalled' && decision === 'cleanup') {
      const refs = findAppRuleReferences(config, proc);
      lines.push(`- 已卸载 ${display}：从现有规则（${refs.labels.join('、') || '规则列表'}）中清理`);
    } else if (decision === 'allowed') {
      lines.push(`- 新安装 ${display}：加入「常驻放行」`);
    } else if (decision === 'patterns') {
      lines.push(`- 新安装 ${display}：加入「受控拦截」列表`);
    } else if (decision.startsWith('group:')) {
      const gid = decision.slice('group:'.length);
      const grp = config.appGroups.find((g) => g.id === gid);
      lines.push(`- 新安装 ${display}：加入规则组「${grp?.label || gid}」`);
    } else if (decision.startsWith('new-group:')) {
      const tid = decision.slice('new-group:'.length);
      const draft = newGroups.find((g) => g.tempId === tid);
      lines.push(
        `- 新安装 ${display}：新建规则组「${draft?.label || '新建规则组'}」（${draft?.start || '09:00'}–${draft?.end || '22:00'}，每日 ${draft?.minutes ?? 30} 分钟）并加入`,
      );
    }
  }

  if (lines.length === 0) {
    return '系统检测到已安装应用发生变动，请帮我调整相关应用规则组。';
  }
  return `系统检测到以下应用安装/卸载变动，请帮我确认并调整守护规则：\n${lines.join('\n')}`;
}
