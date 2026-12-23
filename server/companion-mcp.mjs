// Standalone stdio client. Never import the admin router, PA signer or a key store.
import { companionProfile } from './companion-profile.mjs';
import dns from 'node:dns';
import https from 'node:https';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { adapterTools, instructions, dispatchLine } from './mcp-rpc.mjs';

const {
  VIGIL_SERVER_URL: base,
  VIGIL_COMPANION_INVITE: invitation,
  VIGIL_COMPANION_NAME: name,
} = process.env;
const joining = process.env.VIGIL_COMPANION_JOIN === '1';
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
if (
  routes.length > 4 || !routes.every(allowed) ||
  (base.startsWith('https:') && routes.some(url => !url.startsWith('https:'))) ||
  [token, invitation, joining].filter(Boolean).length !== 1 ||
  !(token ? valid(token) : (joining || valid(invitation)) && name?.trim())
) {
  console.error('需要 VIGIL 专用源地址，以及独立凭证或一次性邀请和助手名。');
  process.exit(1);
}

// Resolve once inside TLS connection setup. Never follow redirects or connect
// to arbitrary DNS answers for Serve names.
function serveRequest(url, options) {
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
      throw new Error('主动申请已过期或关闭，请重新开放申请。');
    }
    throw new Error('VIGIL 请求未成功 (' + response.status + ')，请检查配对或使用原编号查询。');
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
try {
  if (!token && process.env.VIGIL_COMPANION_PROFILE_KEY) {
    profile = companionProfile(process.env.VIGIL_COMPANION_PROFILE_KEY, base, name);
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
      return;
    }
    if (next.status !== 'pending') {
      session = undefined;
      profile?.write({});
      throw new Error('本机未批准配对，请重新邀请。');
    }
  }
  return {
    status: 'pairing',
    code: session.code,
    message: '请向用户展示核对码。尚未提交，等待本机确认后再重试原操作。',
  };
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
  if (['add_goal', 'rename_goal', 'schedule_goal', 'goal_status', 'list_goals', 'append_goal', 'move_goal', 'delete_goal'].includes(input.action)) {
    const { action, id, goalId, name, items, baseRevision, start, end, targetGoalId, targetRevision } = input;
    return { result: (await post('', token, { action, id, goalId, name, items, baseRevision, start, end, targetGoalId, targetRevision })).result };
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

readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', async (line) => {
  const reply = await dispatchLine(line, execute, adapterTools, instructions);
  if (reply) process.stdout.write(JSON.stringify(reply) + '\n');
});
