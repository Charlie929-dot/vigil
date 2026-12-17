const BRIDGE_BASE = 'http://127.0.0.1:47821';
const connPill = document.getElementById('conn-pill');
const siteInfo = document.getElementById('site-info');
const openBtn = document.getElementById('open-app');
const tokenInput = document.getElementById('bridge-token-input');
const saveTokenBtn = document.getElementById('save-token');
const copyTokenBtn = document.getElementById('copy-token');
const tokenHint = document.getElementById('token-hint');

let currentBridgeToken = '';

function detectBrowserName() {
  const ua = navigator.userAgent || '';
  if (ua.includes('Edg/')) return 'msedge';
  if (ua.includes('Firefox/')) return 'firefox';
  if (ua.includes('OPR/')) return 'opera';
  if (ua.includes('Brave')) return 'brave';
  return 'chrome';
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
    const stored = await chrome.storage.local.get(['bridgeToken', 'cachedPolicyMeta', 'bridgeAuthError']);
    currentBridgeToken = typeof stored?.bridgeToken === 'string' ? stored.bridgeToken.trim() : '';
    if (tokenInput) {
      tokenInput.value = currentBridgeToken;
    }
    if (tokenHint) {
      if (stored?.bridgeAuthError) {
        tokenHint.textContent = '鉴权未通过：请粘贴最新的 Bridge Token 并保存。';
      } else if (currentBridgeToken) {
        tokenHint.textContent = `已保存令牌（…${currentBridgeToken.slice(-6)}）`;
      } else {
        tokenHint.textContent = '可选：粘贴桌面端「设置 → 连接」中的 Bridge Token。';
      }
    }
    return stored;
  } catch {
    return {};
  }
}

async function init() {
  const stored = await loadStoredToken();
  const cachedAgentName = stored?.cachedPolicyMeta?.agentName || '桌面端';

  try {
    const h = await fetch(`${BRIDGE_BASE}/v1/health`, { headers: bridgeHeaders() });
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
    siteInfo.textContent = '无法连接本机守护进程，网页计时暂停。';
    return;
  }

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.url && /^https?:\/\//i.test(tab.url)) {
      const res = await fetch(`${BRIDGE_BASE}/v1/browser/check`, {
        method: 'POST',
        headers: bridgeHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ url: tab.url, isSubFrame: false, browser: detectBrowserName() }),
      });
      if (res.status === 403) {
        siteInfo.textContent = '桥接鉴权未通过，请在下方粘贴桌面端 Bridge Token 后保存。';
        return;
      }
      const data = await res.json();
      siteInfo.textContent = `${new URL(tab.url).hostname}：${data.headline || data.verdict}`;
    } else {
      siteInfo.textContent = '当前为浏览器内部页面，不限制浏览。';
    }
  } catch {
    siteInfo.textContent = '已与桌面端保持在线连接（DNR 网络层守护开启）。';
  }
}

saveTokenBtn?.addEventListener('click', async () => {
  const next = String(tokenInput?.value || '').trim();
  currentBridgeToken = next;
  try {
    await chrome.storage.local.set({ bridgeToken: next, bridgeAuthError: false });
    if (tokenHint) {
      tokenHint.textContent = next ? `已保存令牌（…${next.slice(-6)}）` : '已清除本地 Bridge Token';
    }
  } catch {
    if (tokenHint) tokenHint.textContent = '保存失败，请重试。';
  }
  await init();
});

copyTokenBtn?.addEventListener('click', async () => {
  const val = String(tokenInput?.value || currentBridgeToken || '').trim();
  if (!val) {
    if (tokenHint) tokenHint.textContent = '当前尚未填写 Bridge Token。';
    return;
  }
  try {
    await navigator.clipboard.writeText(val);
    if (tokenHint) tokenHint.textContent = '已复制 Bridge Token 到剪贴板。';
  } catch {
    if (tokenHint) tokenHint.textContent = '复制失败，请手动选中输入框复制。';
  }
});

openBtn.addEventListener('click', async () => {
  try {
    await fetch(`${BRIDGE_BASE}/v1/focus-app`, { method: 'POST', headers: bridgeHeaders() });
    window.close();
  } catch {
    // ignore
  }
});

void init();
