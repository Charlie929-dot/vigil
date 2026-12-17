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

export function isLoopbackHttpUrl(rawUrl: string): boolean {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return false;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    return LOOPBACK_HOSTS.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}
