import { normalizeProcessName } from './policyEval';
import { extractRegistrableHost, stripUrlsInText } from '../src/engine/privacy';
export { extractRegistrableHost, stripUrlsInText };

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

const TEXT_REDACT_KEYS = new Set([
  'text',
  'reason',
  'taskName',
  'task_name',
  'detail',
  'auditDetail',
  'message',
]);

const DEVICE_IDENTITY_KEYS = new Set(['hostname', 'hostName', 'deviceName', 'device_name']);

function sanitizeValueForPrivacy(val: unknown): unknown {
  if (typeof val === 'string') {
    return stripUrlsInText(val);
  }
  if (Array.isArray(val)) {
    return val.map((item) => sanitizeValueForPrivacy(item));
  }
  if (val && typeof val === 'object') {
    return sanitizeOutboundPayload(val as Record<string, unknown>, true);
  }
  return val;
}

/**
 * Sanitize an outbound relay frame or event payload when privacy protection mode is active:
 * - Drops full window title & path/query fields
 * - Converts URL/host fields to registrable hostname only
 * - Replaces hostname / deviceName with a generic label
 * - Strips URLs, file/ftp/mailto links, and local paths inside text/reason/taskName and arrays
 * - Recurses into nested objects and arrays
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
    if (DEVICE_IDENTITY_KEYS.has(key) && typeof val === 'string') {
      out[key] = 'VIGIL Desktop';
      continue;
    }
    if (frameType === 'hello' && key === 'name' && typeof val === 'string') {
      out[key] = 'VIGIL Desktop';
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
    if (TEXT_REDACT_KEYS.has(key) && typeof val === 'string') {
      out[key] = stripUrlsInText(val);
      continue;
    }
    if (Array.isArray(val)) {
      out[key] = val.map((item) => sanitizeValueForPrivacy(item));
      continue;
    }
    if (val && typeof val === 'object') {
      out[key] = sanitizeOutboundPayload(val as Record<string, unknown>, true);
      continue;
    }
    out[key] = val;
  }

  return out;
}
