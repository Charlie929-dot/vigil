import type {
  AutoPauseReason,
  FocusPresenceCurrent,
  FocusPresenceState,
  FocusTask,
  PolicyConfig,
} from '../types';
import type { ResolvedExpectation } from './focusExpectation';
import {
  RECOGNIZED_BROWSERS,
  extractHostname,
  formatAppLabel,
  normalizeDomainList,
  normalizeProcessName,
} from './policy';

export interface RoundFocusView {
  active: boolean;
  summary: string;
  warning?: string;
  line?: string;
  paused?: AutoPauseReason;
  live: boolean;
}

export interface FocusUiStatus {
  state: FocusPresenceState;
  detail?: 'app' | 'browser' | 'browser-unknown';
  pendingSince?: number;
  current?: FocusPresenceCurrent;
}

// Shared field projection for FocusPresenceEvent and FocusPresenceSnapshot.
export function focusStatusFromPresence(input: {
  state?: FocusPresenceState;
  detail?: 'app' | 'browser' | 'browser-unknown';
  pendingSince?: number;
  current?: FocusPresenceCurrent;
  systemPaused?: boolean;
}): FocusUiStatus {
  const state = input.state ?? (input.systemPaused ? 'devicePaused' : 'inactive');
  return {
    state,
    ...(input.detail ? { detail: input.detail } : {}),
    ...(typeof input.pendingSince === 'number' && Number.isFinite(input.pendingSince)
      ? { pendingSince: input.pendingSince }
      : {}),
    ...(input.current ? { current: { ...input.current } } : {}),
  };
}

export function expectationTitle(expected: ResolvedExpectation): string {
  if (!expected) return '';
  const labels = Array.isArray(expected.groupLabels) ? expected.groupLabels : [];
  const domains = Array.isArray(expected.domains) ? expected.domains : [];
  return [...labels, ...domains].filter(Boolean).join(' · ');
}

export function expectationWarning(expected: ResolvedExpectation): string | undefined {
  if (!expected) return undefined;
  if (expected.tooLarge) return '预期范围过大，本轮不校验';
  const missing = Array.isArray(expected.missingGroups) ? expected.missingGroups : [];
  if (missing.length > 0) {
    const hasProcesses = expected.active
      && Array.isArray(expected.processes)
      && expected.processes.length > 0;
    const hasDomains = expected.active
      && Array.isArray(expected.domains)
      && expected.domains.length > 0;
    if (hasProcesses && hasDomains) return '预期应用组已不存在，仅按其余预期应用与网站校验';
    if (hasProcesses) return '预期应用组已不存在，仅按其余预期应用校验';
    if (hasDomains) return '预期应用组已不存在，仅按预期网站校验';
    return '预期应用组已不存在，本轮不校验';
  }
  return undefined;
}

export function describeGoalExpectation(
  task: Pick<FocusTask, 'expectedAppGroupId' | 'expectedApps' | 'expectedDomains'>,
  appGroups: PolicyConfig['appGroups'],
): { summary: string; missingGroup: boolean } {
  const groups = Array.isArray(appGroups) ? appGroups : [];
  const labels: string[] = [];
  let missingGroup = false;
  const groupId = typeof task?.expectedAppGroupId === 'string' ? task.expectedAppGroupId.trim() : '';
  if (groupId) {
    const group = groups.find((entry) => entry && entry.id === groupId);
    if (!group) {
      missingGroup = true;
    } else {
      const label = typeof group.label === 'string' ? group.label.trim() : '';
      if (label) labels.push(label);
    }
  }
  for (const app of task?.expectedApps ?? []) labels.push(formatAppLabel(app));
  const domains = normalizeDomainList(task?.expectedDomains ?? []).sort();
  return { summary: [...labels, ...domains].join(' · '), missingGroup };
}

function formatCurrentLabel(current?: FocusPresenceCurrent): string {
  if (!current) return '';
  const parts: string[] = [];
  const proc = typeof current.process === 'string' ? current.process.trim() : '';
  const rawHost = typeof current.host === 'string' ? current.host.trim() : '';
  if (proc) {
    const label = formatAppLabel(proc);
    if (label) parts.push(label);
    // Only browsers are judged by domain; keep other apps free of stale host names.
    if (RECOGNIZED_BROWSERS.has(normalizeProcessName(proc)) && rawHost) {
      const host = extractHostname(rawHost) || rawHost;
      if (host) parts.push(host);
    }
  } else if (rawHost) {
    const host = extractHostname(rawHost) || rawHost;
    if (host) parts.push(host);
  }
  return parts.join(' · ');
}

function pendingSeconds(pendingSince: number | undefined, now: number): number {
  if (typeof pendingSince !== 'number' || !Number.isFinite(pendingSince) || !Number.isFinite(now)) return 0;
  return Math.max(0, Math.floor((now - pendingSince) / 1000));
}

export function buildRoundFocusView(input: {
  expected: ResolvedExpectation | null;
  status: FocusUiStatus;
  privacy: boolean;
  watcherReady: boolean;
  timerActive: boolean;
  pausedReason?: AutoPauseReason;
  now: number;
}): RoundFocusView {
  const expected = input.expected;
  const active = Boolean(expected && expected.active);
  const summary = active && expected ? expectationTitle(expected) : '';
  const warning = expected ? expectationWarning(expected) : undefined;
  const status: FocusUiStatus = input.status ?? { state: 'inactive' };
  const privacy = Boolean(input.privacy);
  const base: RoundFocusView = {
    active,
    summary,
    ...(warning ? { warning } : {}),
    live: false,
  };
  if (!input.timerActive) return base;

  if (input.pausedReason === 'device') {
    return {
      ...base,
      line: active
        ? '已暂停计时 · 锁屏或休眠 · 解锁并回到预期应用或网站后自动继续'
        : '已暂停计时 · 锁屏或休眠 · 解锁后自动继续',
      paused: 'device',
      live: true,
    };
  }

  if (active && (input.pausedReason === 'offTarget' || status.state === 'offTargetPaused')) {
    const label = formatCurrentLabel(status.current);
    const line = privacy
      ? '已暂停计时 · 当前不在预期范围 · 回到预期后自动继续'
      : label
        ? `已暂停计时 · 当前：${label}（偏离） · 回到预期应用或网站后自动继续`
        : '已暂停计时 · 当前不在预期范围 · 回到预期应用或网站后自动继续';
    return { ...base, line, paused: 'offTarget', live: true };
  }

  if (!active) return base;

  if (!input.watcherReady || status.state === 'unavailable') {
    return { ...base, line: '检测未就绪，按原方式计时', live: true };
  }

  const label = formatCurrentLabel(status.current);

  if (status.state === 'neutral') {
    return { ...base, line: '当前窗口不参与判定 · 计时继续', live: true };
  }

  if (status.state === 'match') {
    const line = privacy || !label ? '当前已在预期内 ✓' : `当前：${label} ✓`;
    return { ...base, line, live: true };
  }

  if (status.state === 'offTargetPending') {
    const seconds = pendingSeconds(status.pendingSince, input.now);
    const line = privacy || !label
      ? `当前不在预期内（偏离 ${seconds} 秒）`
      : `当前：${label}（偏离 ${seconds} 秒）`;
    return { ...base, line, live: true };
  }

  return base;
}
