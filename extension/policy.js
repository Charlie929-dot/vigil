// MV3 declarativeNetRequest rule compiler (absorbed from AgentLock browser/policy.mjs).
// Checks HTTP(S) destinations including redirects & sub_frames at the network layer (zero flash).
const PAGES = ['main_frame', 'sub_frame'];
const WEB_PREFIX = '^https?://';
const MAX_DYNAMIC_REGEX_RULES = 980;
const REDIRECT_SHIELD = { type: 'redirect', redirect: { extensionPath: '/blocked.html' } };
const REDIRECT_CURFEW = {
  type: 'redirect',
  redirect: { extensionPath: '/blocked.html?verdict=CURFEW' },
};
const BLOCK = { type: 'block' };
const ALLOW = { type: 'allow' };

function escapeRegexLiteral(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isIpv6Literal(host) {
  return host.startsWith('[') && host.endsWith(']') && host.includes(':');
}

export function sanitizeDomains(list) {
  if (!Array.isArray(list)) return [];
  const out = new Set();
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    const value = raw.trim().toLowerCase();
    if (!value || /[\s/?#@\\*%]/.test(value)) continue;

    // Support bracketed or bare IPv6 host literals (e.g. "[::1]" or "2001:db8::1").
    const looksBracketedIpv6 = value.startsWith('[') && value.endsWith(']');
    const colonCount = (value.match(/:/g) || []).length;
    const looksBareIpv6 = !looksBracketedIpv6 && colonCount >= 2 && /^[0-9a-f:.]+$/i.test(value);

    if (looksBracketedIpv6 || looksBareIpv6) {
      const inner = looksBracketedIpv6 ? value.slice(1, -1) : value;
      if (!inner || !inner.includes(':') || !/^[0-9a-f:.]+$/i.test(inner)) continue;
      try {
        const host = new URL(`https://[${inner}]`).hostname.toLowerCase();
        if (isIpv6Literal(host) && host.length <= 253) {
          out.add(host);
        }
      } catch {
        // ignore invalid IPv6 host
      }
      continue;
    }

    if (value.includes(':') || value.includes('[') || value.includes(']')) continue;
    try {
      const host = new URL(`https://${value}`).hostname.replace(/\.+$/, '');
      if (
        host.length > 0 &&
        host.length <= 253 &&
        host.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
      ) {
        out.add(host);
      }
    } catch {
      // ignore invalid host entry
    }
  }
  return [...out];
}

// Check the wire format before replacing the last known good rules.
export function validatePolicy(policy) {
  if (policy?.ok !== true || policy.v !== 1 || typeof policy.onboardingDone !== 'boolean' ||
      !['blacklist', 'whitelist'].includes(policy.mode) || typeof policy.browserFree !== 'boolean' ||
      (policy.onboardingDone && typeof policy.sharedPool !== 'boolean') ||
      !['normal', 'open', 'curfew', 'exhausted'].includes(policy.access)) {
    throw new Error('Unsupported navigation policy');
  }
  for (const key of ['assistant', 'allow', 'deny', 'frames', 'tempAllow', 'curfewAllow', 'curfewBypass']) {
    if (!policy.onboardingDone && key.startsWith('curfew')) continue;
    const list = policy[key];
    if (!Array.isArray(list) || list.length > MAX_DYNAMIC_REGEX_RULES ||
        list.some(host => !sanitizeDomains([host]).length)) throw new Error('Invalid domain list');
  }
}

export function hostPattern(host) {
  if (isIpv6Literal(host)) {
    return `${WEB_PREFIX}([^/@?#]*@)?${escapeRegexLiteral(host)}(:[0-9]+)?([/?#]|$)`;
  }
  const suffix = host.includes('.') && !/^[\d.]+$/.test(host) ? '([^./:@?#]+\\.)*' : '';
  return `${WEB_PREFIX}([^/@?#]*@)?${suffix}${escapeRegexLiteral(host)}\\.*(:[0-9]+)?([/?#]|$)`;
}

export function exactHostPattern(host) {
  if (isIpv6Literal(host)) {
    return `${WEB_PREFIX}([^/@?#]*@)?${escapeRegexLiteral(host)}(:[0-9]+)?([/?#]|$)`;
  }
  return `${WEB_PREFIX}([^/@?#]*@)?${escapeRegexLiteral(host)}\\.*(:[0-9]+)?([/?#]|$)`;
}

/**
 * Compile persistent rules and session-only domain exceptions separately.
 *
 * Priority hierarchy (aligned with server/policy.js):
 *   1: whitelist default block & `exhausted` session curtain
 *   2: `allow` domains & `assistant` subdomain wildcards
 *   3: `deny` (`blockedDomains`)
 *   4: `tempAllow` domains (active temporary domain grants)
 *   5: `frames` (`allowedFrameDomains`, `sub_frame` ALLOW)
 *   6: `curfew` session curtain (`/blocked.html?verdict=CURFEW`)
 *   7: `curfewAllow` (`allowedDomains` & `assistant` wildcards permitted during curfew when not denied)
 *   8: `deny` subdomains overriding `curfewAllow` parents
 *   9: `curfewBypass` (`bypassCurfew: true` temp grants) & exact-host `assistant` roots
 *  10: `open` session override (grace)
 */
export function compileDnrPolicy(policy) {
  if (!policy || policy.v !== 1 || !policy.onboardingDone) {
    return { rules: [], sessionRules: [], mode: 'inactive', truncated: false };
  }
  const permitted = sanitizeDomains(policy.allow);
  const assistant = sanitizeDomains(policy.assistant);
  const tempAllow = policy.access === 'curfew' ? [] : sanitizeDomains(policy.tempAllow);
  const isCurfewMode = policy.access === undefined || policy.access === 'curfew';
  const rawCurfewAllow = isCurfewMode ? sanitizeDomains(policy.curfewAllow) : [];
  const curfewBypass = isCurfewMode ? sanitizeDomains(policy.curfewBypass) : [];
  const denied = sanitizeDomains(policy.deny);
  // Frame exceptions must not override the exhausted session curtain (priority 1 block).
  const frames = policy.access === 'exhausted' ? [] : sanitizeDomains(policy.frames);
  // Exclude any curfewAllow host already covered by a blocked parent domain so we never
  // leak subdomains of a blocked parent (exact assistant roots are still allowed at priority 9).
  const curfewAllow = rawCurfewAllow.filter(
    (host) => !denied.some((d) => host === d || host.endsWith(`.${d}`)),
  );
  // Empty whitelist must still enforce default-block (never degrade to inactive).
  const restricted =
    !policy.sharedPool && policy.mode === 'whitelist' && !Boolean(policy.browserFree);

  const rules = [];
  const sessionRules = [];
  let truncated = false;

  function add(priority, action, regexFilter, resourceTypes, session = false) {
    if (rules.length + sessionRules.length >= MAX_DYNAMIC_REGEX_RULES) {
      truncated = true;
      return false;
    }
    const target = session ? sessionRules : rules;
    target.push({
      id: (session ? 11000 : 1) + target.length,
      priority,
      action,
      condition: { regexFilter, resourceTypes },
    });
    return true;
  }

  function guard(priority, pattern, session = false) {
    if (rules.length + sessionRules.length + 2 > MAX_DYNAMIC_REGEX_RULES) {
      truncated = true;
      return false;
    }
    add(priority, REDIRECT_SHIELD, pattern, ['main_frame'], session);
    add(priority, BLOCK, pattern, ['sub_frame'], session);
    return true;
  }

  if (policy.emergencyHost && sanitizeDomains([policy.emergencyHost])[0] === policy.emergencyHost)
    add(9, ALLOW, exactHostPattern(policy.emergencyHost), PAGES, true);
  // Priority 9: exact-host assistant roots and bypassCurfew temp grants stay reachable
  // during curfew (6) and under blocked parents (3/8) without leaking subdomains of a blocked parent.
  for (const host of assistant) {
    if (!add(9, ALLOW, exactHostPattern(host), PAGES)) break;
  }
  for (const host of curfewBypass) {
    if (!add(9, ALLOW, hostPattern(host), PAGES, true)) break;
  }

  // Priority 7 & 8: domains permitted during curfew (allowedDomains & assistant subdomains),
  // with explicit denied subdomains sitting at priority 8 so they stay blocked.
  if (curfewAllow.length > 0) {
    for (const host of curfewAllow) {
      if (!add(7, ALLOW, hostPattern(host), PAGES, true)) break;
    }
    for (const host of denied) {
      if (curfewAllow.some((ca) => host === ca || host.endsWith(`.${ca}`))) {
        if (!guard(8, hostPattern(host), true)) break;
      }
    }
  }

  // Priority 1: whitelist default guard (non-sharedPool mode, including empty allowlist).
  if (restricted) {
    guard(1, WEB_PREFIX);
  }

  // Priority 3: explicit blocked domains.
  for (const host of denied) {
    if (!guard(3, hostPattern(host))) break;
  }

  // Priority 4: active scoped tempAllow domains override blocked parents (3) while sitting below curfew (6).
  for (const host of tempAllow) {
    if (!add(4, ALLOW, hostPattern(host), PAGES, true)) break;
  }

  // Priority 2: allowed domains and assistant subdomain wildcards sit above exhausted (1) and below deny (3).
  if (restricted || policy.sharedPool) {
    const allowedHosts = Array.from(new Set([...permitted, ...assistant]));
    for (const host of allowedHosts) {
      if (!add(2, ALLOW, hostPattern(host), PAGES)) break;
    }
  } else {
    for (const host of assistant) {
      if (!add(2, ALLOW, hostPattern(host), PAGES)) break;
    }
  }

  // Priority 5: allowed sub_frame domains override deny (3) and exhausted (1), while staying below curfew (6).
  if (rules.length > 0 || policy.sharedPool) {
    for (const host of frames) {
      if (!add(5, ALLOW, hostPattern(host), ['sub_frame'])) break;
    }
  }

  return {
    rules,
    sessionRules,
    mode: restricted ? 'allowlist' : denied.length ? 'denylist' : 'inactive',
    truncated,
  };
}

/**
 * Open (10) overrides everything.
 * Curfew (6) overrides deny (3), tempAllow (4), and frames (5), while exact assistant roots (9) remain reachable.
 * Exhausted (1) sits below explicit allow (2) and assistant rules (2/9).
 * Cleared automatically on browser restart so baseline dynamic rules remain safe.
 */
export function compileTemporaryDnrRules(access) {
  const priority = access === 'open' ? 10 : access === 'curfew' ? 6 : 1;
  const entry = (id, action, resourceTypes) => ({
    id,
    priority,
    action,
    condition: { regexFilter: WEB_PREFIX, resourceTypes },
  });
  if (access === 'open') {
    return [entry(10001, ALLOW, PAGES)];
  }
  if (access === 'exhausted') {
    return [entry(10002, REDIRECT_SHIELD, ['main_frame']), entry(10003, BLOCK, ['sub_frame'])];
  }
  if (access === 'curfew') {
    return [entry(10002, REDIRECT_CURFEW, ['main_frame']), entry(10003, BLOCK, ['sub_frame'])];
  }
  return [];
}
