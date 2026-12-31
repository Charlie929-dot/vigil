const api = globalThis.browser ?? globalThis.chrome;
const BRIDGE_BASE = 'http://127.0.0.1:47821';
const connPill = document.getElementById('conn-pill');
const siteInfo = document.getElementById('site-info');
const openBtn = document.getElementById('open-app');
const tokenInput = document.getElementById('bridge-token-input');
const saveTokenBtn = document.getElementById('save-token');
const copyTokenBtn = document.getElementById('copy-token');
const copyError = document.getElementById('copy-error');
const tokenHint = document.getElementById('token-hint');

let currentBridgeToken = '';
let browserNamePromise = null;

function applyTheme(theme) {
  if (theme === 'day' || theme === 'night') {
    document.documentElement.dataset.theme = theme;
  }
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

async function fetchWithTimeout(url, options = {}, timeoutMs = 2000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, redirect: 'error', signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function bridgeHeaders(extra = {}) {
  const headers = { ...extra };
  if (currentBridgeToken) {
    headers['X-Vigil-Bridge-Token'] = currentBridgeToken;
  }
  return headers;
}

async function loadStoredToken() {
  try {
    const stored = await api.storage.local.get(['bridgeToken', 'cachedPolicyMeta', 'bridgeAuthError', 'policyError']);
    currentBridgeToken = typeof stored?.bridgeToken === 'string' ? stored.bridgeToken.trim() : '';
    if (tokenInput) {
      tokenInput.value = currentBridgeToken;
    }
    if (tokenHint) {
      if (stored?.bridgeAuthError) {
        tokenHint.textContent = '鉴权未通过，请从「偏好设置 → 浏览器扩展」复制最新连接令牌并保存。';
      } else if (currentBridgeToken) {
        tokenHint.textContent = `已保存令牌（…${currentBridgeToken.slice(-6)}）`;
      } else {
        tokenHint.textContent = '从「偏好设置 → 浏览器扩展」复制连接令牌并保存。';
      }
    }
    return stored;
  } catch {
    return {};
  }
}

async function init() {
  const stored = await loadStoredToken();
  applyTheme(stored?.cachedPolicyMeta?.theme);
  const cachedAgentName = stored?.cachedPolicyMeta?.agentName || '桌面端';

  try {
    const h = await fetchWithTimeout(`${BRIDGE_BASE}/v1/health`, { headers: bridgeHeaders() }, 2000);
    if (h.ok) {
      const info = await h.json();
      if (info?.ok) {
        connPill.classList.remove('off');
        connPill.textContent = `${cachedAgentName} 已连接`;
      } else {
        throw new Error('offline');
      }
    } else {
      throw new Error('offline');
    }
  } catch {
    connPill.classList.add('off');
    connPill.textContent = '桌面端未启动';
    siteInfo.textContent = '无法连接本机守护进程，请先启动 VIGIL 桌面应用。';
    return;
  }

  if (currentBridgeToken && (stored.bridgeAuthError || stored.policyError)) {
    connPill.classList.add('off');
    connPill.textContent = stored.bridgeAuthError ? '鉴权未通过' : '策略同步失败';
    siteInfo.textContent = stored.bridgeAuthError ? '请重新复制桌面端令牌并保存。' : '请检查域名格式和规则数量，或更新桌面端后重试。';
    return;
  }
  if (!currentBridgeToken) {
    connPill.classList.add('off');
    connPill.textContent = '待配置令牌';
    siteInfo.textContent = '尚未配置 Bridge Token，请在下方粘贴桌面端令牌并保存以启用同步。';
    return;
  }

  try {
    const [tab] = await api.tabs.query({ active: true, currentWindow: true });
    let tabUrlObj = null;
    if (typeof tab?.url === 'string') {
      try {
        const parsed = new URL(tab.url);
        if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin !== BRIDGE_BASE) {
          tabUrlObj = parsed;
        }
      } catch {
        tabUrlObj = null;
      }
    }
    if (tabUrlObj) {
      const browser = await detectBrowserNameAsync();
      const res = await fetchWithTimeout(
        `${BRIDGE_BASE}/v1/browser/check`,
        {
          method: 'POST',
          headers: bridgeHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ url: tabUrlObj.origin, isSubFrame: false, browser, probe: true }),
        },
        2000,
      );
      if (res.status === 401 || res.status === 403) {
        connPill.classList.add('off');
        connPill.textContent = '鉴权未通过';
        siteInfo.textContent = '桥接鉴权未通过，请在下方粘贴最新的桌面端 Bridge Token 后保存。';
        if (tokenHint) {
          tokenHint.textContent = '令牌无效或已更新，请重新从桌面端复制并保存。';
        }
        return;
      }
      if (!res.ok) {
        siteInfo.textContent = `查询页面状态失败（HTTP ${res.status}），请稍后重试。`;
        return;
      }
      const data = await res.json();
      applyTheme(data.theme);
      const statusText = data.headline || data.verdict || '已连接';
      siteInfo.textContent = `${tabUrlObj.hostname}：${statusText}`;
    } else {
      siteInfo.textContent = '当前为浏览器内部页面，不限制浏览。';
    }
  } catch {
    siteInfo.textContent = '已与桌面端保持在线连接（DNR 网络层守护开启）。';
  }
}

tokenInput.addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.isComposing && !event.repeat) saveTokenBtn.click();
});
saveTokenBtn?.addEventListener('click', async () => {
  const next = String(tokenInput?.value || '').trim();
  saveTokenBtn.disabled = tokenInput.readOnly = true;
  saveTokenBtn.textContent = '保存中…';
  try {
    await api.storage.local.set({ bridgeToken: next, bridgeAuthError: false });
    currentBridgeToken = next;
    if (tokenHint) {
      tokenHint.textContent = next
        ? `已保存令牌（…${next.slice(-6)}），正在同步…`
        : '已清除本地 Bridge Token（桥接鉴权需要有效令牌）。';
    }
    try {
      await Promise.race([
        api.runtime.sendMessage({ type: 'sync-policy-now' }),
        new Promise((resolve) => setTimeout(resolve, 2000)),
      ]);
    } catch {
      // ignore SW wakeup errors
    }
    await init();
  } catch {
    if (tokenHint) tokenHint.textContent = '保存失败，请重试。';
  } finally {
    saveTokenBtn.disabled = tokenInput.readOnly = false;
    saveTokenBtn.textContent = '保存';
  }
});

let copyTimer;
function resetCopyFeedback() {
  clearTimeout(copyTimer);
  if (copyError) copyError.hidden = true;
  if (!copyTokenBtn) return;
  copyTokenBtn.textContent = '复制';
  copyTokenBtn.classList.remove('copied');
}
tokenInput?.addEventListener('input', resetCopyFeedback);
copyTokenBtn?.addEventListener('click', async () => {
  resetCopyFeedback();
  const val = String(tokenInput?.value || currentBridgeToken || '').trim();
  if (!val) {
    if (copyError) {
      copyError.textContent = '当前尚未填写 Bridge Token。';
      copyError.hidden = false;
    }
    return;
  }
  copyTokenBtn.disabled = true;
  try {
    await navigator.clipboard.writeText(val);
    if (val !== String(tokenInput?.value || currentBridgeToken || '').trim()) return;
    copyTokenBtn.textContent = '✓ 已复制';
    copyTokenBtn.classList.add('copied');
    copyTimer = setTimeout(resetCopyFeedback, 1800);
  } catch {
    if (copyError) {
      copyError.textContent = '复制失败，请手动选中输入框复制。';
      copyError.hidden = false;
    }
  } finally {
    copyTokenBtn.disabled = false;
  }
});

openBtn.addEventListener('click', async () => {
  openBtn.disabled = true;
  openBtn.textContent = '正在打开…';
  try {
    const res = await fetchWithTimeout(
      `${BRIDGE_BASE}/v1/focus-app`,
      { method: 'POST', headers: bridgeHeaders() },
      2000,
    );
    if (res.status === 401 || res.status === 403) {
      if (tokenHint) tokenHint.textContent = '鉴权未通过：请先保存有效的 Bridge Token 再打开桌面端。';
      siteInfo.textContent = '桥接鉴权未通过，无法唤起桌面端窗口。';
      return;
    }
    if (!res.ok) {
      siteInfo.textContent = `唤起桌面端失败（HTTP ${res.status}）。`;
      return;
    }
    window.close();
  } catch {
    siteInfo.textContent = '未检测到 VIGIL 桌面端运行，请手动启动桌面应用。';
  } finally {
    openBtn.disabled = false;
    openBtn.textContent = '打开 VIGIL 桌面端';
  }
});

api?.storage?.onChanged?.addListener?.((changes, area) => {
  if (area === 'local' && changes.cachedPolicyMeta?.newValue) {
    applyTheme(changes.cachedPolicyMeta.newValue.theme);
  }
});

void init();
