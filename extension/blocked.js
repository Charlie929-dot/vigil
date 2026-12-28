if (window.top !== window.self) {
  // This page reads the bridge token and triggers actions; never allow it to be framed by a web page.
  document.documentElement.innerHTML = '';
  throw new Error('VIGIL blocked page cannot be embedded');
}

const api = globalThis.browser ?? globalThis.chrome;
const BRIDGE_BASE = 'http://127.0.0.1:47821';
const params = new URLSearchParams(window.location.search);

let browserNamePromise = null;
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

function isInspectableHttpUrl(url) {
  if (typeof url !== 'string') return false;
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

async function fetchWithTimeout(url, options = {}, timeoutMs = 2500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, redirect: 'error', signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

const rawParamUrl = params.get('url');
let targetUrl = isInspectableHttpUrl(rawParamUrl) ? rawParamUrl.trim() : '';
const explicitVerdict = params.get('verdict') || '';
let verdict = explicitVerdict === 'CURFEW' ? 'CURFEW' : 'SHIELD';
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

  if (isInspectableHttpUrl(targetUrl)) {
    targetUrlEl.hidden = false;
    targetUrlEl.textContent = targetUrl;
  } else {
    targetUrlEl.hidden = true;
    targetUrlEl.textContent = '';
  }

  if (agentMessage) {
    noteEl.hidden = false;
    noteEl.textContent = agentMessage;
  } else {
    noteEl.hidden = true;
    noteEl.textContent = '';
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

async function syncPolicyBeforeNavigate() {
  if (!api || !api.runtime?.sendMessage) return;
  try {
    await Promise.race([
      api.runtime.sendMessage({ type: 'sync-policy-now' }),
      new Promise((resolve) => setTimeout(resolve, 2000)),
    ]);
  } catch {
    // ignore SW messaging errors
  }
}

async function navigateToTarget() {
  if (!isInspectableHttpUrl(targetUrl)) return;
  await syncPolicyBeforeNavigate();
  if (isInspectableHttpUrl(targetUrl)) {
    window.location.replace(targetUrl);
  }
}

function applyTheme(theme) {
  if (theme === 'day' || theme === 'night') {
    document.documentElement.dataset.theme = theme;
  }
}

function applyCachedMeta(meta, initialHydrate) {
  if (!meta || typeof meta !== 'object') return;
  applyTheme(meta.theme);
  if (meta.access === 'curfew') {
    verdict = 'CURFEW';
  } else if (!explicitVerdict && verdict === 'CURFEW') {
    verdict = 'SHIELD';
  }
  if (initialHydrate) {
    if (!params.get('agentName') && meta.agentName) agentName = meta.agentName;
    if (!params.get('agentMessage') && typeof meta.agentMessage === 'string') agentMessage = meta.agentMessage;
    if (!params.get('graceRemaining') && typeof meta.graceRemaining === 'number') {
      graceRemaining = meta.graceRemaining;
    }
    if (!params.get('graceMinutes') && typeof meta.graceMinutes === 'number') {
      graceMinutes = meta.graceMinutes;
    }
  } else {
    if (meta.agentName) agentName = meta.agentName;
    if (typeof meta.agentMessage === 'string') agentMessage = meta.agentMessage;
    if (typeof meta.graceRemaining === 'number') graceRemaining = meta.graceRemaining;
    if (typeof meta.graceMinutes === 'number') graceMinutes = meta.graceMinutes;
  }
}

async function hydrateFromStorageIfDnrRedirect() {
  try {
    if (api && api.storage?.local) {
      const { cachedPolicyMeta, bridgeToken: storedToken, bridgeAuthError } = await api.storage.local.get([
        'cachedPolicyMeta',
        'bridgeToken',
        'bridgeAuthError',
      ]);
      if (typeof storedToken === 'string') bridgeToken = storedToken.trim();
      if (cachedPolicyMeta) {
        applyCachedMeta(cachedPolicyMeta, true);
      }
      if (bridgeAuthError || !bridgeToken) {
        hintEl.textContent = '需在浏览器扩展弹窗中配置桌面端 Bridge Token 后，才可自动恢复或申请放行。';
      }
    }
    if (!targetUrl && api && api.tabs && api.storage?.session) {
      const tab = await api.tabs.getCurrent();
      if (tab?.id) {
        const key = `lastUrl:${tab.id}`;
        const stored = await api.storage.session.get(key);
        if (isInspectableHttpUrl(stored?.[key])) {
          targetUrl = stored[key].trim();
        }
      }
    }
  } catch {
    // ignore
  }
  renderState();
}

renderState();
const hydrated = hydrateFromStorageIfDnrRedirect();

if (api && api.storage?.onChanged) {
  api.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === 'local' && changes.bridgeToken) {
      bridgeToken = typeof changes.bridgeToken.newValue === 'string' ? changes.bridgeToken.newValue.trim() : '';
    }
    if (areaName === 'local' && changes.cachedPolicyMeta?.newValue) {
      applyCachedMeta(changes.cachedPolicyMeta.newValue, false);
      renderState();
    }
  });
}

btnBack.addEventListener('click', async () => {
  btnBack.disabled = true;
  try {
    await hydrated;
    if (!bridgeToken) {
      hintEl.textContent = '请先在扩展弹窗中保存桌面端 Bridge Token，再回到专注。';
      return;
    }
    hintEl.textContent = '正在打开 VIGIL…';
    const res = await fetchWithTimeout(
      `${BRIDGE_BASE}/v1/focus-app`,
      { method: 'POST', headers: bridgeHeaders() },
      2500,
    );
    if (res.status === 401 || res.status === 403) {
      hintEl.textContent = '鉴权未通过，请在扩展弹窗中更新 Bridge Token 后重试。';
      return;
    }
    if (!res.ok || (await res.json().catch(() => null))?.ok !== true) {
      hintEl.textContent = '桌面端未确认打开窗口，请重试。';
      return;
    }
    hintEl.textContent = '桌面端已响应，可关闭此页。';
    closeBlockedTab();
  } catch {
    hintEl.textContent = '无法连接 VIGIL，请确认桌面端正在运行后重试。';
  } finally {
    btnBack.disabled = false;
  }
});

function closeBlockedTab() {
  if (api && api.tabs) {
    api.tabs.getCurrent().then((tab) => {
      if (tab?.id) {
        api.tabs.remove(tab.id).catch(() => window.close());
      } else {
        window.close();
      }
    }).catch(() => window.close());
  } else {
    window.close();
  }
}

async function sendAction(action) {
  const controls = [btnNegotiate, btnGrace, btnEmergency];
  for (const button of controls) button.disabled = true;
  hintEl.textContent = '正在联系桌面端…';
  try {
    const browser = await detectBrowserNameAsync();
    const res = await fetchWithTimeout(
      `${BRIDGE_BASE}/v1/browser/action`,
      {
        method: 'POST',
        headers: bridgeHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          action,
          url: isInspectableHttpUrl(targetUrl) ? new URL(targetUrl).origin : '',
          browser,
        }),
      },
      2500,
    );
    if (res.status === 401 || res.status === 403) {
      hintEl.textContent = '桥接鉴权未通过：请点击浏览器扩展图标，粘贴桌面端 Bridge Token 并保存。';
      return { ok: false, authError: true };
    }
    const payload = await res.json().catch(() => null);
    if (!res.ok) {
      hintEl.textContent = payload?.error || `桌面端返回错误（HTTP ${res.status}），请稍后重试。`;
      return { ok: false, ...(payload && typeof payload === 'object' ? payload : {}) };
    }
    if (payload?.ok === false) hintEl.textContent = payload.error || '操作未完成，请稍后重试。';
    return payload && typeof payload === 'object' ? payload : { ok: true };
  } catch {
    hintEl.textContent = '未检测到 VIGIL 桌面端运行，请先打开桌面应用。';
    return { ok: false, offline: true };
  } finally {
    for (const button of controls) button.disabled = false;
  }
}

btnNegotiate.addEventListener('click', async () => {
  const data = await sendAction('negotiate');
  if (data?.ok) {
    hintEl.textContent = '已打开 VIGIL。请核对网站、填写用途和时长，提交后等待审核。';
  }
});

btnGrace.addEventListener('click', async () => {
  const data = await sendAction('grace');
  if (!data || data.offline || data.authError) return;
  if (data.granted) {
    hintEl.textContent = '已开启收尾宽限，正在同步规则并恢复页面…';
    await navigateToTarget();
  } else if (data.reason === 'curfew_active') {
    verdict = 'CURFEW';
    renderState();
    hintEl.textContent = '夜间休息时段不支持收尾宽限，如需紧急放行请使用「紧急情况」通道。';
  } else if (data.ok) {
    graceRemaining = typeof data.graceRemaining === 'number' ? data.graceRemaining : 0;
    renderState();
    hintEl.textContent = '今日收尾宽限次数已用完，可在桌面端申请额外时间。';
  }
});

btnEmergency.addEventListener('click', async () => {
  const data = await sendAction('emergency');
  if (data?.ok) {
    hintEl.textContent = '已打开 VIGIL 紧急通道确认窗口。';
  }
});

// Esc returns to focus immediately; cursor movement gently guides the guardian's eyes.
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !e.repeat && !e.isComposing) {
    e.preventDefault();
    btnBack.click();
  }
});

document.addEventListener('pointermove', (e) => {
  if (!emblemEl) return;
  const rect = emblemEl.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const lx = Math.max(-7, Math.min(7, (e.clientX - cx) * 0.025));
  const ly = Math.max(-5, Math.min(5, (e.clientY - cy) * 0.025));
  emblemEl.style.setProperty('--lookX', `${lx.toFixed(1)}px`);
  emblemEl.style.setProperty('--lookY', `${ly.toFixed(1)}px`);
});

document.addEventListener('pointerleave', () => {
  if (!emblemEl) return;
  emblemEl.style.removeProperty('--lookX');
  emblemEl.style.removeProperty('--lookY');
});

// Auto-resume original tab if Guardian approves access
let resuming = false;
setInterval(async () => {
  if (resuming || !bridgeToken || !isInspectableHttpUrl(targetUrl)) return;
  try {
    const browser = await detectBrowserNameAsync();
    const res = await fetchWithTimeout(
      `${BRIDGE_BASE}/v1/browser/check`,
      {
        method: 'POST',
        headers: bridgeHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ url: new URL(targetUrl).origin, isSubFrame: false, browser, probe: true }),
      },
      2000,
    );
    if (res.status === 401 || res.status === 403) {
      hintEl.textContent = '桥接鉴权未通过：请点击浏览器扩展图标，粘贴桌面端 Bridge Token 后保存。';
      return;
    }
    if (!res.ok) return;
    const data = await res.json();
    applyTheme(data.theme);
    if (data.verdict === 'ALLOW' || data.verdict === 'GRACE') {
      resuming = true;
      await navigateToTarget();
      resuming = false;
    }
  } catch {
    resuming = false;
  }
}, 3000);
