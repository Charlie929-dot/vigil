import { extractHostname, normalizeProcessName } from './policyEval';

// Common two-label public suffixes so registrable host extraction keeps eTLD+1 cleanly.
const TWO_PART_PUBLIC_SUFFIXES = new Set([
  'co.uk',
  'org.uk',
  'ac.uk',
  'gov.uk',
  'net.uk',
  'com.cn',
  'edu.cn',
  'gov.cn',
  'org.cn',
  'net.cn',
  'ac.cn',
  'co.jp',
  'ne.jp',
  'or.jp',
  'go.jp',
  'ac.jp',
  'com.au',
  'org.au',
  'edu.au',
  'gov.au',
  'net.au',
  'com.hk',
  'edu.hk',
  'org.hk',
  'gov.hk',
  'com.tw',
  'edu.tw',
  'org.tw',
  'gov.tw',
  'com.sg',
  'edu.sg',
  'org.sg',
  'gov.sg',
  'co.kr',
  'or.kr',
  'ac.kr',
  'go.kr',
  'com.br',
  'org.br',
  'gov.br',
  'co.in',
  'org.in',
  'ac.in',
  'gov.in',
  'co.nz',
  'org.nz',
  'com.mx',
  'com.tr',
  'co.za',
]);

function isIpOrLocalHost(host: string): boolean {
  if (!host) return true;
  if (host === 'localhost') return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return true;
  if (host.includes(':')) return true; // IPv6
  return false;
}

/**
 * Extract top-level / registrable hostname (eTLD+1), stripping scheme, credentials,
 * port, path, query string, fragment, and deep subdomains.
 */
export function extractRegistrableHost(raw: string | undefined | null): string {
  const host = extractHostname(raw || '');
  if (!host) return '';
  if (isIpOrLocalHost(host)) return host;

  const labels = host.split('.').filter(Boolean);
  if (labels.length <= 2) return labels.join('.');

  const lastTwo = `${labels[labels.length - 2]}.${labels[labels.length - 1]}`;
  if (TWO_PART_PUBLIC_SUFFIXES.has(lastTwo) && labels.length >= 3) {
    return labels.slice(-3).join('.');
  }
  return labels.slice(-2).join('.');
}

/**
 * Replace any http(s) URLs embedded in text with their registrable hostname only
 * (stripping path, query string, fragment, and credentials).
 */
export function stripUrlsInText(text: string): string {
  return String(text || '').replace(/https?:\/\/[^\s"'<>]+/gi, (match) => {
    const cleanHost = extractRegistrableHost(match);
    return cleanHost || '[redacted-url]';
  });
}

export interface HeartbeatTelemetry {
  activeProcess: string;
  activeUrl: string;
  activeWindowTitle?: string;
  windowTitle?: string;
  extensionConnected: boolean;
  desktopWatcherReady: boolean;
}

export interface SanitizedHeartbeatTelemetry {
  activeProcess: string;
  activeUrl: string;
  extensionConnected: boolean;
  desktopWatcherReady: boolean;
}

export function sanitizeTelemetryForPrivacy(
  telemetry: HeartbeatTelemetry,
  privacyMode: boolean,
): SanitizedHeartbeatTelemetry {
  const activeProcess = normalizeProcessName(telemetry.activeProcess || '');
  const rawUrl = String(telemetry.activeUrl || '').trim();

  if (!privacyMode) {
    return {
      activeProcess,
      activeUrl: rawUrl,
      extensionConnected: Boolean(telemetry.extensionConnected),
      desktopWatcherReady: Boolean(telemetry.desktopWatcherReady),
    };
  }

  return {
    activeProcess,
    activeUrl: extractRegistrableHost(rawUrl),
    extensionConnected: Boolean(telemetry.extensionConnected),
    desktopWatcherReady: Boolean(telemetry.desktopWatcherReady),
  };
}

const SENSITIVE_TITLE_KEYS = new Set([
  'title',
  'windowTitle',
  'window_title',
  'activeWindowTitle',
  'active_window_title',
  'path',
  'urlPath',
  'query',
  'search',
]);

const URL_HOST_KEYS = new Set(['url', 'activeUrl', 'active_url', 'host', 'targetUrl', 'target_url']);

/**
 * Sanitize an outbound relay frame or event payload when privacy protection mode is active:
 * - Drops full window title & path/query fields
 * - Converts URL/host fields to registrable hostname only
 * - Strips URL paths/queries inside `text` on non-user alert/event frames
 */
export function sanitizeOutboundPayload(
  payload: Record<string, unknown>,
  privacyMode: boolean,
): Record<string, unknown> {
  if (!privacyMode) return { ...payload };

  const out: Record<string, unknown> = {};
  const frameType = String(payload.type || '');

  for (const [key, val] of Object.entries(payload)) {
    if (SENSITIVE_TITLE_KEYS.has(key)) {
      continue;
    }
    if (URL_HOST_KEYS.has(key) && typeof val === 'string') {
      out[key] = extractRegistrableHost(val);
      continue;
    }
    if (key === 'app' && typeof val === 'string') {
      out[key] = normalizeProcessName(val);
      continue;
    }
    if (key === 'text' && typeof val === 'string') {
      // Strip URL paths/queries even if embedded in alert or chat text
      out[key] = stripUrlsInText(val);
      continue;
    }
    if (val && typeof val === 'object' && !Array.isArray(val) && frameType !== 'hello') {
      out[key] = sanitizeOutboundPayload(val as Record<string, unknown>, true);
      continue;
    }
    out[key] = val;
  }

  return out;
}
