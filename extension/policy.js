// MV3 declarativeNetRequest rule compiler (absorbed from AgentLock browser/policy.mjs).
// Checks HTTP(S) destinations including redirects & sub_frames at the network layer (zero flash).
const PAGES = ['main_frame', 'sub_frame'];
const WEB_PREFIX = '^https?://';
const REDIRECT_SHIELD = { type: 'redirect', redirect: { extensionPath: '/blocked.html' } };
const REDIRECT_CURFEW = {
  type: 'redirect',
  redirect: { extensionPath: '/blocked.html?verdict=CURFEW' },
};
const BLOCK = { type: 'block' };
const ALLOW = { type: 'allow' };

export function sanitizeDomains(list) {
  if (!Array.isArray(list)) return [];
  const out = new Set();
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    const value = raw.trim().toLowerCase();
    if (!value || /[\s/?#@:\\*%]/.test(value)) continue;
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

export function hostPattern(host) {
  const suffix = host.includes('.') && !/^[\d.]+$/.test(host) ? '([^./:@?#]+\\.)*' : '';
  return `${WEB_PREFIX}([^/@?#]*@)?${suffix}${host.replaceAll('.', '\\.')}\\.*(:[0-9]+)?([/?#]|$)`;
}

/**
 * Compile baseline persistent DNR Dynamic Rules (survives browser restart & desktop disconnect).
 */
export function compileDnrPolicy(policy) {
  if (!policy || policy.v !== 1 || !policy.onboardingDone) {
    return { rules: [], mode: 'inactive' };
  }
  const permitted = sanitizeDomains(policy.allow);
  const assistant = sanitizeDomains(policy.assistant);
  const denied = sanitizeDomains(policy.deny);
  const frames = sanitizeDomains(policy.frames);
  const restricted =
    !policy.sharedPool && policy.mode === 'whitelist' && permitted.length > 0 && !Boolean(policy.browserFree);

  const rules = [];
  function add(priority, action, regexFilter, resourceTypes) {
    rules.push({
      id: rules.length + 1,
      priority,
      action,
      condition: { regexFilter, resourceTypes },
    });
  }
  function guard(priority, pattern) {
    add(priority, REDIRECT_SHIELD, pattern, ['main_frame']);
    add(priority, BLOCK, pattern, ['sub_frame']);
  }

  if (restricted) {
    guard(1, WEB_PREFIX);
  }
  // Priority-1 session curtains (curfew/exhausted) must never cover permitted sites or assistantDomains.
  if (restricted || policy.sharedPool) {
    const allowedHosts = Array.from(new Set([...permitted, ...assistant]));
    for (const host of allowedHosts) {
      add(2, ALLOW, hostPattern(host), PAGES);
    }
  } else {
    for (const host of assistant) {
      add(2, ALLOW, hostPattern(host), PAGES);
    }
  }
  for (const host of denied) {
    guard(3, hostPattern(host));
  }
  if (rules.length > 0) {
    for (const host of frames) {
      add(4, ALLOW, hostPattern(host), ['sub_frame']);
    }
  }
  if (rules.length > 980) {
    throw new Error('Too many domain rules for DNR');
  }
  return {
    rules,
    mode: restricted ? 'allowlist' : denied.length ? 'denylist' : 'inactive',
  };
}

/**
 * Open overrides everything. Curfew and exhaustion sit below explicit domain rules.
 * Cleared automatically on browser restart OR desktop disconnect so baseline rules always fail safe.
 */
export function compileTemporaryDnrRules(access) {
  const entry = (id, action, resourceTypes) => ({
    id,
    priority: access === 'open' ? 10 : 1,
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
