export const ALLOWED_GITHUB_RELEASE_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

export function isAllowedReleaseUrl(rawUrl: string, allowLoopback = false): boolean {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    if (u.protocol === 'https:') {
      return ALLOWED_GITHUB_RELEASE_HOSTS.has(host);
    }
    if (
      allowLoopback &&
      u.protocol === 'http:' &&
      (host === '127.0.0.1' || host === 'localhost')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function resolveReleaseUrl(
  defaultUrl: string,
  envUrl?: string,
  isPackaged = false,
): { url: string; allowLoopback: boolean } {
  if (isPackaged) {
    return { url: defaultUrl, allowLoopback: false };
  }
  const trimmed = String(envUrl || '').trim();
  if (trimmed && isAllowedReleaseUrl(trimmed, true)) {
    return { url: trimmed, allowLoopback: trimmed.startsWith('http://') };
  }
  return { url: defaultUrl, allowLoopback: false };
}

export interface FetchAllowedReleaseOptions {
  init?: RequestInit;
  allowLoopback?: boolean;
  maxRedirects?: number;
  send?: (url: string, init: RequestInit) => Promise<Response>;
  label?: string;
}

export async function fetchAllowedReleaseUrl(
  initialUrl: string,
  options: FetchAllowedReleaseOptions = {},
): Promise<Response> {
  const {
    init = {},
    allowLoopback = false,
    maxRedirects = 5,
    send = (url, requestInit) => fetch(url, requestInit),
    label = '更新',
  } = options;
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    if (!isAllowedReleaseUrl(currentUrl, allowLoopback)) {
      throw new Error(`${label}地址不在受信任的 GitHub 发布域名白名单内，已拒绝访问`);
    }
    const res = await send(currentUrl, { ...init, redirect: 'manual' });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      await res.body?.cancel?.().catch(() => {});
      if (!loc) {
        throw new Error(`${label}服务器返回无效重定向（HTTP ${res.status}）`);
      }
      currentUrl = new URL(loc, currentUrl).toString();
      continue;
    }
    return res;
  }
  throw new Error(`${label}重定向次数过多`);
}

export interface ReadBoundedTextOptions {
  emptyMessage?: string;
  tooLargeMessage?: string;
}

export async function readBoundedResponseText(
  res: Response,
  limit: number,
  options: ReadBoundedTextOptions = {},
): Promise<string> {
  const { emptyMessage = '服务器返回空内容', tooLargeMessage = '响应内容过大' } = options;
  const reader = res.body?.getReader();
  if (!reader) throw new Error(emptyMessage);
  const decoder = new TextDecoder();
  let remaining = limit;
  let text = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    remaining -= value.byteLength;
    if (remaining < 0) {
      await reader.cancel().catch(() => {});
      throw new Error(tooLargeMessage);
    }
    text += decoder.decode(value, { stream: true });
  }
}
