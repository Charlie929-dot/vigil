const BRIDGE_BASE = 'http://127.0.0.1:47821';
const params = new URLSearchParams(window.location.search);

function detectBrowserName() {
  const ua = navigator.userAgent || '';
  if (ua.includes('Edg/')) return 'msedge';
  if (ua.includes('Firefox/')) return 'firefox';
  if (ua.includes('OPR/')) return 'opera';
  if (ua.includes('Brave')) return 'brave';
  return 'chrome';
}

let targetUrl = params.get('url') || document.referrer || '';
let verdict = params.get('verdict') || 'SHIELD';
let headline = params.get('headline') || '';
let reason = params.get('reason') || '';
let agentName = params.get('agentName') || 'Personal Agent';
let agentMessage = params.get('agentMessage') || '';
let graceRemaining = Number(params.get('graceRemaining') || 0);
let graceMinutes = Number(params.get('graceMinutes') || 1);

const emblemEl = document.getElementById('emblem');
const badgeEl = document.getElementById('badge');
const headlineEl = document.getElementById('headline');
const reasonEl = document.getElementById('reason');
const targetUrlEl = document.getElementById('target-url');
const noteEl = document.getElementById('agent-note');
const hintEl = document.getElementById('hint');
const btnBack = document.getElementById('btn-back');
const btnNegotiate = document.getElementById('btn-negotiate');
const btnGrace = document.getElementById('btn-grace');
const btnEmergency = document.getElementById('btn-emergency');

function renderState() {
  const isCurfew = verdict === 'CURFEW';
  if (isCurfew) {
    emblemEl.classList.add('curfew');
    badgeEl.textContent = '夜间休息时段';
    headlineEl.textContent = headline || '夜间休息时段 · 该网页已暂缓打开';
  } else {
    emblemEl.classList.remove('curfew');
    badgeEl.textContent = `${agentName} · 专注守护`;
    headlineEl.textContent = headline || '该网站已暂缓访问';
  }

  reasonEl.textContent = reason || '当前时间段仅保留工作与学习所需页面（网络层已同步守护）。';

  if (targetUrl) {
    targetUrlEl.hidden = false;
    targetUrlEl.textContent = targetUrl;
  }

  if (agentMessage) {
    noteEl.hidden = false;
    noteEl.textContent = agentMessage;
  }

  btnNegotiate.textContent = `向 ${agentName} 申请访问`;

  if (!isCurfew && graceRemaining > 0) {
    btnGrace.hidden = false;
    btnGrace.textContent = `收尾宽限 ${graceMinutes} 分钟（今日余 ${graceRemaining} 次）`;
  } else {
    btnGrace.hidden = true;
  }
}

let bridgeToken = '';

function bridgeHeaders(extra = {}) {
  const headers = { ...extra };
  if (bridgeToken) {
    headers['X-Vigil-Bridge-Token'] = bridgeToken;
  }
  return headers;
}

async function hydrateFromStorageIfDnrRedirect() {
  try {
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      const { cachedPolicyMeta, bridgeToken: storedToken } = await chrome.storage.local.get([
        'cachedPolicyMeta',
        'bridgeToken',
      ]);
      if (typeof storedToken === 'string') bridgeToken = storedToken.trim();
      if (cachedPolicyMeta) {
        if (!params.get('agentName') && cachedPolicyMeta.agentName) agentName = cachedPolicyMeta.agentName;
        if (!params.get('agentMessage') && cachedPolicyMeta.agentMessage) agentMessage = cachedPolicyMeta.agentMessage;
        if (!params.get('graceRemaining') && typeof cachedPolicyMeta.graceRemaining === 'number') {
          graceRemaining = cachedPolicyMeta.graceRemaining;
        }
        if (!params.get('graceMinutes') && typeof cachedPolicyMeta.graceMinutes === 'number') {
          graceMinutes = cachedPolicyMeta.graceMinutes;
        }
      }
    }
    if (!targetUrl && typeof chrome !== 'undefined' && chrome.tabs && chrome.storage?.session) {
      const tab = await chrome.tabs.getCurrent();
      if (tab?.id) {
        const key = `lastUrl:${tab.id}`;
        const stored = await chrome.storage.session.get(key);
        if (stored?.[key]) targetUrl = stored[key];
      }
    }
  } catch {
    // ignore
  }
  renderState();
}

renderState();
void hydrateFromStorageIfDnrRedirect();

if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === 'local' && changes.bridgeToken) {
      bridgeToken = typeof changes.bridgeToken.newValue === 'string' ? changes.bridgeToken.newValue.trim() : '';
    }
    if (areaName === 'local' && changes.cachedPolicyMeta?.newValue) {
      const meta = changes.cachedPolicyMeta.newValue;
      if (meta.agentName) agentName = meta.agentName;
      if (typeof meta.agentMessage === 'string') agentMessage = meta.agentMessage;
      if (typeof meta.graceRemaining === 'number') graceRemaining = meta.graceRemaining;
      if (typeof meta.graceMinutes === 'number') graceMinutes = meta.graceMinutes;
      renderState();
    }
  });
}

btnBack.addEventListener('click', () => {
  if (typeof chrome !== 'undefined' && chrome.tabs) {
    chrome.tabs.getCurrent((tab) => {
      if (tab?.id) {
        chrome.tabs.remove(tab.id).catch(() => window.close());
      } else {
        window.close();
      }
    });
  } else {
    window.close();
  }
});

async function sendAction(action) {
  try {
    const res = await fetch(`${BRIDGE_BASE}/v1/browser/action`, {
      method: 'POST',
      headers: bridgeHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ action, url: targetUrl }),
    });
    return await res.json();
  } catch {
    hintEl.textContent = '未检测到 VIGIL 桌面端运行，请先打开桌面应用。';
    return null;
  }
}

btnNegotiate.addEventListener('click', async () => {
  await sendAction('negotiate');
  hintEl.textContent = `已为你打开 VIGIL 桌面端对话页，向 ${agentName} 说明用途即可放行。`;
});

btnGrace.addEventListener('click', async () => {
  const data = await sendAction('grace');
  if (data?.granted && targetUrl) {
    window.location.replace(targetUrl);
  } else {
    graceRemaining = typeof data?.graceRemaining === 'number' ? data.graceRemaining : 0;
    renderState();
    hintEl.textContent = '今日收尾宽限次数已用完，可在对话中向数字家长申请。';
  }
});

btnEmergency.addEventListener('click', async () => {
  await sendAction('emergency');
  hintEl.textContent = '已打开 VIGIL 紧急通道确认窗口。';
});

// Auto-resume original tab if Guardian approves access
setInterval(async () => {
  if (!targetUrl) return;
  try {
    const res = await fetch(`${BRIDGE_BASE}/v1/browser/check`, {
      method: 'POST',
      headers: bridgeHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ url: targetUrl, isSubFrame: false, browser: detectBrowserName() }),
    });
    if (!res.ok) return;
    const data = await res.json();
    if (data.verdict === 'ALLOW' || data.verdict === 'GRACE') {
      window.location.replace(targetUrl);
    }
  } catch {
    // ignore poll failure
  }
}, 3000);
