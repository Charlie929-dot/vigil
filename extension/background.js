import { compileDnrPolicy, compileTemporaryDnrRules } from './policy.js';

const BRIDGE_BASE = 'http://127.0.0.1:47821';
const SESSION_RULE_IDS = [10001, 10002, 10003];
const BLOCKED_PAGE_PREFIX = chrome.runtime.getURL('blocked.html');

let lastPolicyFingerprint = '';
let lastAccessOverride = '';
let lastSuccessAt = 0;
let syncChain = Promise.resolve();
let cachedBridgeToken = '';
let tokenLoaded = false;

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

async function buildBridgeHeaders(extra = {}) {
  const token = await ensureBridgeTokenLoaded();
  const headers = { ...extra };
  if (token) {
    headers['X-Vigil-Bridge-Token'] = token;
  }
  return headers;
}

function detectBrowserName() {
  const ua = navigator.userAgent || '';
  if (ua.includes('Edg/')) return 'msedge';
  if (ua.includes('Firefox/')) return 'firefox';
  if (ua.includes('OPR/')) return 'opera';
  if (ua.includes('Brave')) return 'brave';
  return 'chrome';
}

function isInspectableUrl(url) {
  if (!url || typeof url !== 'string') return false;
  if (!/^https?:\/\//i.test(url)) return false;
  if (url.startsWith(BRIDGE_BASE)) return false;
  return true;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 1200) {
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
  if (lastAccessOverride === access) return;
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: SESSION_RULE_IDS,
    addRules: compileTemporaryDnrRules(access),
  });
  lastAccessOverride = access;
}

async function sweepOpenTabs(policy) {
  if (!chrome.tabs || !policy || !policy.ok) return;
  try {
    const tabs = await chrome.tabs.query({});
    const headers = await buildBridgeHeaders({ 'Content-Type': 'application/json' });
    const browser = detectBrowserName();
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
              body: JSON.stringify({ url: origUrl, isSubFrame: false, browser, tabId: tab.id }),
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
  if (!policy || !policy.ok) {
    // A disconnected bridge cannot confirm depletion or refresh a stale deny list.
    await setSessionAccess('open');
    await chrome.action.setBadgeBackgroundColor({ color: '#7b8480' });
    await chrome.action.setBadgeText({ text: '!' });
    await chrome.storage.local.set({ desktopOnline: false });
    return;
  }

  const baseFingerprint = JSON.stringify({
    v: policy.v,
    onboardingDone: policy.onboardingDone,
    mode: policy.mode,
    browserFree: policy.browserFree,
    sharedPool: policy.sharedPool,
    assistant: policy.assistant || [],
    allow: policy.allow,
    deny: policy.deny,
    frames: policy.frames,
  });

  const nextAccess = policy.access || 'normal';
  const policyChanged = lastPolicyFingerprint !== baseFingerprint;
  const accessChanged = lastAccessOverride !== nextAccess;

  if (chrome.declarativeNetRequest) {
    if (policyChanged) {
      if (lastAccessOverride === 'open') {
        await setSessionAccess('normal');
      }
      const { rules, mode } = compileDnrPolicy(policy);
      const existing = await chrome.declarativeNetRequest.getDynamicRules();
      await chrome.declarativeNetRequest.updateDynamicRules({
        removeRuleIds: existing.map((r) => r.id),
        addRules: rules,
      });
      lastPolicyFingerprint = baseFingerprint;
      await chrome.storage.local.set({ dnrMode: mode });
    }
    await setSessionAccess(nextAccess);
  }

  await chrome.action.setBadgeText({ text: '' });
  await chrome.storage.local.set({
    desktopOnline: true,
    bridgeAuthError: false,
    lastHealthAt: Date.now(),
    cachedPolicyMeta: {
      agentName: policy.agentName || 'Personal Agent',
      agentMessage: policy.agentMessage || '',
      graceRemaining: policy.graceRemaining ?? 0,
      graceMinutes: policy.graceMinutes ?? 1,
      access: nextAccess,
    },
  });

  // Immediately sweep open tabs on policy/access transitions (inspired by Hush syncPolicyAndSweep)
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
    const headers = await buildBridgeHeaders({ 'Content-Type': 'application/json' });
    await fetchWithTimeout(BRIDGE_BASE + '/v1/browser/foreground', {
      method: 'POST',
      headers,
      body: JSON.stringify({ host, browser: detectBrowserName() }),
    });
  } catch {
    // The watcher expires this sample independently.
  }
}

function syncPolicyFromDesktop() {
  void reportForeground();
  syncChain = syncChain
    .then(async () => {
      try {
        const browser = detectBrowserName();
        const headers = await buildBridgeHeaders();
        const res = await fetchWithTimeout(
          `${BRIDGE_BASE}/v1/browser/policy?browser=${encodeURIComponent(browser)}`,
          { method: 'GET', headers },
          1500,
        );
        if (res.status === 403) {
          await chrome.storage.local.set({ bridgeAuthError: true });
          throw new Error('HTTP 403');
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const policy = await res.json();
        lastSuccessAt = Date.now();
        await applyCompiledPolicy(policy);
      } catch {
        if (!lastSuccessAt || Date.now() - lastSuccessAt > 10_000) {
          await applyCompiledPolicy(null);
        }
      }
    })
    .catch(() => {});
  return syncChain;
}

async function checkAndEnforceTab(tabId, url) {
  if (!isInspectableUrl(url)) return;
  // Save last attempted URL per tab so DNR redirects can display exact site & auto-resume
  try {
    await chrome.storage.session?.set?.({ [`lastUrl:${tabId}`]: url });
  } catch {
    // ignore
  }
  try {
    const headers = await buildBridgeHeaders({ 'Content-Type': 'application/json' });
    const res = await fetchWithTimeout(
      `${BRIDGE_BASE}/v1/browser/check`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          url,
          isSubFrame: false,
          browser: detectBrowserName(),
          tabId,
        }),
      },
      1200,
    );
    if (res.status === 403) {
      await chrome.storage.local.set({ bridgeAuthError: true });
      return;
    }
    if (!res.ok) return;
    const data = await res.json();
    lastSuccessAt = Date.now();
    await chrome.storage.local.set({ desktopOnline: true, bridgeAuthError: false, lastHealthAt: Date.now() });

    if (data.verdict === 'SHIELD' || data.verdict === 'CURFEW') {
      const tab = await chrome.tabs.get(tabId);
      if ((tab.pendingUrl || tab.url) !== url) return;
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
    // DNR baseline rules already protect at network layer even when desktop is offline
  }
}

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === 'local' && changes.bridgeToken) {
    cachedBridgeToken =
      typeof changes.bridgeToken.newValue === 'string' ? changes.bridgeToken.newValue.trim() : '';
    tokenLoaded = true;
    void syncPolicyFromDesktop();
  }
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create('vigil-policy-sync', { periodInMinutes: 0.25 });
  void syncPolicyFromDesktop();
});

chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create('vigil-policy-sync', { periodInMinutes: 0.25 });
  void syncPolicyFromDesktop();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'vigil-policy-sync') {
    void syncPolicyFromDesktop();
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

void syncPolicyFromDesktop();
