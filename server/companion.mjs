import { listenHttp } from './http-helpers.mjs';
import { assistantError, defaultErrorCode } from './assistant-errors.mjs';
import { ADAPTER_FILES } from './companion-upgrade.mjs';
import { peerRuleScope } from './guardian-rules.mjs';
import { grantScope, goalScope, createAssistantRequests } from './assistant-requests.mjs';
import {
  ADAPTER_UPGRADE_HEADER,
  ADAPTER_VERSION_HEADER,
  CATALOG_REVISION,
  CATALOG_REVISION_HEADER,
  discover,
  evaluateAdapterVersion,
  extractAdapterReport,
} from './assistant-discovery.mjs';
import { previewCreation, validateAction, dispatchOperation, rejectRemovedGoalAction } from './assistant-dispatch.mjs';
import { ASSISTANT_ACTIONS, ASSISTANT_PROMPT_FRAGMENTS, aliases } from './assistant-catalog.mjs';
import { serveOrigin } from './serve-origin.js';
import { legacyExpectedAppGroupIdRequested, cleanExpectedApps, cleanExpectedDomains } from './goal-expectation.js';
import { readCompanionBody } from './goal-inbox.mjs';
import { dispatchLine, instructions, toolNotice } from './mcp-rpc.mjs';
import { VIGIL_VERSION, VIGIL_PROTOCOL_VERSION } from './version.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import {
  COMPANION_EVENT_MAX_STREAMS,
  COMPANION_EVENT_PING_MS,
  COMPANION_HEARTBEAT_INTERVAL_MS,
  COMPANION_LAST_SEEN_PERSIST_INTERVAL_MS,
  COMPANION_ONLINE_WINDOW_MS,
  GOAL_PLAYBOOK_MAX_CUSTOM_LENGTH,
  GOAL_PLAYBOOK_STYLES,
  GUARDIAN_TEMP_MAX_MINUTES,
  GUARDIAN_TEMP_MIN_MINUTES,
  RULE_SCOPES,
} from './limits.js';

const random = () => crypto.randomBytes(32).toString('base64url');
const digest = token => crypto.createHash('sha256').update(token).digest('hex');
const validKey = key => typeof key === 'string' && /^[\w-]{43}$/.test(key);
const routeHint = hash => crypto.createHash('sha256').update('route:' + hash).digest('base64url');
const ttl = 3 * 60_000;
const validName = name => typeof name === 'string' && /^[\p{L}\p{N} _.-]{1,48}$/u.test(name) && name.trim();
function readAdapterFile(name) {
  if (name === 'package.json') return '{"type":"module"}\n';
  const content = fs.readFileSync(fileURLToPath(new URL('./' + name, import.meta.url)), 'utf8');
  if (Buffer.byteLength(content) > 1024 * 1024) throw new Error('适配器文件过大');
  return content;
}

function readAdapterManifest() {
  const checksums = {};
  for (const file of ADAPTER_FILES) {
    checksums[file] = crypto.createHash('sha256').update(readAdapterFile(file), 'utf8').digest('hex');
  }
  return JSON.stringify({
    version: VIGIL_VERSION,
    protocolVersion: VIGIL_PROTOCOL_VERSION,
    catalogRevision: CATALOG_REVISION,
    files: [...ADAPTER_FILES],
    checksums,
  });
}

function upgradePrompt(name) {
  return [
    `请直接在你的服务器上原位升级 VIGIL 外部助手客户端（助手名「${name}」，保留现有凭证、配置与权限，无需重新配对）。禁止在回复中输出任何密钥：`,
    '(', 'set -eu', 'export DIR="$HOME/.vigil-companion"', 'cd "$DIR"',
    "node --input-type=module - <<'VIGIL_UPGRADE'",
    readAdapterFile('companion-upgrade.mjs'),
    readAdapterFile('companion-upgrade-legacy.mjs'),
    'VIGIL_UPGRADE', ')',
    '升级完成后可用 `sh "$HOME/.vigil-companion/vigil-doctor"` 检查状态，并用 `sh "$HOME/.vigil-companion/vigil-call" \'{"action":"discover"}\'` 查看当前支持的工具列表（后续权限或 API 更新会经事件流 `event: catalog` 实时写入 `emergency-state.json` 的 `catalog` 字段）。',
    '实测通信建议：1) 用 systemd 常驻 `--heartbeat` 落盘 `emergency-state.json` 并自动发机器 `ack`（注意确保 `$HOME` 及 `~/.vigil-companion` 不对同组/其他用户可写，否则安全校验会跳过 `ack`）；2) 若平台同步钩子会占用主聊天回合、锁用户输入，建议关闭钩子，改用后台子代理轮询 `emergency-state.json` / `emergency_inbox`，配合 5 分钟定时任务仅保活心跳与兜底且始终 `exit 0`；3) 应急请求由你结合上下文自行判断，不要反问用户是否批准自己的请求；已能决定时可在 `receive` 前直接发 `approve` 或 `deny`。',
  ].join('\n');
}

export function fillBootstrapTemplate(template, base, name, profileKey) {
  const values = { VIGIL_BASE: base, VIGIL_NAME: name, VIGIL_PROFILE_KEY: profileKey };
  return String(template)
    .replace(/\r\n?/g, '\n')
    .replace(/__VIGIL_(BASE|NAME|PROFILE_KEY)__/g, (_match, key) => values['VIGIL_' + key]);
}

function renderBootstrapScript(base, name, profileKey) {
  const template = fs.readFileSync(fileURLToPath(new URL('./companion-bootstrap.sh', import.meta.url)), 'utf8');
  return fillBootstrapTemplate(template, base, name, profileKey);
}

function bootstrapPrompt(base, token, name) {
  return [
    '你是我的外部数字家长（最终决策者），保留你原有的身份和记忆；VIGIL 内部相当于现场私人老师，负责收集实时表现、评估并执行。日常聊天、监督和提醒留在你这里，不要发送聊天记录或图片。',
    `请直接在你的服务器上执行下面这条命令完成接入。脚本会在 3 分钟内完成配对，把适配器、恢复密钥和 systemd 常驻心跳保存到持久目录 ~/.vigil-companion（助手名「${name}」），并输出 6 位核对码；把核对码原样告诉我，等我在 VIGIL 本机确认即可自动上线。禁止在回复中输出任何密钥或邀请参数：`,
    `(fetch_vigil() { curl -q -fsS --max-filesize 1048576 --max-time 60 -w '%{http_code}' "$@" -H 'Authorization: Bearer ${token}' '${base}/api/companion/bootstrap'; }; { v=$(fetch_vigil --noproxy '*') || v=$(fetch_vigil); } && case "$v" in *200) printf '%s\\n' "\${v%???}" | sh -s -- '${token}';; *) exit 1;; esac)`,
    `心跳每 ${COMPANION_HEARTBEAT_INTERVAL_MS / 1000} 秒向 /api/companion/pair 发送 {"action":"status"}（失败自动重试），约 ${COMPANION_ONLINE_WINDOW_MS / 1000} 秒无认证通信即离线并降级为自律模式。脚本用 systemd 开机自启、失败自动重启的常驻任务运行 --heartbeat；5 分钟定时任务仅用于保活常驻进程与查 emergency_inbox 兜底（默认 exit 0 防调度器退避）。同一 Tailscale 私网内会优先直连 Serve、不经环境代理；必须走会轮换凭证的代理时用 VIGIL_PROXY_FILE 指向最新代理地址文件。机器换代或系统目录被重置时，请保留原配置，使用已连接助手卡片的「重新连接」提示词，或运行 ~/.vigil-companion/install-service.sh 恢复自启（默认幂等不无谓重启，会自动校准 CRLF 与未展开的 $HOME，强制重启加 --restart）；可用 ~/.vigil-companion/vigil-doctor 只读自检，后续升级适配器直接运行 ~/.vigil-companion/vigil-upgrade 原位更新（无需重新配对）。推荐将 ~/.vigil-companion/watchdog.sh 接入本地轮询看护（正常静默、不调用模型，默认 exit 0 防调度器退避）；确保 $HOME 及 ~/.vigil-companion 不对同组/其他用户可写，避免安全校验拒绝落盘并跳过 ack。恢复密钥（VIGIL_COMPANION_PROFILE_KEY）让新实例无需重新配对。`,
    '配对完成后，日常操作统一用下面的命令调用 VIGIL（每次传一条 JSON；凭证由脚本保存在 ~/.vigil-companion，不要向我索要）：',
    `sh "$HOME/.vigil-companion/vigil-call" '{"action":"targets"}'`,
    `   - 配对成功后可用 {"action":"discover"} 查询当前支持的工具与权限（后续权限或 API 变更会经 SSE 事件流 event: catalog 实时写入 emergency-state.json 的 catalog 字段）。${ASSISTANT_PROMPT_FRAGMENTS.lowCallGuidance}已授权全部目标时，工具列表直接提供 vigil_list_goals / vigil_create_goal / vigil_update_goal / vigil_move_goal / vigil_delete_goal / vigil_restore_goal / vigil_goal_receipt / vigil_focus_history。${ASSISTANT_PROMPT_FRAGMENTS.unifiedNoteGuidance}${ASSISTANT_PROMPT_FRAGMENTS.offlineAndSyncGuidance}`,
    `   - ${ASSISTANT_PROMPT_FRAGMENTS.todayGoalsNote}${ASSISTANT_PROMPT_FRAGMENTS.attachmentGuidance}`,
    `   - ${ASSISTANT_PROMPT_FRAGMENTS.goalExpectationGuidance}回执 result.goalAllowance 为 failed 时，目标已写入但预期未获放行，请核对权限后用新编号重设完整预期。`,
    '   - 查看目标与单次放行上限：{"action":"targets"}（浏览器本体按域名管控，受限网站请传 domain；可放行规则外有效应用或网站，系统保护进程、本机地址与助手自身域名除外；单次时长上限 1440 分钟，不设每日累计额度）。',
    `   - 直接签发应用/网站临时放行：{"action":"submit","id":"4-80位唯一编号","app":"进程名","minutes":15,"reason":"理由"}（网站改传 "domain":"域名"；minutes 为 ${GUARDIAN_TEMP_MIN_MINUTES}–${GUARDIAN_TEMP_MAX_MINUTES} 的整数，验证通过后立即签发，不设每日累计额度）。`,
    '   - 提前收回临时放行：{"action":"revoke_grant","id":"原申请编号或放行令编号","reason":"收回原因"}（仅限仍生效的临时放行）。',
    '   - 申请退出 VIGIL 托盘：{"action":"request_quit","reason":"退出理由"}（无需填进程名；先生成待确认申请，再调用 approve_quit 或 confirm 签发 quit1 退出令）。',
    '   - 确认本机提交的申请（当 query 返回 report 与 canConfirm=true 时）：由你看完表现报告判断，发 {"action":"confirm","id":"原申请编号","reason":"家长确认理由"}（可选 "minutes"，不超过原申请时长），内部会立即执行放行或签发 quit1！',
    '   - 查询待处理申请：{"action":"query","id":"原编号","waitMs":8000} 或 {"action":"quit_requests"}；补充理由：{"action":"supplement","id":"原编号","reason":"补充理由"}。',
    '   - 规则调整（开启规则权限后）：{"action":"rules"} 查看当前规则、提案、ruleScope 档位与可改字段 schema（含类型与范围）；用 {"action":"propose_rules","baseDigest":"摘要","patch":{"dailyLimitMinutes":45},"reason":"原因"} 调整规则（patch 仅传需要调整的字段，支持 title、message 等 schema 列出的字段；若 ruleScope 为 "auto"，校验通过后立即重签生效无需用户确认；若为 "collab"，则生成待确认提案）；{"action":"approve_rules","id":"提案编号"} 签署或 dismiss_rules 拒绝。',
    '   - 退出申请处理：待确认的退出申请可用 {"action":"quit_requests"} 查看，{"action":"approve_quit","id":"原编号"} 确认签发，或 {"action":"dismiss_quit","id":"原编号","reason":"拒绝原因"} 拒绝。',
    '   - 应急恢复（已开启 emergency 权限时）：stdio MCP 适配器会保持事件流并通过 MCP 通知新应急申请（事件带 receivedAt）；headless --heartbeat 同样订阅事件流，原子写入 emergency-state.json 并发出 HTTP 专用机器回执 ack（仅表示助手机器已收到，不启动 60 秒计时，不会自动 receive/approve/deny）。若平台同步钩子（VIGIL_EMERGENCY_HOOK）会占用主聊天回合或锁用户输入，建议关闭钩子、改用后台子代理轮询 emergency-state.json / emergency_inbox。收到紧急申请后由你结合上下文自行判断，不要反问用户是否批准自己的请求；已能直接决定时可在 receive 前直接调用 emergency_decide 发送 approve 或 deny，仅在需要 60 秒观察期时才先发 decision="receive"（已收件 receivedAt > 0 时直接 approve 或 deny，不要重复 receive）。未使用事件流时（vigil-call、HTTP /mcp 或自定义 HTTP 客户端），轮询 {"action":"emergency_inbox"} 查看等待中的申请。',
  ].join('\n');
}

const GOAL_WRITE_ACTIONS = new Set([
  'vigil_create_goal',
  'vigil_update_goal',
  'vigil_move_goal',
  'vigil_delete_goal',
  'vigil_restore_goal',
]);

const SSE_BACKPRESSURE_LIMIT_BYTES = 32 * 1024;

export function commitOrRollback(save, apply, rollback, { swallow = false } = {}) {
  const undo = apply();
  try {
    save();
    return true;
  } catch (err) {
    if (typeof rollback === 'function') rollback(undo);
    else if (typeof undo === 'function') undo();
    if (!swallow) throw err;
    return false;
  }
}

export function createSseChannel(res, options = {}) {
  const {
    req,
    maxBackpressureBytes = SSE_BACKPRESSURE_LIMIT_BYTES,
    onClose,
    beforeEnd,
  } = options;
  let closed = false;
  let timer = null;

  const canWrite = () =>
    !closed && !res.destroyed && !res.writableEnded && res.writableLength <= maxBackpressureBytes;

  function close() {
    if (closed) return;
    closed = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    req?.off?.('close', close);
    res.off?.('close', close);
    res.off?.('error', close);
    onClose?.();
    if (!res.destroyed && !res.writableEnded) {
      try { beforeEnd?.(); } catch { /* ignore */ }
      try { res.end(); } catch { /* ignore */ }
    }
  }

  function sendRaw(chunk) {
    if (!canWrite()) {
      close();
      return false;
    }
    try {
      res.write(chunk);
      return true;
    } catch {
      close();
      return false;
    }
  }

  function send(event, data) {
    return sendRaw(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  function startHeartbeat(intervalMs, onTick) {
    if (timer) clearInterval(timer);
    timer = setInterval(() => {
      onTick?.();
      if (closed) return;
      sendRaw(': ping\n\n');
    }, intervalMs);
    timer.unref?.();
  }

  req?.once?.('close', close);
  res.once?.('close', close);
  res.once?.('error', close);

  return {
    send,
    sendRaw,
    close,
    canWrite,
    isClosed: () => closed,
    startHeartbeat,
  };
}

function requireValid(ok, statusCode = 400, message = '无效或已过期的配对请求', code, extra) {
  if (!ok) {
    if (statusCode === 429 || code || extra) {
      throw assistantError(statusCode, code || defaultErrorCode(statusCode), message, extra);
    }
    throw Object.assign(new Error(message), { statusCode });
  }
}

// This listener deliberately has no dispatch path into the main HTTP router.
export function createCompanions(store, config, request, pruneRules) {
  // Older installations signalled opt-in through their dedicated connection settings.
  const legacy = config.companionEnabled === undefined &&
    Boolean(config.companionPort || config.companionToken || config.tailscaleServeUrl);
  if (!legacy && config.companionEnabled !== true) {
    const deny = () => requireValid(false, 403, '未开启外部助手');
    return {
      enabled: false, async start() {}, stop() {}, dispatch: deny, notifyEmergency() {},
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
  const requests = createAssistantRequests(store, touch);
  function currentGoalPlaybook() {
    const raw = store.state.goalPlaybook;
    const style = raw && GOAL_PLAYBOOK_STYLES.includes(raw.style) ? raw.style : 'balanced';
    const custom = typeof raw?.custom === 'string' ? raw.custom.slice(0, GOAL_PLAYBOOK_MAX_CUSTOM_LENGTH) : '';
    const updatedAt = Number(raw?.updatedAt) || 0;
    return { style, custom, ...(updatedAt ? { updatedAt } : {}) };
  }
  function capabilities(peer) {
    const scope = goalScope(store,peer);
    const ruleScope = peerRuleScope(peer);
    const rules = ruleScope !== 'off';
    const emergency = peer?.emergency === true;
    const desktop = requests.online(peer);
    return discover({paired:!!peer, scope, rules, ruleScope, emergency, desktop, attachments:peer?.attachments === true,
      accessRevision:digest(JSON.stringify([peer?.goalRevision,peer?.attachments,scope,ruleScope,emergency,desktop]))});
  }
  const legacyHash = config.companionToken ? digest(config.companionToken) : null;
  const identity = crypto.generateKeyPairSync('ed25519');
  const bridgeKey = identity.publicKey.export({type:'spki',format:'der'}).toString('base64url');
  const activity = new Map();
  for (const peer of peers) {
    const lastSeen = Number(peer.lastSeen);
    if (Number.isFinite(lastSeen) && lastSeen > 0) {
      activity.set(peer.id, {
        lastSeen,
        ...(peer.reportedRoute === 'serve' || peer.reportedRoute === 'loopback'
          ? { reportedRoute: peer.reportedRoute }
          : {}),
      });
    }
  }
  function record(peer, route, contact = true, versionReport) {
    const now = Date.now();
    const validRoute = route === 'serve' || route === 'loopback' ? route : undefined;
    const prevActivity = activity.get(peer.id);
    const nextRoute = validRoute ?? prevActivity?.reportedRoute;
    const report = typeof versionReport === 'string'
      ? { adapterVersion: versionReport }
      : (versionReport && typeof versionReport === 'object' ? versionReport : undefined);
    const hasReport = Boolean(report && (report.adapterVersion !== undefined || report.catalogRevision !== undefined));
    let upgradeAvailable = prevActivity?.upgradeAvailable;
    let adapterStatus = prevActivity?.adapterStatus;
    let adapterVersion = prevActivity?.adapterVersion;
    let catalogRevision = prevActivity?.catalogRevision;
    let adapterUpgrade = prevActivity?.adapterUpgrade;
    if (hasReport) {
      const evaluated = evaluateAdapterVersion(report);
      upgradeAvailable = evaluated.upgradeAvailable;
      adapterStatus = evaluated.status === 'unknown' ? undefined : evaluated.status;
      adapterVersion = evaluated.adapterVersion || undefined;
      catalogRevision = evaluated.catalogRevision || undefined;
      adapterUpgrade = evaluated.notice;
    }
    activity.set(peer.id, {
      ...(upgradeAvailable !== undefined ? { upgradeAvailable } : {}),
      ...(adapterStatus ? { adapterStatus } : {}),
      ...(adapterVersion ? { adapterVersion } : {}),
      ...(catalogRevision ? { catalogRevision } : {}),
      ...(adapterUpgrade ? { adapterUpgrade } : {}),
      lastSeen: now,
      ...(nextRoute ? { reportedRoute: nextRoute } : {}),
    });
    if (peers.includes(peer)) {
      const persistedSeen = Number(peer.lastSeen) || 0;
      const routeChanged = Boolean(validRoute && peer.reportedRoute !== validRoute);
      if (!persistedSeen || now - persistedSeen >= COMPANION_LAST_SEEN_PERSIST_INTERVAL_MS || routeChanged) {
        commitOrRollback(
          () => store.save(),
          () => {
            const hadSeen = Object.hasOwn(peer, 'lastSeen');
            const hadRoute = Object.hasOwn(peer, 'reportedRoute');
            const oldSeen = peer.lastSeen;
            const oldRoute = peer.reportedRoute;
            peer.lastSeen = now;
            if (validRoute) peer.reportedRoute = validRoute;
            return () => {
              if (hadSeen) peer.lastSeen = oldSeen; else delete peer.lastSeen;
              if (hadRoute) peer.reportedRoute = oldRoute; else delete peer.reportedRoute;
            };
          },
          undefined,
          { swallow: true },
        );
      }
    }
    const versionChanged =
      upgradeAvailable !== prevActivity?.upgradeAvailable ||
      adapterStatus !== prevActivity?.adapterStatus ||
      adapterVersion !== prevActivity?.adapterVersion ||
      catalogRevision !== prevActivity?.catalogRevision;
    if (!prevActivity || now - prevActivity.lastSeen >= 30000 ||
        nextRoute !== prevActivity.reportedRoute || versionChanged) touch();
    if (contact) {
      try { store.contactPulse?.(peer); } catch { /* stale contact pulse falls back to self-discipline */ }
    }
  }
  function peerAdapterUpgrade(peer) {
    return peer ? activity.get(peer.id)?.adapterUpgrade : undefined;
  }
  const waiters = new Set();
  const eventStreams = new Set();
  function peerAckedAt(em, peerId) {
    if (!peerId || !Array.isArray(em?.machineAcks)) return 0;
    const startedAt = Number(em.startedAt) || 0;
    const hit = em.machineAcks.find(
      item => item && item.peerId === peerId && item.requestId === em.requestId && (Number(item.startedAt) || 0) === startedAt,
    );
    return Number(hit?.ackedAt) || 0;
  }
  function emergencyEvent(peerId) {
    const em = store.state.emergency;
    if (em?.phase !== 'waiting' || !em.target) return null;
    return {
      requestId: em.requestId,
      target: em.target,
      reason: em.reason || '',
      startedAt: Number(em.startedAt) || 0,
      waitEndsAt: Number(em.waitEndsAt) || 0,
      receivedAt: Number(em.receivedAt) || 0,
      ackedAt: peerAckedAt(em, peerId),
    };
  }
  function closeEventStream(stream) {
    stream.channel.close();
  }
  function closePeerStreams(peerId) {
    for (const stream of [...eventStreams]) {
      if (stream.peerId === peerId) closeEventStream(stream);
    }
  }
  function writeEvent(stream, event, data) {
    stream.channel.send(event, data);
  }
  function notifyEmergency() {
    const em = store.state.emergency;
    const hasWaiting = em?.phase === 'waiting' && Boolean(em.target);
    if (!hasWaiting) {
      const phase = em?.phase || 'idle';
      for (const stream of [...eventStreams]) {
        const peer = peers.find(p => p.id === stream.peerId);
        if (!peer || peer.emergency !== true) {
          if (!peer) closeEventStream(stream);
          continue;
        }
        const wasWaiting = stream.lastPhase === 'waiting';
        const last = stream.lastEmergency;
        stream.lastKey = '';
        stream.lastPhase = phase;
        stream.lastEmergency = null;
        if (wasWaiting) {
          writeEvent(stream, 'emergency_clear', {
            ...(last ? { requestId: last.requestId, startedAt: last.startedAt } : {}),
            phase,
          });
        }
      }
      return;
    }
    for (const stream of [...eventStreams]) {
      const peer = peers.find(p => p.id === stream.peerId);
      if (!peer || peer.emergency !== true) {
        if (!peer) closeEventStream(stream);
        continue;
      }
      const data = emergencyEvent(stream.peerId);
      const key = `${data.requestId}|${data.startedAt}|${data.waitEndsAt}|${data.receivedAt}`;
      if (stream.lastKey === key) continue;
      stream.lastKey = key;
      stream.lastPhase = 'waiting';
      stream.lastEmergency = { requestId: data.requestId, startedAt: data.startedAt };
      writeEvent(stream, 'emergency', data);
    }
  }
  // Tool subscriptions carry revision changes only. Keep them separate from
  // emergency streams so a tools-only subscriber never receives user data.
  const subscriptions = new Set();
  function subscribeTools(peer,res,id) {
    requireValid(peer && peers.includes(peer),403,'需先配对');
    requireValid(subscriptions.size + eventStreams.size < COMPANION_EVENT_MAX_STREAMS &&
      [...subscriptions].filter(s => s.peerId === peer.id).length < 2,429,'订阅过多');
    const stream = {peerId:peer.id,revision:capabilities(peer).accessRevision};
    const channel = createSseChannel(res, {
      onClose: () => { subscriptions.delete(stream); },
      beforeEnd: () => {
        if (res.writableLength <= SSE_BACKPRESSURE_LIMIT_BYTES) {
          res.write('event: message\ndata: ' + JSON.stringify(toolNotice(id, 'end')) + '\n\n');
        }
      },
    });
    stream.close = channel.close;
    stream.refresh = () => {
      const current = peers.find(p => p.id === stream.peerId);
      if (!current || !channel.canWrite()) return channel.close();
      const revision = capabilities(current).accessRevision;
      if (revision === stream.revision) return;
      stream.revision = revision;
      channel.send('message', toolNotice(id, 'change'));
    };
    subscriptions.add(stream);
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store','X-Accel-Buffering':'no'});
    channel.send('message', toolNotice(id, 'ack'));
    channel.startHeartbeat(COMPANION_EVENT_PING_MS, () => stream.refresh());
  }
  let revision = 0;
  // Opaque across service restarts. Only the authenticated desktop list sees it.
  let overviewVersion = crypto.randomUUID();
  function notifyOverview() {
    overviewVersion = crypto.randomUUID();
    touch();
  }
  function notifyCatalog() {
    for (const stream of [...eventStreams]) {
      const current = peers.find(p => p.id === stream.peerId);
      if (!current) { closeEventStream(stream); continue; }
      if (!current.emergency) {
        stream.lastKey = '';
        stream.lastPhase = '';
        stream.lastEmergency = null;
      }
      const caps = capabilities(current);
      const upgrade = peerAdapterUpgrade(current);
      const key = `${caps.catalogRevision}|${caps.accessRevision}|${upgrade?.status || ''}`;
      if (key === stream.lastCatalogKey) continue;
      stream.lastCatalogKey = key;
      writeEvent(stream, 'catalog', {
        apiVersion: caps.apiVersion,
        catalogRevision: caps.catalogRevision,
        accessRevision: caps.accessRevision,
        permissions: caps.permissions,
        changes: caps.changes,
        ...(upgrade ? { adapterUpgrade: upgrade } : {}),
      });
    }
  }
  function touch() {
    revision += 1;
    for (const stream of subscriptions) stream.refresh();
    notifyCatalog();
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

  function manage(input, device, response) {
    prune();
    const { action, id } = input || {};
    let prompt;
    const delivery = action === 'list' && input.includeGoals === true && input.assistantProtocol === 1 && !!device;
    if (delivery) requests.listen(device);
    if (action === 'assistant_check' || action === 'assistant_finish') {
      if (action === 'assistant_check') requests.verify(device,input);
      else {
        requests.finish(device,input);
        touch();
      }
      return { confirmed: true, localUrl, bridgeKey };
    }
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
      const bootstrap = !mcp && !direct;
      if (direct) requireValid(!input.remote || Boolean(remote));
      if (mcp || direct) requireValid(validName(input.name), 400, '请输入助手名称（1–48 个字母、数字、空格或 ._-）');
      if (bootstrap) requireValid(input.name === undefined || validName(input.name), 400, '请输入助手名称（1–48 个字母、数字、空格或 ._-）');
      const token = random();
      const bootstrapName = bootstrap ? (input.name?.trim() || '外部助手') : '';
      const bootstrapKey = bootstrap ? random() : undefined;
      invitation = {
        hash: digest(token), expires: Date.now() + ttl, direct,
        name: direct ? input.name.trim() : bootstrapName,
        ...(bootstrap ? { bootstrapKey, base } : {}),
      };
      // Static HTTP clients cannot rotate headers after pairing. This secret is inert until
      // initialize consumes the invitation and the owner explicitly trusts that client.
      if (direct) {
        prompt = JSON.stringify({ mcpServers: { 'vigil-companion': {
          type: 'http', url: base + '/mcp', headers: { Authorization: 'Bearer ' + token },
        } } }, null, 2);
      } else if (mcp) {
        prompt = JSON.stringify({ mcpServers: { 'vigil-companion': {
          command: 'node',
          args: [input.remote ? '/path/to/vigil/server/companion-mcp.mjs' :
            fileURLToPath(new URL('./companion-mcp.mjs', import.meta.url))],
          env: { VIGIL_SERVER_URL: base, VIGIL_COMPANION_INVITE: token, VIGIL_COMPANION_NAME: input.name.trim(),
            ...(input.remember === true ? { VIGIL_COMPANION_PROFILE_KEY: random() } : {}) },
        } } }, null, 2);
      } else {
        prompt = bootstrapPrompt(base, token, bootstrapName);
      }
    } else if (action === 'approve' || action === 'reject') {
      const s = sessions.get(id);
      requireValid(s?.status === 'pending' || (action === 'reject' && s?.status === 'approved'));
      if (action === 'approve') {
        const hasDevice = Boolean(device && Object.hasOwn(store.state.devices, device));
        const scope = s.reverse ? 'off' : input.goalScope === undefined ? (hasDevice ? 'all' : 'off') : input.goalScope;
        requireValid(['all','off'].includes(scope) && (scope !== 'all' || hasDevice));
        for (const key of ['attachments', 'emergency', 'rules']) {
          requireValid(input[key] === undefined || typeof input[key] === 'boolean', 400, '无效的配对权限');
        }
        requireValid(
          input.ruleScope === undefined || RULE_SCOPES.includes(input.ruleScope),
          400,
          '无效的规则权限档位',
        );
        const ruleScope = s.reverse
          ? 'off'
          : input.ruleScope !== undefined
            ? input.ruleScope
            : input.rules === undefined
              ? 'auto'
              : input.rules
                ? 'collab'
                : 'off';
        s.scope = scope;
        s.attachments = scope === 'all' && input.attachments !== false;
        s.emergency = !s.reverse && input.emergency !== false;
        s.ruleScope = ruleScope;
        s.rules = ruleScope !== 'off';
        s.device = device;
      }
      if (s.direct) {
        if (action === 'approve') addPeer(s, s.hash);
        sessions.delete(id);
      } else s.status = action === 'approve' ? 'approved' : 'rejected';
      touch();
    } else if (action === 'enable_emergency' || action === 'disable_emergency') {
      const peer = peers.find(p => p.id === id);
      requireValid(peer,404,'请先配对助手');
      commitOrRollback(
        () => store.save(),
        () => {
          const previous = peer.emergency;
          peer.emergency = action === 'enable_emergency';
          if (!peer.emergency) store.clearDisciplinePeer(id);
          return () => { peer.emergency = previous; };
        },
      );
      touch();
      if (peer.emergency) notifyEmergency();
    } else if (action === 'goal_snapshot') {
      requests.updateSnapshot(device, input.snapshot);
    } else if (action === 'set_goal_playbook') {
      requireValid(GOAL_PLAYBOOK_STYLES.includes(input.style), 400, '无效的协作风格');
      const custom = input.custom === undefined ? '' : input.custom;
      requireValid(typeof custom === 'string' && custom.length <= GOAL_PLAYBOOK_MAX_CUSTOM_LENGTH, 400, `自定义协作习惯最多 ${GOAL_PLAYBOOK_MAX_CUSTOM_LENGTH} 字`);
      commitOrRollback(
        () => store.save(),
        () => {
          const previous = store.state.goalPlaybook;
          store.state.goalPlaybook = { style: input.style, custom: custom.trim(), updatedAt: Date.now() };
          return () => { store.state.goalPlaybook = previous; };
        },
      );
      touch();
    } else if (['enable_all_goals','disable_goals','enable_attachments','disable_attachments'].includes(action)) {
      const peer = peers.find(p => p.id === id);
      requireValid(peer, 404, '请先配对助手');
      const updated = {...peer};
      if (action.endsWith('_attachments')) {
        requireValid(goalScope(store,peer)==='all' && peer.goalDevice===device,403,'请先在本机授权全部目标');
        grantScope(store,updated,'all',device,action==='enable_attachments');
      } else grantScope(store,updated,action === 'enable_all_goals' ? 'all' : 'off',device);
      const index = peers.indexOf(peer);
      if (action === 'disable_goals') {
        store.revokeGoalExpectationCredentialsForPeer(id, updated);
      } else {
        commitOrRollback(() => store.save(), () => { peers[index] = updated; }, () => { peers[index] = peer; });
      }
      requests.cancel(id);
      touch();
    } else if (action === 'enable_auto_rules' || action === 'enable_rules' || action === 'disable_rules') {
      const peer = peers.find(p => p.id === id);
      requireValid(peer, 404, '请先配对助手');
      const nextScope = action === 'enable_auto_rules' ? 'auto' : action === 'enable_rules' ? 'collab' : 'off';
      commitOrRollback(
        () => store.save(),
        () => {
          const previousRules = peer.rules;
          const previousScope = peer.ruleScope;
          peer.ruleScope = nextScope;
          peer.rules = nextScope !== 'off';
          return () => {
            peer.rules = previousRules;
            if (previousScope === undefined) delete peer.ruleScope; else peer.ruleScope = previousScope;
          };
        },
      );
      pruneRules();
      notifyOverview();
    } else if (action === 'upgrade_prompt') {
      const peer = peers.find(p => p.id === id);
      requireValid(peer, 404, '请先配对助手');
      prompt = upgradePrompt(peer.name);
    } else if (action === 'revoke') {
      if (id === 'companion' && legacyHash) {
        revoked.push(legacyHash);
        store.clearDisciplinePeer('companion');
        store.revokeGoalExpectationCredentialsForPeer?.('companion');
      } else {
        const index = peers.findIndex(p => p.id === id);
        requireValid(index >= 0);
        closePeerStreams(id);
        store.clearDisciplinePeer(id);
        requests.cancel(id);
        store.revokeGoalExpectationCredentialsForPeer?.(id);
        peers.splice(index, 1);
      }
      activity.delete(id);
      store.save();
      pruneRules();
      notifyOverview();
    } else requireValid(action === 'list');

    const active = peers.map(peer => {
      const ruleScope = peerRuleScope(peer);
      return {
        id: peer.id, name: peer.name, emergency: peer.emergency === true,
        rules: ruleScope !== 'off', ruleScope, goals: goalScope(store,peer) !== 'off', goalScope: goalScope(store,peer), attachments:goalScope(store,peer)==='all' && peer.attachments===true,
        ...activity.get(peer.id),
      };
    });
    if (legacyHash && !revoked.includes(legacyHash)) {
      active.push({ id: 'companion', name: '旧配置凭证（本机）', ...activity.get('companion') });
    }
    const result = {
      ...(delivery ? {assistantRequest:requests.next(device)} : {}),
      serverVersion: VIGIL_VERSION,
      catalogRevision: CATALOG_REVISION,
      goalPlaybook: currentGoalPlaybook(),
      offlineGoalQueueCount: requests.offlineQueueCount(device),
      bridgeKey, ...(joinUntil > Date.now() ? { joinUntil } : {}), prompt, active, localUrl, remote, expires: invitation?.expires,
      ...(listenError ? { listenError } : {}),
      pending: [...sessions.values()].filter(s => s.status !== 'rejected')
        .map(({ id, name, code, expires, status, reverse }) => ({ id, name, code, expires, status, reverse })),
      revision, ...(action === 'list' && device ? { overviewVersion } : {}) };
    if (action !== 'list' || input.waitMs === undefined) return result;
    requireValid(Number.isInteger(input.waitMs) && input.waitMs >= 0 && input.waitMs <= 25000, 400, '无效等待时长');
    requireValid(input.since === undefined || (Number.isSafeInteger(input.since) && input.since >= 0), 400, '无效同步位置');
    if (!input.waitMs || input.since !== revision || waiters.size >= 8) return result;
    // Keep only the list options while the client waits, never the full body.
    const refresh = { action, includeGoals: input.includeGoals === true, assistantProtocol: delivery ? 1 : undefined, waitMs: 0 };
    return new Promise((resolve, reject) => {
      const cancel = () => done(true);
      const done = (cancelled = false) => {
        if (!waiters.delete(done)) return;
        clearTimeout(timer);
        response?.off('close', cancel);
        if (cancelled || response?.destroyed) return resolve(undefined);
        try { resolve(manage(refresh, device)); }
        catch (error) { reject(error); }
      };
      const timer = setTimeout(done, input.waitMs);
      timer.unref?.();
      waiters.add(done);
      response?.once('close', cancel);
      if (response?.destroyed) cancel();
    });
  }

  function findPeer(hash) {
    return peers.find(p => p.hash === hash || (p.recoveryHash && p.recoveryHash === hash));
  }

  function hashInUse(hash, exceptPeer) {
    return peers.some(p => p !== exceptPeer && (p.hash === hash || p.recoveryHash === hash));
  }

  function pair(input, token, route, reqHeaders) {
    prune();
    const hash = digest(token);
    if (input?.action === 'probe') {
      requireValid(typeof input.nonce === 'string' && /^[\w-]{43}$/.test(input.nonce));
      const peer = peers.find(p => [p.hash, p.recoveryHash].some(h => h && routeHint(h) === token));
      const matched = peer && [peer.hash, peer.recoveryHash].find(h => h && routeHint(h) === token);
      requireValid(matched, 401);
      return { proof: crypto.createHmac('sha256', matched).update('route:' + input.nonce).digest('hex') };
    }
    if (input?.action === 'status') {
      const peer = findPeer(hash);
      const legacy = legacyHash === hash && !revoked.includes(hash);
      requireValid(peer || legacy, 401, '配对已失效');
      let activePeer = peer;
      if (peer && !peer.recoveryHash && input.recoveryKey !== undefined) {
        requireValid(validKey(input.recoveryKey), 400, '无效的恢复密钥');
        const recoveryHash = digest(input.recoveryKey);
        requireValid(recoveryHash !== hash && !hashInUse(recoveryHash, peer), 409, '恢复密钥已被使用');
        const updated = {...peer,recoveryHash};
        const hadAllGoals = goalScope(store,peer)==='all';
        if (hadAllGoals) grantScope(store,updated,'all',peer.goalDevice,peer.attachments === true);
        const index = peers.indexOf(peer);
        commitOrRollback(() => store.save(), () => { peers[index] = updated; }, () => { peers[index] = peer; });
        activePeer = updated;
        if (hadAllGoals) {
          requests.cancel(peer.id);
          touch();
        }
      }
      const actor = activePeer || { id: 'companion', name: '旧配置凭证（本机）', legacy: true };
      const report = extractAdapterReport(reqHeaders, input);
      record(actor, route, true, report);
      const upgrade = peerAdapterUpgrade(actor);
      return {
        status: 'paired',
        name: actor.name,
        serverVersion: VIGIL_VERSION,
        catalogRevision: CATALOG_REVISION,
        ...(remote ? { serve: remote } : {}),
        ...(upgrade ? { adapterUpgrade: upgrade } : {}),
      };
    }
    const recoveryHash = input?.recoveryKey === undefined ? undefined : digest((() => {
      requireValid(validKey(input.recoveryKey), 400, '无效的恢复密钥');
      return input.recoveryKey;
    })());
    if (recoveryHash) requireValid(!hashInUse(recoveryHash), 409, '恢复密钥已被使用');
    if (input?.action === 'join') {
      requireValid(localUrl && joinUntil > Date.now(), 403, '本机未开放申请');
      requireValid(validName(input.name));
      requireValid(sessions.size < 15 && [...sessions.values()].filter(s => s.reverse).length < 3, 429);
      const id = crypto.randomUUID();
      const session = random();
      const code = String(crypto.randomInt(100000, 1000000));
      requireValid(![...sessions.values()].some(s => s.code === code), 409);
      sessions.set(id, { id, reverse: true, hash: digest(session), name: input.name.trim(),
        code, status: 'pending', expires: joinUntil, ...(recoveryHash ? { recoveryHash } : {}) });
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
      sessions.set(id, { id, hash: digest(session), name: name.trim(), code, status: 'pending', expires: invitation.expires,
        ...(recoveryHash ? { recoveryHash } : {}) });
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
    if (s.recoveryHash) requireValid(!hashInUse(s.recoveryHash), 409, '恢复密钥已被使用');
    const peer = {
      id: s.id,
      name: s.name,
      hash,
      ...(s.emergency === true ? { emergency: true } : {}),
      ...(s.rules === true ? { rules: true } : {}),
      ...(s.ruleScope ? { ruleScope: s.ruleScope } : {}),
      ...(s.recoveryHash ? { recoveryHash: s.recoveryHash } : {}),
    };
    grantScope(store, peer, s.scope, s.device, s.attachments === true);
    commitOrRollback(() => store.save(), () => { peers.push(peer); }, () => { peers.pop(); });
    notifyOverview();
  }

  async function mcp(input, token, res, reqHeaders) {
    prune();
    requireValid(input?.jsonrpc === '2.0' && typeof input.method === 'string');
    const notification = input.id === undefined;
    requireValid(notification ? input.method.startsWith('notifications/') :
      typeof input.id === 'string' || Number.isSafeInteger(input.id));
    const hash = digest(token);
    if (invitation?.direct && invitation.hash === hash && input.method === 'server/discover') {
      return dispatchLine(JSON.stringify(input), () => {}, capabilities(undefined).tools, '');
    }
    if (invitation?.direct && invitation.hash === hash && input.method === 'initialize') {
      const id = crypto.randomUUID();
      sessions.set(id, { ...invitation, id, code: String(crypto.randomInt(100000, 1000000)), status: 'pending' });
      invitation = undefined;
      touch();
    }
    const pending = [...sessions.values()].find(s => s.direct && s.hash === hash);
    const peer = findPeer(hash);
    requireValid(pending || peer, 401, '请重新配对');
    const report = extractAdapterReport(reqHeaders, undefined, input?.params?._meta, input?.params?.clientInfo);
    const hasReport = report.adapterVersion !== undefined || report.catalogRevision !== undefined;
    const toolAction = input?.method === 'tools/call' ? input?.params?.arguments?.action : undefined;
    if (peer && input.method === 'tools/call') {
      record(peer, reqHeaders?.['x-vigil-route'], toolAction !== 'discipline_heartbeat' && input.params?.name !== 'vigil_discipline_heartbeat', report);
    } else if (peer && hasReport) {
      record(peer, reqHeaders?.['x-vigil-route'], false, report);
    }
    if (notification) return null;
    const upgrade = peerAdapterUpgrade(peer);
    const tools = capabilities(peer).tools;
    const allowedMcpActions = tools.find(t => t.name === 'vigil_request')?.inputSchema.properties.action.enum ?? [];
    const visibleTools = new Set(tools.map(t => t.name));
    const execute = (name, args) => {
      if (name !== 'vigil_request') throw new Error('未知工具');
      if (!args || typeof args !== 'object' || Array.isArray(args) ||
          !(allowedMcpActions.includes(args.action) || visibleTools.has(args.action))) {
        throw Object.assign(new Error('不支持的动作'), { statusCode: 400 });
      }
      if (args.action === 'pair') return pending
        ? { status: 'pending', code: pending.code }
        : { status: 'paired', name: peer.name, serverVersion: VIGIL_VERSION, catalogRevision: CATALOG_REVISION, ...(upgrade ? { adapterUpgrade: upgrade } : {}) };
      if (!peer) throw new Error('等待本机确认，请调用 pair 核对数字');
      // mcp() already recorded this authenticated request; avoid a duplicate pulse.
      return withToday(args, token, false, undefined, false, false);
    };
    const reply = await dispatchLine(JSON.stringify(input), execute, tools, instructions,
      false, peer ? id => subscribeTools(peer,res,id) : undefined);
    if ((input.method === 'initialize' || input.method === 'server/discover') && reply?.result) {
      if (reply.result.serverInfo && typeof reply.result.serverInfo === 'object') {
        reply.result.serverInfo = { ...reply.result.serverInfo, catalogRevision: CATALOG_REVISION };
      }
      if (reply.result._meta?.['io.modelcontextprotocol/serverInfo']) {
        reply.result._meta['io.modelcontextprotocol/serverInfo'] = {
          ...reply.result._meta['io.modelcontextprotocol/serverInfo'],
          catalogRevision: CATALOG_REVISION,
        };
      }
      if (input.method === 'initialize') {
        const version = input.params?.protocolVersion;
        reply.result.protocolVersion = ['2025-03-26', '2025-06-18', '2025-11-25'].includes(version) ? version : '2025-03-26';
        if (pending) reply.result.instructions += ' 本机核对码 ' + pending.code;
      }
      if (upgrade) {
        reply.result.instructions = `${reply.result.instructions || ''} ${upgrade.message}`.trim();
        reply.result._meta = { ...(reply.result._meta || {}), 'vigil/adapterUpgrade': upgrade };
      }
    }
    return reply;
  }

  async function withToday(input, token, ...options) {
    const peer = findPeer(digest(token || ''));
    const revision = peer?.goalRevision;
    const freshList = input?.action === 'vigil_list_goals' && peer && !requests.has(peer,input.id);
    const result = await dispatch(input, token, ...options);
    if (input.action === 'emergency_ack') return result;
    const authorized = () => peer && findPeer(digest(token)) === peer &&
      revision === peer.goalRevision && goalScope(store,peer) === 'all';
    const attach = todayGoals => {
      const upgrade = peerAdapterUpgrade(peer);
      return { ...result, todayGoals, ...(upgrade ? { adapterUpgrade: upgrade } : {}) };
    };
    if (!authorized()) {
      requireValid(!ASSISTANT_ACTIONS.includes(input.action),403,'目标授权已失效');
      return attach({status:'denied'});
    }
    if (GOAL_WRITE_ACTIONS.has(input.action)) {
      const upgrade = peerAdapterUpgrade(peer);
      return upgrade ? { ...result, adapterUpgrade: upgrade } : result;
    }
    const playbook = currentGoalPlaybook();
    if (!requests.online(peer)) {
      const snap = requests.readSnapshot(peer, { status: 'active', summary: true });
      if (snap) {
        return attach({
          status: 'stale',
          offline: true,
          summary: true,
          ...(snap.counts ? { counts: snap.counts } : {}),
          syncedAt: snap.syncedAt,
          date: snap.date,
          dataRevision: snap.dataRevision,
          items: snap.items,
          ...(snap.truncated ? { truncated: true } : {}),
          playbook,
        });
      }
      return attach({ status: 'offline', playbook });
    }
    const same = freshList && result.status === 'synced' &&
      Object.keys(input).every(k=>['action','id','waitMs','summary'].includes(k));
    let receipt;
    try {
      receipt = same ? result : await requests.today(peer,touch,['status','vigil_status'].includes(input.action));
    } catch {
      receipt = {status:'unavailable'};
    }
    requireValid(authorized(),403,'目标授权已失效');
    if (!requests.online(peer)) return attach({status:'offline', playbook});
    const page = receipt.result;
    if (!Array.isArray(page?.items) || !page.date) {
      return attach({status:receipt.status==='pending'?'timeout':'unavailable',
        ...(receipt.error==='ITEM_TOO_LARGE'?{error:'ITEM_TOO_LARGE'}:{}), playbook});
    }
    const context = {
      status:page.cursor?'partial':'complete',
      ...(same && input.summary !== true ? {} : { summary: true }),
      ...(page.counts ? { counts: page.counts } : {}),
      date:page.date,dataRevision:page.dataRevision,
      ...(same ? {itemsFrom:'result.items'} : {items:page.items}),
      nextCursor:page.cursor,
      ...(page.changes && { changes:page.changes, ...(page.moreChanges && {moreChanges:true}) }),
      ...(['accepted','pending'].includes(result.status)?{pending:true}:{}),
      playbook,
    };
    if (Buffer.byteLength(JSON.stringify(attach(context))) > 1000*1024)
      return attach({status:'budget_exceeded',query:'vigil_list_goals'});
    if (['status','vigil_status'].includes(input.action) && Array.isArray(page.changes) &&
        Number.isSafeInteger(page.seenThrough) && page.seenThrough > 0 && page.seenThrough <= Date.now() &&
        (peer.goalSeen?.revision !== revision || page.seenThrough > peer.goalSeen.at || (page.seenThrough === peer.goalSeen.at && page.seenOffset > (peer.goalSeen.offset||0)))) {
      commitOrRollback(
        () => store.save(),
        () => {
          const previous = peer.goalSeen;
          peer.goalSeen = {revision, at:page.seenThrough, offset:Number.isSafeInteger(page.seenOffset)?page.seenOffset:0};
          return () => { peer.goalSeen = previous; };
        },
        undefined,
        { swallow: true },
      );
    }
    return attach(context);
  }

  function dispatch(input, token, allowLegacy = false, route, contact = true, allowEmergencyAck = true, versionReport) {
    const hash = digest(token || '');
    const legacy = allowLegacy && legacyHash === hash && !revoked.includes(hash);
    const peer = findPeer(hash);
    requireValid(peer || legacy, 401, 'Companion 凭证无效');
    const actor = peer || (legacy ? { id: 'companion', name: '旧配置凭证（本机）', legacy: true } : null);
    const hasReport = Boolean(versionReport && (versionReport.adapterVersion !== undefined || versionReport.catalogRevision !== undefined));
    if (input?.action === 'discover') {
      if (actor && hasReport) record(actor, route, false, versionReport);
      return capabilities(actor);
    }
    if (aliases.some(t => t.name === input?.action)) {
      const {action,...args} = input;
      return dispatchOperation((_,mapped) => dispatch(mapped,token,allowLegacy,route,contact,allowEmergencyAck,versionReport),
        capabilities(actor).tools,action,args);
    }
    if (ASSISTANT_ACTIONS.includes(input?.action)) {
      requireValid(goalScope(store,peer)==='all',403,'未授权管理全部目标');
      requireValid(!legacyExpectedAppGroupIdRequested(input),400,'预期应用组已停用，请改用 expectedApps 或 expectedDomains');
      validateAction(input);
      if (actor && contact) record(actor, route, true, versionReport);
      else if (actor && hasReport) record(actor, route, false, versionReport);
      if (input.action==='vigil_create_goal' && input.batch && input.dryRun === true) return previewCreation(input.batch,{cleanExpectedApps,cleanExpectedDomains});
      const {dryRun, ...request} = input;
      const receipt = requests.enqueue(peer,dryRun ? input : request);
      if (receipt.status==='accepted') touch();
      const effectiveWaitMs = input.waitMs === undefined
        ? (input.action === 'vigil_goal_receipt' ? 0 : 5000)
        : input.waitMs;
      if (effectiveWaitMs > 0 && (receipt.status === 'accepted' || receipt.status === 'pending')) {
        return requests.waitForReceipt(peer, input.id, effectiveWaitMs);
      }
      return receipt;
    }
    rejectRemovedGoalAction(input?.action);
    if (actor && contact) record(actor, route, input?.action !== 'discipline_heartbeat', versionReport);
    else if (actor && hasReport) record(actor, route, false, versionReport);
    const active = () => peer ? peers.includes(peer) : !revoked.includes(hash);
    if (input?.action === 'status') {
      const caps = capabilities(actor);
      return Promise.resolve(request({ action: 'status' }, peer?.id || 'companion', active)).then(async (guardianSummary) => {
        const out = {
          server: {
            version: VIGIL_VERSION,
            protocolVersion: VIGIL_PROTOCOL_VERSION,
            catalogRevision: CATALOG_REVISION,
            desktopOnline: Boolean(caps.permissions.desktop),
            disciplineMode: Boolean(store.state.guardianEnabled),
          },
          permissions: {
            goalScope: caps.permissions.scope,
            attachments: Boolean(caps.permissions.attachments),
            ruleScope: caps.permissions.ruleScope,
            emergency: Boolean(caps.permissions.emergency),
          },
          ...(caps.permissions.scope === 'all' ? {
            goalPlaybook: currentGoalPlaybook(),
            offlineGoalQueueCount: requests.offlineQueueCount(peer?.goalDevice),
          } : {}),
          activeGrants: guardianSummary.activeGrants || [],
          pendingRequests: guardianSummary.pendingRequests || [],
          pendingQuits: guardianSummary.pendingQuits || [],
        };
        try {
          const targetsSummary = await request({ action: 'targets' }, peer?.id || 'companion', active);
          if (targetsSummary && typeof targetsSummary === 'object') out.targets = targetsSummary;
        } catch { /* targets optional in degraded mode */ }
        if (caps.permissions.ruleScope !== 'off') {
          try {
            const r = await request({ action: 'rules' }, peer?.id || 'companion', active);
            const proposals = Array.isArray(r?.proposals) ? r.proposals.filter(p => p.status === 'pending') : [];
            out.rules = r;
            out.pendingRules = { count: proposals.length, baseDigest: r?.baseDigest || '', proposals };
          } catch {
            out.pendingRules = { count: 0, baseDigest: '', proposals: [] };
          }
        }
        if (peer?.emergency === true) {
          const em = store.state.emergency;
          out.pendingEmergency = em?.phase === 'waiting' && em.target
            ? [{
                requestId: em.requestId,
                target: em.target,
                reason: em.reason,
                waitEndsAt: em.waitEndsAt,
                receivedAt: em.receivedAt || 0,
                ackedAt: peerAckedAt(em, peer.id),
              }]
            : [];
        }
        return out;
      });
    }
    if (input?.action === 'discipline_heartbeat') {
      return store.disciplinePulse(input, actor);
    }
    if (input?.action === 'emergency_ack') {
      requireValid(allowEmergencyAck, 403, 'emergency_ack 仅限 HTTP 接口调用');
      requireValid(peer && peer.emergency === true, 403, '未授权应急审批');
      const result = store.recordCompanionEmergencyAck(peer, input);
      requireValid(result.ok, 409, result.error);
      const em = store.state.emergency;
      return {
        phase: em.phase,
        receivedAt: Number(em.receivedAt) || 0,
        ackedAt: result.ackedAt,
        alreadyAcked: result.alreadyAcked,
      };
    }
    if (input?.action === 'emergency_inbox' || input?.action === 'emergency_decide') {
      requireValid(peer?.emergency === true,403,'未授权应急审批');
      const em = store.state.emergency;
      if (input.action === 'emergency_inbox') return em.phase === 'waiting' && em.target
        ? { requestId: em.requestId, target: em.target, reason: em.reason, waitEndsAt: em.waitEndsAt,
          receivedAt: em.receivedAt || 0, ackedAt: peerAckedAt(em, peer.id) } : {};
      const result = store.decideCompanionEmergency(peer,input);
      requireValid(result.ok,409,result.error);
      if (em.phase !== 'waiting' || (Number(em.receivedAt) || 0) > 0) notifyEmergency();
      return {phase:em.phase,waitEndsAt:em.waitEndsAt};
    }
    const result = request(input, peer?.id || 'companion', active);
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
      {
        const pathname = (req.url || '').split('?')[0];
        if (pathname === '/api/companion/events') {
          requireValid(req.method === 'GET' && !req.headers.origin, 401, '无效的请求来源');
          const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(req.headers.authorization || '')?.[1];
          requireValid(token, 401);
          prune();
          const peer = findPeer(digest(token));
          requireValid(peer, 401, '配对已失效');
          const peerStreams = [...eventStreams].filter(stream => stream.peerId === peer.id).length;
          requireValid(peerStreams < 2 && eventStreams.size + subscriptions.size < COMPANION_EVENT_MAX_STREAMS, 429, '事件连接过多');
          record(peer, req.headers['x-vigil-route'], true, extractAdapterReport(req.headers));
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-store',
            'Connection': 'keep-alive',
            'X-Accel-Buffering': 'no',
          });
          const stream = {
            peerId: peer.id,
            channel: null,
            lastKey: '',
            lastPhase: '',
            lastEmergency: null,
            lastCatalogKey: '',
          };
          stream.channel = createSseChannel(res, {
            req,
            onClose: () => { eventStreams.delete(stream); },
          });
          eventStreams.add(stream);
          stream.channel.sendRaw(': connected\n\n');
          stream.channel.startHeartbeat(COMPANION_EVENT_PING_MS, () => {
            if (!peers.find(p => p.id === peer.id)) stream.channel.close();
          });
          notifyCatalog();
          if (!peer.emergency) return;
          const waiting = emergencyEvent(peer.id);
          if (waiting) {
            stream.lastKey = `${waiting.requestId}|${waiting.startedAt}|${waiting.waitEndsAt}|${waiting.receivedAt}`;
            stream.lastPhase = 'waiting';
            stream.lastEmergency = { requestId: waiting.requestId, startedAt: waiting.startedAt };
            writeEvent(stream, 'emergency', waiting);
          } else {
            const phase = store.state.emergency?.phase || 'idle';
            stream.lastPhase = phase;
            writeEvent(stream, 'emergency_clear', { phase });
          }
          return;
        }
      }
      if (req.method === 'GET' && !req.headers.origin) {
        const pathname = (req.url || '').split('?')[0];
        if (pathname === '/api/companion/bootstrap' || pathname.startsWith('/api/companion/adapter/')) {
          prune();
          const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(req.headers.authorization || '')?.[1];
          requireValid(token, 401);
          const hash = digest(token);
          if (pathname === '/api/companion/bootstrap') {
            requireValid(invitation?.bootstrapKey && invitation.hash === hash, 401, '配对已失效');
            const script = renderBootstrapScript(invitation.base, invitation.name, invitation.bootstrapKey);
            res.writeHead(200, {
              'Content-Type': 'text/x-shellscript; charset=utf-8',
              'Cache-Control': 'no-store',
              'X-Content-Type-Options': 'nosniff',
            });
            return res.end(script);
          }
          const file = pathname.slice('/api/companion/adapter/'.length);
          requireValid(file === 'manifest.json' || ADAPTER_FILES.includes(file), 404);
          requireValid(findPeer(hash) || invitation?.hash === hash, 401, '配对已失效');
          const content = file === 'manifest.json' ? readAdapterManifest() : readAdapterFile(file);
          res.writeHead(200, {
            'Content-Type': file.endsWith('.json') ? 'application/json; charset=utf-8' : 'text/javascript; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          });
          return res.end(content);
        }
      }
      if (req.url === '/mcp' && req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        return reply(405);
      }
      requireValid(req.method === 'POST' && ['/mcp', '/api/companion/pair', '/api/companion'].includes(req.url), 404);
      const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(req.headers.authorization || '')?.[1];
      requireValid(token && !req.headers.origin, 401);
      const input = await readCompanionBody(req, req.url === '/mcp' ? 'mcp' : req.url === '/api/companion/pair' ? 'pair' : 'http');
      const current = findPeer(digest(token));
      if (req.url === '/mcp' && req.headers['mcp-protocol-version'] && input.params?._meta?.['io.modelcontextprotocol/protocolVersion']) {
        requireValid(req.headers['mcp-protocol-version'] === input.params._meta['io.modelcontextprotocol/protocolVersion'],400,'协议版本不一致');
      }
      if (current) {
        const caps = capabilities(current);
        res.setHeader(ADAPTER_VERSION_HEADER, VIGIL_VERSION);
        res.setHeader(CATALOG_REVISION_HEADER, caps.catalogRevision);
        res.setHeader('X-Vigil-Access-Revision', caps.accessRevision);
      }
      if (req.url === '/mcp') {
        const result = await mcp(input, token, res, req.headers);
        if (res.headersSent) return;
        const upgrade = peerAdapterUpgrade(current);
        if (upgrade) res.setHeader(ADAPTER_UPGRADE_HEADER, upgrade.status);
        return result ? reply(200, result) : reply(202);
      }
      const route = req.headers['x-vigil-route'];
      const data = req.url === '/api/companion/pair'
        ? pair(input, token, route, req.headers)
        : { result: await withToday(input, token, false, route, true, true, extractAdapterReport(req.headers, input)) };
      const upgrade = peerAdapterUpgrade(current);
      if (upgrade) res.setHeader(ADAPTER_UPGRADE_HEADER, upgrade.status);
      reply(200, { ok: true, ...data });
    } catch (err) {
      if (err.statusCode === 429 && typeof err.details?.retryAfterMs === 'number' && err.details.retryAfterMs > 0) {
        res.setHeader('Retry-After', String(Math.max(1, Math.ceil(err.details.retryAfterMs / 1000))));
      }
      reply(err.statusCode || 400, { ok: false, error: err.statusCode ? err.message : '请求失败', ...(err.details ? {details:err.details} : {}) });
    }
  });
  server.maxConnections = 32;
  return {
    enabled: true, manage, dispatch, notifyEmergency, notifyOverview,
    async start() {
      listenError = '';
      try {
        const actual = await listenHttp(server, port, '127.0.0.1');
        localUrl = 'http://127.0.0.1:' + actual;
      } catch (err) {
        listenError = err instanceof Error ? err.message : String(err || 'listen failed');
        console.error(`[vigil-companion] failed to bind 127.0.0.1:${port}: ${listenError}`);
      }
    },
    stop() {
      for (const done of waiters) done(true);
      for (const stream of subscriptions) stream.close();
      requests.stop();
      for (const stream of [...eventStreams]) closeEventStream(stream);
      let dirty = false;
      const prev = [];
      for (const peer of peers) {
        const entry = activity.get(peer.id);
        if (!entry) continue;
        const nextRoute = entry.reportedRoute;
        if (peer.lastSeen !== entry.lastSeen || (nextRoute && peer.reportedRoute !== nextRoute)) {
          prev.push([
            peer,
            peer.lastSeen,
            peer.reportedRoute,
            Object.hasOwn(peer, 'lastSeen'),
            Object.hasOwn(peer, 'reportedRoute'),
          ]);
          peer.lastSeen = entry.lastSeen;
          if (nextRoute) peer.reportedRoute = nextRoute;
          dirty = true;
        }
      }
      if (dirty) {
        commitOrRollback(
          () => store.save(),
          () => {},
          () => {
            for (const [peer, oldSeen, oldRoute, hadSeen, hadRoute] of prev) {
              if (hadSeen) peer.lastSeen = oldSeen; else delete peer.lastSeen;
              if (hadRoute) peer.reportedRoute = oldRoute; else delete peer.reportedRoute;
            }
          },
          { swallow: true },
        );
      }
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
