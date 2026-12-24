import path from 'node:path';
import { pathToFileURL } from 'node:url';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * Only honor VIGIL_DEV_URL in unpackaged development builds and strictly for loopback origins.
 */
export function resolveSafeDevUrl(isPackaged: boolean, rawUrl?: string): string | null {
  if (isPackaged) return null;
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (!LOOPBACK_HOSTS.has(u.hostname.toLowerCase())) return null;
    return trimmed.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

/**
 * Navigation/IPC allowlist: in development only the loopback dev origin is accepted;
 * packaged/unpackaged file mode only accepts the exact bundled entry document
 * (query/hash allowed), never arbitrary file:// URLs.
 */
export function isAllowedAppUrl(
  rawUrl: string,
  opts: { isPackaged: boolean; devUrl?: string; appPath: string },
): boolean {
  const devUrl = resolveSafeDevUrl(opts.isPackaged, opts.devUrl);
  try {
    const parsed = new URL(rawUrl);
    if (devUrl) {
      return parsed.origin === new URL(devUrl).origin;
    }
    if (parsed.protocol !== 'file:') return false;
    const entry = pathToFileURL(path.join(opts.appPath, 'dist', 'index.html'));
    return parsed.pathname === entry.pathname;
  } catch {
    return false;
  }
}
