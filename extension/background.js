import { compileDnrPolicy, compileTemporaryDnrRules, validatePolicy } from './policy.js';

const api = globalThis.browser ?? globalThis.chrome;
const BRIDGE_BASE = 'http://127.0.0.1:47821';
const BLOCKED_PAGE_PREFIX = api.runtime.getURL('blocked.html');
const SW_STATE_KEY = 'swSyncStateV2';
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
    const stored = await api.storage.local.get('bridgeToken');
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
        if (!api.storage?.session) return;
        const stored = await api.storage.session.get(SW_STATE_KEY);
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
    void api.storage.session?.set?.({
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
  if (!token) throw new Error('Missing bridge token');
  headers['X-Vigil-Bridge-Token'] = token;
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
      return ua.includes('Chrome/') || brands.includes('google chrome') ? 'chrome' : 'unknown';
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
    return await fetch(url, { ...options, redirect: 'error', signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function setSessionAccess(access, grants = [], fingerprint = access) {
  await ensureSwStateLoaded();
  if (lastAccessOverride === fingerprint) return;
  const existing = await api.declarativeNetRequest.getSessionRules();
  await api.declarativeNetRequest.updateSessionRules({
    removeRuleIds: existing.map(rule => rule.id),
    addRules: [...compileTemporaryDnrRules(access), ...grants],
  });
  lastAccessOverride = fingerprint;
  persistSwState();
}

async function markAuthErrorState() {
  await api.action.setBadgeBackgroundColor({ color: '#b85d38' });
  await api.action.setBadgeText({ text: '!' });
  if (lastAuthError !== true || lastDesktopOnline !== true) {
    lastAuthError = true;
    lastDesktopOnline = true;
    persistSwState();
    await api.storage.local.set({ bridgeAuthError: true, desktopOnline: true });
  }
}

async function sweepOpenTabs(policy) {
  if (!api.tabs || !policy || !policy.ok) return;
  try {
    const tabs = await api.tabs.query({});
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
        if (!origUrl && api.storage?.session) {
          try {
            const key = `lastUrl:${tab.id}`;
            const stored = await api.storage.session.get(key);
            if (typeof stored?.[key] === 'string') origUrl = stored[key];
          } catch {
            // ignore
          }
        }
        if (!isInspectableUrl(origUrl)) continue;
        if (policy.access === 'open' || !policy.onboardingDone) {
          api.tabs.update(tab.id, { url: origUrl }).catch(() => {});
          continue;
        }
        try {
          const res = await fetchWithTimeout(
            `${BRIDGE_BASE}/v1/browser/check`,
            {
              method: 'POST',
              headers,
              body: JSON.stringify({
                url: new URL(origUrl).origin,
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
              api.tabs.update(tab.id, { url: origUrl }).catch(() => {});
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
    await api.action.setBadgeBackgroundColor({ color: '#7b8480' });
    await api.action.setBadgeText({ text: '!' });
    if (lastDesktopOnline !== false) {
      lastDesktopOnline = false;
      persistSwState();
      await api.storage.local.set({ desktopOnline: false });
    }
    return;
  }

  const baseFingerprint = JSON.stringify({
    v: policy.v,
    onboardingDone: policy.onboardingDone,
    mode: policy.mode,
    browserFree: policy.browserFree,
    sharedPool: policy.sharedPool,
    assistant: policy.assistant,
    allow: policy.allow,
    deny: policy.deny,
    frames: policy.frames,
  });

  const nextAccess = policy.access;
  const policyChanged = lastPolicyFingerprint !== baseFingerprint;
  const sessionFingerprint = JSON.stringify([nextAccess, policy.emergencyHost, policy.tempAllow, policy.curfewAllow, policy.curfewBypass]);
  const accessChanged = lastAccessOverride !== sessionFingerprint;

  if (policyChanged || accessChanged) {
    validatePolicy(policy);
    const { rules, sessionRules, mode, truncated } = compileDnrPolicy(policy);
    if (truncated) throw new Error('Rule limit exceeded');
    if (policyChanged) {
      // Revoke the previous session before replacing the restrictions it depended on.
      await setSessionAccess('normal');
      const existing = await api.declarativeNetRequest.getDynamicRules();
      await api.declarativeNetRequest.updateDynamicRules({
        removeRuleIds: existing.map((r) => r.id),
        addRules: rules,
      });
      lastPolicyFingerprint = baseFingerprint;
      await api.storage.local.set({ dnrMode: mode, dnrTruncated: false });
    }
    await setSessionAccess(nextAccess, sessionRules, sessionFingerprint);
  }

  lastSuccessAt = Date.now();
  firstFailureAt = 0;

  await api.action.setBadgeText({ text: '' });

  const nextMeta = {
    agentName: policy.agentName || 'Personal Agent',
    agentMessage: policy.agentMessage || '',
    graceRemaining: policy.graceRemaining ?? 0,
    graceMinutes: policy.graceMinutes ?? 1,
    access: nextAccess,
    ...(policy.theme === 'day' || policy.theme === 'night' ? { theme: policy.theme } : {}),
  };
  const nextMetaJson = JSON.stringify(nextMeta);
  const statusChanged =
    nextMetaJson !== lastMetaJson || lastDesktopOnline !== true || lastAuthError !== false;

  if (statusChanged) {
    lastMetaJson = nextMetaJson;
    lastDesktopOnline = true;
    lastAuthError = false;
    await api.storage.local.set({
      desktopOnline: true,
      bridgeAuthError: false,
      cachedPolicyMeta: nextMeta,
      policyError: false,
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
    const win = await api.windows.getLastFocused({ populate: true });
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

let openingManager = false;
let lastManagerRequest = -Infinity;
async function showExtensionManager(browser) {
  if (openingManager || (browser !== 'chrome' && browser !== 'msedge')) return;
  // Activating a new tab itself triggers a policy poll before its URL is committed.
  if (performance.now() - lastManagerRequest < 1000) return;
  lastManagerRequest = performance.now();
  openingManager = true;
  try {
    // The bridge cannot supply a URL or executable. Reuse an existing manager tab.
    const url = browser === 'msedge' ? 'edge://extensions/' : 'chrome://extensions/';
    const existing = (await api.tabs.query({})).find(tab => (tab.pendingUrl || tab.url) === url);
    const tab = existing?.id != null
      ? await api.tabs.update(existing.id, { active: true })
      : await api.tabs.create({ url });
    await api.windows.update(tab.windowId, { focused: true });
  } catch {
    // The settings panel also provides a copyable address if browser policy denies navigation.
  } finally {
    openingManager = false;
  }
}

async function runSyncOnce() {
  await ensureSwStateLoaded();
  try {
    const browser = await detectBrowserNameAsync();
    const headers = await buildBridgeHeaders({ 'Content-Type': 'application/json' });
    const res = await fetchWithTimeout(
      `${BRIDGE_BASE}/v1/browser/policy?manager=1&browser=${encodeURIComponent(browser)}`,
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
    try {
      const policy = await res.json();
      if (policy?.ok !== true) throw new Error('Invalid policy');
      if (headers['X-Vigil-Bridge-Token'] !== cachedBridgeToken) {
        await applyCompiledPolicy(null);
        return;
      }
      await applyCompiledPolicy(policy);
      if (policy.openManager === true) void showExtensionManager(browser);
    } catch {
      // Never install a partial deny list or preserve a stale grant on invalid input.
      await applyCompiledPolicy(null);
      await api.storage.local.set({ policyError: true });
    }
  } catch {
    const now = Date.now();
    if (!firstFailureAt) {
      firstFailureAt = now;
      persistSwState();
    }
    const elapsedSinceSuccess = lastSuccessAt > 0 ? now - lastSuccessAt : now - firstFailureAt;
    if (!cachedBridgeToken || elapsedSinceSuccess > OFFLINE_GRACE_MS) {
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
  if (recentTabChecks.size > 200) recentTabChecks.delete(recentTabChecks.keys().next().value);
  return false;
}

async function checkAndEnforceTab(tabId, url, depth = 0) {
  if (!isInspectableUrl(url)) return;
  // Save last attempted URL per tab so DNR redirects can display exact site & auto-resume
  try {
    await api.storage.session?.set?.({ [`lastUrl:${tabId}`]: url });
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
          url: new URL(url).origin,
          isSubFrame: false,
          browser,
          tabId,
        }),
      },
      1200,
    );
    if (res.status === 401 || res.status === 403) {
      // Keep all DNR changes on the single-flight policy sync path.
      void syncPolicyFromDesktop({ forceFresh: true });
      return;
    }
    if (!res.ok) return;
    const data = await res.json();
    await ensureSwStateLoaded();

    const tab = await api.tabs.get(tabId);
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
      const blockedUrl = `${api.runtime.getURL('blocked.html')}?${params.toString()}`;
      api.tabs.update(tabId, { url: blockedUrl }).catch(() => {});
    }
  } catch {
    // DNR baseline rules already protect at network layer
  }
}

async function ensureSyncAlarm() {
  try {
    const periodInMinutes = api.runtime.getBrowserInfo ? 1 : 0.5;
    const existing = await api.alarms.get(ALARM_NAME);
    if (!existing || existing.periodInMinutes !== periodInMinutes) {
      await api.alarms.create(ALARM_NAME, { periodInMinutes });
    }
  } catch {
    // ignore
  }
}

api.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'sync-policy-now') {
    void syncPolicyFromDesktop({ forceFresh: true })
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  return false;
});

api.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === 'local' && changes.bridgeToken) {
    cachedBridgeToken =
      typeof changes.bridgeToken.newValue === 'string' ? changes.bridgeToken.newValue.trim() : '';
    tokenLoaded = true;
    void syncPolicyFromDesktop({ forceFresh: true });
  }
});

api.runtime.onInstalled.addListener(() => {
  void ensureSyncAlarm();
  void syncPolicyFromDesktop({ forceFresh: true });
});

api.runtime.onStartup.addListener(() => {
  void ensureSyncAlarm();
  void syncPolicyFromDesktop({ forceFresh: true });
});

api.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) {
    void syncPolicyFromDesktop();
  }
});

api.tabs.onRemoved.addListener((tabId) => {
  try {
    void api.storage.session?.remove?.(`lastUrl:${tabId}`);
  } catch {
    // ignore
  }
  const prefix = `${tabId}:`;
  for (const key of recentTabChecks.keys()) {
    if (key.startsWith(prefix)) recentTabChecks.delete(key);
  }
});

api.webNavigation.onBeforeNavigate.addListener((details) => {
  if (details.frameId !== 0) return;
  void checkAndEnforceTab(details.tabId, details.url);
});

api.webNavigation.onCommitted.addListener((details) => {
  if (details.frameId !== 0) return;
  void checkAndEnforceTab(details.tabId, details.url);
});

api.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url) {
    void reportForeground();
    void checkAndEnforceTab(tabId, changeInfo.url);
  }
});

api.windows.onFocusChanged.addListener(() => void syncPolicyFromDesktop());

api.tabs.onActivated.addListener(async ({ tabId }) => {
  void syncPolicyFromDesktop();
  try {
    const tab = await api.tabs.get(tabId);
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
