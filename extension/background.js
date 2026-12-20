import { compileDnrPolicy, compileTemporaryDnrRules } from './policy.js';

const BRIDGE_BASE = 'http://127.0.0.1:47821';
const SESSION_RULE_IDS = [10001, 10002, 10003];
const BLOCKED_PAGE_PREFIX = chrome.runtime.getURL('blocked.html');
const SW_STATE_KEY = 'swSyncState';
const ALARM_NAME = 'vigil-policy-sync';
const OFFLINE_GRACE_MS = 10_000;

let lastPolicyFingerprint = '';
let lastAccessOverride = '';
let lastSuccessAt = 0;
let firstFailureAt = 0;
let lastMetaJson = '';
let lastAuthError = null;
let lastDesktopOnline = null;
let swStatePromise = null;

let activeSyncPromise = null;
let queuedSyncPromise = null;
let queuedSyncWanted = false;

let cachedBridgeToken = '';
let tokenLoaded = false;
let browserNamePromise = null;

const recentTabChecks = new Map();

async function ensureBridgeTokenLoaded() {
  if (tokenLoaded) return cachedBridgeToken;
  try {
    const stored = await chrome.storage.local.get('bridgeToken');
    cachedBridgeToken = typeof stored?.bridgeToken === 'string' ? stored.bridgeToken.trim() : '';
  } catch {
    cachedBridgeToken = '';
  }
  tokenLoaded = true;
  return cachedBridgeToken;
}

async function ensureSwStateLoaded() {
  if (!swStatePromise) {
    swStatePromise = (async () => {
      try {
        if (!chrome.storage?.session) return;
        const stored = await chrome.storage.session.get(SW_STATE_KEY);
        const s = stored?.[SW_STATE_KEY];
        if (s && typeof s === 'object') {
          if (typeof s.lastPolicyFingerprint === 'string') lastPolicyFingerprint = s.lastPolicyFingerprint;
          if (typeof s.lastAccessOverride === 'string') lastAccessOverride = s.lastAccessOverride;
          if (typeof s.lastSuccessAt === 'number') lastSuccessAt = s.lastSuccessAt;
          if (typeof s.firstFailureAt === 'number') firstFailureAt = s.firstFailureAt;
          if (typeof s.lastMetaJson === 'string') lastMetaJson = s.lastMetaJson;
          if (typeof s.lastAuthError === 'boolean') lastAuthError = s.lastAuthError;
          if (typeof s.lastDesktopOnline === 'boolean') lastDesktopOnline = s.lastDesktopOnline;
        }
      } catch {
        // ignore storage.session unavailability
      }
    })();
  }
  return swStatePromise;
}

function persistSwState() {
  try {
    void chrome.storage.session?.set?.({
      [SW_STATE_KEY]: {
        lastPolicyFingerprint,
        lastAccessOverride,
        lastSuccessAt,
        firstFailureAt,
        lastMetaJson,
        lastAuthError,
        lastDesktopOnline,
      },
    });
  } catch {
    // ignore
  }
}

async function buildBridgeHeaders(extra = {}) {
  const token = await ensureBridgeTokenLoaded();
  const headers = { ...extra };
  if (token) {
    headers['X-Vigil-Bridge-Token'] = token;
  }
  return headers;
}

function detectBrowserNameAsync() {
  if (!browserNamePromise) {
    browserNamePromise = (async () => {
      try {
        if (typeof navigator?.brave?.isBrave === 'function' && (await navigator.brave.isBrave())) {
          return 'brave';
        }
      } catch {
        // ignore
      }
      const brands = Array.isArray(navigator?.userAgentData?.brands)
        ? navigator.userAgentData.brands.map((b) => String(b?.brand || '').toLowerCase())
        : [];
      if (brands.some((b) => b.includes('brave'))) return 'brave';
      if (brands.some((b) => b.includes('microsoft edge'))) return 'msedge';
      if (brands.some((b) => b.includes('opera'))) return 'opera';
      if (brands.some((b) => b.includes('vivaldi'))) return 'vivaldi';
      if (brands.some((b) => b === 'arc')) return 'arc';

      const ua = navigator.userAgent || '';
      if (ua.includes('Edg/')) return 'msedge';
      if (ua.includes('Firefox/')) return 'firefox';
      if (ua.includes('OPR/')) return 'opera';
      if (ua.includes('Vivaldi/')) return 'vivaldi';
      if (ua.includes('Brave')) return 'brave';
      if (ua.includes('Arc/')) return 'arc';
      if (ua.includes('Chromium/')) return 'chromium';
      if (brands.some((b) => b === 'chromium') && !brands.some((b) => b.includes('google chrome'))) {
        return 'chromium';
      }
      return 'chrome';
    })();
  }
  return browserNamePromise;
}

function isInspectableUrl(url) {
  if (!url || typeof url !== 'string') return false;
  const trimmed = url.trim();
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.origin === BRIDGE_BASE) return false;
    return true;
  } catch {
    return false;
  }
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 1500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function setSessionAccess(access) {
  if (!chrome.declarativeNetRequest) return;
  await ensureSwStateLoaded();
  if (lastAccessOverride === access) return;
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: SESSION_RULE_IDS,
    addRules: compileTemporaryDnrRules(access),
  });
  lastAccessOverride = access;
  persistSwState();
}

async function markAuthErrorState() {
  await chrome.action.setBadgeBackgroundColor({ color: '#b85d38' });
  await chrome.action.setBadgeText({ text: '!' });
  if (lastAuthError !== true || lastDesktopOnline !== true) {
    lastAuthError = true;
    lastDesktopOnline = true;
    persistSwState();
    await chrome.storage.local.set({ bridgeAuthError: true, desktopOnline: true });
  }
}

async function sweepOpenTabs(policy) {
  if (!chrome.tabs || !policy || !policy.ok) return;
  try {
    const tabs = await chrome.tabs.query({});
    const headers = await buildBridgeHeaders({ 'Content-Type': 'application/json' });
    const browser = await detectBrowserNameAsync();
    for (const tab of tabs) {
      if (!tab.id || !tab.url) continue;
      if (tab.url.startsWith(BLOCKED_PAGE_PREFIX)) {
        let origUrl = '';
        try {
          origUrl = new URL(tab.url).searchParams.get('url') || '';
        } catch {
          origUrl = '';
        }
        if (!origUrl && chrome.storage?.session) {
          try {
            const key = `lastUrl:${tab.id}`;
            const stored = await chrome.storage.session.get(key);
            if (typeof stored?.[key] === 'string') origUrl = stored[key];
          } catch {
            // ignore
          }
        }
        if (!isInspectableUrl(origUrl)) continue;
        if (policy.access === 'open' || !policy.onboardingDone) {
          chrome.tabs.update(tab.id, { url: origUrl }).catch(() => {});
          continue;
        }
        try {
          const res = await fetchWithTimeout(
            `${BRIDGE_BASE}/v1/browser/check`,
            {
              method: 'POST',
              headers,
              body: JSON.stringify({
                url: origUrl,
                isSubFrame: false,
                browser,
                tabId: tab.id,
                probe: true,
              }),
            },
            1200,
          );
          if (res.ok) {
            const data = await res.json();
            if (data.verdict === 'ALLOW' || data.verdict === 'GRACE') {
              chrome.tabs.update(tab.id, { url: origUrl }).catch(() => {});
            }
          }
        } catch {
          // ignore
        }
        continue;
      }

      if (policy.onboardingDone && policy.access !== 'open' && isInspectableUrl(tab.url)) {
        void checkAndEnforceTab(tab.id, tab.url);
      }
    }
  } catch {
    // ignore tab query errors
  }
}

async function applyCompiledPolicy(policy) {
  await ensureSwStateLoaded();

  if (!policy || !policy.ok) {
    // Fail-safe on bridge disconnect: clear temporary session overrides (e.g. open/curfew/exhausted)
    // so persisted dynamic DNR baseline rules KEEP ENFORCING instead of opening all sites.
    await setSessionAccess('normal');
    await chrome.action.setBadgeBackgroundColor({ color: '#7b8480' });
    await chrome.action.setBadgeText({ text: '!' });
    if (lastDesktopOnline !== false) {
      lastDesktopOnline = false;
      persistSwState();
      await chrome.storage.local.set({ desktopOnline: false });
    }
    return;
  }

  const baseFingerprint = JSON.stringify({
    v: policy.v,
    onboardingDone: policy.onboardingDone,
    mode: policy.mode,
    browserFree: policy.browserFree,
    sharedPool: policy.sharedPool,
    curfewMode: policy.access === 'curfew',
    assistant: policy.assistant || [],
    allow: policy.allow || [],
    tempAllow: policy.tempAllow || [],
    curfewAllow: policy.curfewAllow || [],
    curfewBypass: policy.curfewBypass || [],
    deny: policy.deny || [],
    frames: policy.frames || [],
  });

  const nextAccess = policy.access || 'normal';
  const policyChanged = lastPolicyFingerprint !== baseFingerprint;
  const accessChanged = lastAccessOverride !== nextAccess;

  if (chrome.declarativeNetRequest) {
    if (policyChanged) {
      const { rules, mode, truncated } = compileDnrPolicy(policy);
      const existing = await chrome.declarativeNetRequest.getDynamicRules();
      await chrome.declarativeNetRequest.updateDynamicRules({
        removeRuleIds: existing.map((r) => r.id),
        addRules: rules,
      });
      lastPolicyFingerprint = baseFingerprint;
      await chrome.storage.local.set({ dnrMode: mode, dnrTruncated: Boolean(truncated) });
    }
    await setSessionAccess(nextAccess);
  }

  lastSuccessAt = Date.now();
  firstFailureAt = 0;

  await chrome.action.setBadgeText({ text: '' });

  const nextMeta = {
    agentName: policy.agentName || 'Personal Agent',
    agentMessage: policy.agentMessage || '',
    graceRemaining: policy.graceRemaining ?? 0,
    graceMinutes: policy.graceMinutes ?? 1,
    access: nextAccess,
  };
  const nextMetaJson = JSON.stringify(nextMeta);
  const statusChanged =
    nextMetaJson !== lastMetaJson || lastDesktopOnline !== true || lastAuthError !== false;

  if (statusChanged) {
    lastMetaJson = nextMetaJson;
    lastDesktopOnline = true;
    lastAuthError = false;
    await chrome.storage.local.set({
      desktopOnline: true,
      bridgeAuthError: false,
      cachedPolicyMeta: nextMeta,
    });
  }
  persistSwState();

  if (policyChanged || accessChanged) {
    void sweepOpenTabs(policy);
  }
}

// Send only a foreground hostname to the local watcher if UIA is unavailable.
let sampleSequence = 0;
async function reportForeground() {
  const sequence = ++sampleSequence;
  try {
    const win = await chrome.windows.getLastFocused({ populate: true });
    if (sequence !== sampleSequence || !win.focused) return;
    const url = win.tabs?.find((tab) => tab.active)?.url;
    const host = isInspectableUrl(url) ? new URL(url).hostname : '';
    const browser = await detectBrowserNameAsync();
    const headers = await buildBridgeHeaders({ 'Content-Type': 'application/json' });
    if (sequence !== sampleSequence) return;
    await fetchWithTimeout(BRIDGE_BASE + '/v1/browser/foreground', {
      method: 'POST',
      headers,
      body: JSON.stringify({ host, browser }),
    });
  } catch {
    // The watcher expires this sample independently.
  }
}

async function runSyncOnce() {
  await ensureSwStateLoaded();
  try {
    const browser = await detectBrowserNameAsync();
    const headers = await buildBridgeHeaders({ 'Content-Type': 'application/json' });
    const res = await fetchWithTimeout(
      `${BRIDGE_BASE}/v1/browser/policy?browser=${encodeURIComponent(browser)}`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ browser }),
      },
      1500,
    );
    if (res.status === 401 || res.status === 403) {
      // Never fail-open on authentication errors; clear any temporary 'open' override
      // so persisted baseline DNR rules remain active.
      await setSessionAccess('normal');
      await markAuthErrorState();
      return;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const policy = await res.json();
    await applyCompiledPolicy(policy);
  } catch {
    const now = Date.now();
    if (!firstFailureAt) {
      firstFailureAt = now;
      persistSwState();
    }
    const elapsedSinceSuccess = lastSuccessAt > 0 ? now - lastSuccessAt : now - firstFailureAt;
    if (elapsedSinceSuccess > OFFLINE_GRACE_MS) {
      await applyCompiledPolicy(null);
    }
  }
}

function syncPolicyFromDesktop({ forceFresh = false } = {}) {
  void reportForeground();
  if (!activeSyncPromise) {
    activeSyncPromise = runSyncOnce().finally(() => {
      activeSyncPromise = null;
      if (queuedSyncWanted) {
        queuedSyncWanted = false;
        const next = queuedSyncPromise;
        queuedSyncPromise = null;
        if (next) next.trigger();
      }
    });
    return activeSyncPromise;
  }

  if (!forceFresh) {
    return queuedSyncPromise ? queuedSyncPromise.promise : activeSyncPromise;
  }

  queuedSyncWanted = true;
  if (!queuedSyncPromise) {
    let resolveFn;
    const promise = new Promise((resolve) => {
      resolveFn = resolve;
    });
    queuedSyncPromise = {
      promise,
      trigger: () => {
        void syncPolicyFromDesktop({ forceFresh: false }).finally(() => resolveFn());
      },
    };
  }
  return queuedSyncPromise.promise;
}

function shouldSkipDuplicateCheck(tabId, url) {
  const key = `${tabId}:${url}`;
  const now = Date.now();
  const prev = recentTabChecks.get(key);
  if (prev && now - prev < 800) {
    return true;
  }
  recentTabChecks.set(key, now);
  if (recentTabChecks.size > 200) {
    for (const [k, ts] of recentTabChecks) {
      if (now - ts > 5000) recentTabChecks.delete(k);
    }
  }
  return false;
}

async function checkAndEnforceTab(tabId, url, depth = 0) {
  if (!isInspectableUrl(url)) return;
  // Save last attempted URL per tab so DNR redirects can display exact site & auto-resume
  try {
    await chrome.storage.session?.set?.({ [`lastUrl:${tabId}`]: url });
  } catch {
    // ignore
  }
  if (depth === 0 && shouldSkipDuplicateCheck(tabId, url)) return;

  try {
    const browser = await detectBrowserNameAsync();
    const headers = await buildBridgeHeaders({ 'Content-Type': 'application/json' });
    const res = await fetchWithTimeout(
      `${BRIDGE_BASE}/v1/browser/check`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          url,
          isSubFrame: false,
          browser,
          tabId,
        }),
      },
      1200,
    );
    if (res.status === 401 || res.status === 403) {
      await setSessionAccess('normal');
      await markAuthErrorState();
      return;
    }
    if (!res.ok) return;
    const data = await res.json();
    await ensureSwStateLoaded();
    lastSuccessAt = Date.now();
    firstFailureAt = 0;
    if (lastAuthError !== false || lastDesktopOnline !== true) {
      lastAuthError = false;
      lastDesktopOnline = true;
      await chrome.storage.local.set({ desktopOnline: true, bridgeAuthError: false });
    }
    persistSwState();

    const tab = await chrome.tabs.get(tabId);
    const currentUrl = tab.pendingUrl || tab.url || '';
    if (currentUrl !== url) {
      if (depth < 2 && isInspectableUrl(currentUrl)) {
        void checkAndEnforceTab(tabId, currentUrl, depth + 1);
      }
      return;
    }

    if (data.verdict === 'SHIELD' || data.verdict === 'CURFEW') {
      const params = new URLSearchParams({
        url,
        verdict: data.verdict,
        headline: data.headline || '该页面暂缓访问',
        reason: data.reason || '',
        matchedRule: data.matchedRule || '',
        agentName: data.agentName || 'Personal Agent',
        agentMessage: data.agentMessage || '',
        graceRemaining: String(data.graceRemaining ?? 0),
        graceMinutes: String(data.graceMinutes ?? 1),
      });
      const blockedUrl = `${chrome.runtime.getURL('blocked.html')}?${params.toString()}`;
      chrome.tabs.update(tabId, { url: blockedUrl }).catch(() => {});
    }
  } catch {
    // DNR baseline rules already protect at network layer
  }
}

async function ensureSyncAlarm() {
  try {
    const existing = await chrome.alarms.get(ALARM_NAME);
    if (!existing || (typeof existing.periodInMinutes === 'number' && existing.periodInMinutes < 0.5)) {
      await chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });
    }
  } catch {
    // ignore
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'sync-policy-now') {
    void syncPolicyFromDesktop({ forceFresh: true })
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  return false;
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === 'local' && changes.bridgeToken) {
    cachedBridgeToken =
      typeof changes.bridgeToken.newValue === 'string' ? changes.bridgeToken.newValue.trim() : '';
    tokenLoaded = true;
    void syncPolicyFromDesktop({ forceFresh: true });
  }
});

chrome.runtime.onInstalled.addListener(() => {
  void ensureSyncAlarm();
  void syncPolicyFromDesktop({ forceFresh: true });
});

chrome.runtime.onStartup.addListener(() => {
  void ensureSyncAlarm();
  void syncPolicyFromDesktop({ forceFresh: true });
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) {
    void syncPolicyFromDesktop();
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  try {
    void chrome.storage.session?.remove?.(`lastUrl:${tabId}`);
  } catch {
    // ignore
  }
  const prefix = `${tabId}:`;
  for (const key of recentTabChecks.keys()) {
    if (key.startsWith(prefix)) recentTabChecks.delete(key);
  }
});

chrome.webNavigation.onBeforeNavigate.addListener((details) => {
  if (details.frameId !== 0) return;
  void checkAndEnforceTab(details.tabId, details.url);
});

chrome.webNavigation.onCommitted.addListener((details) => {
  if (details.frameId !== 0) return;
  void checkAndEnforceTab(details.tabId, details.url);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url) {
    void reportForeground();
    void checkAndEnforceTab(tabId, changeInfo.url);
  }
});

chrome.windows.onFocusChanged.addListener(() => void reportForeground());

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  void syncPolicyFromDesktop();
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab?.url) {
      void checkAndEnforceTab(tabId, tab.url);
    }
  } catch {
    // ignore closed tabs
  }
});

// Fast 3s sync while SW is active so grants/curfews apply near-instantly in DNR
setInterval(() => {
  void syncPolicyFromDesktop();
}, 3000);

void ensureSyncAlarm();
void syncPolicyFromDesktop();
