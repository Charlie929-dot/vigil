// Standalone stdio client and optional headless heartbeat daemon.
// Never import the admin router, PA signer or a key store.
import { companionProfile } from './companion-profile.mjs';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import crypto from 'node:crypto';
import path from 'node:path';
import readline from 'node:readline';
import { adapterTools, instructions, dispatchLine } from './mcp-rpc.mjs';
import { COMPANION_HEARTBEAT_INTERVAL_MS } from './limits.js';

const {
  VIGIL_SERVER_URL: base,
  VIGIL_COMPANION_INVITE: invitation,
  VIGIL_COMPANION_NAME: name,
  VIGIL_COMPANION_PROFILE_KEY: profileKey,
} = process.env;
const joining = process.env.VIGIL_COMPANION_JOIN === '1';
const headless = process.argv.includes('--heartbeat');
const routes = [...new Set([base, ...(process.env.VIGIL_COMPANION_ROUTES || '').split(',').filter(Boolean)])];
let token = process.env.VIGIL_COMPANION_TOKEN;
const valid = (value) => typeof value === 'string' && /^[\w-]{43}$/.test(value);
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
// A restarted host may keep only the profile key; the encrypted token is restored from disk.
const sourceOk =
  sources === 1
    ? Boolean(token ? valid(token) : (joining || valid(invitation)) && name?.trim())
    : sources === 0 && Boolean(profileKey && name?.trim());
if (
  routes.length > 4 || !routes.every(allowed) ||
  (base.startsWith('https:') && routes.some(url => !url.startsWith('https:'))) ||
  !sourceOk
) {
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
  return {
    host: u.hostname.replace(/^\[|\]$/g, ''),
    port: Number(u.port || 3128),
    auth: u.username || u.password
      ? `Basic ${Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64')}`
      : '',
  };
}
const explicitProxyRaw = String(process.env.VIGIL_PROXY || '').trim();
const envProxyRaw = String(
  process.env.HTTPS_PROXY ?? process.env.https_proxy ?? process.env.HTTP_PROXY ?? process.env.http_proxy ?? '',
).trim();
const noProxyRaw = String(process.env.NO_PROXY ?? process.env.no_proxy ?? '').trim();
let explicitProxy;
let envProxy;
try {
  explicitProxy = explicitProxyRaw ? parseProxySpec(explicitProxyRaw) : null;
  envProxy = envProxyRaw ? parseProxySpec(envProxyRaw) : null;
} catch (err) {
  console.error(`代理配置无效：${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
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
function proxyForUrl(url) {
  if (!url.startsWith('https:')) return null;
  if (explicitProxy) return explicitProxy;
  if (!envProxy) return null;
  try {
    return bypassProxy(new URL(url).hostname) ? null : envProxy;
  } catch {
    return null;
  }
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
        return finish(new Error(`HTTP 代理拒绝隧道 (${status.slice(0, 80)})`));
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
    const body = options.body || '';
    req = http.request({
      hostname: u.hostname,
      port,
      path: `${u.pathname}${u.search}`,
      method: 'POST',
      headers: {
        ...options.headers,
        Host: u.host,
        'Content-Length': Buffer.byteLength(body),
        Connection: 'close',
      },
      createConnection: () => tlsSocket,
    }, response => {
      settled = true;
      cleanup();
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

function serveRequest(url, options) {
  const proxy = proxyForUrl(url);
  if (proxy) return proxyServeRequest(url, options, proxy);
  return new Promise((resolve, reject) => {
    const req = https.request(url, {
      method: 'POST', headers: options.headers, signal: options.signal, agent: false,
      lookup(host, _opts, done) {
        dns.lookup(host, { all: true }, (err, addresses) => {
          if (err) return done(err);
          const found = addresses.filter(({address, family}) => {
            const [a,b] = address.split('.').map(Number);
            return family === 4 ? a === 100 && b >= 64 && b <= 127
              : /^fd7a:115c:a1e0:/i.test(address);
          });
          if (!found.length) return done(new Error('Serve 地址未解析到 Tailscale 私网'));
          if (_opts.all) done(null, found);
          else done(null, found[0].address, found[0].family);
        });
      },
    }, response => resolve({ok:response.statusCode === 200, status:response.statusCode, body:response}));
    req.on('error', reject);
    req.end(options.body);
  });
}

async function send(base, route, credential, payload, timeout = 15000) {
  const request = base.startsWith('https:') ? serveRequest : fetch;
  const response = await request(base + '/api/companion' + route, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(timeout),
    headers: {
      Authorization: 'Bearer ' + credential,
      'Content-Type': 'application/json',
      'X-Vigil-Route': base.startsWith('https:') ? 'serve' : 'loopback',
    },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    if (response.body?.destroy) response.body.destroy();
    else await response.body?.cancel();
    if (response.status === 401 && payload.action === 'poll' && joining) {
      session = undefined;
      profile?.write({});
      const expired = new Error('主动申请已过期或关闭，请重新开放申请。');
      expired.fatal = true;
      throw expired;
    }
    const error = new Error('VIGIL 请求未成功 (' + response.status + ')，请检查配对或使用原编号查询。');
    error.status = response.status;
    throw error;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    if ((size += chunk.length) > 1024 * 1024) throw new Error('响应过大');
    chunks.push(chunk);
  }
  const data = JSON.parse(Buffer.concat(chunks).toString());
  if (!data.ok) throw new Error('未确认结果，请用原编号查询。');
  return data;
}

let selecting;
let current = base;
let candidate;
async function selectRoute(credential) {
  const hash = crypto.createHash('sha256').update(credential).digest('hex');
  const hint = crypto.createHash('sha256').update('route:' + hash).digest('base64url');
  const checks = routes.map(async url => {
    const nonce = crypto.randomBytes(32).toString('base64url');
    try {
      const reply = await send(url, '/pair', hint, { action:'probe', nonce }, 2000);
      const proof = crypto.createHmac('sha256', hash).update('route:' + nonce).digest('hex');
      return reply.proof === proof ? url : undefined;
    } catch { return undefined; }
  });
  for (const check of checks) {
    const url = await check;
    if (url) return url;
  }
  throw new Error('所有路径均未通过身份验证，请检查网络或配对。未发送操作。');
}

async function post(route, credential, payload) {
  if (token && routes.length > 1) {
    selecting ??= selectRoute(credential).finally(() => { selecting = undefined; });
    current = await selecting;
  }
  // Never replay a mutation after an ambiguous response.
  const selected = current;
  const data = await send(selected, route, credential, payload);
  if (route === '/pair' && (data.status === 'approved' || data.status === 'paired') &&
      process.env.VIGIL_COMPANION_DISCOVER === '1' && typeof data.serve === 'string' &&
      data.serve.startsWith('https:') && allowed(data.serve) && routes.length < 4 && !routes.includes(data.serve)) {
    candidate = data.serve;
  }
  return { ...data, selected };
}

let session;
let pairing;
let profile;
let presenceTimer;
let heartbeatStopped = false;
try {
  if (!token && profileKey) {
    const directory = process.env.VIGIL_COMPANION_PROFILE_DIR?.trim();
    profile = companionProfile(profileKey, base, name, directory ? path.resolve(directory) : undefined);
    const saved = profile.read();
    if (valid(saved.token)) token = saved.token;
    else if (valid(saved.session) && /^\d{6}$/.test(saved.code)) session = saved;
  }
} catch {
  console.error('无法恢复此助手的配对，请核对配置或撤销后重新配对。');
  process.exit(1);
}
async function checkPairing() {
  if (!session) {
    if (!joining && !invitation) {
      const error = new Error('尚未配对：请使用一次性邀请完成配对，或设置 VIGIL_COMPANION_TOKEN。');
      error.fatal = true;
      throw error;
    }
    session = joining
      ? await post('/pair', crypto.randomBytes(32).toString('base64url'), { action: 'join', name })
      : await post('/pair', invitation, { action: 'claim', name });
    if (!valid(session.session) || !/^\d{6}$/.test(session.code)) throw new Error('无效的配对响应');
    profile?.write({ session: session.session, code: session.code });
  } else {
    const next = await post('/pair', session.session, { action: 'poll' });
    if (next.status === 'approved' && valid(next.token)) {
      token = next.token;
      session = undefined;
      profile?.write({ token });
      startPresenceHeartbeat();
      return;
    }
    if (next.status !== 'pending') {
      session = undefined;
      profile?.write({});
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
let pairTimer;
function stopHeadless(code) {
  heartbeatStopped = true;
  if (presenceTimer) {
    clearInterval(presenceTimer);
    presenceTimer = undefined;
  }
  if (pairTimer) {
    clearInterval(pairTimer);
    pairTimer = undefined;
  }
  process.exitCode = code;
}
function startPresenceHeartbeat() {
  if (presenceTimer || heartbeatStopped || !token) return;
  let beating = false;
  const beat = async () => {
    if (!token || pairing || heartbeatStopped || beating) return;
    beating = true;
    const credential = token;
    try {
      await post('/pair', credential, { action: 'status' });
      if (beatFailures && headless) console.error('[vigil] 联系心跳已恢复。');
      beatFailures = 0;
    } catch (err) {
      if ([401, 403, 404].includes(err?.status)) {
        if (headless) {
          console.error('[vigil] 配对凭证已失效或被撤销，请重新配对后再启动常驻心跳。');
          stopHeadless(1);
        } else {
          heartbeatStopped = true;
          clearInterval(presenceTimer);
          presenceTimer = undefined;
        }
      } else if (headless && beatFailures++ === 0) {
        console.error('[vigil] 联系心跳暂时失败，将继续重试。');
      }
    } finally {
      beating = false;
    }
  };
  presenceTimer = setInterval(() => { void beat(); }, COMPANION_HEARTBEAT_INTERVAL_MS);
  if (!headless) presenceTimer.unref?.();
  void beat();
}

// Headless mode keeps the adapter alive without a stdio MCP host so process managers
// and scheduled tasks can run it on an assistant server. It prints the pairing code
// once, then polls until the owner approves, and keeps heartbeating after that.
function startHeadlessPairing() {
  let busy = false;
  let shownCode;
  let failureLogged = false;
  const pollPair = async () => {
    if (busy || token || heartbeatStopped) return;
    busy = true;
    try {
      const result = await checkPairing();
      failureLogged = false;
      if (result && result.code !== shownCode) {
        shownCode = result.code;
        console.log('[vigil] 请在 VIGIL 电脑端核对并确认 6 位数字：' + result.code);
      }
      if (token) {
        clearInterval(pairTimer);
        pairTimer = undefined;
        startPresenceHeartbeat();
      }
    } catch (err) {
      const fatal = err?.fatal === true || [401, 403, 404].includes(err?.status);
      if (fatal) {
        try { profile?.write({}); } catch { /* ignore */ }
        console.error(
          '[vigil] 配对无法继续：' + (err instanceof Error ? err.message : String(err)) +
          ' 请重新生成邀请或设置 VIGIL_COMPANION_TOKEN。',
        );
        stopHeadless(1);
        return;
      }
      if (!failureLogged) {
        failureLogged = true;
        console.error('[vigil] 等待配对时暂时无法连接服务端，将继续重试。');
      }
    } finally {
      busy = false;
    }
  };
  pairTimer = setInterval(() => { void pollPair(); }, 3000);
  void pollPair();
}

async function execute(tool, input) {
  if (tool !== 'vigil_request' || !adapterTools[0].inputSchema.properties.action.enum.includes(input.action))
    throw new Error('不支持此操作，请检查 vigil_request 参数。');
  if (!token) {
    pairing ??= checkPairing().finally(() => {
      pairing = undefined;
    });
    const result = await pairing;
    if (result) return result;
  }
  if (input.action === 'pair') {
    const { status, name, selected } = await post('/pair', token, { action: 'status' });
    return { status, name, ...(candidate ? { candidate } : {}), ...(routes.length > 1 ? { route: selected } : {}) };
  }
  if (['rules', 'propose_rules', 'approve_rules', 'dismiss_rules'].includes(input.action)) {
    const { action, id, patch, baseDigest, reason } = input;
    const { result } = await post('', token, { action, id, patch, baseDigest, reason });
    return { result };
  }
  if (input.action === 'discipline_heartbeat') {
    const {action,target,minutes,revoke} = input;
    return {result:(await post('',token,{action,target,minutes,revoke})).result};
  }
  if (['emergency_inbox','emergency_decide'].includes(input.action)) {
    const {action,requestId,target,decision,minutes} = input;
    return {result:(await post('',token,{action,requestId,target,decision,minutes})).result};
  }
  if (['add_goal', 'rename_goal', 'schedule_goal', 'goal_status', 'list_goals', 'append_goal', 'move_goal', 'delete_goal', 'set_goal_expectation'].includes(input.action)) {
    const { action, id, goalId, name, items, baseRevision, start, end, targetGoalId, targetRevision, expectedAppGroupId, expectedDomains } = input;
    return { result: (await post('', token, { action, id, goalId, name, items, baseRevision, start, end, targetGoalId, targetRevision, expectedAppGroupId, expectedDomains })).result };
  }
  if (input.action === 'targets') {
    const { result } = await post('', token, { action: 'targets' });
    return { result };
  }
  if (['request_quit', 'confirm', 'quit_requests', 'approve_quit', 'dismiss_quit'].includes(input.action)) {
    const { action, id, minutes, reason } = input;
    const { result } = await post('', token, { action, id, minutes, reason });
    return { result };
  }
  const { action, id, app, domain, minutes, reason, waitMs } = input;
  const payload =
    action === 'query'
      ? { action, id, waitMs }
      : action === 'supplement'
        ? { action, id, reason }
        : { action, id, ...(app ? { app } : {}), ...(domain ? { domain } : {}), minutes, reason };
  const { result } = await post('', token, payload);
  return { result };
}

if (headless) {
  const stop = () => stopHeadless(0);
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  if (token) startPresenceHeartbeat();
  else startHeadlessPairing();
} else {
  if (token) startPresenceHeartbeat();
  readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', async (line) => {
    const reply = await dispatchLine(line, execute, adapterTools, instructions);
    if (reply) process.stdout.write(JSON.stringify(reply) + '\n');
  });
}
