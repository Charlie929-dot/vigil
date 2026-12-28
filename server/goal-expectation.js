// @ts-check
import { isValidGrantApp, normalizeProcessName, RECOGNIZED_BROWSERS, PROTECTED_SYSTEM_PROCS, extractHostname, isValidDomainHost, normalizeDomainList } from './policy.js';
import {
  GOAL_EXPECTED_APP_GROUP_MAX_LENGTH,
  GOAL_EXPECTED_DOMAIN_MAX_LENGTH,
  GOAL_EXPECTED_MAX_APPS,
  GOAL_EXPECTED_MAX_DOMAINS,
} from './limits.js';

const INVALID_APP_GROUP = '应用组编号无效';
const INVALID_DOMAINS = '请输入 1–16 个有效域名';

/**
 * @param {unknown} raw
 * @returns {string | undefined}
 */
export function cleanExpectedAppGroupId(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string' || /[\x00-\x1f\x7f]/.test(raw)) throw new Error(INVALID_APP_GROUP);
  const clean = raw.trim();
  if (!clean) return undefined;
  if (clean.length > GOAL_EXPECTED_APP_GROUP_MAX_LENGTH) throw new Error(INVALID_APP_GROUP);
  return clean;
}

/**
 * Detect legacy app-group expectation fields anywhere in a goal write request
 * (batch rows, single row, patch, and nested children). Only own properties count.
 * @param {unknown} input
 * @returns {boolean}
 */
export function legacyExpectedAppGroupIdRequested(input) {
  /** @type {Set<object>} */
  const seen = new Set();
  /** @param {unknown} value */
  const visit = value => {
    if (!value || typeof value !== 'object' || seen.has(value)) return false;
    seen.add(value);
    if (Array.isArray(value)) return value.some(visit);
    const record = /** @type {Record<string, unknown>} */ (value);
    if (Object.hasOwn(record, 'expectedAppGroupId')) return true;
    if (Array.isArray(record.batch) && record.batch.some(visit)) return true;
    if (record.patch && typeof record.patch === 'object' && visit(record.patch)) return true;
    if (Array.isArray(record.children) && record.children.some(visit)) return true;
    return false;
  };
  return visit(input);
}

/**
 * @param {unknown} raw
 * @returns {string[] | undefined}
 */
export function cleanExpectedDomains(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.length > GOAL_EXPECTED_MAX_DOMAINS) throw new Error(INVALID_DOMAINS);
  if (raw.length === 0) return undefined;
  for (const item of raw) {
    if (typeof item !== 'string') throw new Error(INVALID_DOMAINS);
    const trimmed = item.trim();
    if (!trimmed || /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) && !/^https?:\/\//i.test(trimmed)) {
      throw new Error(INVALID_DOMAINS);
    }
    const extracted = extractHostname(trimmed) || trimmed.replace(/^\.+|\.+$/g, '').toLowerCase();
    const candidate = extracted.replace(/^www\.(?=[^.]+\.)/, '');
    if (
      !candidate ||
      !candidate.includes('.') ||
      candidate.length > GOAL_EXPECTED_DOMAIN_MAX_LENGTH ||
      !isValidDomainHost(candidate)
    ) {
      throw new Error(INVALID_DOMAINS);
    }
  }
  return [...new Set(normalizeDomainList(raw))].sort();
}

/**
 * A view for expectation pickers only. Never feed virtual groups into access rules.
 * @param {{ appGroups?: import('../src/types').AppGroup[], allowed?: string[] } | null | undefined} policy
 * @returns {import('../src/types').AppGroup[]}
 */
export function expectationGroups(policy) {
  const groups = Array.isArray(policy?.appGroups) ? policy.appGroups : [];
  if (!Array.isArray(policy?.allowed) || !policy.allowed.length || groups.some(g => g?.id === '@allowed'))
    return groups;
  return [...groups, { id: '@allowed', label: '不限时应用', apps: policy.allowed,
    start: '00:00', end: '00:00', minutes: 0, usedMinutes: 0, color: '' }];
}

/** @param {unknown} raw */
export function cleanExpectedApps(raw) {
  if (raw == null) return undefined;
  if (!Array.isArray(raw) || raw.length > GOAL_EXPECTED_MAX_APPS)
    throw new Error('预期应用最多 ' + GOAL_EXPECTED_MAX_APPS + ' 个');
  const apps = new Set();
  for (const name of raw) {
    if (typeof name !== 'string' || !isValidGrantApp(name) || /[\x00-\x1f\x7f]/.test(name))
      throw new Error('请输入应用进程名，如 Code.exe');
    const proc = normalizeProcessName(name);
    if (RECOGNIZED_BROWSERS.has(proc)) throw new Error('浏览器请填写具体网站');
    if (PROTECTED_SYSTEM_PROCS.has(proc) || !isValidGrantApp(proc) || normalizeProcessName(proc) !== proc)
      throw new Error('预期应用名称无效');
    apps.add(proc);
  }
  return apps.size ? [...apps].sort() : undefined;
}
