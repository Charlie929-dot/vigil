import { VIGIL_VERSION } from './version.mjs';

export function isLoopbackBindHost(rawHost) {
  const h = String(rawHost || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

export function safeDecodeParam(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw Object.assign(new Error('Invalid URL parameter encoding'), { statusCode: 400 });
  }
}

export function parseCorsOrigins(raw) {
  const list = Array.isArray(raw) ? raw : String(raw || '').split(',');
  const set = new Set();
  for (const item of list) {
    const clean = String(item || '').trim().replace(/\/+$/, '').toLowerCase();
    if (clean) set.add(clean);
  }
  return set;
}

export function isAllowedCorsOrigin(origin, extraOrigins = new Set(), { allowNullOrigin = false } = {}) {
  if (typeof origin !== 'string') return false;
  const trimmed = origin.trim();
  if (!trimmed) return false;
  if (trimmed === 'null') return Boolean(allowNullOrigin);
  if (trimmed === 'file://' || /^file:\/\//i.test(trimmed)) return Boolean(allowNullOrigin);
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(trimmed)) return true;
  const normalized = trimmed.replace(/\/+$/, '').toLowerCase();
  return extraOrigins.has(normalized);
}

export function buildCorsHeaders(req, extraOrigins, corsOpts) {
  const headers = {
    Vary: 'Origin',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Device-Token',
  };
  const origin = req?.headers?.origin;
  if (typeof origin === 'string' && isAllowedCorsOrigin(origin, extraOrigins, corsOpts)) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

export function formatStartupBanner(info, brain, env = process.env) {
  const quietTokens = env?.VIGIL_QUIET_TOKENS === '1' || env?.VIGIL_QUIET_TOKENS === 'true';
  const brainLabel =
    brain.mode === 'relay'
      ? 'relay（外部助手 Bridge）'
      : brain.mode === 'mcp_inbox'
        ? 'mcp_inbox（外部助手 MCP 收件）'
        : 'unconfigured（待接入外部助手）';

  return [
    '',
    '=======================================================',
    `  VIGIL Personal Agent Digital Parent Server v${VIGIL_VERSION}`,
    '=======================================================',
    `  HTTP API     : ${info.url}`,
    `  Relay WS     : ${info.relayWsUrl}`,
    `  Authority    : ${info.authorityMode} (${info.fingerprint.slice(0, 16)}...)`,
    `  Pairing Code : ${info.pairingCode}`,
    `  Admin Token  : ${quietTokens ? '[redacted: VIGIL_QUIET_TOKENS=1]' : info.adminToken}`,
    `  Agent Brain  : ${brainLabel}`,
    '=======================================================',
    '',
  ].join('\n');
}

export async function readJsonBody(req, maxBytes = 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw Object.assign(new Error('Body too large'), { statusCode: 413 });
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

export function getBearerToken(req) {
  const auth = req.headers.authorization || '';
  if (auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  return '';
}
