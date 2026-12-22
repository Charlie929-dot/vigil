// Standalone stdio client. Never import the admin router, PA signer or a key store.
import { companionProfile } from './companion-profile.mjs';
import readline from 'node:readline';
import { adapterTools, instructions, dispatchLine } from './mcp-rpc.mjs';

const {
  VIGIL_SERVER_URL: base,
  VIGIL_COMPANION_INVITE: invitation,
  VIGIL_COMPANION_NAME: name,
} = process.env;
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
  !allowed(base) ||
  Boolean(token) === Boolean(invitation) ||
  !(token ? valid(token) : valid(invitation) && name?.trim())
) {
  console.error('需要 VIGIL 专用源地址，以及独立凭证或一次性邀请和助手名。');
  process.exit(1);
}

async function post(route, credential, payload) {
  const response = await fetch(base + '/api/companion' + route, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
    headers: {
      Authorization: 'Bearer ' + credential,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  if (!response.ok)
    throw new Error('VIGIL 请求未成功 (' + response.status + ')，请检查配对或使用原编号查询。');
  const data = await response.json();
  if (!data.ok) throw new Error('未确认结果，请用原编号查询。');
  return data;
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
    session = await post('/pair', invitation, { action: 'claim', name });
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
    if (next.status !== 'pending') throw new Error('本机未批准配对，请重新邀请。');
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
    const { status, name } = await post('/pair', token, { action: 'status' });
    return { status, name };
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
  if (['add_goal', 'rename_goal', 'schedule_goal', 'goal_status'].includes(input.action)) {
    const { action, id, goalId, name, items, baseRevision, start, end } = input;
    return { result: (await post('', token, { action, id, goalId, name, items, baseRevision, start, end })).result };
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
