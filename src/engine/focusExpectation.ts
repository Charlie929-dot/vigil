import type { FocusExpectationRequest, FocusTask, PolicyConfig } from '../types';
import {
  PROTECTED_SYSTEM_PROCS,
  RECOGNIZED_BROWSERS,
  formatAppLabel,
  domainMatches,
  extractHostname,
  isValidDomainHost,
  isValidGrantApp,
  normalizeDomainList,
  normalizeProcessName,
} from './policy';
import { expectationGroups, cleanExpectedAppGroupId, cleanExpectedApps, cleanExpectedDomains } from '../../server/goal-expectation.js';
import {
  FOCUS_EXPECTED_MAX_DOMAINS,
  FOCUS_EXPECTED_MAX_PROCESSES,
  FOCUS_MAX_GOAL_IDS,
  GOAL_EXPECTED_DOMAIN_MAX_LENGTH,
  GOAL_EXPECTED_MAX_DOMAINS,
  GOAL_ID_MAX_LENGTH,
} from '../../server/limits.js';

const INVALID_SHAPE = '预期设置格式无效';
const INVALID_PROCESS = '预期应用名称无效';
const INVALID_DOMAIN = '预期网站域名无效';
const INVALID_GOAL_ID = '预期目标编号无效';
const GOAL_ID_PATTERN = /^[A-Za-z0-9:_-]+$/;

function cleanFocusProcesses(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new Error(INVALID_SHAPE);
  if (raw.length > FOCUS_EXPECTED_MAX_PROCESSES) {
    throw new Error(`预期应用过多（最多 ${FOCUS_EXPECTED_MAX_PROCESSES} 个）`);
  }
  const processes = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string' || /[\x00-\x1f\x7f]/.test(item)) throw new Error(INVALID_PROCESS);
    const proc = normalizeProcessName(item);
    if (!proc || !isValidGrantApp(proc)) throw new Error(INVALID_PROCESS);
    processes.add(proc);
  }
  return [...processes].sort();
}

function cleanFocusDomains(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new Error(INVALID_SHAPE);
  if (raw.length > FOCUS_EXPECTED_MAX_DOMAINS) {
    throw new Error(`预期网站过多（最多 ${FOCUS_EXPECTED_MAX_DOMAINS} 个）`);
  }
  const domains = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') throw new Error(INVALID_DOMAIN);
    const trimmed = item.trim();
    if (
      !trimmed ||
      (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) && !/^https?:\/\//i.test(trimmed))
    ) {
      throw new Error(INVALID_DOMAIN);
    }
    const extracted = extractHostname(trimmed) || trimmed.replace(/^\.+|\.+$/g, '').toLowerCase();
    const candidate = extracted.replace(/^www\.(?=[^.]+\.)/, '');
    if (
      !candidate ||
      !candidate.includes('.') ||
      candidate.length > GOAL_EXPECTED_DOMAIN_MAX_LENGTH ||
      !isValidDomainHost(candidate)
    ) {
      throw new Error(INVALID_DOMAIN);
    }
    domains.add(candidate);
  }
  return [...domains].sort();
}

function cleanGoalIds(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error(INVALID_SHAPE);
  if (raw.length > FOCUS_MAX_GOAL_IDS) throw new Error(INVALID_SHAPE);
  const ids = new Set<string>();
  for (const item of raw) {
    if (
      typeof item !== 'string' ||
      item.length === 0 ||
      item.length > GOAL_ID_MAX_LENGTH ||
      !GOAL_ID_PATTERN.test(item)
    ) {
      throw new Error(INVALID_GOAL_ID);
    }
    ids.add(item);
  }
  return [...ids].sort();
}

export function sanitizeFocusExpectation(input: unknown): FocusExpectationRequest | null {
  if (input === null) return null;
  if (typeof input !== 'object' || Array.isArray(input)) throw new Error(INVALID_SHAPE);
  const record = input as Record<string, unknown>;
  return {
    processes: cleanFocusProcesses(record.processes),
    domains: cleanFocusDomains(record.domains),
    goalIds: cleanGoalIds(record.goalIds),
  };
}

export interface ResolvedExpectation {
  active: boolean;
  processes: string[];
  domains: string[];
  groupLabels: string[];
  missingGroups: string[];
  tooLarge: boolean;
  key: string;
}

export interface ForegroundInput {
  watcherReady: boolean;
  process: string;
  host: string | null;
  self: boolean;
  title?: string;
}

export type ExpectationVerdict =
  | { kind: 'match' | 'neutral' | 'unavailable' }
  | { kind: 'offTarget'; reason: 'app' | 'browser' | 'browser-unknown' };

function readMemberGroupId(raw: unknown): string | undefined {
  try {
    return cleanExpectedAppGroupId(raw);
  } catch {
    return undefined;
  }
}

// Stored tasks are validated per goal (max 16 domains); tolerate legacy or raw
// arrays beyond that so the round union cap is applied without throwing.
function readMemberDomains(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (Array.isArray(raw) && raw.length <= GOAL_EXPECTED_MAX_DOMAINS) {
    try {
      return cleanExpectedDomains(raw) ?? [];
    } catch {
      return normalizeDomainList(raw as string[]);
    }
  }
  return normalizeDomainList(raw as string[] | string);
}

export function isFocusAppProcess(proc: string): boolean {
  return isValidGrantApp(proc) && !RECOGNIZED_BROWSERS.has(proc) && !PROTECTED_SYSTEM_PROCS.has(proc);
}

export function resolveExpectation(
  members: Array<Pick<FocusTask, 'expectedAppGroupId' | 'expectedApps' | 'expectedDomains'>>,
  policy: (Pick<PolicyConfig, 'appGroups'> & Partial<Pick<PolicyConfig, 'allowed'>>) | null | undefined,
): ResolvedExpectation {
  const groups = expectationGroups(policy);
  const processes = new Set<string>();
  const domains = new Set<string>();
  const groupLabels = new Set<string>();
  const missingGroups = new Set<string>();

  for (const member of Array.isArray(members) ? members : []) {
    const groupId = readMemberGroupId(member?.expectedAppGroupId);
    if (groupId) {
      const group = groups.find((entry) => entry && entry.id === groupId);
      if (!group) {
        missingGroups.add(groupId);
      } else {
        const label = typeof group.label === 'string' ? group.label.trim() : '';
        if (label) groupLabels.add(label);
        for (const app of Array.isArray(group.apps) ? group.apps : []) {
          const proc = normalizeProcessName(app);
          if (!isFocusAppProcess(proc)) continue;
          processes.add(proc);
        }
      }
    }
    try {
      for (const proc of cleanExpectedApps(member?.expectedApps) ?? []) {
        processes.add(proc);
        groupLabels.add(formatAppLabel(proc));
      }
    } catch { /* Ignore malformed stored apps, retaining other valid expectations. */ }
    for (const domain of readMemberDomains(member?.expectedDomains)) domains.add(domain);
  }

  const sortedProcesses = [...processes].sort();
  const sortedDomains = [...domains].sort();
  const sortedLabels = [...groupLabels].sort();
  const sortedMissing = [...missingGroups].sort();
  const tooLarge = sortedProcesses.length > FOCUS_EXPECTED_MAX_PROCESSES
    || sortedDomains.length > FOCUS_EXPECTED_MAX_DOMAINS;
  const active = !tooLarge && (sortedProcesses.length > 0 || sortedDomains.length > 0);

  return {
    active,
    processes: sortedProcesses,
    domains: sortedDomains,
    groupLabels: sortedLabels,
    missingGroups: sortedMissing,
    tooLarge,
    key: active ? JSON.stringify({ processes: sortedProcesses, domains: sortedDomains }) : '',
  };
}

// Member changes re-resolve every round member from its current stored fields,
// falling back to the start-time snapshot if the task disappeared.
export function resolveRoundExpectation(
  members: Array<Pick<FocusTask, 'id' | 'expectedAppGroupId' | 'expectedApps' | 'expectedDomains'>>,
  currentTasks: Array<Pick<FocusTask, 'id' | 'expectedAppGroupId' | 'expectedApps' | 'expectedDomains'>>,
  policy: (Pick<PolicyConfig, 'appGroups'> & Partial<Pick<PolicyConfig, 'allowed'>>) | null | undefined,
): ResolvedExpectation {
  const current = new Map<string, Pick<FocusTask, 'id' | 'expectedAppGroupId' | 'expectedApps' | 'expectedDomains'>>();
  for (const task of Array.isArray(currentTasks) ? currentTasks : []) {
    if (task && typeof task.id === 'string') current.set(task.id, task);
  }
  return resolveExpectation(
    (Array.isArray(members) ? members : []).map(member => current.get(member?.id) ?? member),
    policy,
  );
}

export function evaluateForeground(
  expected: Pick<ResolvedExpectation, 'active' | 'processes' | 'domains'>,
  input: ForegroundInput,
): ExpectationVerdict {
  if (!expected.active || !input.watcherReady) return { kind: 'unavailable' };
  const proc = normalizeProcessName(input.process);
  if (!proc || proc === 'unknown') return { kind: 'unavailable' };
  if (input.self || PROTECTED_SYSTEM_PROCS.has(proc)) return { kind: 'neutral' };
  if (RECOGNIZED_BROWSERS.has(proc)) {
    const host = typeof input.host === 'string' ? extractHostname(input.host) : null;
    if (!host) return { kind: 'offTarget', reason: 'browser-unknown' };
    return expected.domains.some((domain) => domainMatches(host, domain))
      ? { kind: 'match' }
      : { kind: 'offTarget', reason: 'browser' };
  }
  return expected.processes.some((entry) => normalizeProcessName(entry) === proc)
    ? { kind: 'match' }
    : { kind: 'offTarget', reason: 'app' };
}
