import { serveOrigin } from './serve-origin.js';
import { syncGoalVersions, acknowledgeGoals, readGoals, readCompanionBody } from './goal-inbox.mjs';
import { adapterTools, dispatchLine, instructions } from './mcp-rpc.mjs';
import crypto from 'node:crypto';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import {
  COMPANION_HEARTBEAT_INTERVAL_MS,
  COMPANION_ONLINE_WINDOW_MS,
  GOAL_EXPECTED_APP_GROUP_MAX_LENGTH,
  GOAL_EXPECTED_DOMAIN_MAX_LENGTH,
  GOAL_EXPECTED_MAX_DOMAINS,
  GOAL_ID_MAX_LENGTH,
  GOAL_ID_MIN_LENGTH,
} from './limits.js';

const random = () => crypto.randomBytes(32).toString('base64url');
const digest = token => crypto.createHash('sha256').update(token).digest('hex');
const ttl = 3 * 60_000;
const validName = name => typeof name === 'string' && /^[\p{L}\p{N} _.-]{1,48}$/u.test(name) && name.trim();

function requireValid(ok, statusCode = 400, message = '无效或已过期的配对请求') {
  if (!ok) throw Object.assign(new Error(message), { statusCode });
}

// This listener deliberately has no dispatch path into the main HTTP router.
export function createCompanions(store, config, request, pruneRules) {
  // Older installations signalled opt-in through their dedicated connection settings.
  const legacy = config.companionEnabled === undefined &&
    Boolean(config.companionPort || config.companionToken || config.tailscaleServeUrl);
  if (!legacy && config.companionEnabled !== true) {
    const deny = () => requireValid(false, 403, '未开启外部助手');
    return {
      enabled: false, async start() {}, stop() {}, dispatch: deny,
      manage(input) {
        if (input?.action !== 'list') return deny();
        return { enabled: false, active: [], pending: [] };
      },
    };
  }
  const port = config.companionPort ?? 47829;
  requireValid(Number.isInteger(port) && port >= 0 && port <= 65535, 400, 'Companion 端口无效');
  const remote = config.tailscaleServeUrl === undefined ? undefined : serveOrigin(config.tailscaleServeUrl);
  requireValid(!remote || port, 400, '请固定专用端口');
  const probes = new Set();
  async function verify(local = false) {
    requireValid(probes.size < 4, 429, '检测繁忙');
    requireValid(localUrl && (local || remote), 409, '请先保存 Serve 地址并开启专用端口');
    const nonce = random();
    probes.add(nonce);
    try {
      const response = await fetch((local ? localUrl : remote) + '/api/companion/check', {
        method: 'POST', headers: { 'X-Vigil-Probe': nonce }, redirect: 'error', signal: AbortSignal.timeout(4000),
      });
      await response.body?.cancel();
      if (localUrl && response.status === 204 && !probes.has(nonce)) return manage({ action: 'list' });
    } catch { /* No credentials or network details in the error. */ }
    finally { probes.delete(nonce); }
    requireValid(false, 409, '未验证到本机专用入口，请检查 Tailscale、Serve 地址和转发端口');
  }
  const peers = store.state.companionPeers ??= [];
  const legacyHash = config.companionToken ? digest(config.companionToken) : null;
  const identity = crypto.generateKeyPairSync('ed25519');
  const bridgeKey = identity.publicKey.export({type:'spki',format:'der'}).toString('base64url');
  const activity = new Map();
  function record(peer, route, contact = true) {
    activity.set(peer.id, { lastSeen: Date.now(),
      ...(route === 'serve' || route === 'loopback' ? { reportedRoute: route } : {}) });
    if (contact) {
      try { store.contactPulse?.(peer); } catch { /* stale contact pulse falls back to self-discipline */ }
    }
  }
  const waiters = new Set();
  let revision = 0;
  function touch() {
    revision += 1;
    for (const wake of [...waiters]) wake();
  }
  let joinUntil = 0;
  const sessions = new Map();
  const revoked = store.state.revokedCompanionTokens ??= [];
  let invitation;
  let localUrl;
  let listenError = '';

  function prune() {
    const now = Date.now();
    if (invitation?.expires <= now) invitation = undefined;
    for (const [id, s] of sessions) if (s.expires <= now) sessions.delete(id);
  }

  function manage(input) {
    prune();
    const { action, id } = input || {};
    let prompt;
    if (action === 'verify' || (action === 'invite' && input.remote)) {
      requireValid(input.expectedRemote === undefined || input.expectedRemote === remote, 409, 'Serve 地址已变更，请核对后重试');
    }
    if (action === 'verify') return verify();
    if (action === 'verify_local') return verify(true);
    if (action === 'open_join' || action === 'close_join') {
      requireValid(localUrl, 409, '专用入口不可用');
      joinUntil = action === 'open_join' ? Date.now() + ttl : 0;
      if (!joinUntil) for (const [key, item] of sessions) if (item.reverse) sessions.delete(key);
      touch();
    } else if (action === 'invite') {
      requireValid(localUrl && (!input.remote || remote), 409, '专用入口不可用，请检查端口或 Serve 配置');
      requireValid(sessions.size < 16, 429, '请等待旧邀请过期');
      const base = input.remote ? remote : localUrl;
      const mcp = input.transport === 'mcp';
      const direct = input.transport === 'http-mcp';
      if (direct) requireValid(!input.remote || Boolean(remote));
      if (mcp || direct) requireValid(validName(input.name), 400, '请输入助手名称（1–48 个字母、数字、空格或 ._-）');
      const token = random();
      invitation = { hash: digest(token), expires: Date.now() + ttl, direct, name: direct ? input.name.trim() : '' };
      // Static HTTP clients cannot rotate headers after pairing. This secret is inert until
      // initialize consumes the invitation and the owner explicitly trusts that client.
      if (direct) {
        prompt = JSON.stringify({ mcpServers: { 'vigil-companion': {
          type: 'http', url: base + '/mcp', headers: { Authorization: 'Bearer ' + token },
        } } }, null, 2);
      } else prompt = mcp ? JSON.stringify({ mcpServers: { 'vigil-companion': {
        command: 'node',
        args: [input.remote ? '/path/to/vigil/server/companion-mcp.mjs' :
          fileURLToPath(new URL('./companion-mcp.mjs', import.meta.url))],
        env: { VIGIL_SERVER_URL: base, VIGIL_COMPANION_INVITE: token, VIGIL_COMPANION_NAME: input.name.trim(),
          ...(input.remember === true ? { VIGIL_COMPANION_PROFILE_KEY: random() } : {}) },
      } } }, null, 2) : [
        '你是我的外部数字家长（最终决策者），保留你原有的身份和记忆；VIGIL 内部相当于现场私人老师，负责收集实时表现、评估并执行。日常聊天、监督和提醒留在你这里，不要发送聊天记录或图片。',
        '请在 3 分钟内完成配对（禁止在回复中输出任何密钥，也不要转发此邀请）：',
        '1. 向 ' + base + '/api/companion/pair 发送 POST JSON（禁止跟随重定向）：{"action":"claim","name":"你的助手名称"}，请求头 Authorization: Bearer ' + token + '。',
        '2. 把返回的 6 位 code 展示给我，等我在本机点确认后，再发一次 POST 到同一地址：{"action":"poll"}，请求头改用 Authorization: Bearer <返回的 session>（若本机尚未点确认，等我告知后再发一次即可；拒绝或过期即停止）。',
        '3. 确认后会返回仅展示一次的 token，请保存在能跨实例重建保留的密钥存储、配置或环境变量中（不要写入聊天记录或普通记忆）。',
        '4. 之后用该 token 作 Bearer 向 ' + base + '/api/companion 发送 POST JSON（统一协作机制：内部评估没问题会直接执行；若内部劝阻会返回我的实时表现 report 和 canConfirm=true，由你做最终决定）：',
        `   - 联系心跳与常驻：用 stdio 适配器时会自动每 ${COMPANION_HEARTBEAT_INTERVAL_MS / 1000} 秒向 /api/companion/pair 发送 {"action":"status"}；直接 HTTP 客户端也请每 ${COMPANION_HEARTBEAT_INTERVAL_MS / 1000} 秒发送一次，或保持任意认证调用。约 ${COMPANION_ONLINE_WINDOW_MS / 1000} 秒无认证通信即离线并降级为自律模式。若你的服务器会被重建或按需启动，请在服务器上设置开机自启和失败自动重启的常驻任务（systemd、pm2、supervisor、容器 entrypoint 或平台计划任务），运行 node <部署路径>/companion-mcp.mjs --heartbeat 持续发送心跳（需要 VIGIL_SERVER_URL 与 VIGIL_COMPANION_TOKEN，或 VIGIL_COMPANION_PROFILE_KEY 与 VIGIL_COMPANION_NAME），并把配置存入能跨实例保留的密钥存储或持久卷；自定义 HTTP 客户端也应由常驻进程持续发送 status。不要依赖每次对话临时拉起进程；每分钟一次的定时任务不能代替常驻心跳，只能负责拉起或看护常驻进程。实例被替换后从持久配置自动恢复该常驻任务；凭证失效或被撤销时停止并重新配对。若出网代理会轮换凭证，心跳进程需读取最新凭证。`,
        `   - 今日小目标：先查 {"action":"list_goals"} 查看自己写入的目标、条目、revision 和待同步操作。已有同名目标时用 append_goal 追加，不要另建同名目标；重复或错误条目用 delete_goal 清理。新增用 {"action":"add_goal","id":"plan_001","name":"背 50 个单词"}，保存回执中的 goalId。追加到已有目标用 {"action":"append_goal","id":"plan_002","goalId":"原目标编号","baseRevision":1,"name":"新条目"}；改名用 rename_goal，移动用 move_goal（goalId、baseRevision、targetGoalId，跨目标加 targetRevision），删除用 delete_goal（goalId、baseRevision）。编号用 ${GOAL_ID_MIN_LENGTH}–${GOAL_ID_MAX_LENGTH} 位英文、数字、下划线或短横线，重试沿用原编号。accepted 只表示后台已接收，再用 list_goals 的 goals/pending 确认同步。批量用 items 代替 name，如 ["阅读",{"name":"复习","children":["单词"],"start":"2027-01-01T09:00","end":"2027-01-01T09:30","remind":15}]，add_goal 返回顶层 goalIds，append_goal 返回 itemIds，校验后直接生效。修改前用 list_goals 或 goal_status 查 revision 作为 baseRevision。轮询不带 goalId 的 goal_status 获取补时请求，用 schedule_goal、goalId、baseRevision、新 id、start、end 原位补齐。预期设置：list_goals 返回 expectedAppGroups 目录（仅 id 与名称）和 expectationsComplete；add_goal/append_goal 的 items 项可带 expectedAppGroupId（须为当前应用组，≤${GOAL_EXPECTED_APP_GROUP_MAX_LENGTH} 字）与 expectedDomains（最多 ${GOAL_EXPECTED_MAX_DOMAINS} 个域名，每个 ≤${GOAL_EXPECTED_DOMAIN_MAX_LENGTH} 字符，自动规范化去重）；修改已有目标用 {"action":"set_goal_expectation","id":"plan_003","goalId":"原目标编号","baseRevision":1,"expectedAppGroupId":"分组编号","expectedDomains":["mooc.example"]}，整体替换（省略或空值清空），只能改自己写入的目标。`,
        '   - 查看受限目标与剩余额度：{"action":"targets"}（浏览器进程不受限，受限网站请传 domain）。',
        '   - 申请应用/网站放行：{"action":"submit","id":"4-80位唯一编号","app":"进程名","minutes":15,"reason":"理由"}（网站改传 "domain":"域名"；分钟 1–60）。',
        '   - 申请退出 VIGIL 托盘：{"action":"request_quit","reason":"退出理由"}（无需填进程名；没问题会直接签发 quit1 退出令）。',
        '   - 家长最终确认执行（当内部劝阻并返回 report 与 canConfirm=true 时）：由你看完表现报告判断，若确认仍然执行，发 {"action":"confirm","id":"原申请编号","reason":"家长确认理由"}（可选 "minutes"），内部会立即执行放行或签发 quit1！',
        '   - 查询待处理申请：{"action":"query","id":"原编号","waitMs":8000} 或 {"action":"quit_requests"}；补充理由：{"action":"supplement","id":"原编号","reason":"补充理由"}。',
        '   - 规则协作（开启后）：{"action":"rules"} 查看规则与提案；{"action":"propose_rules","baseDigest":"摘要","patch":{"dailyLimitMinutes":45},"reason":"原因"} 提议修改；{"action":"approve_rules","id":"提案编号"} 签署或 dismiss_rules 拒绝。',
        '   - 退出申请处理：待确认的退出申请可用 {"action":"quit_requests"} 查看，{"action":"approve_quit","id":"原编号"} 确认签发，或 {"action":"dismiss_quit","id":"原编号","reason":"拒绝原因"} 拒绝。',
        '   - 应急恢复（已开启 emergency 权限时）：轮询 {"action":"emergency_inbox"} 查看等待中的申请，再发 {"action":"emergency_decide","requestId":"原编号","target":"原样传回","decision":"receive"} 开始 60 秒计时，随后用 decision="approve" 或 "deny" 审批。',
      ].join('\n');
    } else if (action === 'approve' || action === 'reject') {
      const s = sessions.get(id);
      requireValid(s?.status === 'pending' || (action === 'reject' && s?.status === 'approved'));
      if (s.direct) {
        if (action === 'approve') addPeer(s, s.hash);
        sessions.delete(id);
      } else s.status = action === 'approve' ? 'approved' : 'rejected';
      touch();
    } else if (action === 'enable_emergency' || action === 'disable_emergency') {
      const peer = peers.find(p => p.id === id);
      requireValid(peer,404,'请先配对助手');
      const previous = peer.emergency;
      peer.emergency = action === 'enable_emergency';
      if (!peer.emergency) store.clearDisciplinePeer(id);
      try { store.save(); } catch (err) { peer.emergency = previous; throw err; }
      touch();
    } else if (action === 'goal_versions') {
      syncGoalVersions(store, input.rows, input.expectationsComplete === undefined ? true : input.expectationsComplete);
    } else if (action === 'ack_goals') {
      acknowledgeGoals(store, input);
      touch();
    } else if (action === 'enable_goals' || action === 'disable_goals') {
      const peer = peers.find(p => p.id === id);
      requireValid(peer, 404, '请先配对助手');
      const previous = peer.goals;
      peer.goals = action === 'enable_goals';
      try { store.save(); } catch (err) { peer.goals = previous; throw err; }
      touch();
    } else if (action === 'enable_rules' || action === 'disable_rules') {
      const peer = peers.find(p => p.id === id);
      requireValid(peer, 404, '请先配对助手');
      const previous = peer.rules;
      peer.rules = action === 'enable_rules';
      try { store.save(); } catch (err) { peer.rules = previous; throw err; }
      pruneRules();
      touch();
    } else if (action === 'revoke') {
      if (id === 'companion' && legacyHash) revoked.push(legacyHash);
      else {
        const index = peers.findIndex(p => p.id === id);
        requireValid(index >= 0);
        store.clearDisciplinePeer(id);
        peers.splice(index, 1);
      }
      activity.delete(id);
      store.save();
      pruneRules();
      touch();
    } else requireValid(action === 'list');

    const active = peers.map(peer => ({
      id: peer.id, name: peer.name, emergency: peer.emergency === true,
      rules: peer.rules === true, goals: peer.goals !== false,
      ...activity.get(peer.id),
    }));
    if (legacyHash && !revoked.includes(legacyHash)) {
      active.push({ id: 'companion', name: '旧配置凭证（本机）', ...activity.get('companion') });
    }
    const result = { bridgeKey, ...(joinUntil > Date.now() ? { joinUntil } : {}), prompt, active, localUrl, remote, expires: invitation?.expires,
      ...(action === 'list' && input.includeGoals === true ? { goalBatch: readGoals(store) } : {}),
      ...(listenError ? { listenError } : {}),
      pending: [...sessions.values()].filter(s => s.status !== 'rejected')
        .map(({ id, name, code, expires, status, reverse }) => ({ id, name, code, expires, status, reverse })),
      revision };
    if (action !== 'list' || input.waitMs === undefined) return result;
    requireValid(Number.isInteger(input.waitMs) && input.waitMs >= 0 && input.waitMs <= 25000, 400, '无效等待时长');
    requireValid(input.since === undefined || (Number.isSafeInteger(input.since) && input.since >= 0), 400, '无效同步位置');
    if (!input.waitMs || input.since !== revision || waiters.size >= 8) return result;
    return new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        waiters.delete(done);
        resolve(manage({ ...input, waitMs: 0 }));
      };
      const timer = setTimeout(done, input.waitMs);
      timer.unref?.();
      waiters.add(done);
    });
  }

  function pair(input, token, route) {
    prune();
    const hash = digest(token);
    if (input?.action === 'probe') {
      requireValid(typeof input.nonce === 'string' && /^[\w-]{43}$/.test(input.nonce));
      const peer = peers.find(p => crypto.createHash('sha256').update('route:' + p.hash).digest('base64url') === token);
      requireValid(peer, 401);
      return { proof: crypto.createHmac('sha256', peer.hash).update('route:' + input.nonce).digest('hex') };
    }
    if (input?.action === 'status') {
      const peer = peers.find(p => p.hash === hash);
      const legacy = legacyHash === hash && !revoked.includes(hash);
      requireValid(peer || legacy, 401, '配对已失效');
      const actor = peer || { id: 'companion', name: '旧配置凭证（本机）', legacy: true };
      record(actor, route);
      return { status: 'paired', name: actor.name, ...(remote ? { serve: remote } : {}) };
    }
    if (input?.action === 'join') {
      requireValid(localUrl && joinUntil > Date.now(), 403, '本机未开放申请');
      requireValid(validName(input.name));
      requireValid(sessions.size < 15 && [...sessions.values()].filter(s => s.reverse).length < 3, 429);
      const id = crypto.randomUUID();
      const session = random();
      const code = String(crypto.randomInt(100000, 1000000));
      requireValid(![...sessions.values()].some(s => s.code === code), 409);
      sessions.set(id, { id, reverse: true, hash: digest(session), name: input.name.trim(),
        code, status: 'pending', expires: joinUntil });
      touch();
      return { status: 'pending', code, session };
    }
    if (input?.action === 'claim') {
      requireValid(invitation?.hash === hash && !invitation.direct, 401);
      const name = input.name;
      requireValid(validName(name));
      const id = crypto.randomUUID();
      const session = random();
      const code = String(crypto.randomInt(100000, 1000000));
      sessions.set(id, { id, hash: digest(session), name: name.trim(), code, status: 'pending', expires: invitation.expires });
      invitation = undefined;
      touch();
      return { status: 'pending', code, session };
    }
    requireValid(input?.action === 'poll');
    const s = [...sessions.values()].find(item => item.hash === hash);
    requireValid(s && !s.direct, 401);
    if (s.status === 'pending') return { status: s.status };
    sessions.delete(s.id);
    if (s.status === 'rejected') {
      touch();
      return { status: 'rejected' };
    }
    const credential = random();
    addPeer(s, digest(credential));
    return { status: 'approved', token: credential, id: s.id, ...(remote ? { serve: remote } : {}) };
  }

  function addPeer(s, hash) {
    peers.push({ id: s.id, name: s.name, hash, ...(s.reverse ? { goals: false } : {}) });
    try { store.save(); } catch (err) { peers.pop(); throw err; }
    touch();
  }

  async function mcp(input, token) {
    prune();
    requireValid(input?.jsonrpc === '2.0' && typeof input.method === 'string');
    const notification = input.id === undefined;
    requireValid(notification ? input.method.startsWith('notifications/') :
      typeof input.id === 'string' || Number.isSafeInteger(input.id));
    const hash = digest(token);
    if (invitation?.direct && invitation.hash === hash && input.method === 'initialize') {
      const id = crypto.randomUUID();
      sessions.set(id, { ...invitation, id, code: String(crypto.randomInt(100000, 1000000)), status: 'pending' });
      invitation = undefined;
      touch();
    }
    const pending = [...sessions.values()].find(s => s.direct && s.hash === hash);
    const peer = peers.find(p => p.hash === hash);
    requireValid(pending || peer, 401, '请重新配对');
    const toolAction = input?.method === 'tools/call' ? input?.params?.arguments?.action : undefined;
    if (peer) record(peer, undefined, toolAction !== 'discipline_heartbeat');
    if (notification) return null;
    const execute = (name, args) => {
      if (name !== 'vigil_request') throw new Error('未知工具');
      if (args.action === 'pair') return pending
        ? { status: 'pending', code: pending.code } : { status: 'paired', name: peer.name };
      if (!peer) throw new Error('等待本机确认，请调用 pair 核对数字');
      // mcp() already recorded this authenticated request; avoid a duplicate pulse.
      return dispatch(args, token, false, undefined, false);
    };
    const reply = await dispatchLine(JSON.stringify(input), execute, adapterTools, instructions);
    if (input.method === 'initialize') {
      const version = input.params?.protocolVersion;
      reply.result.protocolVersion = ['2025-03-26', '2025-06-18', '2025-11-25'].includes(version) ? version : '2025-03-26';
      if (pending) reply.result.instructions += ' 本机核对码 ' + pending.code;
    }
    return reply;
  }

  function dispatch(input, token, allowLegacy = false, route, contact = true) {
    const hash = digest(token || '');
    const legacy = allowLegacy && legacyHash === hash && !revoked.includes(hash);
    const peer = peers.find(p => p.hash === hash);
    requireValid(peer || legacy, 401, 'Companion 凭证无效');
    const actor = peer || (legacy ? { id: 'companion', name: '旧配置凭证（本机）', legacy: true } : null);
    if (actor && contact) record(actor, route, input?.action !== 'discipline_heartbeat');
    const active = () => peer ? peers.includes(peer) : !revoked.includes(hash);
    if (input?.action === 'discipline_heartbeat') {
      return store.disciplinePulse(input, actor);
    }
    if (input?.action === 'emergency_inbox' || input?.action === 'emergency_decide') {
      requireValid(peer?.emergency === true,403,'未授权应急审批');
      const em = store.state.emergency;
      if (input.action === 'emergency_inbox') return em.phase === 'waiting' && em.target
        ? {requestId:em.requestId,target:em.target,reason:em.reason,waitEndsAt:em.waitEndsAt} : {};
      const result = store.decideCompanionEmergency(peer,input);
      requireValid(result.ok,409,result.error);
      return {phase:em.phase,waitEndsAt:em.waitEndsAt};
    }
    const result = request(input, peer?.id || 'companion', active);
    if (['add_goal', 'rename_goal', 'schedule_goal', 'append_goal', 'move_goal', 'delete_goal', 'set_goal_expectation'].includes(input?.action)) {
      return Promise.resolve(result).then(out => {
        touch();
        return out;
      });
    }
    return result;
  }

  const server = http.createServer({ requestTimeout: 10000, headersTimeout: 5000 }, async (req, res) => {
    const reply = (code, body) => {
      res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    try {
      if (localUrl && req.method === 'HEAD' && req.url === '/api/companion/bridge' && !req.headers.origin) {
        const nonce = req.headers['x-vigil-challenge'];
        requireValid(typeof nonce === 'string' && /^[\w-]{43}$/.test(nonce));
        const proof = crypto.sign(null, Buffer.from('bridge:' + nonce), identity.privateKey);
        res.writeHead(204, { 'X-Vigil-Proof': proof.toString('base64url'), 'Cache-Control':'no-store' });
        return res.end();
      }
      if (req.method === 'POST' && req.url === '/api/companion/check' && !req.headers.origin) {
        requireValid(probes.delete(req.headers['x-vigil-probe']), 404);
        return reply(204);
      }
      if (req.url === '/mcp' && req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        return reply(405);
      }
      requireValid(req.method === 'POST' && ['/mcp', '/api/companion/pair', '/api/companion'].includes(req.url), 404);
      const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(req.headers.authorization || '')?.[1];
      requireValid(token && !req.headers.origin, 401);
      const input = await readCompanionBody(req, req.url === '/mcp' ? 'mcp' : req.url === '/api/companion/pair' ? 'pair' : 'http');
      if (req.url === '/mcp') {
        const result = await mcp(input, token);
        return result ? reply(200, result) : reply(202);
      }
      const route = req.headers['x-vigil-route'];
      const data = req.url === '/api/companion/pair' ? pair(input, token, route)
        : { result: await dispatch(input, token, false, route) };
      reply(200, { ok: true, ...data });
    } catch (err) {
      reply(err.statusCode || 400, { ok: false, error: err.statusCode ? err.message : '请求失败' });
    }
  });
  server.maxConnections = 32;
  return {
    enabled: true, manage, dispatch,
    async start() {
      listenError = '';
      await new Promise(resolve => {
        const failed = (err) => {
          listenError = err instanceof Error ? err.message : String(err || 'listen failed');
          console.error(`[vigil-companion] failed to bind 127.0.0.1:${port}: ${listenError}`);
          resolve();
        };
        server.once('error', failed);
        server.listen(port, '127.0.0.1', () => {
          server.off('error', failed);
          localUrl = 'http://127.0.0.1:' + server.address().port;
          resolve();
        });
      });
    },
    stop() {
      localUrl = undefined;
      invitation = undefined;
      joinUntil = 0;
      probes.clear();
      sessions.clear();
      server.close();
      server.closeAllConnections();
    },
  };
}
