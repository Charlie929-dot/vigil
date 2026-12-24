// @ts-check
import { extractHostname, isValidDomainHost, normalizeDomainList } from './policy.js';
import {
  GOAL_EXPECTED_APP_GROUP_MAX_LENGTH,
  GOAL_EXPECTED_DOMAIN_MAX_LENGTH,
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
