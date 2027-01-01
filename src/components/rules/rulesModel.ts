import type { Desk } from '../../engine/guardianDesk';
import {
  isValidDomainHost,
  normalizeProcessName,
  parseClockMinutes,
} from '../../engine/policy';
import { normalizeDomainInput } from '../../engine/setupGuides';
import { isProtectedRestrictedApp } from '../../engine/appChangeRules';
import type { ReactNode } from 'react';
import type {
  AppGroup,
  DesktopRuntimeStatus,
  DetectedAppInfo,
  DetectedAppSource,
  GroupGrant,
  PolicyConfig,
  VisibleWindowInfo,
} from '../../types';

export { isProtectedRestrictedApp };

export type RulesFeedbackFn = (field: string) => ReactNode;

export interface RulesViewProps {
  config: PolicyConfig;
  runtime: DesktopRuntimeStatus;
  activeGrant: GroupGrant | null;
  policyDigest?: string;
  revision?: number;
  remoteReadOnly?: boolean;
  localGuardian?: boolean;
  nowMs?: number;
  onListWindows?: () => Promise<VisibleWindowInfo[]>;
  onListInstalledApps?: (forceRefresh?: boolean) => Promise<DetectedAppInfo[]>;
  onUpdateConfig: (next: PolicyConfig, auditTitle: string, auditDetail: string) => Promise<void>;
  onAskGuardian: (prefill: string, appHint?: string) => void;
  ruleDesk?: Desk;
  onCopyText: (text: string) => Promise<void>;
  onOpenCompanions?: () => void;
  onSubscribeVisitedHost?: (cb: (host: string) => void) => () => void;
  onSubscribeVisitedApp?: (cb: (processName: string) => void) => () => void;
  requestedCategory?: { id: number; category: number } | null;
  externalDraft?: { id: string; nextPolicy: PolicyConfig } | null;
  onExternalDraftConsumed?: () => void;
  appChangesVersion?: number;
  onModalOpenChange?: (open: boolean) => void;
  recentVisitedHosts?: string[];
  recentHostsSimulated?: boolean;
}

export interface RulesDraft {
  digest?: string;
  base: PolicyConfig;
  steps: PolicyConfig[];
}

export function parseDomainBatch(raw: string): { valid: string[]; invalid: string[] } {
  const tokens = String(raw || '')
    .split(/[\s,，;；、\r\n]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  const valid: string[] = [];
  const invalid: string[] = [];
  const seenValid = new Set<string>();
  const seenInvalid = new Set<string>();
  for (const token of tokens) {
    const clean = normalizeDomainInput(token);
    if (clean && clean.includes('.') && isValidDomainHost(clean)) {
      if (!seenValid.has(clean)) {
        seenValid.add(clean);
        valid.push(clean);
      }
    } else if (!seenInvalid.has(token)) {
      seenInvalid.add(token);
      invalid.push(token);
    }
  }
  return { valid, invalid };
}

export const QUICK_PICK_EXCLUDED_PROCS = new Set(['vigil', 'electron']);

export type DragOrigin =
  | { kind: 'detected' }
  | { kind: 'allowed' }
  | { kind: 'patterns' }
  | { kind: 'group'; groupId: string };

export type DropTarget =
  | { kind: 'detected' }
  | { kind: 'allowed'; beforeApp?: string }
  | { kind: 'patterns'; beforeApp?: string }
  | { kind: 'group'; groupId: string; beforeApp?: string }
  | { kind: 'new-group' };

export interface ActiveDragState {
  apps: string[];
  label: string;
  origin: DragOrigin;
  protectedApp: boolean;
  allProtected: boolean;
  protectionReason: string;
  target: DropTarget | null;
}

export interface AppContextMenuState {
  x: number;
  y: number;
  apps: string[];
  label: string;
  origin: DragOrigin;
  triggerEl?: HTMLElement | null;
}

export const GROUP_COLOR_PALETTE = [
  '#2B6E5C',
  '#C85A32',
  '#4E6B8A',
  '#7D5A8B',
  '#8E7340',
  '#B03A3A',
] as const;

export const SHARED_QUOTA_PRESETS = [15, 30, 45, 60] as const;

export function normalizeMinutesInput(raw: string, fallback = 30): number {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(0, Math.min(1440, Math.round(parsed)));
}

/**
 * Compute the next simulated day-of-week (0=Sun..6=Sat) when toggling between
 * weekday and weekend schedules at `inspectMinute`.
 *
 * During early-morning hours (`00:00 <= inspectMinute < curfew.end`), curfew
 * rules inherit the previous evening's day-of-week (`(dow + 6) % 7`).
 * Therefore:
 * - Weekend early morning MUST use Saturday (`6`, whose eve is Friday `5`),
 *   NOT Friday (`5`, whose eve is Thursday `4`, a weekday).
 * - Weekday always uses Wednesday (`3`, whose eve is Tuesday `2`, also a weekday).
 */
export function computeToggledSimDow(
  isCurrentlyWeekend: boolean,
  inspectMinute: number,
  curfewEndStr: string,
): number {
  if (isCurrentlyWeekend) return 3;
  const curfewEndMin = parseClockMinutes(curfewEndStr);
  const isEarlyMorning = curfewEndMin > 0 && inspectMinute < curfewEndMin;
  return isEarlyMorning ? 6 : 5;
}

export type GroupScheduleStatus = 'allowed' | 'curfew' | 'outside';

export function getGroupScheduleStatus(
  inWindow: boolean,
  curfewActive: boolean,
): { status: GroupScheduleStatus; label: string } {
  if (curfewActive) return { status: 'curfew', label: '宵禁拦截' };
  if (inWindow) return { status: 'allowed', label: '放行中' };
  return { status: 'outside', label: '未到时段' };
}

export function clampSimMinuteFromRatio(ratio: number): number {
  const clamped = Math.max(0, Math.min(1, ratio));
  const raw = Math.round((clamped * 1440) / 5) * 5;
  return Math.max(0, Math.min(1435, raw));
}

export function getDirtyCategories(
  base: PolicyConfig,
  current: PolicyConfig,
): [boolean, boolean, boolean] {
  const scheduleDirty = JSON.stringify(base.curfew) !== JSON.stringify(current.curfew);
  const stripUsage = (groups: PolicyConfig['appGroups']) =>
    groups.map(({ usedMinutes: _u, ...rest }) => rest);
  const appsDirty =
    base.mode !== current.mode ||
    base.dailyLimitMinutes !== current.dailyLimitMinutes ||
    JSON.stringify(base.allowed) !== JSON.stringify(current.allowed) ||
    JSON.stringify(base.patterns) !== JSON.stringify(current.patterns) ||
    JSON.stringify(stripUsage(base.appGroups)) !== JSON.stringify(stripUsage(current.appGroups));
  const domainsDirty =
    JSON.stringify(base.allowedDomains) !== JSON.stringify(current.allowedDomains) ||
    JSON.stringify(base.assistantDomains ?? []) !== JSON.stringify(current.assistantDomains ?? []) ||
    JSON.stringify(base.blockedDomains) !== JSON.stringify(current.blockedDomains) ||
    JSON.stringify(base.allowedFrameDomains) !== JSON.stringify(current.allowedFrameDomains) ||
    JSON.stringify(base.allowedTitles) !== JSON.stringify(current.allowedTitles);
  return [scheduleDirty, appsDirty, domainsDirty];
}

export interface DetectedAppEntry {
  process: string;
  label: string;
  title: string;
  path?: string;
  source: DetectedAppSource;
  sources: DetectedAppSource[];
  protectedApp: boolean;
  protectionReason: string;
}

export type AppFilterTab = 'all' | 'running' | 'installed' | 'system';

export function insertInOrder(list: string[], item: string, beforeItem?: string): string[] {
  const cleanItem = normalizeProcessName(item);
  const filtered = list.filter((a) => normalizeProcessName(a) !== cleanItem);
  if (beforeItem) {
    const cleanBefore = normalizeProcessName(beforeItem);
    if (cleanBefore !== cleanItem) {
      const idx = filtered.findIndex((a) => normalizeProcessName(a) === cleanBefore);
      if (idx >= 0) {
        return [...filtered.slice(0, idx), cleanItem, ...filtered.slice(idx)];
      }
    }
  }
  return [...filtered, cleanItem];
}

export function isSameTarget(a: DropTarget | null, b: DropTarget | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.kind !== b.kind) return false;
  if (a.kind === 'group' && b.kind === 'group') {
    return a.groupId === b.groupId && a.beforeApp === b.beforeApp;
  }
  if ((a.kind === 'allowed' && b.kind === 'allowed') || (a.kind === 'patterns' && b.kind === 'patterns')) {
    return a.beforeApp === b.beforeApp;
  }
  return true;
}

export function parseDropZoneElement(el: Element): DropTarget | null {
  const raw = el.getAttribute('data-drop-zone');
  if (!raw) return null;
  if (raw === 'detected') return { kind: 'detected' };
  if (raw === 'allowed') return { kind: 'allowed' };
  if (raw === 'patterns') return { kind: 'patterns' };
  if (raw === 'new-group') return { kind: 'new-group' };
  if (raw.startsWith('group:')) {
    const groupId = raw.slice('group:'.length);
    return groupId ? { kind: 'group', groupId } : null;
  }
  return null;
}

export function isTargetInvalidForApp(protectedApp: boolean, target: DropTarget | null): boolean {
  if (!protectedApp || !target) return false;
  return target.kind === 'patterns' || target.kind === 'group' || target.kind === 'new-group';
}

export function computeSegments(startStr: string, endStr: string): { left: number; width: number }[] {
  const s = parseClockMinutes(startStr);
  const e = parseClockMinutes(endStr);
  if (s < 0 || e < 0) return [];
  if (s === e) return [{ left: 0, width: 100 }];
  if (s < e) {
    return [{ left: (s / 1440) * 100, width: ((e - s) / 1440) * 100 }];
  }
  return [
    { left: (s / 1440) * 100, width: ((1440 - s) / 1440) * 100 },
    { left: 0, width: (e / 1440) * 100 },
  ];
}

export type DomainTarget = 'allowed' | 'assistant' | 'blocked';

export function candidateDomains(hosts: string[] | undefined, policy: PolicyConfig): string[] {
  const known = new Set([
    ...policy.allowedDomains,
    ...(policy.assistantDomains ?? []),
    ...policy.blockedDomains,
  ]);
  return Array.from(
    new Set(
      (hosts ?? [])
        .map((raw) => normalizeDomainInput(raw))
        .filter(
          (host) =>
            host &&
            host.includes('.') &&
            host !== 'localhost' &&
            !host.startsWith('127.') &&
            host !== '::1' &&
            isValidDomainHost(host) &&
            !known.has(host),
        ),
    ),
  ).slice(0, 10);
}

// Pure merge so consecutive subscription callbacks can fold into the latest draft
// without depending on a stale React render.
export function addDomainsToPolicy(
  policy: PolicyConfig,
  target: DomainTarget,
  domains: string[],
): { policy: PolicyConfig; added: string[] } {
  const assistant = policy.assistantDomains ?? [];
  if (target === 'allowed') {
    const added = domains.filter((d) => !policy.allowedDomains.includes(d));
    if (!added.length) return { policy, added: [] };
    const addSet = new Set(added);
    return {
      policy: {
        ...policy,
        blockedDomains: policy.blockedDomains.filter((d) => !addSet.has(d)),
        allowedDomains: [...policy.allowedDomains, ...added],
      },
      added,
    };
  }
  if (target === 'assistant') {
    const added = domains.filter((d) => !assistant.includes(d));
    if (!added.length) return { policy, added: [] };
    const addSet = new Set(added);
    return {
      policy: {
        ...policy,
        blockedDomains: policy.blockedDomains.filter((d) => !addSet.has(d)),
        assistantDomains: [...assistant, ...added],
      },
      added,
    };
  }
  const added = domains.filter((d) => !policy.blockedDomains.includes(d));
  if (!added.length) return { policy, added: [] };
  const addSet = new Set(added);
  return {
    policy: {
      ...policy,
      allowedDomains: policy.allowedDomains.filter((d) => !addSet.has(d)),
      assistantDomains: assistant.filter((d) => !addSet.has(d)),
      blockedDomains: [...policy.blockedDomains, ...added],
    },
    added,
  };
}

export type AppRecordTarget =
  | { kind: 'allowed' }
  | { kind: 'patterns' }
  | { kind: 'group'; groupId: string };

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function normalizeAppList(rawApps: readonly string[]): string[] {
  return Array.from(new Set(rawApps.map((a) => normalizeProcessName(a)).filter(Boolean)));
}

export function splitProtectedApps(rawApps: readonly string[]): { valid: string[]; skipped: string[] } {
  const valid: string[] = [];
  const skipped: string[] = [];
  for (const app of normalizeAppList(rawApps)) {
    if (isProtectedRestrictedApp(app).protectedApp) skipped.push(app);
    else valid.push(app);
  }
  return { valid, skipped };
}

/**
 * Move or add app(s) into `allowed` (unlimited whitelist).
 * Enforces mutual exclusion: removes those apps from `patterns` and every `appGroup`.
 */
export function moveAppsToAllowed(
  policy: PolicyConfig,
  rawApps: readonly string[],
  beforeApp?: string,
): { policy: PolicyConfig; changed: boolean } {
  const cleanList = normalizeAppList(rawApps);
  if (!cleanList.length) return { policy, changed: false };
  const moveSet = new Set(cleanList);
  let nextAllowed = [...policy.allowed];
  if (cleanList.length === 1 && beforeApp) {
    nextAllowed = insertInOrder(nextAllowed, cleanList[0], beforeApp);
  } else {
    for (const a of cleanList) {
      if (!nextAllowed.some((x) => normalizeProcessName(x) === a)) {
        nextAllowed.push(a);
      }
    }
  }
  const nextPatterns = policy.patterns.filter((p) => !moveSet.has(normalizeProcessName(p)));
  let groupsChanged = false;
  const nextGroups = policy.appGroups.map((g) => {
    const filtered = g.apps.filter((a) => !moveSet.has(normalizeProcessName(a)));
    if (filtered.length !== g.apps.length) {
      groupsChanged = true;
      return { ...g, apps: filtered };
    }
    return g;
  });
  const changed =
    !arraysEqual(policy.allowed, nextAllowed) ||
    nextPatterns.length !== policy.patterns.length ||
    groupsChanged;
  if (!changed) return { policy, changed: false };
  return {
    policy: {
      ...policy,
      allowed: nextAllowed,
      patterns: nextPatterns,
      appGroups: nextGroups,
    },
    changed: true,
  };
}

/**
 * Move or add app(s) into `patterns` (restricted blacklist).
 * Skips protected browser/system apps and removes accepted apps from `allowed`.
 */
export function moveAppsToPatterns(
  policy: PolicyConfig,
  rawApps: readonly string[],
  beforeApp?: string,
): { policy: PolicyConfig; valid: string[]; skipped: string[]; changed: boolean } {
  const { valid, skipped } = splitProtectedApps(rawApps);
  if (!valid.length) return { policy, valid: [], skipped, changed: false };
  const moveSet = new Set(valid);
  let nextPatterns = [...policy.patterns];
  if (valid.length === 1 && beforeApp) {
    nextPatterns = insertInOrder(nextPatterns, valid[0], beforeApp);
  } else {
    for (const a of valid) {
      if (!nextPatterns.some((x) => normalizeProcessName(x) === a)) {
        nextPatterns.push(a);
      }
    }
  }
  const nextAllowed = policy.allowed.filter((a) => !moveSet.has(normalizeProcessName(a)));
  const changed =
    !arraysEqual(policy.patterns, nextPatterns) ||
    nextAllowed.length !== policy.allowed.length;
  if (!changed) return { policy, valid, skipped, changed: false };
  return {
    policy: {
      ...policy,
      allowed: nextAllowed,
      patterns: nextPatterns,
    },
    valid,
    skipped,
    changed: true,
  };
}

/**
 * Move or add app(s) into a target `appGroup`.
 * Skips protected browser/system apps, removes accepted apps from `allowed`
 * and from all other `appGroups` so each app belongs to at most one group.
 */
export function moveAppsToGroup(
  policy: PolicyConfig,
  groupId: string,
  rawApps: readonly string[],
  beforeApp?: string,
): { policy: PolicyConfig; valid: string[]; skipped: string[]; changed: boolean } {
  const { valid, skipped } = splitProtectedApps(rawApps);
  if (!valid.length || !policy.appGroups.some((g) => g.id === groupId)) {
    return { policy, valid, skipped, changed: false };
  }
  const moveSet = new Set(valid);
  const nextAllowed = policy.allowed.filter((a) => !moveSet.has(normalizeProcessName(a)));
  let groupsChanged = false;
  const nextGroups = policy.appGroups.map((g) => {
    if (g.id !== groupId) {
      const filtered = g.apps.filter((a) => !moveSet.has(normalizeProcessName(a)));
      if (filtered.length !== g.apps.length) {
        groupsChanged = true;
        return { ...g, apps: filtered };
      }
      return g;
    }
    let nextApps: string[];
    if (valid.length === 1 && beforeApp) {
      nextApps = insertInOrder(g.apps, valid[0], beforeApp);
    } else {
      nextApps = [...g.apps];
      for (const a of valid) {
        if (!nextApps.some((x) => normalizeProcessName(x) === a)) {
          nextApps.push(a);
        }
      }
    }
    if (!arraysEqual(g.apps, nextApps)) {
      groupsChanged = true;
      return { ...g, apps: nextApps };
    }
    return g;
  });
  const changed = nextAllowed.length !== policy.allowed.length || groupsChanged;
  if (!changed) return { policy, valid, skipped, changed: false };
  return {
    policy: {
      ...policy,
      allowed: nextAllowed,
      appGroups: nextGroups,
    },
    valid,
    skipped,
    changed: true,
  };
}

/**
 * Remove app(s) from their origin container (`allowed`, `patterns`, a specific `group`,
 * or all containers when `origin.kind === 'detected'`).
 * When removing from a group, also cleans `patterns` for apps no longer in any group.
 */
export function removeAppsFromOrigin(
  policy: PolicyConfig,
  rawApps: readonly string[],
  origin: DragOrigin,
): { policy: PolicyConfig; changed: boolean } {
  const cleanList = normalizeAppList(rawApps);
  if (!cleanList.length) return { policy, changed: false };
  const removeSet = new Set(cleanList);

  if (origin.kind === 'allowed') {
    const nextAllowed = policy.allowed.filter((a) => !removeSet.has(normalizeProcessName(a)));
    if (nextAllowed.length === policy.allowed.length) return { policy, changed: false };
    return { policy: { ...policy, allowed: nextAllowed }, changed: true };
  }

  if (origin.kind === 'patterns') {
    const nextPatterns = policy.patterns.filter((p) => !removeSet.has(normalizeProcessName(p)));
    if (nextPatterns.length === policy.patterns.length) return { policy, changed: false };
    return { policy: { ...policy, patterns: nextPatterns }, changed: true };
  }

  if (origin.kind === 'group') {
    let groupsChanged = false;
    const nextGroups = policy.appGroups.map((g) => {
      if (g.id !== origin.groupId) return g;
      const filtered = g.apps.filter((a) => !removeSet.has(normalizeProcessName(a)));
      if (filtered.length !== g.apps.length) {
        groupsChanged = true;
        return { ...g, apps: filtered };
      }
      return g;
    });
    const stillInAnyGroup = new Set(
      nextGroups.flatMap((g) => g.apps.map((a) => normalizeProcessName(a))),
    );
    const nextPatterns = policy.patterns.filter((p) => {
      const c = normalizeProcessName(p);
      return !removeSet.has(c) || stillInAnyGroup.has(c);
    });
    const changed = groupsChanged || nextPatterns.length !== policy.patterns.length;
    if (!changed) return { policy, changed: false };
    return {
      policy: {
        ...policy,
        patterns: nextPatterns,
        appGroups: nextGroups,
      },
      changed: true,
    };
  }

  const nextAllowed = policy.allowed.filter((a) => !removeSet.has(normalizeProcessName(a)));
  const nextPatterns = policy.patterns.filter((p) => !removeSet.has(normalizeProcessName(p)));
  let groupsChanged = false;
  const nextGroups = policy.appGroups.map((g) => {
    const filtered = g.apps.filter((a) => !removeSet.has(normalizeProcessName(a)));
    if (filtered.length !== g.apps.length) {
      groupsChanged = true;
      return { ...g, apps: filtered };
    }
    return g;
  });
  const changed =
    nextAllowed.length !== policy.allowed.length ||
    nextPatterns.length !== policy.patterns.length ||
    groupsChanged;
  if (!changed) return { policy, changed: false };
  return {
    policy: {
      ...policy,
      allowed: nextAllowed,
      patterns: nextPatterns,
      appGroups: nextGroups,
    },
    changed: true,
  };
}

/**
 * Append a new app group while enforcing mutual exclusion:
 * strips the group's apps from `allowed` and all existing `appGroups`.
 */
export function createAppGroupInPolicy(policy: PolicyConfig, group: AppGroup): PolicyConfig {
  const cleanApps = normalizeAppList(group.apps);
  const appSet = new Set(cleanApps);
  return {
    ...policy,
    allowed: policy.allowed.filter((a) => !appSet.has(normalizeProcessName(a))),
    appGroups: [
      ...policy.appGroups.map((g) => ({
        ...g,
        apps: g.apps.filter((a) => !appSet.has(normalizeProcessName(a))),
      })),
      { ...group, apps: cleanApps },
    ],
  };
}

/**
 * Delete an app group and clean up any of its apps from `patterns`
 * that are not still referenced by another remaining group.
 */
export function deleteAppGroupFromPolicy(policy: PolicyConfig, groupId: string): PolicyConfig {
  const target = policy.appGroups.find((g) => g.id === groupId);
  if (!target) return policy;
  const remainingGroups = policy.appGroups.filter((g) => g.id !== groupId);
  const stillInOtherGroup = new Set(
    remainingGroups.flatMap((g) => g.apps.map((a) => normalizeProcessName(a))),
  );
  const removedApps = new Set(target.apps.map((a) => normalizeProcessName(a)));
  return {
    ...policy,
    patterns: policy.patterns.filter((p) => {
      const clean = normalizeProcessName(p);
      return !removedApps.has(clean) || stillInOtherGroup.has(clean);
    }),
    appGroups: remainingGroups,
  };
}

export function addAppToPolicyTarget(
  policy: PolicyConfig,
  target: AppRecordTarget,
  rawProc: string,
): { policy: PolicyConfig; added: boolean } {
  const clean = normalizeProcessName(rawProc);
  if (!clean || QUICK_PICK_EXCLUDED_PROCS.has(clean)) return { policy, added: false };
  if (target.kind === 'allowed') {
    if (policy.allowed.some((a) => normalizeProcessName(a) === clean)) return { policy, added: false };
    const { policy: next, changed } = moveAppsToAllowed(policy, [clean]);
    return { policy: next, added: changed };
  }
  if (isProtectedRestrictedApp(clean).protectedApp) return { policy, added: false };
  if (target.kind === 'patterns') {
    if (policy.patterns.some((p) => normalizeProcessName(p) === clean)) return { policy, added: false };
    const { policy: next, changed } = moveAppsToPatterns(policy, [clean]);
    return { policy: next, added: changed };
  }
  const grp = policy.appGroups.find((g) => g.id === target.groupId);
  if (!grp || grp.apps.some((a) => normalizeProcessName(a) === clean)) return { policy, added: false };
  const { policy: next, changed } = moveAppsToGroup(policy, target.groupId, [clean]);
  return { policy: next, added: changed };
}
