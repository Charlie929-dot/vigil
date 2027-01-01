// @ts-check
/** @typedef {import('../src/types').PolicyConfig & { assistantDomains?: string[] }} PolicyConfig */
/** @typedef {import('../src/types').PolicyEvaluation} Evaluation */
/** @typedef {import('../src/types').GroupGrant} Grant */
/** @typedef {import('../src/types').TempGrant} TempGrant */
/** @typedef {import('../src/types').BonusGrant} BonusGrant */
/** @typedef {import('../src/types').UsageSummaryModel} UsageSummaryModel */
/** @typedef {import('../src/types').UsageScopeChip} UsageScopeChip */
/** @typedef {import('../src/types').AppGroup} Group */
/** @typedef {import('../src/types').GoalExpectationCredential} GoalExpectationCredential */
import {
  GOAL_ALLOWANCE_TOKEN_MAX_LENGTH,
  GOAL_EXPECTED_DOMAIN_MAX_LENGTH,
  GOAL_EXPECTED_MAX_APPS,
  GOAL_EXPECTED_MAX_DOMAINS,
  GOAL_ID_MAX_LENGTH,
} from './limits.js';

export const RECOGNIZED_BROWSERS = new Set([
  'chrome',
  'msedge',
  'firefox',
  'brave',
  'arc',
  'opera',
  'vivaldi',
  'safari',
  'chromium',
]);

// OS shell & recovery tools that must never be shielded (even during curfew or PA outages).
export const PROTECTED_SYSTEM_PROCS = new Set([
  'explorer',
  'dwm',
  'taskmgr',
  'systemsettings',
  'searchhost',
  'shellexperiencehost',
  'startmenuexperiencehost',
  'applicationframehost',
  'textinputhost',
  'lockapp',
  'csrss',
  'winlogon',
  'consent',
  'snippingtool',
  'screenclippinghost',
]);

/** @param {string} value */
export function parseClockMinutes(value) {
  const parts = String(value || '').trim().split(':');
  if (parts.length !== 2) return -1;
  const h = Number(parts[0]);
  const m = Number(parts[1]);
  if (!Number.isInteger(h) || !Number.isInteger(m) || h < 0 || h > 23 || m < 0 || m > 59) {
    return -1;
  }
  return h * 60 + m;
}

/** @param {number} minuteOfDay */
export function formatClockMinutes(minuteOfDay) {
  const normalized = ((Math.round(minuteOfDay) % 1440) + 1440) % 1440;
  const h = Math.floor(normalized / 60);
  const m = normalized % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/** @param {string} raw */
export function normalizeProcessName(raw) {
  let clean = String(raw || '').trim().toLowerCase();
  const slashIdx = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
  if (slashIdx >= 0) clean = clean.slice(slashIdx + 1);
  if (clean.endsWith('.exe')) clean = clean.slice(0, -4).trim();
  return clean;
}

/** @param {string} startStr @param {string} endStr @param {number} minuteOfDay */
export function isWindowCovering(startStr, endStr, minuteOfDay) {
  const start = parseClockMinutes(startStr);
  const end = parseClockMinutes(endStr);
  if (start < 0 || end < 0) return false;
  if (start === end) return true;
  if (start < end) return minuteOfDay >= start && minuteOfDay < end;
  return minuteOfDay >= start || minuteOfDay < end;
}

/** @param {PolicyConfig['curfew']} curfew @param {number} minuteOfDay @param {number} dayOfWeek */
export function isCurfewActiveAt(curfew, minuteOfDay, dayOfWeek) {
  if (!curfew?.enabled) return false;
  const end = parseClockMinutes(curfew.end);
  if (end < 0) return false;
  const weekdayStart = parseClockMinutes(curfew.weekdayStart);
  const weekendStart = parseClockMinutes(curfew.weekendStart);
  const startForDay = (/** @type {number} */ d) => (d === 5 || d === 6 ? weekendStart : weekdayStart);
  const todayStart = startForDay(dayOfWeek);
  const prevDay = (dayOfWeek + 6) % 7;
  const prevStart = startForDay(prevDay);

  // Yesterday's overnight curfew spills past midnight into [00:00, end).
  if (prevStart >= 0 && prevStart > end && minuteOfDay < end) {
    return true;
  }
  // Yesterday's post-midnight start (e.g. weekendStart=00:30 while weekdayStart=23:30, end=06:30)
  // applies on the following morning when today's own rule is overnight (todayStart > end).
  if (prevStart >= 0 && prevStart < end && todayStart > end && minuteOfDay >= prevStart && minuteOfDay < end) {
    return true;
  }
  // Today's curfew window: daytime [todayStart, end) or overnight tonight [todayStart, 24:00).
  if (todayStart >= 0 && todayStart !== end) {
    if (todayStart < end) {
      return minuteOfDay >= todayStart && minuteOfDay < end;
    }
    return minuteOfDay >= todayStart;
  }
  return false;
}

/** @param {PolicyConfig['curfew']} curfew @param {Date} [now] */
export function nextCurfewStart(curfew, now = new Date()) {
  if (!curfew?.enabled) return '';
  const end = parseClockMinutes(curfew.end);
  if (end < 0) return '';
  const minute = now.getHours() * 60 + now.getMinutes();
  const wdStart = parseClockMinutes(curfew.weekdayStart);
  const weStart = parseClockMinutes(curfew.weekendStart);
  const isPureDaytime = (wdStart < 0 || wdStart < end) && (weStart < 0 || weStart < end);

  if (isPureDaytime) {
    for (let i = 0; i <= 7; i++) {
      const d = new Date(now.getTime() + i * 86400_000);
      const dow = d.getDay();
      const raw = dow === 5 || dow === 6 ? curfew.weekendStart : curfew.weekdayStart;
      const start = parseClockMinutes(raw);
      if (start < 0 || start === end) continue;
      if (i === 0 && minute >= end) continue;
      return String(raw || '').trim();
    }
    return '';
  }

  const todayDow = now.getDay();
  const todayStart = todayDow === 5 || todayDow === 6 ? weStart : wdStart;
  for (let i = 0; i <= 8; i++) {
    const d = new Date(now.getTime() + (i - 1) * 86400_000);
    const eve = d.getDay();
    const raw = eve === 5 || eve === 6 ? curfew.weekendStart : curfew.weekdayStart;
    const start = parseClockMinutes(raw);
    if (start < 0 || start === end) continue;
    if (i === 0 && start < end && todayStart < end) continue;
    const stop = i * 1440 + end;
    if (minute >= stop) continue;
    return String(raw || '').trim();
  }
  return '';
}

/** @param {string | null | undefined} host */
export function isIpv6Literal(host) {
  return typeof host === 'string' && host.startsWith('[') && host.endsWith(']') && host.includes(':');
}

/** Strict wire-format host sanitizer shared with browser extension DNR rules.
 * Accepts valid DNS hostnames, IPv4, and bracketed/bare IPv6 literals.
 * @param {unknown} raw
 * @returns {string | null} */
export function sanitizeDomainHost(raw) {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toLowerCase();
  if (!value || /[\s/?#@\\*%]/.test(value)) return null;

  const looksBracketedIpv6 = value.startsWith('[') && value.endsWith(']');
  const colonCount = (value.match(/:/g) || []).length;
  const looksBareIpv6 = !looksBracketedIpv6 && colonCount >= 2 && /^[0-9a-f:.]+$/i.test(value);

  if (looksBracketedIpv6 || looksBareIpv6) {
    const inner = looksBracketedIpv6 ? value.slice(1, -1) : value;
    if (!inner || !inner.includes(':') || !/^[0-9a-f:.]+$/i.test(inner)) return null;
    try {
      const host = new URL(`https://[${inner}]`).hostname.toLowerCase();
      if (isIpv6Literal(host) && host.length <= 253) {
        return host;
      }
    } catch {
      return null;
    }
    return null;
  }

  if (value.includes(':') || value.includes('[') || value.includes(']')) return null;
  try {
    const host = new URL(`https://${value}`).hostname.replace(/\.+$/, '');
    if (
      host.length > 0 &&
      host.length <= 253 &&
      host.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    ) {
      return host;
    }
  } catch {
    return null;
  }
  return null;
}

/** Strict wire-format domain list sanitizer (deduplicated, preserves IPv6 literals).
 * @param {unknown} list
 * @returns {string[]} */
export function sanitizeDomainList(list) {
  if (!Array.isArray(list)) return [];
  /** @type {Set<string>} */
  const out = new Set();
  for (const raw of list) {
    const host = sanitizeDomainHost(raw);
    if (host) out.add(host);
  }
  return [...out];
}

/** Normalize a domain array or comma-separated string into unique valid lowercase hostnames.
 * @param {string[] | string | null | undefined} entries
 * @returns {string[]} */
export function normalizeDomainList(entries) {
  const rawList = Array.isArray(entries)
    ? entries
    : typeof entries === 'string'
      ? entries.split(/[,;\r\n]+/)
      : [];
  /** @type {string[]} */
  const out = [];
  for (const raw of rawList) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const directIpv6 = sanitizeDomainHost(trimmed);
    const extracted = (directIpv6 && isIpv6Literal(directIpv6))
      ? directIpv6
      : (extractHostname(trimmed) || trimmed.replace(/^\.+|\.+$/g, '').toLowerCase());
    const candidate = isIpv6Literal(extracted) ? extracted : extracted.replace(/^www\.(?=[^.]+\.)/, '');
    if (!isValidDomainHost(candidate)) continue;
    if (!out.includes(candidate)) out.push(candidate);
  }
  return out;
}

/** Match configured assistant domains and their subdomains on dot boundaries only.
 * @param {string | null | undefined} host
 * @param {string[] | string | null | undefined} [assistantDomains] */
export function isAssistantHost(host, assistantDomains = []) {
  const h = String(host || '').trim().toLowerCase().replace(/\.+$/, '');
  if (!h) return false;
  const domains = normalizeDomainList(assistantDomains);
  if (!domains.length) return false;
  return domains.some((d) => h === d || (!isIpv6Literal(d) && h.endsWith(`.${d}`)));
}

/** @param {string | null | undefined} host */
export function isValidDomainHost(host) {
  const h = String(host || '').trim().toLowerCase().replace(/\.+$/, '');
  if (!h || h.length > 253) return false;
  if (isIpv6Literal(h)) return sanitizeDomainHost(h) === h;
  return h.split('.').every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part));
}

/** @param {string | null | undefined} name */
export function isValidGrantApp(name) {
  const raw = String(name || '').trim();
  if (!raw || /[\\/]/.test(raw)) return false;
  const n = normalizeProcessName(raw);
  if (!n || n.length > 128 || n === 'agentlock' || n === 'vigil' || n === '__self__') return false;
  if (/[\\/:*?"|<>,，\x00-\x1f\x7f]/.test(n)) return false;
  if (/[^\S ]/.test(n) || / {2,}/.test(n)) return false;
  return true;
}

/** @param {unknown} raw */
export function normalizeReason(raw) {
  if (raw === undefined || raw === null) return '';
  const s = String(raw).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s.slice(0, 80);
}

/** @param {unknown} entries @returns {string[]} */
export function normalizeTasks(entries) {
  if (!Array.isArray(entries)) return [];
  /** @type {string[]} */
  const out = [];
  for (const raw of entries) {
    if (typeof raw !== 'string') continue;
    const clean = raw.replace(/[\r\n\t|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (clean && !out.includes(clean)) {
      out.push(clean);
      if (out.length >= 24) break;
    }
  }
  return out;
}

/** @param {string | undefined} urlInput */
export function extractHostname(urlInput) {
  if (!urlInput || !String(urlInput).trim()) return null;
  let raw = String(urlInput).trim();
  if (/^view-source:/i.test(raw)) {
    const inner = raw.slice('view-source:'.length).trim();
    if (!/^https?:\/\//i.test(inner)) return null;
    raw = inner;
  }
  if (/^(about:|chrome:|edge:|file:|chrome-extension:|moz-extension:|data:|blob:|javascript:)/i.test(raw)) return null;
  const bareIpv6 = sanitizeDomainHost(raw);
  if (bareIpv6 && isIpv6Literal(bareIpv6)) return bareIpv6;
  try {
    const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    return new URL(withScheme).hostname.toLowerCase().replace(/\.+$/, '');
  } catch {
    return null;
  }
}

/** @param {string} host @param {string} ruleDomain */
export function domainMatches(host, ruleDomain) {
  const h = String(host || '').toLowerCase().replace(/\.+$/, '');
  const d = String(ruleDomain || '').trim().toLowerCase().replace(/\.+$/, '');
  if (!h || !d) return false;
  const isSingleLabelOrIp = !d.includes('.') || /^[\d.]+$/.test(d) || isIpv6Literal(d);
  if (isSingleLabelOrIp) return h === d;
  return h === d || h.endsWith(`.${d}`);
}

/** @param {string} proc @param {string} entry */
export function matchesAllowedProcess(proc, entry) {
  const p = normalizeProcessName(proc);
  const raw = String(entry || '').trim().toLowerCase();
  if (!p || !raw) return false;
  if (raw.endsWith('*')) {
    const prefix = normalizeProcessName(raw.slice(0, -1));
    return Boolean(prefix) && p.startsWith(prefix);
  }
  const rule = normalizeProcessName(raw);
  if (!rule) return false;
  return p === rule || p.startsWith(`${rule}-`) || p.startsWith(`${rule}_`);
}

/** @param {string} proc @param {string} pattern */
export function matchesBlockedPattern(proc, pattern) {
  const p = normalizeProcessName(proc);
  const raw = String(pattern || '').trim().toLowerCase();
  if (!p || !raw) return false;
  if (raw.endsWith('*')) {
    const prefix = normalizeProcessName(raw.slice(0, -1));
    return Boolean(prefix) && p.startsWith(prefix);
  }
  const clean = normalizeProcessName(raw);
  if (!clean) return false;
  return p === clean || p.includes(clean);
}

/** @param {PolicyConfig} config */
export function serializeAgentLockConfig(config) {
  const assistantDomains = normalizeDomainList(config.assistantDomains);
  const blockedApps = Array.isArray(config.blockedApps)
    ? [...new Set(config.blockedApps.map(normalizeProcessName).filter(Boolean))]
    : [];
  const lines = [
    `mode=${config.mode}`,
    `patterns=${config.patterns.join(',')}`,
    `allowed=${config.allowed.join(',')}`,
    `blocked_apps=${blockedApps.join(',')}`,
    `allowed_titles=${config.allowedTitles.join(',')}`,
    `allowed_domains=${config.allowedDomains.join(',')}`,
    `assistant_domains=${assistantDomains.join(',')}`,
    `blocked_domains=${config.blockedDomains.join(',')}`,
    `allowed_frame_domains=${config.allowedFrameDomains.join(',')}`,
    `daily_limit_minutes=${config.dailyLimitMinutes}`,
    `grace_minutes=${config.graceMinutes}`,
    `grace_per_day=${config.gracePerDay}`,
    `warn_seconds=${config.warnSeconds}`,
    `alert_minutes=${config.alertMinutes}`,
    `curfew_enabled=${config.curfew.enabled ? 1 : 0}`,
    `curfew_weekday=${config.curfew.weekdayStart}`,
    `curfew_weekend=${config.curfew.weekendStart}`,
    `curfew_end=${config.curfew.end}`,
  ];
  for (const g of config.appGroups) {
    const safeLabel = String(g.label || g.id).replace(/[|\r\n]+/g, ' ').trim();
    const safeColor = String(g.color || '').replace(/[|\r\n]+/g, '').trim();
    const usedMins = Number.isFinite(Number(g.usedMinutes)) ? Math.max(0, Number(g.usedMinutes)) : 0;
    lines.push(`app_group=${g.id}|${g.start}|${g.end}|${g.minutes}|${g.apps.join(',')}|${safeLabel}|${safeColor}|${usedMins}`);
  }
  lines.push(`title=${String(config.title || '').replace(/\r?\n/g, ' ')}`);
  lines.push(`message=${String(config.message || '').replace(/\r?\n/g, '\\n')}`);
  const tasks = normalizeTasks(config.tasks);
  if (tasks.length) lines.push(`tasks=${tasks.join('|')}`);
  return lines.join('\n') + '\n';
}

const GROUP_PALETTE = ['#2A6F5B', '#B86B35', '#4E6B8A', '#7D5A8B', '#8E7340'];

/** Parse a serialized policy configuration; backward-compatible when assistant_domains is omitted.
 * @param {string} rawText
 * @param {PolicyConfig} [fallback]
 * @returns {PolicyConfig} */
export function parseAgentLockConfig(rawText, fallback) {
  /** @type {PolicyConfig} */
  const next = fallback ? structuredClone(fallback) : createEmptyPolicy();
  /** @type {Group[]} */
  const groups = [];
  const fallbackGroupsById = new Map((fallback?.appGroups || []).map((g) => [g.id, g]));
  let parsedAnyKey = false;
  let hasAssistantDomainsLine = false;
  let hasBlockedAppsLine = false;

  for (const rawLine of String(rawText || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().toLowerCase();
    const val = line.slice(eq + 1).trim();
    parsedAnyKey = true;
    const splitCsv = (/** @type {string} */ v) =>
      v
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

    switch (key) {
      case 'mode':
        if (val === 'whitelist' || val === 'blacklist') next.mode = val;
        break;
      case 'patterns':
        next.patterns = splitCsv(val);
        break;
      case 'allowed':
        next.allowed = splitCsv(val);
        break;
      case 'blocked_apps':
        hasBlockedAppsLine = true;
        next.blockedApps = [...new Set(splitCsv(val).map(normalizeProcessName).filter(Boolean))];
        break;
      case 'allowed_titles':
        next.allowedTitles = splitCsv(val);
        break;
      case 'allowed_domains':
        next.allowedDomains = normalizeDomainList(splitCsv(val));
        break;
      case 'assistant_domains':
        hasAssistantDomainsLine = true;
        next.assistantDomains = normalizeDomainList(splitCsv(val));
        break;
      case 'blocked_domains':
        next.blockedDomains = normalizeDomainList(splitCsv(val));
        break;
      case 'allowed_frame_domains':
        next.allowedFrameDomains = normalizeDomainList(splitCsv(val));
        break;
      case 'daily_limit_minutes':
        if (Number.isFinite(Number(val))) next.dailyLimitMinutes = Math.max(0, Math.min(1440, Number(val)));
        break;
      case 'grace_minutes':
        if (Number.isFinite(Number(val))) next.graceMinutes = Math.max(1, Math.min(15, Number(val)));
        break;
      case 'grace_per_day':
        if (Number.isFinite(Number(val))) next.gracePerDay = Math.max(0, Math.min(20, Number(val)));
        break;
      case 'warn_seconds':
        if (Number.isFinite(Number(val))) next.warnSeconds = Math.max(5, Math.min(300, Number(val)));
        break;
      case 'alert_minutes':
        if (Number.isFinite(Number(val))) next.alertMinutes = Math.max(5, Math.min(240, Number(val)));
        break;
      case 'curfew_enabled':
        next.curfew.enabled = val === '1' || val.toLowerCase() === 'true';
        break;
      case 'curfew_weekday':
        if (parseClockMinutes(val) >= 0) next.curfew.weekdayStart = val;
        break;
      case 'curfew_weekend':
        if (parseClockMinutes(val) >= 0) next.curfew.weekendStart = val;
        break;
      case 'curfew_end':
        if (parseClockMinutes(val) >= 0) next.curfew.end = val;
        break;
      case 'app_group': {
        const parts = val.split('|');
        if (parts.length >= 5) {
          const [idRaw, start, end, minsRaw, appsRaw, labelRaw, colorRaw, usedRaw] = parts;
          const id = String(idRaw || '').trim();
          const mins = Number(minsRaw);
          if (id && parseClockMinutes(start) >= 0 && parseClockMinutes(end) >= 0 && Number.isFinite(mins)) {
            const prev = fallbackGroupsById.get(id);
            const parsedUsed = usedRaw !== undefined && usedRaw.trim() !== '' ? Number(usedRaw) : NaN;
            groups.push({
              id,
              label: (labelRaw && labelRaw.trim()) || prev?.label || id,
              start: start.trim(),
              end: end.trim(),
              minutes: Math.max(0, Math.min(1440, mins)),
              usedMinutes: Number.isFinite(parsedUsed) ? Math.max(0, parsedUsed) : (prev?.usedMinutes ?? 0),
              apps: splitCsv(appsRaw),
              color: (colorRaw && colorRaw.trim()) || prev?.color || GROUP_PALETTE[groups.length % GROUP_PALETTE.length],
            });
          }
        }
        break;
      }
      case 'title':
        if (val) next.title = val;
        break;
      case 'message':
        if (val) next.message = val.replace(/\\n/g, '\n');
        break;
      case 'tasks':
        next.tasks = normalizeTasks(val.split('|'));
        break;
    }
  }

  if (parsedAnyKey) {
    next.appGroups = groups;
  }
  if (!hasAssistantDomainsLine) {
    next.assistantDomains = [];
  }
  if (!hasBlockedAppsLine) {
    next.blockedApps = [];
  }
  next.presetName = '已导入配置';
  return next;
}

/** @returns {PolicyConfig} */
export function createEmptyPolicy(agentName = 'Personal Agent') {
  return {
    presetName: '自定义',
    agentName: String(agentName || 'Personal Agent'),
    mode: 'blacklist',
    patterns: [],
    allowed: ['explorer', 'vigil'],
    blockedApps: [],
    allowedTitles: [],
    allowedDomains: [],
    assistantDomains: [],
    blockedDomains: [],
    allowedFrameDomains: [],
    dailyLimitMinutes: 30,
    legacyUsedMinutes: 0,
    graceMinutes: 1,
    gracePerDay: 3,
    graceUsedToday: 0,
    warnSeconds: 30,
    alertMinutes: 30,
    curfew: {
      enabled: false,
      weekdayStart: '23:30',
      weekendStart: '00:30',
      end: '06:30',
    },
    appGroups: [],
    title: '已暂缓打开',
    message: '',
    tasks: [],
  };
}

// Mainstream AI / coding agent process names (generic cross-user defaults).
export const AGENT_APPS = [
  'codex', 'claude', 'cursor', 'windsurf', 'deepseek', 'kimi', 'ollama', 'antigravity', 'orca',
];

/**
 * Preset 1: Focus Study (Whitelist + 30m shared pool).
 * @param {string} [agentName]
 * @param {{ assistantDomains?: string[], allowedDomains?: string[], blockedDomains?: string[], dailyLimitMinutes?: number }} [options]
 * @returns {PolicyConfig}
 */
export function createFocusStudyPolicy(agentName = 'Personal Agent', options = {}) {
  const policy = createEmptyPolicy(agentName);
  policy.presetName = '专注学习';
  policy.mode = 'whitelist';
  policy.dailyLimitMinutes = Math.max(0, Math.min(1440, Number(options.dailyLimitMinutes ?? 30)));
  policy.allowed.push(
    'code', 'winword', 'excel', 'powerpnt', 'wps', 'obsidian', 'zotero', 'notion',
    'acrobat', 'sumatrapdf', 'foxit', 'notepad', 'calculator', 'marktext',
    'systemsettings', 'taskmgr', 'snippingtool',
  );
  policy.allowedDomains = normalizeDomainList(options.allowedDomains);
  policy.assistantDomains = normalizeDomainList(options.assistantDomains);
  policy.blockedDomains = normalizeDomainList(options.blockedDomains);
  return policy;
}

/**
 * Preset 2: Developer Focus (Whitelist + optional AI Agent group 0m).
 * @param {string} [agentName]
 * @param {{ assistantDomains?: string[], allowedDomains?: string[], blockedDomains?: string[], dailyLimitMinutes?: number, includeAgentGroup?: boolean, agentApps?: string[] }} [options]
 * @returns {PolicyConfig}
 */
export function createDeveloperFocusPolicy(agentName = 'Personal Agent', options = {}) {
  const policy = createEmptyPolicy(agentName);
  policy.presetName = '开发者专注';
  policy.mode = 'whitelist';
  policy.dailyLimitMinutes = Math.max(0, Math.min(1440, Number(options.dailyLimitMinutes ?? 30)));
  policy.allowed.push(
    'code', 'windowsterminal', 'wt', 'powershell', 'pwsh', 'cmd', 'git',
    'idea64', 'pycharm64', 'goland64', 'webstorm64', 'rider64', 'devenv',
    'obsidian', 'winword', 'excel', 'powerpnt', 'acrobat', 'sumatrapdf', 'foxit',
    'notepad', 'calculator', 'marktext', 'systemsettings', 'taskmgr', 'snippingtool',
  );
  policy.allowedDomains = normalizeDomainList(options.allowedDomains);
  policy.assistantDomains = normalizeDomainList(options.assistantDomains);
  policy.blockedDomains = normalizeDomainList(options.blockedDomains);
  const includeAgentGroup = options.includeAgentGroup !== false;
  const rawApps = Array.isArray(options.agentApps) ? options.agentApps : AGENT_APPS;
  const selected = [...new Set(rawApps.map(normalizeProcessName).filter(Boolean))];
  if (includeAgentGroup && selected.length) {
    policy.appGroups.push({
      id: 'ai-agents',
      label: 'AI Agent 应用',
      apps: selected,
      start: '00:00',
      end: '00:00',
      minutes: 0,
      usedMinutes: 0,
      color: '#C85A32',
    });
  }
  return policy;
}

/**
 * Preset 3: Light Blacklist (Blacklist mode, only restricts user-selected entertainment apps & domains).
 * @param {string} [agentName]
 * @param {{ assistantDomains?: string[], allowedDomains?: string[], blockedDomains?: string[], blockedApps?: string[], dailyLimitMinutes?: number, appGroupMinutes?: number, createAppGroup?: boolean }} [options]
 * @returns {PolicyConfig}
 */
export function createLightBlacklistPolicy(agentName = 'Personal Agent', options = {}) {
  const policy = createEmptyPolicy(agentName);
  policy.presetName = '轻量黑名单';
  policy.mode = 'blacklist';
  policy.dailyLimitMinutes = Math.max(0, Math.min(1440, Number(options.dailyLimitMinutes ?? 30)));
  const blockedApps = [...new Set((options.blockedApps || []).map(normalizeProcessName).filter(Boolean))];
  policy.patterns = blockedApps;
  policy.allowedDomains = normalizeDomainList(options.allowedDomains);
  policy.assistantDomains = normalizeDomainList(options.assistantDomains);
  policy.blockedDomains = normalizeDomainList(options.blockedDomains);
  if (blockedApps.length && options.createAppGroup !== false) {
    policy.appGroups.push({
      id: 'guarded-apps',
      label: '受控应用',
      apps: blockedApps,
      start: '00:00',
      end: '00:00',
      minutes: Math.max(0, Math.min(1440, Number(options.appGroupMinutes ?? 30))),
      usedMinutes: 0,
      color: '#C85A32',
    });
  }
  return policy;
}

/**
 * Build a PolicyConfig from a generic preset key.
 * @param {string} presetKey
 * @param {string} [agentName]
 * @param {Record<string, any>} [options]
 * @returns {PolicyConfig}
 */
export function createPolicyFromPreset(presetKey, agentName = 'Personal Agent', options = {}) {
  const key = String(presetKey || '').trim().toLowerCase();
  if (key === 'focus_study' || key === 'study') {
    return createFocusStudyPolicy(agentName, options);
  }
  if (key === 'developer_focus' || key === 'developer' || key === 'agentlock') {
    return createDeveloperFocusPolicy(agentName, options);
  }
  if (key === 'light_blacklist' || key === 'blacklist') {
    return createLightBlacklistPolicy(agentName, options);
  }
  const empty = createEmptyPolicy(agentName);
  if (options.assistantDomains) empty.assistantDomains = normalizeDomainList(options.assistantDomains);
  if (options.allowedDomains) empty.allowedDomains = normalizeDomainList(options.allowedDomains);
  if (options.blockedDomains) empty.blockedDomains = normalizeDomainList(options.blockedDomains);
  return empty;
}

/** Backward-compatible alias for Developer Focus preset (no hardcoded personal domains).
 * @param {string} agentName @param {string[]} [apps] @returns {PolicyConfig} */
export function createAgentLockPolicy(agentName, apps = AGENT_APPS) {
  return createDeveloperFocusPolicy(agentName, {
    agentApps: apps,
    includeAgentGroup: Array.isArray(apps) ? apps.length > 0 : true,
  });
}

/** @param {Group} group @param {Grant | null | undefined} grant @param {string} [digest] */
export function groupBudget(group, grant, digest) {
  const valid = grant && grant.groupId === group.id && (!digest || digest === grant.configDigest)
    && (grant.expiresAt === undefined || grant.expiresAt > Date.now());
  // A group1 token retains its signed wall-clock restriction and original daily-cap semantics.
  const extra = valid ? grant.extraMinutes : 0;
  const spent = valid && grant.expiresAt === undefined ? (grant.usedSeconds ?? 0) / 60 : 0;
  const balance = Math.max(0, Math.round((extra - spent) * 60)) / 60;
  const cap = group.minutes + extra;
  const used = group.usedMinutes + spent;
  const left = valid && grant.expiresAt === undefined
    ? Math.max(0, group.minutes - group.usedMinutes) + balance : Math.max(0, cap - used);
  const outsideLeft = valid && grant.allowOutsideHours
    ? (grant.expiresAt === undefined ? balance : left) : 0;
  return { cap, used, left, outsideLeft, balance: Math.min(balance, left) };
}

/** Shared-pool budget combining daily base limit with an optional metered bonus grant.
 * @param {PolicyConfig} config @param {BonusGrant | null | undefined} bonusGrant */
export function sharedPoolBudget(config, bonusGrant) {
  const baseMinutes = Math.max(0, Number(config.dailyLimitMinutes || 0));
  const baseUsed = Math.max(0, Number(config.legacyUsedMinutes || 0));
  const earnedMinutes = bonusGrant && bonusGrant.extraMinutes > 0 ? bonusGrant.extraMinutes : 0;
  const bonusSpent = bonusGrant ? Math.max(0, Number(bonusGrant.usedSeconds || 0)) / 60 : 0;
  const baseLeft = Math.max(0, baseMinutes - baseUsed);
  const earnedLeft = Math.max(0, Math.round((earnedMinutes - bonusSpent) * 60)) / 60;
  const remainingMinutes = baseLeft + earnedLeft;
  const capMinutes = baseMinutes + earnedMinutes;
  const usedMinutes = baseUsed + bonusSpent;
  const chargeGrantId = bonusGrant && baseLeft <= 0 && earnedLeft > 0 ? bonusGrant.id : undefined;
  return {
    baseMinutes,
    earnedMinutes,
    earnedReason: bonusGrant && earnedLeft > 0 ? bonusGrant.reason || '' : '',
    capMinutes,
    usedMinutes,
    remainingMinutes,
    baseLeftMinutes: baseLeft,
    earnedLeftMinutes: earnedLeft,
    chargeGrantId,
  };
}

/** @param {TempGrant[] | undefined} tempGrants @param {number} [nowMs] */
export function activeTempGrants(tempGrants, nowMs = Date.now()) {
  if (!Array.isArray(tempGrants) || !tempGrants.length) return [];
  return tempGrants.filter((g) => g && g.expiresAt > nowMs && Array.isArray(g.targets) && g.targets.length > 0);
}

/** @param {TempGrant[] | undefined} tempGrants @param {number} [nowMs] */
export function activeTempDomains(tempGrants, nowMs = Date.now()) {
  const out = new Set();
  for (const g of activeTempGrants(tempGrants, nowMs)) {
    if (g.kind === 'domain') {
      for (const t of g.targets) out.add(t);
    }
  }
  return [...out];
}

/** @param {TempGrant[] | undefined} tempGrants @param {number} [nowMs] */
export function activeTempApps(tempGrants, nowMs = Date.now()) {
  const out = new Set();
  for (const g of activeTempGrants(tempGrants, nowMs)) {
    if (g.kind === 'app') {
      for (const t of g.targets) out.add(t);
    }
  }
  return [...out];
}

/** @param {number} seconds */
export function formatShortRemaining(seconds) {
  if (seconds <= 0) return '已用完';
  if (seconds < 60) return '剩 <1 分钟';
  const mins = Math.ceil(seconds / 60);
  if (mins < 60) return `剩 ${mins} 分钟`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m === 0 ? `剩 ${h} 小时` : `剩 ${h} 小时 ${m} 分`;
}

/** Build a structured usage card model (shared across TodayView, GuardianChat, and NativeShieldOverlay).
 * @param {PolicyConfig} config
 * @param {{
 *   now?: Date,
 *   activeGrant?: Grant | null,
 *   bonusGrant?: BonusGrant | null,
 *   tempGrants?: TempGrant[],
 *   emergencyActive?: boolean,
 *   graceActive?: boolean,
 *   curfewPass?: boolean,
 *   focusGroupId?: string,
 *   localTasks?: string[],
 *   policyDigest?: string,
 * }} [opts]
 * @returns {UsageSummaryModel}
 */
export function buildUsageSummary(config, opts = {}) {
  const now = opts.now || new Date();
  const nowMs = now.getTime();
  const minuteNow = now.getHours() * 60 + now.getMinutes();
  const night = !opts.curfewPass && !opts.emergencyActive && isCurfewActiveAt(config.curfew, minuteNow, now.getDay());
  const emergency = Boolean(opts.emergencyActive);
  const grace = Boolean(opts.graceActive);
  const mode = night ? 'curfew' : emergency ? 'emergency' : grace ? 'grace' : 'normal';

  const focusGroup = opts.focusGroupId
    ? config.appGroups.find((g) => g.id === opts.focusGroupId)
    : undefined;

  let baseMinutes = 0;
  let earnedMinutes = 0;
  let earnedBy = '';
  let usedSeconds = 0;
  let remainingSeconds = 0;
  let label = night
    ? '宵禁中'
    : emergency
      ? '应急放行中'
      : grace
        ? '宽限收尾中'
        : '今日娱乐剩余';

  if (focusGroup) {
    const b = groupBudget(focusGroup, opts.activeGrant, opts.policyDigest);
    baseMinutes = Math.max(0, focusGroup.minutes);
    earnedMinutes = Math.max(0, b.cap - focusGroup.minutes);
    usedSeconds = Math.max(0, Math.round(b.used * 60));
    remainingSeconds = Math.max(0, Math.round(b.left * 60));
    if (mode === 'normal') label = `${focusGroup.label} · 今日剩余`;
  } else {
    const pool = sharedPoolBudget(config, opts.bonusGrant);
    baseMinutes = pool.baseMinutes;
    earnedMinutes = pool.earnedMinutes;
    earnedBy = pool.earnedReason;
    usedSeconds = Math.max(0, Math.round(pool.usedMinutes * 60));
    remainingSeconds = Math.max(0, Math.round(pool.remainingMinutes * 60));
  }

  let curfew = '';
  if (config.curfew?.enabled) {
    if (night) {
      curfew = `至 ${config.curfew.end}`;
    } else {
      const next = nextCurfewStart(config.curfew, now);
      if (next) curfew = `宵禁 ${next}`;
    }
  }

  /** @type {UsageScopeChip[]} */
  const scopes = [];
  const liveTemps = activeTempGrants(opts.tempGrants, nowMs)
    .slice()
    .sort((a, b) => a.expiresAt - b.expiresAt);
  for (const tg of liveTemps) {
    const leftSec = Math.max(0, Math.round((tg.expiresAt - nowMs) / 1000));
    for (const target of tg.targets) {
      scopes.push({ label: target, value: formatShortRemaining(leftSec), tone: 'grant' });
    }
  }
  for (const g of config.appGroups) {
    if (focusGroup && g.id === focusGroup.id) continue;
    const b = groupBudget(g, opts.activeGrant, opts.policyDigest);
    const inHours = isWindowCovering(g.start, g.end, minuteNow);
    const leftSec = Math.max(0, Math.round((inHours ? b.left : b.outsideLeft) * 60));
    const gVal = night
      ? '宵禁'
      : !inHours && b.outsideLeft <= 0
        ? '非时段'
        : leftSec <= 0
          ? '已用完'
          : formatShortRemaining(leftSec);
    scopes.push({
      label: g.label || g.id,
      value: gVal,
      tone: (!inHours && b.outsideLeft <= 0) || leftSec <= 0 ? 'warn' : 'group',
    });
  }
  if (config.mode === 'whitelist') {
    scopes.push({ label: '学习区', value: '不限', tone: 'study' });
  } else if (config.allowedDomains?.length) {
    scopes.push({ label: '学习网站', value: '不限', tone: 'study' });
  }
  if (config.gracePerDay > 0) {
    const graceLeft = Math.max(0, config.gracePerDay - (config.graceUsedToday || 0));
    scopes.push({
      label: '宽限',
      value: `${graceLeft}/${config.gracePerDay}`,
      tone: graceLeft > 0 ? 'grace' : 'warn',
    });
  }

  const tasks = normalizeTasks([...(config.tasks || []), ...(opts.localTasks || [])]);

  return {
    mode,
    label,
    curfew: curfew || undefined,
    remainingSeconds,
    usedSeconds,
    baseMinutes,
    earnedMinutes,
    earnedBy: earnedBy || undefined,
    scopes,
    tasks,
  };
}

/** Deterministically resolve the governing appGroup if a process appears in multiple groups.
 * Prefers agent groups (`ai-agents`/`agents`/`agent`), then the stricter group (smaller remaining
 * budget right now, then smaller daily cap, then lexicographical id).
 * @param {Group[] | undefined} appGroups
 * @param {string} proc
 * @param {import('../src/types').PolicyProbeInput} input
 * @returns {Group | null} */
function pickMatchingAppGroup(appGroups, proc, input) {
  const matches = (appGroups || []).filter(g => g.apps.some(a => normalizeProcessName(a) === proc));
  if (matches.length <= 1) return matches[0] || null;
  const isAgentGroup = (/** @type {Group} */ g) =>
    g.id === 'ai-agents' || g.id === 'agents' || g.id === 'agent';
  return matches.slice().sort((a, b) => {
    const aAgent = isAgentGroup(a) ? 0 : 1;
    const bAgent = isAgentGroup(b) ? 0 : 1;
    if (aAgent !== bAgent) return aAgent - bAgent;
    const ba = groupBudget(a, input.activeGrant, input.policyDigest);
    const bb = groupBudget(b, input.activeGrant, input.policyDigest);
    const aLeft = isWindowCovering(a.start, a.end, input.minuteOfDay) ? ba.left : ba.outsideLeft;
    const bLeft = isWindowCovering(b.start, b.end, input.minuteOfDay) ? bb.left : bb.outsideLeft;
    if (aLeft !== bLeft) return aLeft - bLeft;
    if (a.minutes !== b.minutes) return a.minutes - b.minutes;
    return String(a.id).localeCompare(String(b.id));
  })[0];
}

/** @param {PolicyConfig} config @param {import('../src/types').PolicyProbeInput} input @returns {Evaluation} */
export function evaluatePolicy(config, input) {
  const proc = normalizeProcessName(input.processName);
  const browser = RECOGNIZED_BROWSERS.has(proc);
  const host = browser ? extractHostname(input.url) : null;
  const target = host || proc;
  const nowMs = input.nowMs ?? Date.now();
  /** @type {Evaluation['steps']} */
  const steps = [];
  /** @param {Evaluation['verdict']} verdict @param {string} matchedRule @param {string} reason
   * @param {Partial<Evaluation>} [usage] @returns {Evaluation} */
  function decide(verdict, matchedRule, reason, usage = {}) {
    const blocked = verdict === 'SHIELD' || verdict === 'CURFEW';
    steps.push({ layer: '裁决', label: matchedRule, status: blocked ? 'block' : 'hit', detail: reason });
    const title = { ALLOW: '允许使用', GRACE: '宽限收尾中', SHIELD: '已暂停', CURFEW: '夜间休息中' };
    return { verdict, headline: `${target || '未知窗口'} · ${title[verdict]}`, reason,
      matchedRule, chargesQuota: false, steps, ...usage };
  }

  if (!proc || proc === 'unknown') return decide('ALLOW', 'unknown', '无法识别前台进程，不计时');
  if (['agentlock', 'vigil', 'electron', 'vigilwinwatcher'].includes(proc)) {
    return decide('ALLOW', 'self_exempt', '守护进程始终放行');
  }
  if (PROTECTED_SYSTEM_PROCS.has(proc)) {
    return decide('ALLOW', 'system_protected', '系统关键进程始终放行');
  }
  if (input.emergencyActive && input.emergencyTarget === GLOBAL_EMERGENCY_TARGET) {
    return decide('ALLOW', 'emergency_override', '全局应急放行生效中');
  }
  if (input.emergencyActive && input.emergencyTarget &&
      (browser ? host === input.emergencyTarget : `${proc}.exe` === input.emergencyTarget)) {
    return decide('ALLOW', 'emergency_override', '应急放行目标生效中');
  }

  const assistantDomains = normalizeDomainList(config.assistantDomains);
  const denied = host && config.blockedDomains.find(d => domainMatches(host, d));
  const isAssistantRoot = Boolean(host && assistantDomains.includes(host));
  // Hard-allow configured assistant hosts (dot-boundary only) even during curfew or with empty allowedDomains;
  // explicit subdomain blocks (e.g. videos.assistant.example) still apply while configured roots stay open.
  if (host && isAssistantHost(host, assistantDomains) && (!denied || isAssistantRoot)) {
    return decide('ALLOW', 'assistant_host', '助手联络页面始终放行');
  }

  const liveTemps = activeTempGrants(input.tempGrants, nowMs);
  const blockedAppHit = Array.isArray(config.blockedApps)
    ? config.blockedApps.find(a => matchesAllowedProcess(proc, a))
    : undefined;

  // Scoped temp grants with bypassCurfew=true allow the specific app/domain even during curfew.
  for (const tg of liveTemps) {
    if (!tg.bypassCurfew) continue;
    if (tg.kind === 'app' && tg.targets.some(a => matchesAllowedProcess(proc, a))) {
      return decide('ALLOW', `temp_grant:${tg.id}`, `临时放行生效中（含宵禁，${formatShortRemaining(Math.round((tg.expiresAt - nowMs) / 1000))}）`);
    }
    if (!blockedAppHit && host && tg.kind === 'domain' && tg.targets.some(d => domainMatches(host, d))) {
      return decide('ALLOW', `temp_grant:${tg.id}`, `网站临时放行生效中（含宵禁，${formatShortRemaining(Math.round((tg.expiresAt - nowMs) / 1000))}）`);
    }
  }

  if (!blockedAppHit && host && !denied) {
    const free = config.allowedDomains.find(d => domainMatches(host, d));
    if (free) return decide('ALLOW', `allowed_domains:${free}`, '学习与联络站点始终放行');
  }
  if (!input.curfewPass && isCurfewActiveAt(config.curfew, input.minuteOfDay, input.dayOfWeek)) {
    return decide('CURFEW', 'curfew', `现在是 ${formatClockMinutes(input.minuteOfDay)}，夜间守护持续至 ${config.curfew.end}`);
  }

  // Scoped app temporary grants allow a single app (even if listed in blockedApps) without opening everything else.
  for (const tg of liveTemps) {
    if (tg.kind === 'app' && tg.targets.some(a => matchesAllowedProcess(proc, a))) {
      return decide('ALLOW', `temp_grant:${tg.id}`, `临时放行生效中（${formatShortRemaining(Math.round((tg.expiresAt - nowMs) / 1000))}）`);
    }
  }

  // Goal expectation allowances share the temp grant app layer: after curfew, before blockedApps.
  const goalApps = Array.isArray(input.goalExpectationAllowances?.apps) ? input.goalExpectationAllowances.apps : [];
  if (goalApps.length && goalApps.some(a => guardianRequestableApp(a) && matchesAllowedProcess(proc, a))) {
    return decide('ALLOW', 'goal_expectation_app', '目标预期放行生效中');
  }

  // Explicit per-app / per-browser lock (works for both non-browsers and recognized browsers like firefox/chrome).
  if (blockedAppHit) {
    return decide(input.graceActive ? 'GRACE' : 'SHIELD', `blocked_apps:${blockedAppHit}`, '该应用已被数字家长临时锁定');
  }

  if (browser && !host) {
    const title = input.windowTitle?.toLowerCase();
    const hit = config.allowedTitles.find(t => title?.includes(t.toLowerCase()));
    if (hit) return decide('ALLOW', `allowed_titles:${hit}`, '命中学习窗口标题');
    if (input.browserConnected === true) return decide('ALLOW', 'browser_transit', '地址未知或浏览器内部页面，不计时');
  }

  // Scoped domain temporary grants allow a single website without opening everything else.
  for (const tg of liveTemps) {
    if (host && tg.kind === 'domain' && tg.targets.some(d => domainMatches(host, d))) {
      return decide('ALLOW', `temp_grant:${tg.id}`, `网站临时放行生效中（${formatShortRemaining(Math.round((tg.expiresAt - nowMs) / 1000))}）`);
    }
  }

  // Goal expectation domain allowances share the temp domain layer: after blockedApps/browser transit, before groups/denied.
  const goalDomains = Array.isArray(input.goalExpectationAllowances?.domains) ? input.goalExpectationAllowances.domains : [];
  if (host && !isAssistantHost(host, assistantDomains)
      && goalDomains.some(d => guardianRequestableDomain(config, d) && domainMatches(host, d))) {
    return decide('ALLOW', 'goal_expectation_domain', '目标预期放行生效中');
  }

  const group = !host ? pickMatchingAppGroup(config.appGroups, proc, input) : null;
  // Connectivity alone never changes the signed restrictions.
  if (group) {
    const grant = input.activeGrant;
    const b = groupBudget(group, grant, input.policyDigest);
    const inHours = isWindowCovering(group.start, group.end, input.minuteOfDay);
    const left = inHours ? b.left : b.outsideLeft;
    const usage = { groupId: group.id, remainingMinutes: left, effectiveCapMinutes: b.cap };
    const rule = `app_group=${group.id}`;
    if (input.graceActive) return decide('GRACE', rule, '正在使用收尾宽限', usage);
    if (left <= 0) return decide('SHIELD', rule, inHours
      ? `「${group.label}」可用额度已用完`
      : `「${group.label}」仅在 ${group.start}–${group.end} 开放`, usage);
    const useGrant = grant && grant.expiresAt === undefined && (!inHours || group.usedMinutes >= group.minutes);
    return decide('ALLOW', rule, `「${group.label}」剩余 ${Math.ceil(left)} 分钟`,
      { ...usage, chargesQuota: true, chargeGrantId: useGrant ? grant.id : undefined });
  }

  if (host && denied) {
    const browserExempt = config.mode !== 'whitelist'
      || config.allowed.some((a) => matchesAllowedProcess(proc, a));
    const framesAllowed = browserExempt || sharedPoolBudget(config, input.bonusGrant).remainingMinutes > 0;
    const frame = input.isSubFrame && framesAllowed &&
      config.allowedFrameDomains.find(d => domainMatches(host, d));
    if (frame) return decide('ALLOW', `allowed_frame_domains:${frame}`, '允许内嵌页面');
    return decide(input.graceActive ? 'GRACE' : 'SHIELD', `blocked_domains:${denied}`, '命中禁止访问域名');
  }
  if (config.mode === 'blacklist') {
    if (host || !config.patterns.some(p => matchesBlockedPattern(proc, p))) {
      return decide('ALLOW', host ? 'domain_blacklist_pass' : 'blacklist_pass', '未命中禁止列表');
    }
    if (!input.graceActive) return decide('SHIELD', 'blacklist_hit', '命中受限应用');
  } else {
    const allowed = config.allowed.find(a => matchesAllowedProcess(proc, a));
    if (allowed) return decide('ALLOW', `allowed:${allowed}`, '白名单不限时应用');
  }

  if (input.graceActive) return decide('GRACE', 'grace_active', '正在使用收尾宽限');
  const pool = sharedPoolBudget(config, input.bonusGrant);
  const left = pool.remainingMinutes;
  return decide(left > 0 ? 'ALLOW' : 'SHIELD', left > 0 ? 'shared_pool' : 'shared_pool_exhausted',
    left > 0 ? `今日共享额度剩余 ${Math.ceil(left)} 分钟` : '今日共享额度已用完',
    { remainingMinutes: left, effectiveCapMinutes: pool.capMinutes,
      chargesQuota: left > 0 && !input.isSubFrame, chargeGrantId: pool.chargeGrantId });
}

/**
 * Compile the single-source browser navigation policy consumed by BrowserBridge and the MV3 extension.
 * Keeps priority resolution (curfew, bypassCurfew, goalDomains, tempAllow, sharedPool, 4-state access, frames)
 * aligned with evaluatePolicy().
 *
 * @param {PolicyConfig | null | undefined} policy
 * @param {{
 *   browserName?: string;
 *   onboardingDone?: boolean;
 *   assistantContactVerified?: boolean;
 *   minuteOfDay?: number;
 *   dayOfWeek?: number;
 *   nowMs?: number;
 *   emergencyActive?: boolean;
 *   emergencyTarget?: string;
 *   curfewPass?: boolean;
 *   graceActive?: boolean;
 *   bonusGrant?: BonusGrant | null;
 *   tempGrants?: TempGrant[];
 *   goalExpectationAllowances?: { apps?: string[]; domains?: string[] } | null;
 *   localGuardian?: boolean;
 *   agentName?: string;
 *   revision?: number;
 *   policyDigest?: string;
 *   theme?: 'day' | 'night';
 * }} runtimeContext
 */
export function compileNavigationPolicy(policy, runtimeContext = {}) {
  const theme = runtimeContext.theme === 'night' ? 'night' : 'day';
  const revision = Number(runtimeContext.revision || 0);
  if (!policy || !runtimeContext.onboardingDone) {
    return {
      ok: true,
      v: 1,
      onboardingDone: false,
      mode: 'blacklist',
      browserFree: true,
      assistant: /** @type {string[]} */ ([]),
      tempAllow: /** @type {string[]} */ ([]),
      allow: /** @type {string[]} */ ([]),
      deny: /** @type {string[]} */ ([]),
      frames: /** @type {string[]} */ ([]),
      access: /** @type {'normal' | 'open' | 'curfew' | 'exhausted'} */ ('open'),
      agentName: runtimeContext.agentName || 'Personal Agent',
      agentMessage: '',
      graceRemaining: 3,
      graceMinutes: 1,
      revision,
      theme,
    };
  }

  const resolvedAgentName = runtimeContext.localGuardian
    ? 'Guardian'
    : runtimeContext.agentName || policy.agentName || 'Personal Agent';
  const policyDigest = String(runtimeContext.policyDigest || '');

  if (runtimeContext.assistantContactVerified === false) {
    return {
      ok: true,
      v: 1,
      onboardingDone: true,
      sharedPool: false,
      mode: 'blacklist',
      browserFree: true,
      assistant: /** @type {string[]} */ ([]),
      emergencyHost: '',
      tempAllow: /** @type {string[]} */ ([]),
      curfewAllow: /** @type {string[]} */ ([]),
      curfewBypass: /** @type {string[]} */ ([]),
      allow: /** @type {string[]} */ ([]),
      deny: /** @type {string[]} */ ([]),
      frames: /** @type {string[]} */ ([]),
      access: /** @type {'normal' | 'open' | 'curfew' | 'exhausted'} */ ('open'),
      agentName: resolvedAgentName,
      agentMessage: '外部助手未连通，当前仅自律模式，不强制拦截网站。',
      graceRemaining: 0,
      graceMinutes: policy.graceMinutes || 1,
      revision,
      policyDigest,
      theme,
    };
  }

  const normalizedBrowser = normalizeProcessName(runtimeContext.browserName || '') || 'chrome';
  const nowMs = runtimeContext.nowMs ?? Date.now();
  const minuteOfDay = runtimeContext.minuteOfDay ?? 0;
  const dayOfWeek = runtimeContext.dayOfWeek ?? 0;
  const globalEmergency = Boolean(
    runtimeContext.emergencyActive && runtimeContext.emergencyTarget === GLOBAL_EMERGENCY_TARGET,
  );
  const emergencyHost =
    runtimeContext.emergencyActive &&
    runtimeContext.emergencyTarget &&
    runtimeContext.emergencyTarget !== GLOBAL_EMERGENCY_TARGET &&
    !runtimeContext.emergencyTarget.endsWith('.exe')
      ? runtimeContext.emergencyTarget
      : '';
  const curfewHit =
    !globalEmergency &&
    !runtimeContext.curfewPass &&
    isCurfewActiveAt(policy.curfew, minuteOfDay, dayOfWeek);

  const tempGrants = runtimeContext.tempGrants || [];
  const bypassCurfewGrants = tempGrants.filter((g) => g.bypassCurfew);
  const bypassCurfewDomains = activeTempDomains(bypassCurfewGrants, nowMs);
  const bypassCurfewApps = activeTempApps(bypassCurfewGrants, nowMs);
  const goalAllowanceDomains = runtimeContext.goalExpectationAllowances?.domains;
  const goalDomains = !curfewHit && Array.isArray(goalAllowanceDomains)
    ? normalizeDomainList(goalAllowanceDomains).filter((domain) => guardianRequestableDomain(policy, domain))
    : [];
  const tempDomains = Array.from(new Set([
    ...(curfewHit ? bypassCurfewDomains : activeTempDomains(tempGrants, nowMs)),
    ...goalDomains,
  ]));
  const tempApps = curfewHit ? bypassCurfewApps : activeTempApps(tempGrants, nowMs);

  const browserTempExempt = tempApps.some((a) => matchesAllowedProcess(normalizedBrowser, a));
  const browserBlocked =
    !browserTempExempt &&
    Array.isArray(policy.blockedApps) &&
    policy.blockedApps.some((a) => matchesAllowedProcess(normalizedBrowser, a));

  const browserFree =
    !browserBlocked &&
    (policy.allowed.some((entry) => matchesAllowedProcess(normalizedBrowser, entry)) || browserTempExempt);
  const pool = sharedPoolBudget(policy, runtimeContext.bonusGrant ?? null);

  /** @type {'normal' | 'open' | 'curfew' | 'exhausted'} */
  let access = 'normal';
  if (browserTempExempt || globalEmergency) {
    access = 'open';
  } else if (curfewHit) {
    access = 'curfew';
  } else if (runtimeContext.graceActive) {
    access = 'open';
  } else if (browserBlocked) {
    access = 'exhausted';
  } else if (!browserFree && policy.mode === 'whitelist' && pool.remainingMinutes <= 0) {
    access = 'exhausted';
  }

  const assistant = sanitizeDomainList(policy.assistantDomains);
  const assistantSet = new Set(assistant);

  const effectiveTempDomains = browserBlocked ? [] : tempDomains;
  const curfewBypass = !curfewHit || browserBlocked ? [] : bypassCurfewDomains;
  const curfewAllow =
    !curfewHit || browserBlocked
      ? []
      : Array.from(new Set([...(policy.allowedDomains || []), ...assistant]));

  const allow = browserBlocked
    ? assistant
    : Array.from(new Set([...(policy.allowedDomains || []), ...assistant]));
  // Dynamic rules survive restarts. Keep allow and deny independent of temporary grants.
  const deny = (policy.blockedDomains || []).filter((d) => {
    const norm = sanitizeDomainHost(d) || String(d || '').trim().toLowerCase().replace(/\.+$/, '');
    if (!norm) return false;
    if (assistantSet.has(norm)) return false;
    return true;
  });

  return {
    ok: true,
    v: 1,
    onboardingDone: true,
    sharedPool: true,
    mode: policy.mode,
    browserFree,
    assistant,
    emergencyHost,
    tempAllow: effectiveTempDomains,
    curfewAllow,
    curfewBypass,
    allow,
    deny,
    // Never grant sub_frame exceptions while the browser is locked or the shared pool is
    // exhausted: the session DNR curtain blocks sub_frames and frame rules would override it.
    frames: browserBlocked || access === 'exhausted' ? [] : policy.allowedFrameDomains || [],
    access,
    agentName: resolvedAgentName,
    agentMessage: policy.message || '',
    graceRemaining: runtimeContext.localGuardian ? 0 : Math.max(0, policy.gracePerDay - policy.graceUsedToday),
    graceMinutes: policy.graceMinutes || 1,
    revision,
    policyDigest,
    theme,
  };
}

/** @param {string} b64 */
function decodeUtf8Base64(b64) {
  if (!b64) return '';
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch {
    return '';
  }
}

/** Decode and verify a scoped temporary grant:
 * temp1:<id>:<domain|app>:<targets_csv>:<expirySec>:<sig>
 * temp1:<id>:<domain|app>:<targets_csv>:<expirySec>:curfew:<sig> (bypassCurfew=true)
 * @param {string} token @param {(payload:string, signature:string)=>boolean} verify @param {number} [nowMs]
 * @returns {TempGrant | null} */
export function decodeTempGrant(token, verify, nowMs = Date.now()) {
  if (typeof token !== 'string' || token.length > 4096) return null;
  const trimmed = token.trim();
  const parts = trimmed.split(':');
  let id = '';
  let kind = '';
  let rawTargets = '';
  let expStr = '';
  let sig = '';
  let bypassCurfew = false;
  let canonical = '';
  if (parts.length === 6 && parts[0] === 'temp1') {
    [, id, kind, rawTargets, expStr, sig] = parts;
    canonical = parts.slice(0, 5).join(':');
  } else if (parts.length === 7 && parts[0] === 'temp1' && parts[5] === 'curfew') {
    [, id, kind, rawTargets, expStr, , sig] = parts;
    bypassCurfew = true;
    canonical = parts.slice(0, 6).join(':');
  } else {
    return null;
  }
  if (!/^[a-z0-9]{4,32}$/.test(id)) return null;
  if (kind !== 'domain' && kind !== 'app') return null;
  const expSec = Number(expStr);
  if (!Number.isInteger(expSec) || expSec * 1000 <= nowMs || expSec > 253402300799) return null;
  const items = rawTargets.split(',');
  if (items.length === 0 || items.length > 32) return null;
  /** @type {string[]} */
  const targets = [];
  for (const raw of items) {
    if (kind === 'app' && !isValidGrantApp(raw)) return null;
    const clean = kind === 'domain'
      ? raw.trim().replace(/^\.+|\.+$/g, '').toLowerCase()
      : normalizeProcessName(raw);
    const ok = kind === 'domain' ? isValidDomainHost(clean) : isValidGrantApp(clean);
    if (!ok) return null;
    if (!targets.includes(clean)) targets.push(clean);
  }
  if (!targets.length) return null;
  if (!verify(canonical, sig)) return null;
  return {
    id,
    kind,
    targets,
    expiresAt: expSec * 1000,
    ...(bypassCurfew ? { bypassCurfew: true } : {}),
    token: trimmed,
    signature: sig,
  };
}

/** Decode a base64url-encoded UTF-8 JSON payload without Node-only APIs.
 * @param {unknown} raw @returns {string | null} */
function decodeBase64UrlUtf8(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > GOAL_ALLOWANCE_TOKEN_MAX_LENGTH) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  try {
    const base64 = raw.replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const bin = atob(padded);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** Decode and verify a signed goal expectation credential:
 * goal1:<base64url(JSON [id, goalId, apps, domains])>:<signature>
 * @param {string} token @param {(payload:string, signature:string)=>boolean} verify
 * @returns {GoalExpectationCredential | null} */
export function decodeGoalExpectationCredential(token, verify) {
  if (typeof token !== 'string' || token.length > GOAL_ALLOWANCE_TOKEN_MAX_LENGTH) return null;
  const trimmed = token.trim();
  const parts = trimmed.split(':');
  if (parts.length !== 3 || parts[0] !== 'goal1') return null;
  const [, encoded, signature] = parts;
  if (!encoded || !signature || /\s/.test(signature)) return null;
  const json = decodeBase64UrlUtf8(encoded);
  if (!json) return null;
  let payload;
  try {
    payload = JSON.parse(json);
  } catch {
    return null;
  }
  if (!Array.isArray(payload) || payload.length !== 4) return null;
  const [id, goalId, rawApps, rawDomains] = payload;
  if (typeof id !== 'string' || !/^[a-z0-9]{4,32}$/.test(id)) return null;
  if (
    typeof goalId !== 'string' ||
    goalId.length < 1 ||
    goalId.length > GOAL_ID_MAX_LENGTH ||
    !/^[A-Za-z0-9:_-]+$/.test(goalId)
  ) {
    return null;
  }
  if (!Array.isArray(rawApps) || rawApps.length > GOAL_EXPECTED_MAX_APPS) return null;
  if (!Array.isArray(rawDomains) || rawDomains.length > GOAL_EXPECTED_MAX_DOMAINS) return null;
  /** @type {string[]} */
  const apps = [];
  for (const raw of rawApps) {
    if (typeof raw !== 'string' || !raw || raw.length > 128) return null;
    const app = normalizeProcessName(raw);
    if (app !== raw || !isValidGrantApp(app)) return null;
    if (RECOGNIZED_BROWSERS.has(app) || PROTECTED_SYSTEM_PROCS.has(app)) return null;
    if (!apps.includes(app)) apps.push(app);
  }
  /** @type {string[]} */
  const domains = [];
  for (const raw of rawDomains) {
    if (typeof raw !== 'string' || !raw || raw.length > GOAL_EXPECTED_DOMAIN_MAX_LENGTH) return null;
    const normalized = normalizeDomainList([raw]);
    if (normalized.length !== 1 || normalized[0] !== raw || !raw.includes('.')) return null;
    if (isLocalAddressHost(raw)) return null;
    if (!domains.includes(raw)) domains.push(raw);
  }
  if (!apps.length && !domains.length) return null;
  apps.sort();
  domains.sort();
  const canonical = `goal1:${encoded}`;
  if (!verify(canonical, signature)) return null;
  return { id, goalId, apps, domains, token: trimmed, signature };
}

/** Decode and verify a metered shared-pool bonus grant with signed earned reason:
 * bonus1:<id>:<extraMinutes>:<issuedMs>:<reason_b64>:<sig>
 * @param {string} token @param {(payload:string, signature:string)=>boolean} verify
 * @returns {BonusGrant | null} */
export function decodeBonusGrant(token, verify) {
  if (typeof token !== 'string' || token.length > 2048) return null;
  const trimmed = token.trim();
  const parts = trimmed.split(':');
  if (parts.length !== 6 || parts[0] !== 'bonus1') return null;
  const [, id, minsStr, issuedStr, reasonB64, sig] = parts;
  if (!/^[a-z0-9]{4,32}$/.test(id)) return null;
  const extraMinutes = Number(minsStr);
  const issuedAt = Number(issuedStr);
  if (!Number.isInteger(extraMinutes) || extraMinutes <= 0 || extraMinutes > 1440) return null;
  if (!Number.isSafeInteger(issuedAt) || issuedAt <= 0) return null;
  const canonical = parts.slice(0, 5).join(':');
  if (!verify(canonical, sig)) return null;
  const reason = normalizeReason(decodeUtf8Base64(reasonB64));
  return { id: `bg-${id}`, extraMinutes, reason, issuedAt, usedSeconds: 0, token: trimmed, signature: sig };
}

/** Decode and verify a scoped revocation token:
 * revoke1:<all|temp|groups|bonus>:<issuedSec>:<sig>
 * revoke1:id:<grantId>:<issuedSec>:<sig>
 * @param {string} token @param {(payload:string, signature:string)=>boolean} verify */
export function decodeRevokeToken(token, verify) {
  if (typeof token !== 'string' || token.length > 2048) return null;
  const trimmed = token.trim();
  const parts = trimmed.split(':');
  let scope = '';
  let issuedStr = '';
  let sig = '';
  let canonical = '';
  if (parts.length === 4 && parts[0] === 'revoke1' && ['all', 'temp', 'groups', 'bonus'].includes(parts[1])) {
    scope = parts[1];
    issuedStr = parts[2];
    sig = parts[3];
    canonical = parts.slice(0, 3).join(':');
  } else if (parts.length === 5 && parts[0] === 'revoke1' && parts[1] === 'id' && /^[A-Za-z0-9_-]{4,48}$/.test(parts[2])) {
    scope = `id:${parts[2]}`;
    issuedStr = parts[3];
    sig = parts[4];
    canonical = parts.slice(0, 4).join(':');
  } else {
    return null;
  }
  const issuedSec = Number(issuedStr);
  if (!Number.isInteger(issuedSec) || issuedSec <= 0 || issuedSec > 253402300799) return null;
  if (!verify(canonical, sig)) return null;
  return { scope, issuedSec, token: trimmed };
}

/** Rebuild grants exclusively from authenticated fields. group2 binds a unique spend account.
 * @param {string} token @param {string} digest
 * @param {(payload:string, signature:string)=>boolean} verify @param {number} [now]
 * @returns {Grant | null} */
export function decodeGroupGrant(token, digest, verify, now = Date.now()) {
  if (typeof token !== 'string' || token.length > 2048) return null;
  const parts = token.trim().split(':');
  const [version, configDigest, groupId, raw, timestamp, outside] = parts;
  const metered = version === 'group2';
  if (!metered && version !== 'group1') return null;
  if (parts.length !== (metered ? 8 : 7) || !groupId || !digest || configDigest !== digest) return null;
  const extraMinutes = Number(raw);
  const time = Number(timestamp);
  if (!Number.isInteger(extraMinutes) || extraMinutes < 0 || extraMinutes > 1440 ||
      !Number.isSafeInteger(time) || time <= 0 || !['0', '1'].includes(outside)) return null;
  if (metered ? !/^[a-f0-9]{32}$/.test(parts[6]) : time * 1000 <= now) return null;
  const signature = parts[parts.length - 1];
  if (!verify(parts.slice(0, -1).join(':'), signature)) return null;
  return {
    id: metered ? `gr-${parts[6]}` : `gr-${time}`,
    groupId, extraMinutes, allowOutsideHours: outside === '1',
    issuedAt: metered ? time : now, configDigest, token: token.trim(), signature,
    ...(metered ? { usedSeconds: 0 } : { expiresAt: time * 1000 }),
  };
}

// Shared eligibility only. Signing still checks the verified policy, ledger and evidence.
/** @param {PolicyConfig} policy @param {string} name */
export function guardianEligible(policy, name) {
    if (!isValidGrantApp(name)) return false;
    const app = normalizeProcessName(name);
    // Browsers are governed exclusively by domain policy; an app-level grant would bypass all site rules.
    if (RECOGNIZED_BROWSERS.has(app) || PROTECTED_SYSTEM_PROCS.has(app)) return false;
    const grouped = policy.appGroups.some(g => g.apps.some(a => normalizeProcessName(a) === app));
    const inBlockedApps = policy.blockedApps?.some(a => matchesAllowedProcess(app, a));
    const inPatterns = policy.mode === 'blacklist' && policy.patterns?.some(p => matchesBlockedPattern(app, p));
    const restrictedByWhitelist = policy.mode === 'whitelist' &&
      !RECOGNIZED_BROWSERS.has(app) && !PROTECTED_SYSTEM_PROCS.has(app) &&
      !policy.allowed?.some(a => matchesAllowedProcess(app, a));
    return Boolean(grouped || inBlockedApps || inPatterns || restrictedByWhitelist);
}

/** @param {string | null | undefined} raw */
export function normalizeGuardianDomain(raw) {
  const host = extractHostname(raw ?? undefined);
  if (!host) return '';
  return host.replace(/^www\.(?=[^.]+\.)/, '').replace(/\.+$/, '');
}

/** @param {PolicyConfig} policy @param {string} rawDomain */
export function guardianEligibleDomain(policy, rawDomain) {
  const domain = normalizeGuardianDomain(rawDomain);
  if (!domain || !domain.includes('.') || !isValidDomainHost(domain)) return false;
  if (domain === 'localhost' || domain === '127.0.0.1') return false;
  if (isAssistantHost(domain, policy.assistantDomains)) return false;
  const blocked = normalizeDomainList(policy.blockedDomains);
  if (blocked.some(b => domainMatches(domain, b))) return true;
  if (policy.mode === 'whitelist') {
    const allowed = normalizeDomainList(policy.allowedDomains);
    return !allowed.some(a => domainMatches(domain, a));
  }
  return false;
}

/** A valid app target for an assistant-originated request outside the current rule lists.
 * Browsers and protected system processes remain ineligible.
 * @param {string} name */
export function guardianRequestableApp(name) {
  if (!isValidGrantApp(name)) return false;
  const app = normalizeProcessName(name);
  return !RECOGNIZED_BROWSERS.has(app) && !PROTECTED_SYSTEM_PROCS.has(app);
}

/** @param {string} host */
export function isLocalAddressHost(host) {
  const h = String(host || '').trim().toLowerCase();
  return h === 'localhost' || h === '0.0.0.0' || h === '::1' || /^127(?:\.\d{1,3}){3}$/.test(h);
}

/** A valid domain target for an assistant-originated request outside the current rule lists.
 * @param {PolicyConfig} policy @param {string} rawDomain */
export function guardianRequestableDomain(policy, rawDomain) {
  const domain = normalizeGuardianDomain(rawDomain);
  if (!domain || !domain.includes('.') || !isValidDomainHost(domain)) return false;
  if (isLocalAddressHost(domain)) return false;
  if (isAssistantHost(domain, policy.assistantDomains)) return false;
  return true;
}

/** @param {PolicyConfig} policy */
export function listGuardianTargets(policy) {
  /** @type {string[]} */
  const apps = [];
  /** @param {string} raw */
  const addApp = (raw) => {
    const clean = normalizeProcessName(raw);
    if (!clean || !isValidGrantApp(clean)) return;
    if (RECOGNIZED_BROWSERS.has(clean) || PROTECTED_SYSTEM_PROCS.has(clean)) return;
    if (!apps.includes(clean)) apps.push(clean);
  };
  for (const g of policy.appGroups || []) {
    for (const a of g.apps || []) addApp(a);
  }
  for (const a of policy.blockedApps || []) addApp(a);
  if (policy.mode === 'blacklist') {
    for (const p of policy.patterns || []) addApp(p);
  }
  const domains = normalizeDomainList(policy.blockedDomains);
  return {
    mode: policy.mode,
    apps,
    domains,
    wildcardApps: policy.mode === 'whitelist',
    wildcardDomains: policy.mode === 'whitelist',
  };
}

export const GLOBAL_EMERGENCY_TARGET = '*';
export const GLOBAL_EMERGENCY_LABEL = '全部应用与网站';

// Emergency scope may be global or one exact executable / DNS hostname.
// Browser executables are never a site grant.
/** @param {unknown} raw */
export function emergencyTarget(raw) {
  if (typeof raw !== 'string') return '';
  const target = raw.trim().toLowerCase();
  if (target === GLOBAL_EMERGENCY_TARGET) return GLOBAL_EMERGENCY_TARGET;
  if (target.length > 253) return '';
  if (target.endsWith('.exe')) return /^[a-z0-9_][a-z0-9_. -]{0,119}\.exe$/.test(target) &&
    !RECOGNIZED_BROWSERS.has(normalizeProcessName(target)) ? target : '';
  return /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(target) ? target : '';
}

/** @param {unknown} raw */
export function specificEmergencyTarget(raw) {
  const target = emergencyTarget(raw);
  return target && target !== GLOBAL_EMERGENCY_TARGET ? target : '';
}

/** @param {unknown} raw */
export function emergencyTargetLabel(raw) {
  return raw === GLOBAL_EMERGENCY_TARGET ? GLOBAL_EMERGENCY_LABEL : String(raw || '');
}

/** @param {string} token @param {string} requestId @param {(body:string,signature:string)=>boolean} verify */
export function decodeEmergency(token, requestId, verify, now = Date.now()) {
  if (!requestId || typeof token !== 'string' || token.length > 2048) return null;
  const parts = token.split(':');
  const [kind, id, target, decision, time, end, signature] = parts;
  const at = Number(time), releaseEndsAt = Number(end);
  if (parts.length !== 7 || kind !== 'emergency2' || id !== requestId ||
      !target || emergencyTarget(target) !== target || !['receive','approve','deny'].includes(decision) ||
      !Number.isSafeInteger(at) || at <= 0 || at > now ||
      !Number.isSafeInteger(releaseEndsAt) || (decision === 'approve'
        ? releaseEndsAt <= now || releaseEndsAt > at + 3600000 : releaseEndsAt !== 0) ||
      !verify(parts.slice(0,6).join(':'), signature)) return null;
  return { requestId, target, decision, at, releaseEndsAt, token };
}

/** @param {import('../src/types').EmergencyState} em @param {ReturnType<typeof decodeEmergency>} verdict @param {number} now */
export function acceptsEmergency(em, verdict, now) {
  if (!verdict || !em.target || em.target !== verdict.target || em.requestId !== verdict.requestId ||
      verdict.at < em.startedAt || (em.phase !== 'waiting' && em.phase !== 'auto_released')) return false;
  if (verdict.decision === 'receive')
    return em.phase === 'waiting' && !em.receivedAt && now < verdict.at + 60000 + 1800000;
  if (em.phase === 'auto_released' && (verdict.decision !== 'deny' || now >= em.releaseEndsAt)) return false;
  return !em.receivedAt || (verdict.at >= em.receivedAt && verdict.at <= em.waitEndsAt);
}

/** @param {string} token @param {string} digest @param {(text:string,sig:string)=>boolean} verify */
export function decodeDiscipline(token, digest, verify, now = Date.now()) {
  if (typeof token !== 'string' || token.length > 2048) return null;
  const parts = token.split(':');
  const [kind, time, policy, target, duration, revoke, signature] = parts;
  const at = Number(time), minutes = Number(duration);
  if (parts.length !== 7 || kind !== 'discipline1' || !digest || policy !== digest ||
      !Number.isSafeInteger(at) || at > now || now - at >= 86400000 ||
      (target && specificEmergencyTarget(target) !== target) ||
      !Number.isInteger(minutes) || minutes < 1 || minutes > 15 ||
      (revoke && !/^SELF-[a-f0-9-]{36}$/.test(revoke)) ||
      !verify(parts.slice(0,6).join(':'),signature)) return null;
  return { at, target, minutes, revoke, expiresAt: at + 86400000 };
}
