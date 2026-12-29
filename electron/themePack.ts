import fs from 'node:fs';
import path from 'node:path';
import {
  BUILTIN_THEME_PACK_VERSION,
  BUILTIN_THEME_SKINS,
  THEME_PACK_MAX_BYTES,
  canonicalThemePackPayload,
  mergeThemePackSkins,
  validateThemePackData,
  type SignedThemePack,
  type ThemePackSnapshot,
} from '../src/engine/themePack';
import { UPDATE_SIGNING_PUBLIC_KEY_PEM, verifySignedPayload } from './updateSigning';
import { isAllowedDownloadUrl } from './updater';

export const DEFAULT_THEME_PACK_URL =
  'https://github.com/Charlie929-dot/vigil/releases/download/themes-latest/theme-pack.json';

const FETCH_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 5;

export function resolveThemePackUrl(
  envUrl?: string,
  isPackaged = false,
): { url: string; allowLoopback: boolean } {
  if (isPackaged) {
    return { url: DEFAULT_THEME_PACK_URL, allowLoopback: false };
  }
  const trimmed = String(envUrl || '').trim();
  if (trimmed && isAllowedDownloadUrl(trimmed, true)) {
    return { url: trimmed, allowLoopback: trimmed.startsWith('http://') };
  }
  return { url: DEFAULT_THEME_PACK_URL, allowLoopback: false };
}

export function verifySignedThemePack(
  raw: unknown,
  publicKeyPem = UPDATE_SIGNING_PUBLIC_KEY_PEM,
): SignedThemePack {
  const data = validateThemePackData(raw);
  const signature =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>).signature
      : undefined;
  if (typeof signature !== 'string' || !signature) {
    throw new Error('主题包缺少发布签名，已拒绝加载');
  }
  const payload = canonicalThemePackPayload(data);
  if (!verifySignedPayload(publicKeyPem, payload, signature)) {
    throw new Error('主题包签名校验失败，已拒绝加载');
  }
  return { ...data, signature };
}

async function readBoundedText(res: Response, limit: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) throw new Error('主题包服务器返回空响应');
  const decoder = new TextDecoder();
  let remaining = limit;
  let text = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    remaining -= value.byteLength;
    if (remaining < 0) {
      await reader.cancel().catch(() => {});
      throw new Error('主题包体积超过 128 KiB 上限，已拒绝加载');
    }
    text += decoder.decode(value, { stream: true });
  }
}

async function fetchAllowedThemePack(
  initialUrl: string,
  allowLoopback: boolean,
  send: (url: string, init: RequestInit) => Promise<Response>,
  signal: AbortSignal,
): Promise<Response> {
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (!isAllowedDownloadUrl(currentUrl, allowLoopback)) {
      throw new Error('主题包地址不在受信任的 GitHub 发布域名白名单内，已拒绝访问');
    }
    const res = await send(currentUrl, {
      method: 'GET',
      redirect: 'manual',
      signal,
      headers: {
        Accept: 'application/json',
        'Cache-Control': 'no-cache',
      },
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      await res.body?.cancel?.().catch(() => {});
      if (!loc) throw new Error(`主题包服务器返回无效重定向（HTTP ${res.status}）`);
      currentUrl = new URL(loc, currentUrl).toString();
      continue;
    }
    return res;
  }
  throw new Error('主题包重定向次数过多');
}

export interface ThemePackManagerOptions {
  cacheDir: string;
  isPackaged: boolean;
  envUrl?: string;
  publicKeyPem?: string;
  send?: (url: string, init: RequestInit) => Promise<Response>;
}

export class ThemePackManager {
  private readonly cacheFile: string;
  private readonly isPackaged: boolean;
  private readonly envUrl?: string;
  private readonly publicKeyPem: string;
  private readonly send: (url: string, init: RequestInit) => Promise<Response>;
  private inflight: Promise<ThemePackSnapshot> | null = null;

  constructor(options: ThemePackManagerOptions) {
    this.cacheFile = path.join(options.cacheDir, 'theme-pack.json');
    this.isPackaged = options.isPackaged;
    this.envUrl = options.envUrl;
    this.publicKeyPem = options.publicKeyPem ?? UPDATE_SIGNING_PUBLIC_KEY_PEM;
    this.send = options.send ?? ((url, init) => fetch(url, init));
  }

  private builtinSnapshot(error?: string): ThemePackSnapshot {
    return {
      source: 'builtin',
      version: BUILTIN_THEME_PACK_VERSION,
      skins: [...BUILTIN_THEME_SKINS],
      ...(error ? { error } : {}),
    };
  }

  getSnapshot(): ThemePackSnapshot {
    try {
      if (!fs.existsSync(this.cacheFile)) return this.builtinSnapshot();
      const rawText = fs.readFileSync(this.cacheFile, 'utf8');
      if (Buffer.byteLength(rawText, 'utf8') > THEME_PACK_MAX_BYTES) {
        return this.builtinSnapshot();
      }
      const verified = verifySignedThemePack(JSON.parse(rawText), this.publicKeyPem);
      return {
        source: 'cached',
        version: verified.version,
        updatedAt: verified.updatedAt,
        skins: mergeThemePackSkins(verified.skins),
      };
    } catch {
      return this.builtinSnapshot();
    }
  }

  refresh(): Promise<ThemePackSnapshot> {
    if (this.inflight) return this.inflight;
    this.inflight = this.performRefresh().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async performRefresh(): Promise<ThemePackSnapshot> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const { url, allowLoopback } = resolveThemePackUrl(this.envUrl, this.isPackaged);
      const res = await fetchAllowedThemePack(url, allowLoopback, this.send, controller.signal);
      if (res.status === 404) {
        throw new Error('远端尚未发布主题包，当前使用内置壁纸。');
      }
      if (!res.ok) {
        throw new Error(`拉取主题包失败（HTTP ${res.status}）`);
      }
      const text = await readBoundedText(res, THEME_PACK_MAX_BYTES);
      const verified = verifySignedThemePack(JSON.parse(text), this.publicKeyPem);
      const dir = path.dirname(this.cacheFile);
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${this.cacheFile}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(verified, null, 2) + '\n', 'utf8');
      fs.renameSync(tmp, this.cacheFile);
      return {
        source: 'remote',
        version: verified.version,
        updatedAt: verified.updatedAt,
        skins: mergeThemePackSkins(verified.skins),
      };
    } catch (err) {
      const fallback = this.getSnapshot();
      const message =
        err instanceof Error && err.name === 'AbortError'
          ? '拉取主题包超时，请稍后重试。'
          : err instanceof Error
            ? err.message
            : '拉取主题包失败，请稍后重试。';
      return { ...fallback, error: message };
    } finally {
      clearTimeout(timer);
    }
  }
}
