import { checkSafeDirs, installAdapter } from './companion-upgrade.mjs';
// Standalone stdio client and optional headless heartbeat daemon.
// Never import the admin router, PA signer or a key store.
import { companionProfile } from './companion-profile.mjs';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { adapterTools, instructions, instructionsFor, dispatchLine, toolNotice } from './mcp-rpc.mjs';
import {
  ADAPTER_VERSION_HEADER,
  CATALOG_REVISION,
  CATALOG_REVISION_HEADER,
  resolveRemoteTools,
  resolveRemoteInstructions,
  catalogFor,
  evaluateAdapterVersion,
} from './assistant-discovery.mjs';
import { rejectRemovedGoalAction } from './assistant-dispatch.mjs';
import { VIGIL_VERSION } from './version.mjs';
import {
  ATTACHMENT_CHUNK_BYTES,
  COMPANION_EMERGENCY_HOOK_TIMEOUT_MS,
  COMPANION_EVENT_IDLE_TIMEOUT_MS,
  COMPANION_EVENT_PING_MS,
  COMPANION_EVENT_MAX_STREAMS,
  COMPANION_HEARTBEAT_INTERVAL_MS,
  COMPANION_HEARTBEAT_TIMEOUT_MS,
  GOAL_ATTACHMENT_FETCH_MAX_BYTES,
} from './limits.js';

const {
  VIGIL_SERVER_URL: base,
  VIGIL_COMPANION_INVITE: invitation,
  VIGIL_COMPANION_NAME: name,
  VIGIL_COMPANION_PROFILE_KEY: profileKey,
  VIGIL_COMPANION_TOKEN_FILE: tokenFile,
  VIGIL_PROXY_FILE: proxyFile,
  VIGIL_EMERGENCY_STATE_FILE: emergencyStateFileEnv,
  VIGIL_EMERGENCY_HOOK: emergencyHookEnvRaw,
  VIGIL_COMPANION_PROFILE_DIR: profileDirEnvRaw,
} = process.env;
const headless = process.argv.includes('--heartbeat');
const claimMode = process.argv.includes('--claim');
const doctorMode = process.argv.includes('--doctor');
const upgradeMode = process.argv.includes('--upgrade');
const callIndex = process.argv.indexOf('--call');
const cli = callIndex >= 0;
if ([headless, claimMode, cli, doctorMode, upgradeMode].filter(Boolean).length > 1) {
  console.error('互斥的适配器模式：一次只能使用 --heartbeat、--claim、--call、--doctor 或 --upgrade 之一。');
  process.exit(1);
}
const joining = !claimMode && process.env.VIGIL_COMPANION_JOIN === '1';
const routes = [...new Set([base, ...(process.env.VIGIL_COMPANION_ROUTES || '').split(',').filter(Boolean)])];
const valid = (value) => typeof value === 'string' && /^[\w-]{43}$/.test(value);
const hasUnexpandedHome = (value) => /\$\{?HOME\}?/.test(String(value || ''));
const explicitStateFile = String(emergencyStateFileEnv || '').trim();
const profileDirEnv = String(profileDirEnvRaw || '').trim();
const emergencyStateFile = explicitStateFile || (
  profileDirEnv && path.isAbsolute(profileDirEnv) && !hasUnexpandedHome(profileDirEnv)
    ? path.join(path.dirname(path.resolve(profileDirEnv)), 'emergency-state.json')
    : ''
);
const emergencyHookEnv = String(emergencyHookEnvRaw || '').trim();

// Secrets may be mounted as files by the assistant platform and rotated in place;
// they are re-read for every authenticated request instead of being captured once.
function readSecretFile(file, label) {
  if (typeof file !== 'string' || !file.trim()) throw new Error(label + '路径无效');
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > 4096) throw new Error(label + '无效');
  const value = fs.readFileSync(file, 'utf8').trim();
  if (!value) throw new Error(label + '为空');
  return value;
}

const envToken = claimMode ? '' : String(process.env.VIGIL_COMPANION_TOKEN || '').trim();
const tokenFileEnv = claimMode ? '' : String(tokenFile || '').trim();
const tokenConflict = Boolean(envToken && tokenFileEnv);
if (tokenConflict && !doctorMode) {
  console.error('不要同时设置 VIGIL_COMPANION_TOKEN 与 VIGIL_COMPANION_TOKEN_FILE。');
  process.exit(1);
}
let token = envToken;
let tokenFileValue = '';
let tokenFileError = '';
if (tokenFileEnv && !tokenConflict) {
  try {
    tokenFileValue = readSecretFile(tokenFileEnv, '凭证文件');
    token = tokenFileValue;
  } catch (err) {
    tokenFileError = err instanceof Error ? err.message : String(err);
    if (!doctorMode) {
      console.error(`无法读取 VIGIL_COMPANION_TOKEN_FILE：${tokenFileError}`);
      process.exit(1);
    }
  }
}
function allowed(url) {
  try {
    const u = new URL(url);
    return (
      url === u.origin &&
      ((u.protocol === 'http:' && u.hostname === '127.0.0.1' && u.port) ||
        (u.protocol === 'https:' && u.hostname.endsWith('.ts.net')))
    );
  } catch {
    return false;
  }
}
const sources = [token, invitation, joining].filter(Boolean).length;
// A profile key can restore a session from disk and, once bound to the paired
// assistant, also acts as a recovery credential on a freshly rebuilt instance.
const profileOk = profileKey === undefined || valid(profileKey);
const sourceOk =
  sources === 1
    ? Boolean(token ? valid(token) : (joining || valid(invitation)) && name?.trim())
    : sources === 0 && Boolean(profileKey && name?.trim());
const baseOk = typeof base === 'string' && base.length > 0 && !hasUnexpandedHome(base);
const routesOk =
  baseOk &&
  routes.length > 0 &&
  routes.length <= 4 &&
  routes.every(allowed) &&
  !(base.startsWith('https:') && routes.some(url => !url.startsWith('https:')));
if (!doctorMode && (!routesOk || !profileOk || !sourceOk)) {
  console.error('需要 VIGIL 专用源地址，以及独立凭证、一次性邀请或可恢复的助手配置。');
  process.exit(1);
}

// Resolve once inside TLS connection setup. Never follow redirects or connect
// to arbitrary DNS answers for Serve names. Direct mode pins Tailscale private
// addresses; proxy mode tunnels to the validated Serve hostname via HTTP CONNECT
// and still verifies the Serve TLS certificate.
function parseProxySpec(raw) {
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
  const u = new URL(withScheme);
  if (u.protocol !== 'http:' || !u.hostname) throw new Error('代理地址需为 host:port 或 http://host:port');
  const hasAuth = Boolean(u.username || u.password);
  return {
    host: u.hostname.replace(/^\[|\]$/g, ''),
    port: Number(u.port || 3128),
    hasAuth,
    rawUser: u.username,
    rawPass: u.password,
    auth: hasAuth
      ? `Basic ${Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64')}`
      : '',
  };
}
const explicitProxyRaw = String(process.env.VIGIL_PROXY || '').trim();
const proxyFileEnv = String(proxyFile || '').trim();
const envProxyRaw = String(
  process.env.HTTPS_PROXY ?? process.env.https_proxy ?? process.env.HTTP_PROXY ?? process.env.http_proxy ?? '',
).trim();
const noProxyRaw = String(process.env.NO_PROXY ?? process.env.no_proxy ?? '').trim();
let explicitProxy;
let envProxy;
let proxyFileCache;
let rawProxyFileText = '';
let proxyInitError = '';
try {
  explicitProxy = explicitProxyRaw ? parseProxySpec(explicitProxyRaw) : null;
  envProxy = envProxyRaw ? parseProxySpec(envProxyRaw) : null;
  if (proxyFileEnv && !hasUnexpandedHome(proxyFileEnv)) {
    const raw = readSecretFile(proxyFileEnv, '代理配置文件');
    rawProxyFileText = raw;
    if (/\r|\n/.test(raw)) throw new Error('代理配置文件必须为单行');
    proxyFileCache = { raw, parsed: parseProxySpec(raw) };
  }
} catch (err) {
  proxyInitError = err instanceof Error ? err.message : String(err);
  if (!doctorMode) {
    console.error(`代理配置无效：${proxyInitError}`);
    process.exit(1);
  }
}
function currentProxy() {
  if (!proxyFileEnv) return { explicit: explicitProxy, env: envProxy };
  const raw = readSecretFile(proxyFileEnv, '代理配置文件');
  rawProxyFileText = raw;
  if (/\r|\n/.test(raw)) throw new Error('代理配置文件必须为单行');
  if (!proxyFileCache || proxyFileCache.raw !== raw) {
    proxyFileCache = { raw, parsed: parseProxySpec(raw) };
  }
  return { explicit: proxyFileCache.parsed, env: null };
}
function bypassProxy(hostname) {
  if (!noProxyRaw) return false;
  const host = hostname.toLowerCase();
  for (const token of noProxyRaw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean)) {
    if (token === '*') return true;
    const clean = token.replace(/^[a-z]+:\/\//, '').replace(/:\d+$/, '').replace(/^\./, '');
    if (clean && (host === clean || host.endsWith(`.${clean}`))) return true;
  }
  return false;
}
function openProxyTunnel(proxy, host, port, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason || new Error('请求已取消'));
    let settled = false;
    let header = Buffer.alloc(0);
    const socket = net.connect({ host: proxy.host, port: proxy.port });
    const onAbort = () => finish(signal.reason || new Error('请求已取消'));
    const onError = err => finish(err);
    const onData = chunk => {
      header = Buffer.concat([header, chunk]);
      if (header.length > 65536) return finish(new Error('HTTP 代理响应头过大'));
      const idx = header.indexOf('\r\n\r\n');
      if (idx < 0) return;
      const head = header.subarray(0, idx).toString('latin1');
      const rest = header.subarray(idx + 4);
      const status = head.split('\r\n')[0] || '';
      if (!/^HTTP\/1\.[01]\s+200(?:\s|$)/i.test(status)) {
        const error = new Error(`HTTP 代理拒绝隧道 (${status.slice(0, 80)})`);
        const code = /^HTTP\/1\.[01]\s+(\d{3})/i.exec(status)?.[1];
        if (code) error.proxyStatus = Number(code);
        return finish(error);
      }
      socket.removeListener('data', onData);
      socket.pause();
      if (rest.length) socket.unshift(rest);
      finish(null, socket);
    };
    function cleanup() {
      signal?.removeEventListener('abort', onAbort);
      socket.removeListener('error', onError);
      socket.removeListener('data', onData);
      socket.removeListener('connect', onConnect);
    }
    function finish(err, value) {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) {
        socket.destroy();
        reject(err);
      } else resolve(value);
    }
    function onConnect() {
      const lines = [
        `CONNECT ${host}:${port} HTTP/1.1`,
        `Host: ${host}:${port}`,
        'Proxy-Connection: Keep-Alive',
      ];
      if (proxy.auth) lines.push(`Proxy-Authorization: ${proxy.auth}`);
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    socket.once('connect', onConnect);
    socket.once('error', onError);
    socket.on('data', onData);
  });
}

function secureProxyTunnel(rawSocket, host, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      rawSocket.destroy();
      return reject(signal.reason || new Error('请求已取消'));
    }
    let settled = false;
    const socket = tls.connect({ socket: rawSocket, servername: host, rejectUnauthorized: true });
    const onAbort = () => finish(signal.reason || new Error('请求已取消'));
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      if (err) {
        socket.destroy();
        rawSocket.destroy();
        reject(err);
      } else resolve(value);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    socket.once('secureConnect', () => finish(null, socket));
    socket.once('error', err => finish(err));
    rawSocket.resume();
  });
}

async function proxyServeRequest(url, options, proxy) {
  const u = new URL(url);
  const port = Number(u.port || 443);
  const rawSocket = await openProxyTunnel(proxy, u.hostname, port, options.signal);
  const tlsSocket = await secureProxyTunnel(rawSocket, u.hostname, options.signal);
  return new Promise((resolve, reject) => {
    let settled = false;
    let req;
    const cleanup = () => options.signal?.removeEventListener('abort', onAbort);
    const onAbort = () => {
      cleanup();
      if (settled) return;
      settled = true;
      req?.destroy();
      tlsSocket.destroy();
      reject(options.signal.reason || new Error('请求已取消'));
    };
    if (options.signal?.aborted) {
      tlsSocket.destroy();
      return reject(options.signal.reason || new Error('请求已取消'));
    }
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const method = options.method || 'POST';
    const body = options.body || '';
    const headers = { ...options.headers, Host: u.host, Connection: 'close' };
    if (method !== 'GET' && method !== 'HEAD') headers['Content-Length'] = Buffer.byteLength(body);
    req = http.request({
      hostname: u.hostname,
      port,
      path: `${u.pathname}${u.search}`,
      method,
      headers,
      createConnection: () => tlsSocket,
    }, response => {
      settled = true;
      cleanup();
      const abortResponse = () => {
        response.destroy();
        tlsSocket.destroy();
      };
      if (options.signal?.aborted) {
        abortResponse();
        return;
      }
      options.signal?.addEventListener('abort', abortResponse, { once: true });
      response.once('close', () => options.signal?.removeEventListener('abort', abortResponse));
      response.once('error', () => { /* handled by stream consumer */ });
      resolve({ ok: response.statusCode === 200, status: response.statusCode, body: response });
    });
    req.on('error', err => {
      if (settled) return;
      settled = true;
      cleanup();
      tlsSocket.destroy();
      reject(err);
    });
    req.end(body);
  });
}

const DIRECT_FALLBACK_CODES = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EADDRNOTAVAIL', 'ETIMEDOUT',
  'VIGIL_NOT_TAILSCALE', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID',
]);

function directServeRequest(url, options) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, {
      method: options.method || 'POST', headers: options.headers, signal: options.signal, agent: false,
      lookup(host, _opts, done) {
        dns.lookup(host, { all: true }, (err, addresses) => {
          if (err) return done(err);
          const found = addresses.filter(({address, family}) => {
            const [a,b] = address.split('.').map(Number);
            return family === 4 ? a === 100 && b >= 64 && b <= 127
              : /^fd7a:115c:a1e0:/i.test(address);
          });
          if (!found.length) {
            const error = new Error('Serve 地址未解析到 Tailscale 私网');
            error.code = 'VIGIL_NOT_TAILSCALE';
            return done(error);
          }
          if (_opts.all) done(null, found);
          else done(null, found[0].address, found[0].family);
        });
      },
    }, response => {
      if (options.signal) {
        const abortResponse = () => response.destroy();
        if (options.signal.aborted) {
          abortResponse();
          return;
        }
        options.signal.addEventListener('abort', abortResponse, { once: true });
        response.once('close', () => options.signal.removeEventListener('abort', abortResponse));
      }
      response.once('error', () => { /* handled by stream consumer */ });
      resolve({ ok: response.statusCode === 200, status: response.statusCode, body: response });
    });
    req.on('error', reject);
    req.end(options.body || '');
  });
}

async function serveRequest(url, options) {
  const proxy = currentProxy();
  // Explicit proxy configuration is authoritative. Environment proxies are only a
  // fallback: a host already in the same tailnet reaches Serve directly and must
  // not depend on a rotating egress proxy credential.
  if (proxy.explicit) return proxyServeRequest(url, options, proxy.explicit);
  let bypassEnvProxy = true;
  if (proxy.env) {
    try {
      bypassEnvProxy = bypassProxy(new URL(url).hostname);
    } catch {
      bypassEnvProxy = true;
    }
  }
  if (!proxy.env || bypassEnvProxy) return directServeRequest(url, options);
  try {
    return await directServeRequest(url, options);
  } catch (err) {
    if (options.signal?.aborted || !DIRECT_FALLBACK_CODES.has(err?.code)) throw err;
    return proxyServeRequest(url, options, proxy.env);
  }
}

function formatErrorReason(err) {
  const base = err instanceof Error ? err.message : String(err ?? '');
  const code = err?.code || err?.cause?.code;
  let detail = base;
  if (code && !detail.includes(code)) detail += ` [${code}]`;
  if (err?.status && !detail.includes(String(err.status))) detail += ` (HTTP ${err.status})`;
  detail = scrubSecrets(detail).replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 300);
  return detail || '未知错误';
}

let session;

function scrubSecrets(text) {
  let out = String(text ?? '');
  const secrets = new Set();
  const activeSession = session?.session ?? '';
  for (const val of [
    envToken, token, tokenFileValue, invitation, profileKey, activeSession,
    explicitProxyRaw, envProxyRaw, rawProxyFileText, proxyFileCache?.raw,
  ]) {
    if (typeof val === 'string' && val.length >= 4) secrets.add(val);
  }
  for (const spec of [explicitProxy, envProxy, proxyFileCache?.parsed]) {
    if (!spec) continue;
    if (spec.auth && spec.auth.length >= 8) {
      secrets.add(spec.auth);
      const b64 = spec.auth.replace(/^Basic\s+/i, '');
      if (b64.length >= 4) secrets.add(b64);
    }
    for (const part of [spec.rawUser, spec.rawPass]) {
      if (part && part.length >= 2) {
        secrets.add(part);
        try {
          const dec = decodeURIComponent(part);
          if (dec && dec.length >= 2) secrets.add(dec);
        } catch { /* ignore */ }
      }
    }
  }
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    if (out.includes(secret)) out = out.split(secret).join('[已隐藏]');
  }
  return out;
}

function writeJsonAtomicSync(filePath, data) {
  if (!filePath || !path.isAbsolute(filePath) || filePath.includes('\0') || hasUnexpandedHome(filePath)) {
    throw new Error('应急状态文件路径无效（需要不含未展开变量的绝对路径）');
  }
  const dir = path.dirname(filePath);
  if (typeof process.getuid === 'function') {
    let probe = dir;
    while (!fs.existsSync(probe)) {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    const preCheck = checkSafeDirs(probe, '父目录');
    if (!preCheck.ok) throw new Error(preCheck.error);
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const postCheck = checkSafeDirs(dir, '父目录');
  if (!postCheck.ok) throw new Error(postCheck.error);
  const tmp = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    // Windows readers can briefly block replacement. Keep the old file intact.
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(tmp, filePath);
        break;
      } catch (err) {
        if (process.platform !== 'win32' || attempt >= 3 ||
            !['EBUSY', 'EPERM', 'EACCES'].includes(err?.code)) throw err;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5 * 2 ** attempt);
      }
    }
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

function validateHookPath(raw) {
  if (!raw) return { ok: true, path: '' };
  if (raw.includes('\0')) return { ok: false, error: '路径包含非法字符' };
  if (hasUnexpandedHome(raw)) return { ok: false, error: '路径包含未展开的 $HOME' };
  if (!path.isAbsolute(raw)) return { ok: false, error: '路径必须为绝对路径' };
  let stat;
  try {
    stat = fs.lstatSync(raw);
  } catch (err) {
    return { ok: false, error: `无法访问钩子文件（${formatErrorReason(err)}）` };
  }
  if (stat.isSymbolicLink()) return { ok: false, error: '钩子文件不能是符号链接' };
  if (!stat.isFile()) return { ok: false, error: '钩子路径必须是普通文件' };
  if (process.platform !== 'win32') {
    if ((stat.mode & 0o111) === 0) return { ok: false, error: '钩子文件缺少可执行权限' };
    try {
      fs.accessSync(raw, fs.constants.X_OK);
    } catch {
      return { ok: false, error: '当前用户无权执行钩子文件' };
    }
  }
  if (typeof process.getuid === 'function') {
    if (![0, process.getuid()].includes(stat.uid) || (stat.mode & 0o022) !== 0) {
      return { ok: false, error: '钩子文件必须归属当前用户或 root 且禁止组/其他用户写入' };
    }
    const dirCheck = checkSafeDirs(path.dirname(raw), '父目录');
    if (!dirCheck.ok) return dirCheck;
  }
  return { ok: true, path: raw };
}

function defaultEmergencyState() {
  return {
    version: 1,
    streamState: 'disconnected',
    updatedAt: 0,
    lastEventAt: 0,
    lastPingAt: 0,
    catalog: null,
    adapterUpgrade: null,
    lastConnectedAt: 0,
    lastError: '',
    pending: null,
  };
}

function readEmergencyStateFromDisk(filePath) {
  if (!filePath) return { state: defaultEmergencyState(), exists: false, parseError: '' };
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return { state: defaultEmergencyState(), exists: false, parseError: '' };
    return { state: defaultEmergencyState(), exists: false, parseError: formatErrorReason(err) };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') throw new Error('格式无效');
    return {
      state: {
        version: 1,
        streamState: ['connected', 'stale', 'disconnected', 'disabled'].includes(parsed.streamState)
          ? parsed.streamState
          : 'disconnected',
        updatedAt: Number(parsed.updatedAt) || 0,
        lastEventAt: Number(parsed.lastEventAt) || 0,
        lastPingAt: Number(parsed.lastPingAt) || 0,
        catalog: parsed.catalog && typeof parsed.catalog === 'object' && !Array.isArray(parsed.catalog)
          ? parsed.catalog : null,
        adapterUpgrade: parsed.adapterUpgrade && typeof parsed.adapterUpgrade === 'object' && !Array.isArray(parsed.adapterUpgrade)
          ? parsed.adapterUpgrade : null,
        lastConnectedAt: Number(parsed.lastConnectedAt) || 0,
        lastError: typeof parsed.lastError === 'string' ? parsed.lastError : '',
        pending: parsed.pending && typeof parsed.pending === 'object' ? parsed.pending : null,
      },
      exists: true,
      parseError: '',
    };
  } catch (err) {
    return { state: defaultEmergencyState(), exists: true, parseError: formatErrorReason(err) };
  }
}

let lastStateWriteError = '';
let currentStreamState = '';
let currentLastConnectedAt = 0;

function persistEmergencyState(mutator, { strict = false } = {}) {
  if (!emergencyStateFile) {
    if (strict) throw new Error('未配置 VIGIL_EMERGENCY_STATE_FILE');
    return null;
  }
  try {
    const { state, exists, parseError } = readEmergencyStateFromDisk(emergencyStateFile);
    if ((!exists || parseError) && headless && currentStreamState) {
      state.streamState = currentStreamState;
      if (currentLastConnectedAt > 0) state.lastConnectedAt = currentLastConnectedAt;
    }
    mutator(state);
    state.version = 1;
    state.updatedAt = Date.now();
    writeJsonAtomicSync(emergencyStateFile, state);
    lastStateWriteError = '';
    return state;
  } catch (err) {
    if (strict) throw err;
    const reason = scrubSecrets(formatErrorReason(err));
    if (reason !== lastStateWriteError) {
      lastStateWriteError = reason;
      console.error(`[vigil] 无法更新应急状态文件（${reason}）。`);
    }
    return null;
  }
}

function setStreamState(nextState, errorText) {
  if (!headless) return;
  const now = Date.now();
  const hasError = errorText !== undefined;
  const cleanError = hasError
    ? scrubSecrets(String(errorText)).replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 300)
    : undefined;
  currentStreamState = nextState;
  if (nextState === 'connected') currentLastConnectedAt = now;
  persistEmergencyState(state => {
    state.streamState = nextState;
    if (cleanError !== undefined) state.lastError = cleanError;
    if (nextState === 'connected') state.lastConnectedAt = now;
  });
}

let hookRunning = false;
let activeHookKey = '';
let activeHookChild = null;
let pendingHook = null;

function buildMinimalHookEnv() {
  const keys = process.platform === 'win32'
    ? ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'TZ', 'SystemRoot', 'TEMP', 'TMP', 'USERPROFILE']
    : ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'TZ'];
  const env = {};
  for (const key of keys) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

function launchEmergencyHook(hookPath, key, payload) {
  if (heartbeatStopped) {
    pendingHook = null;
    return;
  }
  const check = validateHookPath(hookPath);
  if (!check.ok || !check.path) {
    pendingHook = null;
    console.error(`[vigil] 应急通知钩子校验失败（${scrubSecrets(check.error || '路径为空')}），已跳过执行。`);
    return;
  }
  hookRunning = true;
  activeHookKey = key;
  let child;
  try {
    child = spawn(check.path, [], {
      shell: false,
      stdio: ['pipe', 'ignore', 'pipe'],
      env: buildMinimalHookEnv(),
    });
  } catch (err) {
    hookRunning = false;
    activeHookKey = '';
    console.error(`[vigil] 无法启动应急通知钩子（${scrubSecrets(formatErrorReason(err))}）。`);
    if (pendingHook && !heartbeatStopped) {
      const next = pendingHook;
      pendingHook = null;
      launchEmergencyHook(hookPath, next.key, next.payload);
    } else {
      pendingHook = null;
    }
    return;
  }
  activeHookChild = child;
  child.once('spawn', () => {
    persistEmergencyState(state => {
      if (state.pending &&
          state.pending.requestId === payload.requestId &&
          (Number(state.pending.startedAt) || 0) === payload.startedAt) {
        state.pending.hookRanAt = Date.now();
      }
    });
  });
  let stderrBuf = Buffer.alloc(0);
  let timedOut = false;
  let settled = false;
  let killTimer;
  const timeoutTimer = setTimeout(() => {
    timedOut = true;
    console.error(`[vigil] 应急通知钩子执行超时（${COMPANION_EMERGENCY_HOOK_TIMEOUT_MS}ms），正在终止。`);
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
    killTimer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }, 1000);
    killTimer.unref?.();
  }, COMPANION_EMERGENCY_HOOK_TIMEOUT_MS);
  timeoutTimer.unref?.();
  child.stderr?.on('data', chunk => {
    if (stderrBuf.length >= 8192) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const remain = 8192 - stderrBuf.length;
    stderrBuf = Buffer.concat([stderrBuf, buf.length > remain ? buf.subarray(0, remain) : buf]);
  });
  child.stdin?.on('error', () => { /* child exited before reading stdin */ });
  try {
    child.stdin?.end(JSON.stringify(payload) + '\n');
  } catch { /* ignore */ }
  const finish = (err, exitCode, signalName) => {
    if (settled) return;
    settled = true;
    clearTimeout(timeoutTimer);
    clearTimeout(killTimer);
    if (activeHookChild === child) activeHookChild = null;
    const diag = scrubSecrets(stderrBuf.toString('utf8').replace(/[\x00-\x1f\x7f]+/g, ' ').trim()).slice(0, 300);
    if (diag) console.error(`[vigil] 应急通知钩子输出：${diag}`);
    if (err) {
      console.error(`[vigil] 应急通知钩子异常（${scrubSecrets(formatErrorReason(err))}）。`);
    } else if (!timedOut && (exitCode !== 0 || signalName)) {
      console.error(`[vigil] 应急通知钩子异常退出（code=${exitCode ?? 'null'}, signal=${signalName ?? 'null'}）。`);
    }
    hookRunning = false;
    activeHookKey = '';
    if (pendingHook && !heartbeatStopped) {
      const next = pendingHook;
      pendingHook = null;
      launchEmergencyHook(hookPath, next.key, next.payload);
    } else {
      pendingHook = null;
    }
  };
  child.once('error', err => finish(err));
  child.once('close', (code, signalName) => finish(null, code, signalName));
}

function enqueueEmergencyHook(key, payload) {
  if (!emergencyHookEnv || heartbeatStopped) return false;
  const check = validateHookPath(emergencyHookEnv);
  if (!check.ok || !check.path) {
    console.error(`[vigil] 应急通知钩子校验失败（${scrubSecrets(check.error || '路径为空')}），已跳过执行。`);
    return false;
  }
  if (hookRunning) {
    if (activeHookKey === key || pendingHook?.key === key) return true;
    pendingHook = { key, payload };
    return true;
  }
  launchEmergencyHook(check.path, key, payload);
  return true;
}

async function readLimitedText(body, limit = 8192) {
  if (!body) return '';
  const chunks = [];
  let size = 0;
  const append = chunk => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const remaining = limit - size;
    if (remaining > 0) {
      const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
      chunks.push(slice);
      size += slice.length;
    }
    return size >= limit;
  };
  if (typeof body.getReader === 'function') {
    const reader = body.getReader();
    try {
      while (size < limit) {
        const { done, value } = await reader.read();
        if (done) break;
        if (append(value)) break;
      }
    } finally {
      try { await reader.cancel(); } catch { /* ignore */ }
    }
  } else {
    try {
      for await (const chunk of body) {
        if (append(chunk)) {
          body.destroy?.();
          break;
        }
      }
    } catch { /* ignore */ }
  }
  return Buffer.concat(chunks).toString('utf8');
}

function scrubDetails(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string') out[k] = scrubSecrets(v).slice(0, 500);
    else if (typeof v === 'number' || typeof v === 'boolean' || v === null) out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

async function readHttpError(response) {
  try {
    const parsed = JSON.parse(await readLimitedText(response.body));
    const message = typeof parsed?.error === 'string' && parsed.error.trim()
      ? scrubSecrets(parsed.error.trim()).slice(0, 500)
      : '';
    const details = scrubDetails(parsed?.details);
    return { message, details };
  } catch { /* ignore malformed error bodies */ }
  return { message: '', details: undefined };
}

function requestSignal(timeout, signal) {
  const timed = AbortSignal.timeout(timeout);
  if (!signal) return { signal: timed, dispose() {} };
  if (typeof AbortSignal.any === 'function') {
    return { signal: AbortSignal.any([timed, signal]), dispose() {} };
  }
  if (timed.aborted) return { signal: timed, dispose() {} };
  if (signal.aborted) return { signal: signal, dispose() {} };
  const controller = new AbortController();
  const abortFromTimed = () => controller.abort(timed.reason);
  const abortFromSignal = () => controller.abort(signal.reason);
  timed.addEventListener('abort', abortFromTimed, { once: true });
  signal.addEventListener('abort', abortFromSignal, { once: true });
  return {
    signal: controller.signal,
    dispose() {
      timed.removeEventListener('abort', abortFromTimed);
      signal.removeEventListener('abort', abortFromSignal);
    },
  };
}

async function sendOnce(base, route, credential, payload, timeout = 15000, signal) {
  const request = base.startsWith('https:') ? serveRequest : fetch;
  const combined = requestSignal(timeout, signal);
  try {
    const response = await request(base + '/api/companion' + route, {
      method: 'POST',
      redirect: 'error',
      signal: combined.signal,
      headers: {
        Authorization: 'Bearer ' + credential,
        'Content-Type': 'application/json',
        'X-Vigil-Route': base.startsWith('https:') ? 'serve' : 'loopback',
        [ADAPTER_VERSION_HEADER]: VIGIL_VERSION,
        [CATALOG_REVISION_HEADER]: CATALOG_REVISION,
      },
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      const { message: detail, details } = await readHttpError(response);
      if (response.status === 401 && payload.action === 'poll' && joining) {
        session = undefined;
        saveProfile({});
        const expired = new Error('主动申请已过期或关闭，请重新开放申请。');
        expired.fatal = true;
        throw expired;
      }
      const error = new Error(
        detail || 'VIGIL 请求未成功 (' + response.status + ')，请检查配对或使用原编号查询。',
      );
      error.status = response.status;
      if (details) error.details = details;
      throw error;
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      if ((size += chunk.length) > 1024 * 1024) throw new Error('响应过大');
      chunks.push(chunk);
    }
    const data = JSON.parse(Buffer.concat(chunks).toString());
    if (!data.ok) {
      const detail = typeof data.error === 'string' ? scrubSecrets(data.error.trim()) : '';
      throw new Error(detail || '未确认结果，请用原编号查询。');
    }
    return data;
  } finally {
    combined.dispose();
  }
}

async function send(base, route, credential, payload, timeout = 15000, signal) {
  try {
    return await sendOnce(base, route, credential, payload, timeout, signal);
  } catch (err) {
    // A rejected CONNECT never reached VIGIL, so one retry is safe. The proxy file
    // is re-read on every attempt to pick up rotated outbound credentials.
    if (err?.proxyStatus === 407 && proxyFileEnv) {
      return sendOnce(base, route, credential, payload, timeout, signal);
    }
    throw err;
  }
}

let selecting;
let current = base;
let candidate;
let routeVerifiedAt = 0;
let tokenEpoch = 0;
function switchToken(next) {
  if (next !== token) {
    token = next;
    tokenEpoch += 1;
    routeVerifiedAt = 0;
  }
}
function refreshTokenFromFile() {
  if (!tokenFileEnv) return;
  const next = readSecretFile(tokenFileEnv, '凭证文件');
  if (!valid(next)) throw new Error('凭证文件内容无效');
  if (next === tokenFileValue) return;
  tokenFileValue = next;
  switchToken(next);
}
async function selectRoute(credential, signal) {
  const hash = crypto.createHash('sha256').update(credential).digest('hex');
  const hint = crypto.createHash('sha256').update('route:' + hash).digest('base64url');
  let rejected = false;
  const checks = routes.map(async url => {
    const nonce = crypto.randomBytes(32).toString('base64url');
    try {
      const reply = await send(url, '/pair', hint, { action:'probe', nonce }, 2000, signal);
      const proof = crypto.createHmac('sha256', hash).update('route:' + nonce).digest('hex');
      return reply.proof === proof ? url : undefined;
    } catch (err) {
      if ([401, 403, 404].includes(err?.status)) rejected = true;
      return undefined;
    }
  });
  for (const check of checks) {
    const url = await check;
    if (url) return url;
  }
  if (signal?.aborted) throw signal.reason || new Error('请求已取消');
  const error = new Error('所有路径均未通过身份验证，请检查网络或配对。未发送操作。');
  if (rejected) error.status = 401;
  throw error;
}

async function routeFor(credential, signal) {
  const routable = Boolean(token) || (valid(profileKey) && credential === profileKey);
  if (routable && routes.length > 1 && (!routeVerifiedAt || Date.now() - routeVerifiedAt >= 30_000)) {
    if (signal) {
      // A caller with an abort signal must not cancel a shared probe for heartbeats.
      current = await selectRoute(credential, signal);
    } else {
      selecting ??= selectRoute(credential).finally(() => { selecting = undefined; });
      current = await selecting;
    }
    routeVerifiedAt = Date.now();
  }
  return current;
}

async function post(route, credential, payload, options = {}) {
  // Never replay a mutation after an ambiguous response.
  const selected = await routeFor(credential, options.signal);
  const epoch = tokenEpoch;
  let data;
  try {
    data = await send(selected, route, credential, payload, options.timeout, options.signal);
  } catch (err) {
    routeVerifiedAt = 0;
    if (err?.status === 401 && valid(profileKey) && credential !== profileKey &&
        (route === '' || payload?.action === 'status')) {
      // A token may be stale on a rebuilt host while the recovery key is still valid.
      // A 401 is rejected before any mutation, so retrying with the recovery key is safe.
      switchToken(profileKey);
      return post(route, profileKey, payload, options);
    }
    throw err;
  }
  if (route === '/pair' && (data.status === 'approved' || data.status === 'paired') &&
      process.env.VIGIL_COMPANION_DISCOVER === '1' && typeof data.serve === 'string' &&
      data.serve.startsWith('https:') && allowed(data.serve) && routes.length < 4 && !routes.includes(data.serve)) {
    candidate = data.serve;
  }
  return { ...data, selected, tokenEpoch: epoch };
}

let pairing;
let profile;
let profileSnapshot = {};
let profileReadError = '';
let bootstrapTimer;
let heartbeatStopped = false;
let stdioSignal;
try {
  if (!token && profileKey && (!doctorMode || (routesOk && !hasUnexpandedHome(profileDirEnv)))) {
    const directory = process.env.VIGIL_COMPANION_PROFILE_DIR?.trim();
    profile = companionProfile(profileKey, base, name, directory ? path.resolve(directory) : undefined);
    const saved = profile.read();
    profileSnapshot = saved && typeof saved === 'object' ? saved : {};
    if (valid(saved.token)) token = saved.token;
    else if (valid(saved.session) && /^\d{6}$/.test(saved.code)) session = saved;
  }
} catch (err) {
  // The local cache is optional: a rebuilt instance can still resume with its
  // recovery key, so a corrupt or stale cache must not stop the adapter.
  profile = undefined;
  profileReadError = '本地配对缓存无法读取：' + formatErrorReason(err);
  console.error('[vigil] ' + profileReadError + '。');
}
function saveProfile(value) {
  if (!profile) return false;
  try {
    profile.write(value);
    profileSnapshot = value;
    return true;
  } catch (err) {
    console.error('[vigil] 配对缓存无法保存：' + formatErrorReason(err));
    return false;
  }
}
async function adoptRecovery(timeout = COMPANION_HEARTBEAT_TIMEOUT_MS, signal) {
  if (!valid(profileKey)) return false;
  try {
    const reply = await post('/pair', profileKey, {
      action: 'status',
      adapterVersion: VIGIL_VERSION,
      catalogRevision: CATALOG_REVISION,
    }, { timeout, signal });
    if (reply.status === 'paired') {
      checkServerVersionMismatch(reply);
      switchToken(profileKey);
      return true;
    }
    return false;
  } catch (err) {
    if ([401, 403, 404].includes(err?.status)) return false;
    throw err;
  }
}
async function checkPairing() {
  if (!session) {
    if (!joining && !invitation) {
      const error = new Error('尚未配对：请使用一次性邀请完成配对，或设置 VIGIL_COMPANION_TOKEN / 恢复密钥。');
      error.fatal = true;
      throw error;
    }
    const recoveryKey = valid(profileKey) ? profileKey : undefined;
    session = joining
      ? await post('/pair', crypto.randomBytes(32).toString('base64url'),
        { action: 'join', name, ...(recoveryKey ? { recoveryKey } : {}) })
      : await post('/pair', invitation,
        { action: 'claim', name, ...(recoveryKey ? { recoveryKey } : {}) });
    if (!valid(session.session) || !/^\d{6}$/.test(session.code)) throw new Error('无效的配对响应');
    saveProfile({ session: session.session, code: session.code });
  } else {
    const next = await post('/pair', session.session, { action: 'poll' });
    if (next.status === 'approved' && valid(next.token)) {
      switchToken(next.token);
      session = undefined;
      saveProfile({ token });
      startPresenceHeartbeat();
      return;
    }
    if (next.status !== 'pending') {
      session = undefined;
      saveProfile({});
      const error = new Error('本机未批准配对，请重新邀请。');
      error.fatal = true;
      throw error;
    }
  }
  return {
    status: 'pairing',
    code: session.code,
    message: '请向用户展示核对码。尚未提交，等待本机确认后再重试原操作。',
  };
}

// Authenticated heartbeat: refreshes the adapter's lastSeen and the signed contact
// pulse so this external assistant counts as reachable while the process is alive.
// Offline preauthorization still requires the model's explicit discipline_heartbeat.
let beatFailures = 0;
let beatFailureReason = '';
let pairTimer;
let presenceTimer;
let presenceActive = false;
function clearPresenceTimer() {
  if (presenceTimer) {
    clearTimeout(presenceTimer);
    presenceTimer = undefined;
  }
}
function stopHeadless(code, reason) {
  heartbeatStopped = true;
  presenceActive = false;
  pendingHook = null;
  if (activeHookChild) {
    try { activeHookChild.kill('SIGTERM'); } catch { /* ignore */ }
  }
  stopEventWatch();
  clearPresenceTimer();
  if (bootstrapTimer) {
    clearTimeout(bootstrapTimer);
    bootstrapTimer = undefined;
  }
  if (pairTimer) {
    clearInterval(pairTimer);
    pairTimer = undefined;
  }
  setStreamState('disconnected', reason);
  process.exitCode = code;
}
function scheduleBeat(delay) {
  if (heartbeatStopped || !presenceActive || presenceTimer) return;
  presenceTimer = setTimeout(() => {
    presenceTimer = undefined;
    void beat();
  }, delay);
  if (!headless) presenceTimer.unref?.();
}
function logBeatFailure(reason) {
  const safeReason = scrubSecrets(reason);
  if (beatFailureReason === safeReason) return;
  beatFailureReason = safeReason;
  console.error(`[vigil] 联系心跳暂时失败（${safeReason}），将继续重试。`);
}
async function beat() {
  if (heartbeatStopped || stdioSignal?.aborted) return;
  try {
    refreshTokenFromFile();
  } catch (err) {
    // Rotated secret file is briefly unreadable; keep retrying without dropping the loop.
    if (headless) {
      beatFailures += 1;
      logBeatFailure(formatErrorReason(err));
    }
    scheduleBeat(COMPANION_HEARTBEAT_INTERVAL_MS);
    return;
  }
  if (!token) {
    scheduleBeat(COMPANION_HEARTBEAT_INTERVAL_MS);
    return;
  }
  const credential = token;
  const payload = {
    action: 'status',
    adapterVersion: VIGIL_VERSION,
    catalogRevision: CATALOG_REVISION,
    ...(valid(profileKey) && credential !== profileKey ? { recoveryKey: profileKey } : {}),
  };
  try {
    const reply = await post('/pair', credential, payload, { timeout: COMPANION_HEARTBEAT_TIMEOUT_MS, signal: stdioSignal });
    checkServerVersionMismatch(reply);
    if ((notifyTools || subscriptions.size) && !stdioSignal?.aborted) void refreshTools();
    if (beatFailures && headless) console.error('[vigil] 联系心跳已恢复。');
    beatFailures = 0;
    beatFailureReason = '';
    scheduleBeat(COMPANION_HEARTBEAT_INTERVAL_MS);
  } catch (err) {
    if (stdioSignal?.aborted) return;
    if ([401, 403, 404].includes(err?.status)) {
      if (valid(profileKey) && credential !== profileKey) {
        // The saved token may be stale while the recovery key is still valid.
        switchToken(profileKey);
        scheduleBeat(0);
        return;
      }
      if (!headless && tokenFileEnv) {
        // A platform secret manager may rotate the file in place; keep polling it.
        scheduleBeat(COMPANION_HEARTBEAT_INTERVAL_MS * 2);
        return;
      }
      if (headless) {
        const reason = scrubSecrets(formatErrorReason(err));
        console.error('[vigil] 配对凭证已失效或被撤销（' + reason + '），请重新配对后再启动常驻心跳。');
        stopHeadless(1, reason);
      } else {
        heartbeatStopped = true;
        presenceActive = false;
        clearPresenceTimer();
        stopEventWatch();
      }
      return;
    }
    beatFailures += 1;
    if (headless) logBeatFailure(formatErrorReason(err));
    const retry = Math.min(1000 * 2 ** Math.min(beatFailures - 1, 3), COMPANION_HEARTBEAT_INTERVAL_MS);
    scheduleBeat(retry);
  }
}
function startPresenceHeartbeat() {
  if (cli || presenceActive || heartbeatStopped || !token) return;
  presenceActive = true;
  void beat();
}
function startRecoveryBootstrap() {
  if (cli || headless || token || !valid(profileKey)) return;
  const attempt = async () => {
    if (token || heartbeatStopped || stdioSignal?.aborted) return;
    try {
      if (await adoptRecovery(COMPANION_HEARTBEAT_TIMEOUT_MS, stdioSignal)) {
        startPresenceHeartbeat();
        return;
      }
    } catch {
      if (stdioSignal?.aborted) return;
      bootstrapTimer = setTimeout(attempt, 3000);
      bootstrapTimer.unref?.();
    }
  };
  void attempt();
}

// Headless mode keeps the adapter alive without a stdio MCP host so process managers
// and scheduled tasks can run it on an assistant server. It prints the pairing code
// once, then polls until the owner approves, and keeps heartbeating after that.
function startHeadlessPairing() {
  let busy = false;
  let shownCode;
  let failureLogged = false;
  let failureReason = '';
  const pollPair = async () => {
    if (busy || token || heartbeatStopped) return;
    busy = true;
    try {
      if (valid(profileKey)) {
        try {
          if (await adoptRecovery()) {
            clearInterval(pairTimer);
            pairTimer = undefined;
            startPresenceHeartbeat();
            startEventWatch();
            return;
          }
        } catch (err) {
          if (![401, 403, 404].includes(err?.status)) throw err;
        }
      }
      const result = await checkPairing();
      failureLogged = false;
      failureReason = '';
      if (result && result.code !== shownCode) {
        shownCode = result.code;
        console.log('[vigil] 请在 VIGIL 电脑端核对并确认 6 位数字：' + result.code);
      }
      if (token) {
        clearInterval(pairTimer);
        pairTimer = undefined;
        startPresenceHeartbeat();
        startEventWatch();
      }
    } catch (err) {
      const fatal = err?.fatal === true || [401, 403, 404].includes(err?.status);
      if (fatal) {
        saveProfile({});
        const reason = scrubSecrets(formatErrorReason(err));
        console.error(
          '[vigil] 配对无法继续：' + reason +
          ' 请重新生成邀请或设置 VIGIL_COMPANION_TOKEN。',
        );
        stopHeadless(1, reason);
        return;
      }
      const reason = scrubSecrets(formatErrorReason(err));
      if (!failureLogged || failureReason !== reason) {
        failureLogged = true;
        failureReason = reason;
        console.error(`[vigil] 等待配对时暂时无法连接服务端（${reason}），将继续重试。`);
      }
    } finally {
      busy = false;
    }
  };
  pairTimer = setInterval(() => { void pollPair(); }, 3000);
  void pollPair();
}

async function runClaim() {
  const persistError = message => {
    const error = new Error(message);
    error.fatal = true;
    return error;
  };
  if (!profile) {
    throw persistError(profileReadError
      ? profileReadError + '；请检查或移走损坏的缓存文件后重试。'
      : '配对缓存不可用：--claim 需要有效的 VIGIL_COMPANION_PROFILE_KEY 和使用的助手名称。');
  }
  try {
    profile.write(profileSnapshot);
  } catch (err) {
    throw persistError('无法写入本地配对缓存（' + formatErrorReason(err) + '），请检查客户端存储后重试。');
  }
  if (valid(token)) {
    try {
      const reply = await post('/pair', token, {
        action: 'status',
        adapterVersion: VIGIL_VERSION,
        catalogRevision: CATALOG_REVISION,
      });
      if (reply.status === 'paired') {
        process.stdout.write('\n');
        return;
      }
    } catch (err) {
      if (![401, 403, 404].includes(err?.status)) throw err;
      token = '';
    }
  }
  if (valid(profileKey)) {
    try {
      if (await adoptRecovery()) {
        process.stdout.write('\n');
        return;
      }
    } catch (err) {
      if (![401, 403, 404].includes(err?.status)) throw err;
    }
  }
  if (session) {
    const reply = await post('/pair', session.session, { action: 'poll' });
    if (reply.status === 'approved' && valid(reply.token)) {
      if (!saveProfile({ token: reply.token })) {
        throw persistError('无法保存新的配对凭证，请检查客户端存储后重试。');
      }
      session = undefined;
      switchToken(reply.token);
      process.stdout.write('\n');
      return;
    }
    if (reply.status === 'pending' && /^\d{6}$/.test(session.code)) {
      process.stdout.write(`${session.code}\n`);
      return;
    }
    session = undefined;
    if (!saveProfile({})) throw persistError('无法清理失效的配对缓存，请检查客户端存储后重试。');
  }
  if (joining || !invitation) {
    const error = new Error('尚未配对：请使用一次性邀请完成配对，或设置 VIGIL_COMPANION_TOKEN / 恢复密钥。');
    error.fatal = true;
    throw error;
  }
  const recoveryKey = valid(profileKey) ? profileKey : undefined;
  const pending = await post('/pair', invitation, {
    action: 'claim',
    name,
    ...(recoveryKey ? { recoveryKey } : {}),
  });
  if (!valid(pending.session) || !/^\d{6}$/.test(pending.code)) throw new Error('无效的配对响应');
  if (!saveProfile({ session: pending.session, code: pending.code })) {
    throw persistError('无法保存配对核对码和会话，请检查客户端存储后重试。');
  }
  session = pending;
  process.stdout.write(`${pending.code}\n`);
}

function writeJsonLine(value) {
  process.stdout.write(JSON.stringify(value) + '\n');
}

const notifiedEmergencies = new Set();
function rememberEmergency(key) {
  if (notifiedEmergencies.has(key)) return false;
  notifiedEmergencies.add(key);
  while (notifiedEmergencies.size > 64) {
    notifiedEmergencies.delete(notifiedEmergencies.values().next().value);
  }
  return true;
}

function notifyEmergencyEvent(data) {
  if (!data || typeof data.requestId !== 'string' || !data.requestId ||
      typeof data.target !== 'string' || !data.target) return;
  const requestId = data.requestId.slice(0, 100);
  const target = data.target.slice(0, 200);
  const startedAt = Number(data.startedAt) || 0;
  const receivedAt = Number(data.receivedAt) || 0;
  const waitEndsAt = Number(data.waitEndsAt) || 0;
  const reason = typeof data.reason === 'string' ? data.reason.slice(0, 500) : '';
  const key = `${requestId}:${startedAt}:${receivedAt > 0 ? 'received' : 'waiting'}`;
  if (!rememberEmergency(key)) return;
  const text = receivedAt > 0
    ? `VIGIL 紧急放行申请 ${requestId}（${target}）已收件，请直接用 emergency_decide 传 requestId、target 和 decision="approve" 或 "deny"，不要再次 receive。`
    : `VIGIL 收到紧急放行申请 ${requestId}（${target}）：${reason || '未填写事由'}。可用 emergency_inbox 核对申请。用 emergency_decide 传 requestId、target，可直接 approve 或 deny；需要时间判断时先发 decision="receive" 开始 60 秒计时。`;
  writeJsonLine({
    jsonrpc: '2.0',
    method: 'notifications/message',
    params: {
      level: 'warning',
      logger: 'vigil',
      data: { kind: 'emergency_request', requestId, target, reason, startedAt, waitEndsAt, receivedAt, text },
    },
  });
}

let latestAdapterUpgrade = null;
let lastNotifiedUpgradeKey = '';

function withUpgradeInstruction(text) {
  if (!latestAdapterUpgrade?.message) return text;
  if (text.includes(latestAdapterUpgrade.message)) return text;
  return `${text} ${latestAdapterUpgrade.message}`.trim();
}

function applyAdapterUpgradeNotice(notice) {
  if (!notice || typeof notice !== 'object' || !notice.status) {
    if (latestAdapterUpgrade) {
      latestAdapterUpgrade = null;
      lastNotifiedUpgradeKey = '';
      if (headless) {
        persistEmergencyState(state => {
          state.adapterUpgrade = null;
        });
      }
    }
    return null;
  }
  latestAdapterUpgrade = notice;
  const key = `${notice.status}:${notice.expectedVersion || ''}:${notice.expectedCatalogRevision || ''}`;
  if (headless) {
    persistEmergencyState(state => {
      state.adapterUpgrade = notice;
    });
    if (lastNotifiedUpgradeKey !== key) {
      lastNotifiedUpgradeKey = key;
      console.error(`[vigil] ${scrubSecrets(notice.message || '检测到适配器版本不一致，请及时升级。')}`);
    }
  } else if (!cli && !claimMode && !doctorMode && !upgradeMode && notifyTools && lastNotifiedUpgradeKey !== key) {
    lastNotifiedUpgradeKey = key;
    writeJsonLine({
      jsonrpc: '2.0',
      method: 'notifications/message',
      params: {
        level: 'warning',
        logger: 'vigil',
        data: { kind: 'adapter_upgrade', ...notice },
      },
    });
  }
  return notice;
}

function checkServerVersionMismatch(payload) {
  if (!payload || typeof payload !== 'object') return null;
  if (payload.adapterUpgrade && typeof payload.adapterUpgrade === 'object' && payload.adapterUpgrade.mismatch) {
    return applyAdapterUpgradeNotice(payload.adapterUpgrade);
  }
  const serverVersion = typeof payload.serverVersion === 'string'
    ? payload.serverVersion
    : (typeof payload.server?.version === 'string' ? payload.server.version : '');
  const serverCatalog = typeof payload.catalogRevision === 'string'
    ? payload.catalogRevision
    : (typeof payload.server?.catalogRevision === 'string' ? payload.server.catalogRevision : '');
  if (!serverVersion && !serverCatalog) return latestAdapterUpgrade;
  const evaluated = evaluateAdapterVersion({
    adapterVersion: VIGIL_VERSION,
    catalogRevision: CATALOG_REVISION,
    expectedVersion: serverVersion || VIGIL_VERSION,
    expectedCatalogRevision: serverCatalog || CATALOG_REVISION,
  });
  return applyAdapterUpgradeNotice(evaluated.notice || null);
}

function createSseParser(onEvent, onPing) {
  const MAX_FRAME_BYTES = 65536;
  const decoder = new TextDecoder();
  let buffer = '';
  let event = '';
  let dataLines = [];
  let frameBytes = 0;
  let discarding = false;
  const resetFrame = () => {
    event = '';
    dataLines = [];
    frameBytes = 0;
  };
  return {
    push(chunk) {
      buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        let line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (line === '') {
          if (!discarding && (event === 'emergency' || event === 'emergency_clear' || event === 'catalog') && dataLines.length) {
            try {
              onEvent(event, JSON.parse(dataLines.join('\n')));
            } catch { /* ignore malformed events */ }
          }
          resetFrame();
          discarding = false;
          continue;
        }
        if (discarding) continue;
        if (line.startsWith(':')) {
          if (line.trimEnd() === ': ping') onPing();
          continue;
        }
        if (frameBytes + line.length > MAX_FRAME_BYTES) {
          resetFrame();
          discarding = true;
          continue;
        }
        frameBytes += line.length + 1;
        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        let value = colon < 0 ? '' : line.slice(colon + 1);
        if (value.startsWith(' ')) value = value.slice(1);
        if (field === 'event') event = value;
        else if (field === 'data') dataLines.push(value);
      }
      if (buffer.length > MAX_FRAME_BYTES) {
        buffer = '';
        resetFrame();
        discarding = true;
      }
    },
  };
}

// The server exposes one pending emergency. New snapshots supersede any old
// receipt, while an unrelated catalog update must not interrupt delivery.
let activeAck;
function dispatchHeadlessEvent(eventName, data) {
  if (heartbeatStopped) return;
  if (eventName === 'catalog') {
    if (data?.permissions?.emergency === false) {
      activeAck?.abort();
      pendingHook = null;
    }
    handleHeadlessCatalog(data);
    return;
  }
  activeAck?.abort();
  if (eventName === 'emergency_clear') handleHeadlessEmergencyClear();
  else if (eventName === 'emergency') {
    void handleHeadlessEmergency(data).catch(err => {
      console.error(`[vigil] 处理应急事件失败（${formatErrorReason(err)}）。`);
    });
  }
}

function handleHeadlessEmergencyClear() {
  pendingHook = null;
  persistEmergencyState(state => {
    state.lastEventAt = Date.now();
    state.pending = null;
  });
}

function handleHeadlessCatalog(data) {
  if (!data || typeof data !== 'object') return;
  const upgrade = checkServerVersionMismatch(data);
  persistEmergencyState(state => {
    state.lastEventAt = Date.now();
    if (data.permissions?.emergency === false) state.pending = null;
    state.adapterUpgrade = upgrade || null;
    state.catalog = {
      apiVersion: typeof data.apiVersion === 'string'
        ? data.apiVersion
        : (typeof data.apiVersion === 'number' && Number.isFinite(data.apiVersion) ? String(data.apiVersion) : ''),
      catalogRevision: typeof data.catalogRevision === 'string' ? data.catalogRevision : '',
      accessRevision: typeof data.accessRevision === 'string' ? data.accessRevision : '',
      permissions: data.permissions && typeof data.permissions === 'object' ? data.permissions : undefined,
      changes: Array.isArray(data.changes) ? data.changes.slice(0, 10) : [],
      updatedAt: Date.now(),
    };
  });
}

async function handleHeadlessEmergency(data) {
  if (heartbeatStopped) return;
  if (!data || typeof data.requestId !== 'string' || !data.requestId ||
      typeof data.target !== 'string' || !data.target) return;
  const requestId = data.requestId.slice(0, 100);
  const target = data.target.slice(0, 200);
  const startedAt = Number(data.startedAt) || 0;
  const receivedAt = Number(data.receivedAt) || 0;
  const waitEndsAt = Number(data.waitEndsAt) || 0;
  const reason = typeof data.reason === 'string' ? data.reason.slice(0, 500) : '';
  const incomingAckedAt = Number(data.ackedAt) > 0 ? Number(data.ackedAt) : 0;

  let persisted;
  try {
    persisted = persistEmergencyState(state => {
      const prev = state.pending;
      const samePending = prev &&
        prev.requestId === requestId &&
        (Number(prev.startedAt) || 0) === startedAt;
      const prevAckedAt = samePending && Number(prev.ackedAt) > 0 ? Number(prev.ackedAt) : 0;
      const prevHookRanAt = samePending && Number(prev.hookRanAt) > 0 ? Number(prev.hookRanAt) : 0;
      state.lastEventAt = Date.now();
      state.pending = {
        requestId,
        target,
        reason,
        startedAt,
        waitEndsAt,
        receivedAt,
        ackedAt: prevAckedAt || incomingAckedAt || 0,
        hookRanAt: prevHookRanAt,
      };
    }, { strict: true });
  } catch (err) {
    console.error(`[vigil] 无法写入应急状态文件（${scrubSecrets(formatErrorReason(err))}），已跳过 emergency_ack。`);
    return;
  }

  let ackedAt = Number(persisted?.pending?.ackedAt) || 0;
  const hookRanAt = Number(persisted?.pending?.hookRanAt) || 0;
  if (receivedAt > 0 || heartbeatStopped) return;
  let notified = hookRanAt > 0;
  const notify = () => {
    if (notified || !emergencyHookEnv || heartbeatStopped) return;
    notified = true;
    enqueueEmergencyHook(`${requestId}:${startedAt}`, {
      kind: 'emergency_request', phase: 'waiting', requestId, target, reason,
      startedAt, waitEndsAt, receivedAt, ackedAt, stateFile: emergencyStateFile,
    });
  };
  if (ackedAt > 0 || !token) return notify();

  // Only the idempotent machine receipt can be retried. Never replay a decision.
  const controller = new AbortController();
  activeAck = controller;
  const { signal } = controller;
  const credential = token;
  try {
    for (const delay of [0, 500, 1500]) {
      if (delay) await waitOrAbort(delay, signal);
      if (signal.aborted || heartbeatStopped || !token) return;
      try {
        const reply = await post('', token, { action: 'emergency_ack', requestId, target, startedAt },
          { timeout: COMPANION_HEARTBEAT_TIMEOUT_MS, signal });
        if (signal.aborted || heartbeatStopped) return;
        ackedAt = Number(reply?.result?.ackedAt) || Date.now();
        persistEmergencyState(state => {
          if (state.pending?.requestId === requestId && Number(state.pending.startedAt) === startedAt) {
            state.pending.ackedAt = ackedAt;
          }
        });
        notify();
        return;
      } catch (err) {
        if (signal.aborted || heartbeatStopped) return;
        console.error(`[vigil] emergency_ack 发送失败（${formatErrorReason(err)}）。`);
        notify(); // Wake the assistant without waiting for all retries or fatal ack errors.
        if (err?.status >= 400 && err.status < 500 && ![408, 429].includes(err.status)) return;
      }
    }
  } finally {
    if (activeAck === controller) activeAck = undefined;
  }
}

function waitOrAbort(ms, signal) {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal.addEventListener('abort', done, { once: true });
  });
}

function destroyResponseBody(body) {
  try {
    if (typeof body?.cancel === 'function') void body.cancel().catch(() => {});
    else body?.destroy?.();
  } catch { /* ignore */ }
}

async function openEventStream(credential, signal) {
  const selected = await routeFor(credential, signal);
  const headers = {
    Authorization: 'Bearer ' + credential,
    'X-Vigil-Route': selected.startsWith('https:') ? 'serve' : 'loopback',
    [ADAPTER_VERSION_HEADER]: VIGIL_VERSION,
    [CATALOG_REVISION_HEADER]: CATALOG_REVISION,
  };
  const url = selected + '/api/companion/events';
  if (selected.startsWith('https:')) {
    return serveRequest(url, { method: 'GET', headers, signal });
  }
  const response = await fetch(url, { method: 'GET', headers, redirect: 'error', signal });
  return { ok: response.ok, status: response.status, body: response.body };
}

let eventWatchAbort;
let eventWatchStarted = false;
let stdioClosed = false;

function stopEventWatch() {
  activeAck?.abort();
  if (eventWatchAbort) eventWatchAbort.abort();
  eventWatchAbort = undefined;
  eventWatchStarted = false;
}

function startEventWatch() {
  if (cli || claimMode || doctorMode || upgradeMode || stdioClosed || eventWatchStarted) return;
  eventWatchStarted = true;
  const controller = new AbortController();
  eventWatchAbort = controller;
  void watchEventsLoop(controller.signal)
    .catch(err => {
      if (!controller.signal.aborted) {
        console.error('[vigil] 应急事件推送循环异常：' + formatErrorReason(err));
      }
    })
    .finally(() => {
      if (eventWatchAbort === controller) {
        eventWatchAbort = undefined;
        eventWatchStarted = false;
      }
    });
}

async function watchEventsLoop(signal) {
  let failures = 0;
  let lastLogged = '';
  const logFailure = reason => {
    const safeReason = scrubSecrets(reason);
    if (safeReason === lastLogged) return;
    lastLogged = safeReason;
    console.error(`[vigil] 应急事件推送暂时不可用（${safeReason}），将继续重试。`);
  };
  while (!signal.aborted && !heartbeatStopped) {
    try {
      refreshTokenFromFile();
    } catch (err) {
      logFailure(formatErrorReason(err));
      setStreamState('disconnected', formatErrorReason(err));
      await waitOrAbort(2000, signal);
      continue;
    }
    if (!token) {
      if (valid(profileKey)) {
        try {
          if (await adoptRecovery(COMPANION_HEARTBEAT_TIMEOUT_MS, signal)) {
            startPresenceHeartbeat();
          }
        } catch (err) {
          if (!signal.aborted && ![401, 403, 404].includes(err?.status)) {
            logFailure(formatErrorReason(err));
            setStreamState('disconnected', formatErrorReason(err));
            await waitOrAbort(3000, signal);
            continue;
          }
        }
      }
      if (signal.aborted || heartbeatStopped) break;
      if (!token) {
        setStreamState('disconnected', '尚未配对');
        await waitOrAbort(2000, signal);
        continue;
      }
    }
    const credential = token;
    const connection = new AbortController();
    const onOuterAbort = () => connection.abort(signal.reason);
    signal.addEventListener('abort', onOuterAbort, { once: true });
    let connectTimer = setTimeout(() => connection.abort(new Error('事件流连接超时')), 10_000);
    connectTimer.unref?.();
    let idleTimer;
    let staleTimer;
    let lastChunkAt = 0;
    const bumpIdle = () => {
      lastChunkAt = Date.now();
      if (headless && currentStreamState === 'stale') {
        setStreamState('connected', '');
      }
      clearTimeout(idleTimer);
      idleTimer = setTimeout(
        () => connection.abort(new Error('事件流空闲超时')),
        COMPANION_EVENT_IDLE_TIMEOUT_MS,
      );
      idleTimer.unref?.();
    };
    try {
      const response = await openEventStream(credential, connection.signal);
      clearTimeout(connectTimer);
      connectTimer = undefined;
      if (response.status === 401 && valid(profileKey) && credential !== profileKey) {
        switchToken(profileKey);
        startPresenceHeartbeat();
        destroyResponseBody(response.body);
        continue;
      }
      if (!response.ok) {
        const { message: detail } = await readHttpError(response);
        destroyResponseBody(response.body);
        if (signal.aborted || heartbeatStopped) break;
        const reason = detail ? `${detail} (HTTP ${response.status})` : `HTTP ${response.status}`;
        logFailure(reason);
        setStreamState(response.status === 403 ? 'disabled' : 'disconnected', reason);
        failures = Math.min(failures + 1, 6);
        const delay = response.status === 403 || response.status === 404
          ? 30_000
          : Math.min(1000 * 2 ** Math.max(0, failures - 1), 30_000);
        await waitOrAbort(delay, signal);
        continue;
      }
      if (signal.aborted || heartbeatStopped) {
        destroyResponseBody(response.body);
        break;
      }
      failures = 0;
      lastLogged = '';
      lastChunkAt = Date.now();
      setStreamState('connected', '');
      bumpIdle();
      if (headless) {
        staleTimer = setInterval(() => {
          if (currentStreamState === 'connected' && Date.now() - lastChunkAt > COMPANION_EVENT_PING_MS * 2) {
            setStreamState('stale', '事件流超过预期未收到心跳');
          }
        }, 10_000);
        staleTimer.unref?.();
      }
      let lastPingWrite = 0;
      const parser = createSseParser((eventName, data) => {
        if (headless) dispatchHeadlessEvent(eventName, data);
        else if (eventName === 'emergency' && notifyTools) notifyEmergencyEvent(data);
        else if (eventName === 'catalog') {
          if (discovering) refreshAfterDiscovery = true;
          else void refreshTools();
        }
      }, () => {
        const now = Date.now();
        if (!headless || signal.aborted || heartbeatStopped || now - lastPingWrite < COMPANION_EVENT_PING_MS) return;
        lastPingWrite = now;
        persistEmergencyState(state => { state.lastPingAt = now; });
      });
      const body = response.body;
      const reader = typeof body?.getReader === 'function' ? body.getReader() : null;
      let streamReason = '连接已断开';
      try {
        if (reader) {
          while (true) {
            const { done, value } = await reader.read();
            if (done || signal.aborted || heartbeatStopped) break;
            bumpIdle();
            parser.push(value);
          }
        } else {
          for await (const chunk of body) {
            if (signal.aborted || heartbeatStopped) break;
            bumpIdle();
            parser.push(chunk);
          }
        }
      } catch (err) {
        if (!signal.aborted) streamReason = formatErrorReason(err);
      } finally {
        try { if (reader) await reader.cancel(); } catch { /* ignore */ }
        destroyResponseBody(body);
      }
      if (signal.aborted || heartbeatStopped) break;
      failures = Math.min(failures + 1, 6);
      logFailure(streamReason);
      setStreamState('disconnected', streamReason);
      await waitOrAbort(Math.min(1000 * 2 ** Math.max(0, failures - 1), 30_000), signal);
    } catch (err) {
      if (signal.aborted || heartbeatStopped) break;
      const reason = formatErrorReason(err);
      logFailure(reason);
      setStreamState('disconnected', reason);
      failures = Math.min(failures + 1, 6);
      await waitOrAbort(Math.min(1000 * 2 ** Math.max(0, failures - 1), 30_000), signal);
    } finally {
      clearTimeout(connectTimer);
      clearTimeout(idleTimer);
      clearInterval(staleTimer);
      signal.removeEventListener('abort', onOuterAbort);
    }
  }
}

let notifyTools = false;
const subscriptions = new Set();
function subscribe(id) {
  if (stdioClosed || subscriptions.size >= COMPANION_EVENT_MAX_STREAMS ||
      subscriptions.has(id) || process.stdout.writableNeedDrain) {
    throw Error('工具订阅已满、编号重复或连接不可用');
  }
  writeJsonLine(toolNotice(id,'ack'));
  subscriptions.add(id);
  revision ??= 'pending';
  // Modern tools-only subscriptions may not use the legacy initialize exchange.
  startEventWatch();
}
let availableTools = adapterTools;
let availableInstructions = instructionsFor(adapterTools, instructions);
const LOCAL_ATTACHMENT_FETCH_TOOL = {
  name: 'vigil_attachment_fetch',
  description: '一键拉取目标附件并保存到助手本机安全目录（~/.vigil-companion/attachments/<goalId>/<文件名>），直接返回本机文件路径、字节数与 SHA-256 摘要，方便后续用本机工具自由读取、看图或分析（不占用对话 Base64 上下文）。单文件上限 16 MiB。',
  inputSchema: {
    type: 'object',
    required: ['id', 'goalId', 'attachmentId', 'baseRevision'],
    additionalProperties: false,
    properties: {
      id: { type: 'string', pattern: '^[a-zA-Z0-9_-]{4,80}$', description: '唯一请求编号（4–80 位字母、数字、下划线或连字符）。' },
      goalId: { type: 'string', minLength: 1, description: '目标编号' },
      attachmentId: { type: 'string', minLength: 1, description: '附件编号（来自目标列表 attachments 或 vigil_attachment_list）' },
      baseRevision: { type: 'string', minLength: 1, description: '附件当前版本 revision' },
      name: { type: 'string', minLength: 1, maxLength: 200, description: '可选：附件原文件名（用于保留扩展名，自动过滤路径字符）。' },
    },
  },
};

const LOCAL_ATTACHMENT_PUT_TOOL = {
  name: 'vigil_attachment_put',
  description: '一键将助手本机文件分片上传并提交为目标附件（不占用对话 Base64 上下文）。支持新建附件（传可选 name，省略取文件名）或更新已有附件（成对传 attachmentId 与 baseRevision）。仅接受本机绝对路径的普通文件（拒绝符号链接），单文件上限 16 MiB。',
  inputSchema: {
    type: 'object',
    required: ['id', 'goalId', 'filePath'],
    additionalProperties: false,
    properties: {
      id: { type: 'string', pattern: '^[a-zA-Z0-9_-]{4,80}$', description: '唯一请求编号（4–80 位字母、数字、下划线或连字符）。' },
      goalId: { type: 'string', minLength: 1, description: '目标编号' },
      filePath: { type: 'string', minLength: 1, description: '待上传本机文件的绝对路径（仅普通文件，不能为符号链接，上限 16 MiB）。' },
      name: { type: 'string', minLength: 1, maxLength: 200, description: '可选：新建附件时的目标文件名（省略时取 filePath 文件名并安全过滤；不可与 attachmentId/baseRevision 同传）。' },
      attachmentId: { type: 'string', minLength: 1, description: '可选：更新已有附件时的附件编号（须与 baseRevision 成对提供，不可与 name 同传）。' },
      baseRevision: { type: 'string', minLength: 1, description: '可选：更新已有附件时的当前版本 revision（须与 attachmentId 成对提供，不可与 name 同传）。' },
    },
  },
};

function withLocalAdapterTools(tools) {
  if (!Array.isArray(tools)) return tools;
  const next = [...tools];
  if (next.some(t => t.name === 'vigil_attachment_read') && !next.some(t => t.name === 'vigil_attachment_fetch')) {
    next.push(LOCAL_ATTACHMENT_FETCH_TOOL);
  }
  if (
    next.some(t => t.name === 'vigil_attachment_write') &&
    next.some(t => t.name === 'vigil_attachment_commit') &&
    !next.some(t => t.name === 'vigil_attachment_put')
  ) {
    next.push(LOCAL_ATTACHMENT_PUT_TOOL);
  }
  return next;
}

function safePathSegment(raw, fallback) {
  const cleaned = path.basename(String(raw || ''))
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*]+/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 120);
  return cleaned || fallback;
}

function attachmentsDownloadRoot() {
  const explicit = String(process.env.VIGIL_COMPANION_ATTACHMENTS_DIR || '').trim();
  if (explicit && path.isAbsolute(explicit) && !hasUnexpandedHome(explicit) && !explicit.includes('\0')) {
    return path.resolve(explicit);
  }
  if (profileDirEnv && path.isAbsolute(profileDirEnv) && !hasUnexpandedHome(profileDirEnv)) {
    return path.join(path.dirname(path.resolve(profileDirEnv)), 'attachments');
  }
  return path.join(os.homedir(), '.vigil-companion', 'attachments');
}

async function sendGoalRequestAndWait(credential, payload, fallbackError) {
  let reply = (await post('', credential, { ...payload, waitMs: 8000 })).result;
  let polls = 0;
  while (reply && (reply.status === 'accepted' || reply.status === 'pending') && polls < 4) {
    polls++;
    reply = (await post('', credential, {
      action: 'vigil_goal_receipt',
      id: payload.id,
      waitMs: 5000,
    })).result;
  }
  if (!reply || reply.status !== 'synced' || !reply.result) {
    throw new Error(reply?.error || fallbackError);
  }
  return reply.result;
}

async function fetchAttachmentToDisk(credential, input) {
  const { id, goalId, attachmentId, baseRevision, name: rawName } = input;
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{4,80}$/.test(id)) throw new Error('请求编号无效');
  if (typeof goalId !== 'string' || !goalId.trim() || typeof attachmentId !== 'string' || !attachmentId.trim() || typeof baseRevision !== 'string' || !baseRevision.trim()) {
    throw new Error('缺少 goalId、attachmentId 或 baseRevision');
  }
  const rootDir = attachmentsDownloadRoot();
  const safeGoal = safePathSegment(goalId, crypto.createHash('sha256').update(goalId).digest('hex').slice(0, 12));
  const safeName = safePathSegment(rawName || attachmentId, safePathSegment(attachmentId, 'attachment'));
  const targetDir = path.resolve(rootDir, safeGoal);
  const destPath = path.resolve(targetDir, safeName);
  if (!destPath.startsWith(targetDir + path.sep)) throw new Error('目标文件路径无效');

  const chunks = [];
  let totalBytes = 0;
  let offset = 0;
  let eof = false;
  const maxChunks = Math.ceil(GOAL_ATTACHMENT_FETCH_MAX_BYTES / ATTACHMENT_CHUNK_BYTES) + 16;
  for (let i = 0; i < maxChunks && !eof; i++) {
    const chunkId = `${id.slice(0, 60)}-c${i}`;
    const readResult = await sendGoalRequestAndWait(credential, {
      action: 'vigil_attachment_read',
      id: chunkId,
      goalId,
      attachmentId,
      baseRevision,
      offset,
    }, '读取附件分片失败');
    const data = readResult.data;
    if (typeof data === 'string' && data.length > 0) {
      const buf = Buffer.from(data, 'base64');
      totalBytes += buf.length;
      if (totalBytes > GOAL_ATTACHMENT_FETCH_MAX_BYTES) {
        throw new Error(`附件大小超过上限（${GOAL_ATTACHMENT_FETCH_MAX_BYTES} 字节）`);
      }
      chunks.push(buf);
    }
    eof = readResult.eof === true;
    const nextOffset = Number(readResult.offset);
    if (!eof) {
      if (!Number.isSafeInteger(nextOffset) || nextOffset <= offset) {
        throw new Error('附件分片偏移量异常');
      }
      offset = nextOffset;
    }
  }
  if (!eof) throw new Error('附件分片数超出上限');

  if (typeof process.getuid === 'function') {
    let probe = targetDir;
    while (!fs.existsSync(probe)) {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    const preCheck = checkSafeDirs(probe, '附件下载目录');
    if (!preCheck.ok) throw new Error(preCheck.error);
  }
  fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  const postCheck = checkSafeDirs(targetDir, '附件下载目录');
  if (!postCheck.ok) throw new Error(postCheck.error);

  const fullBuffer = Buffer.concat(chunks);
  const sha256 = crypto.createHash('sha256').update(fullBuffer).digest('hex');
  const tmp = path.join(targetDir, `.${safeName}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    fs.writeFileSync(tmp, fullBuffer, { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, destPath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
  return {
    ok: true,
    path: destPath,
    name: safeName,
    goalId,
    attachmentId,
    revision: baseRevision,
    size: fullBuffer.length,
    sha256,
  };
}

async function putAttachmentFromDisk(credential, input) {
  const { id, goalId, filePath, name: rawName, attachmentId, baseRevision } = input;
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{4,80}$/.test(id)) throw new Error('请求编号无效');
  if (typeof goalId !== 'string' || !goalId.trim()) throw new Error('缺少 goalId');
  if (typeof filePath !== 'string' || !filePath.trim()) throw new Error('缺少 filePath');
  if (filePath.includes('\0')) throw new Error('文件路径包含非法字符');
  if (hasUnexpandedHome(filePath)) throw new Error('文件路径包含未展开的 $HOME');
  if (!path.isAbsolute(filePath)) throw new Error('文件路径必须为本机绝对路径');

  const hasName = rawName !== undefined;
  const hasAttachmentId = attachmentId !== undefined;
  const hasBaseRevision = baseRevision !== undefined;
  const isUpdate = hasAttachmentId || hasBaseRevision;
  if (isUpdate) {
    if (hasName) throw new Error('更新已有附件时不能同时传入 name');
    if (typeof attachmentId !== 'string' || !attachmentId.trim() || typeof baseRevision !== 'string' || !baseRevision.trim()) {
      throw new Error('更新已有附件时必须成对提供 attachmentId 和 baseRevision');
    }
  } else if (hasName && (typeof rawName !== 'string' || !rawName.trim() || rawName.length > 200)) {
    throw new Error('附件文件名无效');
  }

  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch (err) {
    throw new Error(`无法访问待上传文件（${formatErrorReason(err)}）`);
  }
  if (stat.isSymbolicLink()) throw new Error('待上传文件不能是符号链接');
  if (!stat.isFile()) throw new Error('待上传路径必须是普通文件');
  if (stat.size > GOAL_ATTACHMENT_FETCH_MAX_BYTES) {
    throw new Error(`待上传文件大小超过上限（${GOAL_ATTACHMENT_FETCH_MAX_BYTES} 字节）`);
  }

  const fullBuffer = fs.readFileSync(filePath);
  if (fullBuffer.length > GOAL_ATTACHMENT_FETCH_MAX_BYTES) {
    throw new Error(`待上传文件大小超过上限（${GOAL_ATTACHMENT_FETCH_MAX_BYTES} 字节）`);
  }
  const size = fullBuffer.length;
  const sha256 = crypto.createHash('sha256').update(fullBuffer).digest('hex');
  const targetName = isUpdate
    ? safePathSegment(path.basename(filePath), attachmentId)
    : safePathSegment(rawName || path.basename(filePath), 'attachment');

  const chunkCount = Math.max(1, Math.ceil(size / ATTACHMENT_CHUNK_BYTES));
  let transferId = '';
  let offset = 0;
  for (let i = 0; i < chunkCount; i++) {
    const start = i * ATTACHMENT_CHUNK_BYTES;
    const slice = fullBuffer.subarray(start, Math.min(start + ATTACHMENT_CHUNK_BYTES, size));
    const chunkId = `${id.slice(0, 60)}-w${i}`;
    const writePayload = i === 0
      ? {
          action: 'vigil_attachment_write',
          id: chunkId,
          goalId,
          offset: 0,
          ...(isUpdate ? { attachmentId, baseRevision } : { name: targetName }),
          data: slice.toString('base64'),
        }
      : {
          action: 'vigil_attachment_write',
          id: chunkId,
          goalId,
          transferId,
          offset,
          data: slice.toString('base64'),
        };
    const writeResult = await sendGoalRequestAndWait(credential, writePayload, '上传附件分片失败');
    if (i === 0) {
      if (typeof writeResult.transferId !== 'string' || !writeResult.transferId.trim()) {
        throw new Error('上传首片未返回有效的 transferId');
      }
      transferId = writeResult.transferId;
    }
    if (i + 1 < chunkCount) {
      const expectedNextOffset = start + slice.length;
      const nextOffset = Number(writeResult.offset);
      if (!Number.isSafeInteger(nextOffset) || nextOffset !== expectedNextOffset) {
        throw new Error('附件上传分片偏移量异常');
      }
      offset = nextOffset;
    }
  }

  const commitId = `${id.slice(0, 60)}-cm`;
  const commitResult = await sendGoalRequestAndWait(credential, {
    action: 'vigil_attachment_commit',
    id: commitId,
    goalId,
    transferId,
    ...(isUpdate ? { attachmentId, baseRevision } : {}),
  }, '提交附件失败');

  const finalAttachmentId = (typeof commitResult.attachmentId === 'string' && commitResult.attachmentId)
    || (typeof commitResult.id === 'string' && commitResult.id)
    || (isUpdate ? attachmentId : '');
  const finalRevision = (typeof commitResult.revision === 'string' && commitResult.revision)
    || (typeof commitResult.baseRevision === 'string' && commitResult.baseRevision)
    || '';
  const finalName = (typeof commitResult.name === 'string' && commitResult.name) || targetName;

  return {
    ok: true,
    goalId,
    path: path.resolve(filePath),
    name: finalName,
    attachmentId: finalAttachmentId,
    revision: finalRevision,
    size,
    sha256,
  };
}
let revision;
let discovering;
let refreshAfterDiscovery = false;
function refreshTools() {
  if (!token) {
    availableTools = catalogFor({});
    availableInstructions = instructionsFor(availableTools, instructions);
    return Promise.resolve(availableTools);
  }
  if (discovering) return discovering;
  const credential = token;
  discovering = (async () => {
    try {
      const { result, tokenEpoch: responseEpoch } = await post('', credential, {action:'discover'}, {
        signal:stdioSignal,
      });
      if (responseEpoch !== tokenEpoch || stdioSignal?.aborted) {
        const unpaired = catalogFor({});
        availableInstructions = instructionsFor(unpaired, instructions);
        return unpaired;
      }
      availableTools = withLocalAdapterTools(resolveRemoteTools(result));
      checkServerVersionMismatch(result);
      availableInstructions = withUpgradeInstruction(resolveRemoteInstructions(result, availableTools, instructions));
      const next = JSON.stringify([result?.catalogRevision,result?.accessRevision,availableTools.map(t=>t.name)]);
      if ((notifyTools || subscriptions.size) && revision !== undefined && revision !== next) {
        if (process.stdout.writableNeedDrain) return availableTools;
        if (notifyTools) writeJsonLine({jsonrpc:'2.0',method:'notifications/tools/list_changed'});
        for (const id of subscriptions) writeJsonLine(toolNotice(id,'change'));
      }
      revision = next;
    } catch (err) {
      // Older servers may not implement discovery (400/404). Keep the last known
      // catalog across transient transport/5xx errors, and never infer privileges.
      if ([401,403].includes(err?.status)) {
        availableTools = catalogFor({});
        availableInstructions = instructionsFor(availableTools, instructions);
      } else if ([400,404].includes(err?.status) || revision === undefined) {
        availableTools = adapterTools;
        availableInstructions = instructionsFor(availableTools, instructions);
      }
    }
    return availableTools;
  })().finally(() => {
    discovering = undefined;
    // The in-flight response can predate a catalog change. Coalesce concurrent
    // notifications into a single follow-up discovery.
    if (refreshAfterDiscovery && !stdioClosed && !heartbeatStopped) {
      refreshAfterDiscovery = false;
      void refreshTools();
    }
  });
  return discovering;
}

const ACTION_NAME_RE = /^[a-z][a-z0-9_]{1,63}$/;

async function execute(tool, rawInput) {
  const input = rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? rawInput : null;
  rejectRemovedGoalAction(input?.action);
  if (tool !== 'vigil_request' || !input || typeof input.action !== 'string' || !ACTION_NAME_RE.test(input.action))
    throw new Error('不支持此操作，请检查 vigil_request 参数。');
  const localFetch = input.action === 'vigil_attachment_fetch';
  const localPut = input.action === 'vigil_attachment_put';
  refreshTokenFromFile();
  if (input.action === 'discover' && !token) {
    if (valid(profileKey)) {
      try {
        if (await adoptRecovery()) startPresenceHeartbeat();
      } catch (err) {
        if (![401, 403, 404].includes(err?.status)) throw err;
      }
    }
    if (!token) return {result:{tools:catalogFor({})}};
  }
  if (!token) {
    pairing ??= (async () => {
      if (valid(profileKey)) {
        try {
          if (await adoptRecovery()) {
            startPresenceHeartbeat();
            return undefined;
          }
        } catch (err) {
          if (![401, 403, 404].includes(err?.status)) throw err;
        }
      }
      return checkPairing();
    })().finally(() => {
      pairing = undefined;
    });
    const result = await pairing;
    if (result) return result;
  }
  const credential = token;
  if (localFetch) {
    return { result: await fetchAttachmentToDisk(credential, input) };
  }
  if (localPut) {
    return { result: await putAttachmentFromDisk(credential, input) };
  }
  if (input.action === 'discover') {
    const { result } = await post('', credential, { action: 'discover' });
    if (result && typeof result === 'object') {
      const upgrade = checkServerVersionMismatch(result);
      return {
        result: {
          ...result,
          tools: withLocalAdapterTools(resolveRemoteTools(result)),
          ...(upgrade && !result.adapterUpgrade ? { adapterUpgrade: upgrade } : {}),
        },
      };
    }
    return { result };
  }
  if (input.action === 'pair') {
    const reply = await post('/pair', credential, {
      action: 'status',
      adapterVersion: VIGIL_VERSION,
      catalogRevision: CATALOG_REVISION,
    });
    const upgrade = checkServerVersionMismatch(reply);
    const { status, name, selected } = reply;
    return {
      status,
      name,
      ...(candidate ? { candidate } : {}),
      ...(routes.length > 1 ? { route: selected } : {}),
      ...(upgrade ? { adapterUpgrade: upgrade } : {}),
    };
  }
  // Forward all remote operations verbatim so the desktop/server remains the single source of truth
  // for tool availability, schema validation, and authorization.
  const { result } = await post('', credential, input);
  const upgrade = checkServerVersionMismatch(result);
  if (upgrade && result && typeof result === 'object' && !Array.isArray(result) && !result.adapterUpgrade) {
    return { result: { ...result, adapterUpgrade: upgrade } };
  }
  return { result };
}

async function runDoctor() {
  const checks = [];
  const add = (name, status, detail) => checks.push({ name, status, detail: scrubSecrets(detail) });

  // 1. Node & runtime
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major > 20 || (major === 20 && minor >= 8)) {
    add('node', 'ok', `Node ${process.versions.node}`);
  } else {
    add('node', 'error', `Node ${process.versions.node} 过低，需要 >= 20.8`);
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const systemdManaged = Boolean(process.env.INVOCATION_ID || process.env.JOURNAL_STREAM);
  add(
    'runtime',
    systemdManaged ? 'ok' : 'warn',
    systemdManaged ? `systemd 托管 (uid=${uid ?? 'n/a'})` : `未检测到 systemd 托管 (uid=${uid ?? 'n/a'})`,
  );

  // 2. Server URL & routes
  if (!base) {
    add('serverUrl', 'error', '缺少 VIGIL_SERVER_URL');
  } else if (hasUnexpandedHome(base) || routes.some(hasUnexpandedHome)) {
    add('serverUrl', 'error', 'VIGIL_SERVER_URL 或路由包含未展开的 $HOME');
  } else if (!routesOk) {
    add('serverUrl', 'error', 'VIGIL_SERVER_URL 或路由格式无效');
  } else {
    add('serverUrl', 'ok', `已配置 ${routes.length} 条路由`);
  }

  // 3. Profile directory
  if (profileDirEnv) {
    if (hasUnexpandedHome(profileDirEnv)) {
      add('profileDir', 'error', 'VIGIL_COMPANION_PROFILE_DIR 包含未展开的 $HOME');
    } else if (!path.isAbsolute(profileDirEnv)) {
      add('profileDir', 'error', 'VIGIL_COMPANION_PROFILE_DIR 必须为绝对路径');
    } else {
      try {
        const stat = fs.lstatSync(profileDirEnv);
        if (!stat.isDirectory() || stat.isSymbolicLink()) {
          add('profileDir', 'error', 'VIGIL_COMPANION_PROFILE_DIR 不是有效目录');
        } else {
          fs.accessSync(profileDirEnv, fs.constants.W_OK);
          add('profileDir', 'ok', '目录可写');
        }
      } catch (err) {
        if (err?.code === 'ENOENT') {
          try {
            fs.accessSync(path.dirname(profileDirEnv), fs.constants.W_OK);
            add('profileDir', 'warn', '目录尚不存在，但父目录可写');
          } catch (parentErr) {
            add('profileDir', 'error', `目录不存在且父目录不可写（${formatErrorReason(parentErr)}）`);
          }
        } else {
          add('profileDir', 'error', `目录不可写（${formatErrorReason(err)}）`);
        }
      }
    }
  } else {
    add('profileDir', 'ok', '未配置独立配置目录');
  }

  // 4. Proxy config (never echo URL or credentials)
  if (proxyFileEnv && hasUnexpandedHome(proxyFileEnv)) {
    add('proxy', 'error', 'VIGIL_PROXY_FILE 包含未展开的 $HOME');
  } else if (proxyInitError) {
    add('proxy', 'error', `代理配置无效（${proxyInitError}）`);
  } else if (proxyFileCache?.parsed?.hasAuth || explicitProxy?.hasAuth) {
    add('proxy', 'warn', '代理配置含认证信息，可能轮换过期，建议改用无认证固定入口');
  } else if (proxyFileEnv || explicitProxyRaw) {
    add('proxy', 'ok', '代理配置格式有效（无认证信息）');
  } else {
    add('proxy', 'ok', '未配置显式代理');
  }

  // 5. Credentials (presence & format only)
  if (tokenConflict) {
    add('credentials', 'error', '不要同时设置 VIGIL_COMPANION_TOKEN 与 VIGIL_COMPANION_TOKEN_FILE');
  } else if (tokenFileEnv && hasUnexpandedHome(tokenFileEnv)) {
    add('credentials', 'error', 'VIGIL_COMPANION_TOKEN_FILE 包含未展开的 $HOME');
  } else if (tokenFileError) {
    add('credentials', 'error', `无法读取 VIGIL_COMPANION_TOKEN_FILE（${tokenFileError}）`);
  } else if (!profileOk) {
    add('credentials', 'error', 'VIGIL_COMPANION_PROFILE_KEY 格式无效');
  } else if (!sourceOk) {
    add('credentials', 'error', '缺少有效配对凭证、一次性邀请或可恢复配置');
  } else {
    const parts = [];
    if (token) parts.push(tokenFileEnv ? 'tokenFile' : 'token');
    if (valid(profileKey)) parts.push('profileKey');
    if (invitation) parts.push('invite');
    add('credentials', 'ok', `凭证可用（${parts.join('+') || 'joining'}）`);
  }

  // 6. Emergency state file (read-only)
  let stateSummary = null;
  if (explicitStateFile && hasUnexpandedHome(explicitStateFile)) {
    add('emergencyState', 'error', 'VIGIL_EMERGENCY_STATE_FILE 包含未展开的 $HOME');
  } else if (explicitStateFile && !path.isAbsolute(explicitStateFile)) {
    add('emergencyState', 'error', 'VIGIL_EMERGENCY_STATE_FILE 必须为绝对路径');
  } else if (emergencyStateFile) {
    const read = readEmergencyStateFromDisk(emergencyStateFile);
    if (read.parseError) {
      add('emergencyState', 'error', `应急状态文件无法解析（${read.parseError}）`);
    } else if (!read.exists) {
      add('emergencyState', 'warn', '应急状态文件尚未生成');
    } else {
      stateSummary = { streamState: read.state.streamState, updatedAt: read.state.updatedAt };
      add('emergencyState', 'ok', `streamState=${read.state.streamState}, updatedAt=${read.state.updatedAt}`);
    }
  } else {
    add('emergencyState', 'warn', '未配置 VIGIL_EMERGENCY_STATE_FILE');
  }

  // 7. Emergency hook validation
  if (emergencyHookEnv) {
    const hookCheck = validateHookPath(emergencyHookEnv);
    if (hookCheck.ok) add('emergencyHook', 'ok', '钩子路径与权限校验通过');
    else add('emergencyHook', 'error', hookCheck.error);
  } else {
    add('emergencyHook', 'ok', '未配置 VIGIL_EMERGENCY_HOOK');
  }

  // 8. Reachability & adapter version probe (short timeout, read-only status check)
  let adapterUpgrade = null;
  const probeCredential = valid(token) ? token : (valid(profileKey) ? profileKey : '');
  if (!routesOk || hasUnexpandedHome(base)) {
    add('connectivity', 'error', '因 VIGIL_SERVER_URL 无效，跳过连通性探测');
  } else if (!probeCredential) {
    add('connectivity', 'warn', '尚无已配对凭证，跳过连通性探测');
  } else {
    try {
      const reply = await post('/pair', probeCredential, {
        action: 'status',
        adapterVersion: VIGIL_VERSION,
        catalogRevision: CATALOG_REVISION,
      }, { timeout: COMPANION_HEARTBEAT_TIMEOUT_MS });
      add('connectivity', 'ok', `服务端可达（status=${reply.status || 'ok'}）`);
      adapterUpgrade = checkServerVersionMismatch(reply);
      if (adapterUpgrade) {
        add('adapterVersion', 'warn', adapterUpgrade.message);
      } else {
        add('adapterVersion', 'ok', `适配器 v${VIGIL_VERSION}（${CATALOG_REVISION}）与服务端一致`);
      }
    } catch (err) {
      add('connectivity', 'error', `服务端不可达或鉴权失败（${formatErrorReason(err)}）`);
    }
  }

  const ok = !checks.some(c => c.status === 'error');
  const warnings = checks.filter(c => c.status === 'warn').map(c => `${c.name}: ${c.detail}`);
  process.stdout.write(JSON.stringify({
    ok,
    adapterVersion: VIGIL_VERSION,
    catalogRevision: CATALOG_REVISION,
    ...(adapterUpgrade ? { adapterUpgrade } : {}),
    checks,
    warnings,
    emergencyState: stateSummary,
  }) + '\n');
  process.exitCode = ok ? 0 : 1;
}

async function getAdapterBytes(baseUrl, filePath, credential, timeout = 15000) {
  const request = baseUrl.startsWith('https:') ? serveRequest : fetch;
  const combined = requestSignal(timeout);
  try {
    const response = await request(baseUrl + '/api/companion/adapter/' + filePath, {
      method: 'GET',
      redirect: 'error',
      signal: combined.signal,
      headers: {
        Authorization: 'Bearer ' + credential,
        'X-Vigil-Route': baseUrl.startsWith('https:') ? 'serve' : 'loopback',
      },
    });
    if (!response.ok) {
      const { message: detail } = await readHttpError(response);
      const error = new Error(detail || `下载适配器文件失败 (${response.status})`);
      error.status = response.status;
      throw error;
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      if ((size += chunk.length) > 1024 * 1024) throw new Error('适配器文件过大');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  } finally {
    combined.dispose();
  }
}

async function runUpgrade() {
  refreshTokenFromFile();
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const check = checkSafeDirs(dir);
  if (!check.ok) throw new Error(check.error);
  // Probe each credential independently. Never send a bearer to an unverified route.
  const credentials = [...new Set([token, profileKey].filter(valid))];
  if (!credentials.length) throw new Error('没有可用的配对凭证，无法升级。');
  for (const credential of credentials) {
    let targetBase;
    try { targetBase = await selectRoute(credential); }
    catch (error) {
      if (credential !== credentials.at(-1) && error.status === 401) continue;
      throw error;
    }
    const result = await installAdapter(dir, file => getAdapterBytes(targetBase, file, credential));
    process.stdout.write(JSON.stringify({ ...result, fromVersion: VIGIL_VERSION }) + '\n');
    return;
  }
}

if (doctorMode) {
  void runDoctor().catch(err => {
    const error = scrubSecrets(formatErrorReason(err));
    process.stdout.write(JSON.stringify({ ok: false, checks: [{ name: 'doctor', status: 'error', detail: error }], warnings: [] }) + '\n');
    process.exitCode = 1;
  });
} else if (upgradeMode) {
  void runUpgrade().catch(err => {
    const error = scrubSecrets(formatErrorReason(err));
    process.stdout.write(JSON.stringify({ ok: false, error }) + '\n');
    process.exitCode = 1;
  });
} else if (cli) {
  (async () => {
    try {
      const input = JSON.parse(process.argv[callIndex + 1] || '');
      const result = await execute('vigil_request', input);
      process.stdout.write(JSON.stringify({ ok: true, ...result }) + '\n');
    } catch (err) {
      process.stdout.write(JSON.stringify({
        ok: false,
        error: scrubSecrets(err instanceof Error ? err.message : String(err)),
        ...(err?.details ? { details: err.details } : {}),
      }) + '\n');
      process.exitCode = 1;
    }
  })();
} else if (claimMode) {
  (async () => {
    try {
      await runClaim();
    } catch (err) {
      console.error('[vigil] 配对申请失败：' + formatErrorReason(err));
      process.exitCode = 1;
    }
  })();
} else if (headless) {
  if (!process.env.INVOCATION_ID && !process.env.JOURNAL_STREAM) {
    console.error('[vigil] 提示：当前心跳进程未由 systemd 托管；在易换代 VM 上建议通过 install-service.sh 与外部看门狗保障自动恢复。');
  }
  if (emergencyHookEnv) {
    const hookCheck = validateHookPath(emergencyHookEnv);
    if (!hookCheck.ok) {
      console.error(`[vigil] 警告：VIGIL_EMERGENCY_HOOK 校验未通过（${scrubSecrets(hookCheck.error)}），触发时将跳过执行。`);
    }
  }
  const stop = () => stopHeadless(0);
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  if (token) {
    startPresenceHeartbeat();
    startEventWatch();
  } else {
    startHeadlessPairing();
  }
} else {
  const lifecycle = new AbortController();
  stdioSignal = lifecycle.signal;
  if (token) startPresenceHeartbeat();
  else startRecoveryBootstrap();
  const stdio = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  stdio.on('line', async (line) => {
    let initialize = false;
    let tools = availableTools;
    try {
      const request = JSON.parse(line);
      if (request?.method === 'notifications/cancelled' && request.id === undefined && request.jsonrpc === '2.0') {
        subscriptions.delete(request.params?.requestId);
        if (!notifyTools && subscriptions.size === 0) stopEventWatch();
        return;
      }
      initialize = request?.method === 'initialize' && request?.id !== undefined;
      if (initialize || ['server/discover','tools/list'].includes(request?.method) ||
          (request?.method === 'tools/call' && (request.params?.name !== 'vigil_request' || (token && revision === undefined)))) {
        tools = await refreshTools();
      } else if (request?.method === 'tools/call' && !token) {
        tools = adapterTools;
        availableInstructions = instructionsFor(tools, instructions);
      }
    } catch { /* dispatch reports the parse error */ }
    const reply = await dispatchLine(line, execute, tools, availableInstructions, true, subscribe, { prebuiltInstructions: true });
    if (reply) {
      writeJsonLine(reply);
      if (initialize && reply.result && !reply.error) {
        notifyTools = true;
        revision ??= 'pending';
        if (latestAdapterUpgrade) applyAdapterUpgradeNotice(latestAdapterUpgrade);
        startEventWatch();
      }
    }
  });
  stdio.on('close', () => {
    stdioClosed = true;
    subscriptions.clear();
    lifecycle.abort();
    stopEventWatch();
  });
}
