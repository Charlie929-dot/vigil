// @ts-check
import { isValidGrantApp, normalizeProcessName, RECOGNIZED_BROWSERS, PROTECTED_SYSTEM_PROCS, extractHostname, isValidDomainHost, normalizeDomainList } from './policy.js';
import {
  GOAL_ALLOWANCE_MAX_GRANTS, GOAL_ALLOWANCE_TOKEN_MAX_LENGTH,
  GOAL_EXPECTED_DOMAIN_MAX_LENGTH,
  GOAL_EXPECTED_MAX_APPS,
  GOAL_EXPECTED_MAX_DOMAINS,
} from './limits.js';

const INVALID_DOMAINS = '请输入 1–16 个有效域名';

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

/** @param {number} revision @param {string[]} revocations @param {{token:string}[]} credentials @param {string} [challenge] */
export function goalSetPayload(revision, revocations, credentials, challenge) {
  if (challenge !== undefined && (typeof challenge !== 'string' || !/^[a-f0-9]{32}$/.test(challenge))) return null;
  if (!Number.isSafeInteger(revision) || revision <= 0 ||
      !Array.isArray(revocations) || revocations.length > 256 ||
      revocations.some(hash => typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) ||
      !Array.isArray(credentials) || credentials.length > GOAL_ALLOWANCE_MAX_GRANTS ||
      credentials.some(c => typeof c?.token !== 'string' || c.token.length > GOAL_ALLOWANCE_TOKEN_MAX_LENGTH)) return null;
  return 'goal-set1:' + JSON.stringify([revision, revocations, credentials.map(c => c.token), ...(challenge ? [challenge] : [])]);
}
