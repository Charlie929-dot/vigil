import { emergencyTarget, emergencyTargetLabel } from './policy.js';
import { readCompanionBody } from './goal-inbox.mjs';
import { acquireDirectory } from './directory-lease.js';
import { proof } from './service-control.mjs';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createAgentLockPolicy,
  createEmptyPolicy,
  createPolicyFromPreset,
  extractHostname,
  isAssistantHost,
  isCurfewActiveAt,
  normalizeDomainList,
  normalizeProcessName,
  normalizeTasks,
  parseClockMinutes,
} from './policy.mjs';
import { applyExternalPresetToPolicy, loadExternalPreset } from './preset-loader.mjs';
import { timingSafeMatch, VigilRelayHub } from './relay.mjs';
import { MAX_CHAT_TEXT_LENGTH, PROPOSAL_TTL_MS } from './limits.js';
import { createUniqueId, todayIsoDate, VigilStore } from './store.mjs';
import { guardianStatus } from './status.js';
import {
  VIGIL_CAPABILITIES,
  VIGIL_PROTOCOL_VERSION,
  VIGIL_VERSION,
  evaluateComponentVersion,
} from './version.mjs';
import { getAgentBrainConfig } from './agent-brain.mjs';
import { sanitizePolicyPatch } from './policy-patch.mjs';

const MAX_PAIR_IP_ENTRIES = 2000;

function isLoopbackBindHost(rawHost) {
  const h = String(rawHost || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

function safeDecodeParam(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw Object.assign(new Error('Invalid URL parameter encoding'), { statusCode: 400 });
  }
}

function parseCorsOrigins(raw) {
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

function buildCorsHeaders(req, extraOrigins, corsOpts) {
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

async function readJsonBody(req, maxBytes = 1024 * 1024) {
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

function getBearerToken(req) {
  const auth = req.headers.authorization || '';
  if (auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  return '';
}

export function createVigilServer(options = {}) {
  const defaultDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'data');
  const dataDir = options.dataDir || process.env.VIGIL_DATA_DIR || defaultDir;
  const host = options.host || process.env.VIGIL_HOST || '0.0.0.0';
  const port = Number(options.port ?? process.env.VIGIL_PORT ?? 47820);
  const relayTcpPort = Number(options.relayTcpPort ?? process.env.VIGIL_RELAY_TCP_PORT ?? 0);
  const localTrial = options.localTrial ?? process.env.VIGIL_LOCAL_TRIAL === '1';

  const store = new VigilStore(dataDir, localTrial);
  const guardian = store.startLocalGuardian(host);
  const boot = crypto.randomUUID();
  const background = Boolean(guardian?.background);
  if (process.env.VIGIL_REQUIRE_BACKGROUND === '1' && !background) throw new Error('未启用独立审批');
  const agentBrainConfig = getAgentBrainConfig(options);
  store.setAgentBrainConfig(agentBrainConfig);
  const relayTokenOverride = String(options.relayToken ?? process.env.VIGIL_RELAY_TOKEN ?? '').trim();
  const extraCorsOrigins = parseCorsOrigins(options.corsOrigins ?? process.env.VIGIL_CORS_ORIGINS ?? '');
  const corsOpts = { allowNullOrigin: localTrial || isLoopbackBindHost(host) };
  const trustProxy = Boolean(options.trustProxy ?? process.env.VIGIL_TRUST_PROXY === '1');
  const pairWindowMs = Math.max(1000, Number(options.pairWindowMs ?? 10 * 60 * 1000));
  const pairMaxIpFailures = Math.max(1, Number(options.pairMaxIpFailures ?? 5));
  const pairLockoutThreshold = Math.max(1, Number(options.pairLockoutThreshold ?? 10));
  const pairGlobalWindowMax = Math.max(pairLockoutThreshold, Number(options.pairGlobalWindowMax ?? 20));
  const pairIpFailures = new Map(); // ip -> number[]
  const pairGlobalFailures = [];
  let consecutivePairFailures = 0;

  function getClientIp(req) {
    if (trustProxy) {
      const fwd = req.headers['x-forwarded-for'];
      if (typeof fwd === 'string' && fwd.trim()) {
        // Rightmost entry is appended by the trusted reverse proxy (prevents client-spoofed leftmost IP)
        const hops = fwd.split(',').map((s) => s.trim()).filter(Boolean);
        if (hops.length > 0) return hops[hops.length - 1];
      }
    }
    return String(req.socket?.remoteAddress || 'unknown');
  }

  function prunePairIpFailures(now) {
    if (pairIpFailures.size <= 500) return;
    for (const [ip, list] of pairIpFailures.entries()) {
      const fresh = list.filter((ts) => now - ts < pairWindowMs);
      if (fresh.length > 0) pairIpFailures.set(ip, fresh);
      else pairIpFailures.delete(ip);
    }
    while (pairIpFailures.size >= MAX_PAIR_IP_ENTRIES) {
      const oldestKey = pairIpFailures.keys().next().value;
      if (oldestKey === undefined) break;
      pairIpFailures.delete(oldestKey);
    }
  }

  function resetPairRateLimiter() {
    pairIpFailures.clear();
    pairGlobalFailures.length = 0;
    consecutivePairFailures = 0;
  }

  function sendJson(req, res, status, payload, extraHeaders = {}) {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      ...buildCorsHeaders(req, extraCorsOrigins, corsOpts),
      ...extraHeaders,
    });
    res.end(body);
  }

  function authenticateAdminToken(token) {
    if (!token) return false;
    return timingSafeMatch(token, store.state.adminToken);
  }

  function authenticateRelayAgentToken(token) {
    if (!token) return false;
    if (timingSafeMatch(token, store.state.adminToken)) return true;
    if (relayTokenOverride && timingSafeMatch(token, relayTokenOverride)) return true;
    return false;
  }

  function isGuardianReply(m) {
    return Boolean(m && m.role === 'guardian' && !m.proactive && !m.systemNotice);
  }

  // A reply covers the burst through its target, even if newer messages
  // arrived while the agent was composing it. Untargeted replies cover all prior messages.
  function unansweredChats() {
    const messages = store.state.messages;
    const targets = new Set();
    const pending = [];
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (isGuardianReply(m)) {
        if (!m.replyTo) break;
        targets.add(m.replyTo);
      } else if (m.role === 'user') {
        if (targets.has(m.id)) break;
        pending.push(m);
      }
    }
    return pending.reverse();
  }

  function recoverableChats() {
    const pending = store.state.pendingChat;
    if (!pending || !['waiting', 'stalled'].includes(pending.status)) return [];
    return unansweredChats().filter((m) => m.relayChat);
  }

  function recoveryFrame(msg) {
    const pending = store.state.pendingChat;
    const latest = pending?.userMessageId === msg.id ? pending : null;
    const id = latest?.frameId || msg.relayFrameId || msg.id;
    return {
      type: 'chat', id, userMessageId: msg.id, text: msg.text, ts: latest?.createdAt || msg.timestamp,
      ...(id !== msg.id ? { retry: true, retryOf: msg.id, retryMessageId: msg.id } : {}),
    };
  }

  function buildRecentAuditContext(now = Date.now()) {
    const windowMs = 15 * 60 * 1000;
    const rawAudit = Array.isArray(store.state.auditLog) ? store.state.auditLog : [];
    const recentAudit = rawAudit
      .filter((a) => a && Number(a.timestamp) > 0 && now - Number(a.timestamp) <= windowMs)
      .slice(0, 6)
      .map((a) => ({
        id: a.id,
        kind: a.kind,
        title: String(a.title || '').slice(0, 120),
        detail: String(a.detail || '').slice(0, 160),
        ts: a.timestamp,
        ageSeconds: Math.max(0, Math.round((now - Number(a.timestamp)) / 1000)),
      }));
    const activeTempDomainBlocks = Array.isArray(store.state.tempDomainBlocks)
      ? store.state.tempDomainBlocks
          .filter((b) => b && Number(b.expiresAt) > now)
          .map((b) => ({
            id: b.id,
            domain: b.domain,
            expiresAt: b.expiresAt,
            remainingSeconds: Math.max(1, Math.ceil((Number(b.expiresAt) - now) / 1000)),
          }))
      : [];
    return { recentAudit, activeTempDomainBlocks };
  }

  function buildInlineChatContext(currentMsgId = '', { isDrain = false } = {}) {
    const now = Date.now();
    const msgs = Array.isArray(store.state.messages) ? store.state.messages : [];
    const prior = currentMsgId ? msgs.filter((m) => m.id !== currentMsgId) : msgs;
    const recentMessages = prior.slice(-6).map((m) => ({
      id: m.id,
      role: m.role,
      text: String(m.text || '').slice(0, 300),
      ts: m.timestamp,
    }));
    const unansweredMessages = unansweredChats()
      .filter((m) => m.id !== currentMsgId)
      .slice(-5)
      .map((m) => ({
        id: m.id,
        text: String(m.text || '').slice(0, 300),
        ts: m.timestamp,
      }));
    let latestUserId = '';
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i].role === 'user' && msgs[i].id) {
        latestUserId = msgs[i].id;
        break;
      }
    }
    const latestUserMessageId = isDrain
      ? latestUserId || currentMsgId || ''
      : currentMsgId || latestUserId || '';
    const superseded = Boolean(
      isDrain && currentMsgId && latestUserMessageId && latestUserMessageId !== currentMsgId,
    );
    const { recentAudit, activeTempDomainBlocks } = buildRecentAuditContext(now);
    return {
      recentMessages,
      unansweredMessages,
      recentAudit,
      ...(activeTempDomainBlocks.length > 0 ? { activeTempDomainBlocks } : {}),
      ...(latestUserMessageId ? { latestUserMessageId } : {}),
      ...(superseded ? { superseded: true, supersededBy: latestUserMessageId } : {}),
    };
  }

  function markTargetUserMessageSeen(replyToId = '') {
    const msgs = Array.isArray(store.state.messages) ? store.state.messages : [];
    const targetId = String(replyToId || '').trim();
    let startIdx = -1;

    if (targetId) {
      startIdx = msgs.findIndex((m) => m.role === 'user' && m.id === targetId);
      if (startIdx < 0 || msgs[startIdx].receipt === 'queued') {
        return [];
      }
    } else {
      const pendingId = String(store.state.pendingChat?.userMessageId || '').trim();
      if (pendingId) {
        const pendingIdx = msgs.findIndex((m) => m.role === 'user' && m.id === pendingId);
        if (pendingIdx >= 0) {
          if (msgs[pendingIdx].receipt === 'queued') {
            return [];
          }
          startIdx = pendingIdx;
        }
      }
      if (startIdx < 0) {
        startIdx = msgs.length - 1;
      }
    }

    const seenIds = [];
    for (let i = startIdx; i >= 0; i--) {
      const m = msgs[i];
      if (isGuardianReply(m)) {
        break;
      }
      if (m.role === 'user' && m.receipt !== 'queued') {
        if (m.receipt !== 'seen') {
          m.receipt = 'seen';
          seenIds.push(m.id);
        }
      }
    }
    return seenIds;
  }

  function resolveIncomingProposal(rawProposal, signedProposal, now = Date.now()) {
    if (signedProposal && typeof signedProposal === 'object') {
      const hasExecutableSignedArtifact = Boolean(signedProposal.signedToken || signedProposal.signedEnvelope);
      if (!hasExecutableSignedArtifact) return undefined;
      return {
        ...signedProposal,
        id: signedProposal.id || createUniqueId('prop', now),
        status: signedProposal.status || 'pending',
        expiresAt: Number(signedProposal.expiresAt || now + PROPOSAL_TTL_MS),
        applicable: true,
      };
    }
    if (rawProposal && typeof rawProposal === 'object') {
      return {
        id: rawProposal.id || createUniqueId('prop', now),
        title: String(rawProposal.title || `提议操作 · ${rawProposal.type || 'action'}`).slice(0, 120),
        summary: String(rawProposal.summary || '需要外部模型直接签署后才能执行').slice(0, 300),
        action: rawProposal.action && typeof rawProposal.action === 'object'
          ? rawProposal.action
          : { ...rawProposal, type: rawProposal.type },
        signature: '',
        digest: '',
        status: 'pending',
        expiresAt: now + PROPOSAL_TTL_MS,
        applicable: false,
        inapplicableReason: '需由外部模型直接签署提案后执行',
      };
    }
    return undefined;
  }

  function applyPreSignedVerdictToken(tokenRaw) {
    const token = String(tokenRaw || '').trim();
    if (/^group[12]:/.test(token)) return store.applySignedGrantToken(token);
    if (token.startsWith('emergency2:')) return store.applySignedEmergencyVerdict(token);
    if (token.startsWith('curfew1:')) return store.applySignedCurfewPass(token);
    if (token.startsWith('temp1:')) return store.applySignedTempGrant(token);
    if (token.startsWith('bonus1:')) return store.applySignedBonusGrant(token);
    if (token.startsWith('revoke1:')) return store.applySignedRevoke(token);
    return { ok: false, error: 'Unsupported signed proposal token' };
  }

  const handledAlertIds = new Map();
  async function handleSecurityAlert(rawFrame, { device = null, alreadyRelayed = false } = {}) {
    const text = String(rawFrame?.text || '').trim().slice(0, 400);
    if (!text) return { duplicate: false, delivered: false, queued: false };
    const now = Number(rawFrame?.ts || Date.now());
    const alertId = String(rawFrame?.id || createUniqueId('alert', now)).trim().slice(0, 96);
    if (handledAlertIds.has(alertId)) {
      return { duplicate: true, delivered: false, queued: false };
    }
    handledAlertIds.set(alertId, now);
    if (handledAlertIds.size > 500) {
      const oldest = handledAlertIds.keys().next().value;
      if (oldest !== undefined) handledAlertIds.delete(oldest);
    }

    const kind = String(rawFrame?.kind || 'security_alert').slice(0, 64);
    const auditTitle =
      kind === 'desktop_quit'
        ? '桌面端已退出（已授权）'
        : kind === 'desktop_quit_attempt'
          ? '桌面端尝试退出托盘（已拦截）'
          : kind === 'desktop_killed'
            ? '桌面端被异常强杀并已自动拉起'
            : kind === 'extension_disconnected'
              ? '浏览器扩展疑似被禁用或失联'
              : '桌面端上报安全告警';

    store.appendAudit('emergency', auditTitle, text.slice(0, 140));
    const noticeMsg = {
      id: `sys-${alertId}`,
      role: 'guardian',
      text: `【安全通知】${text}`,
      timestamp: now,
      systemNotice: true,
      proactive: true,
      clearPending: false,
    };
    if (!store.state.messages.some((m) => m.id === noticeMsg.id)) {
      store.state.messages.push(noticeMsg);
    }
    store.save();

    const normalized = {
      ...rawFrame,
      type: 'alert',
      id: alertId,
      kind,
      text,
      deviceId: rawFrame?.deviceId || device?.id || '',
      from: rawFrame?.from || device?.name || 'Desktop',
      ts: now,
    };

    let relayDelivery = { delivered: alreadyRelayed, queued: false };
    if (!alreadyRelayed && !guardian) {
      relayHub.markSeen('agent', alertId);
      relayDelivery = relayHub.deliverToAgent(normalized, { queueIfOffline: true });
    }

    return {
      duplicate: false,
      delivered: Boolean(relayDelivery.delivered),
      queued: Boolean(relayDelivery.queued),
    };
  }

  const relayHub = new VigilRelayHub({
    dataDir,
    authenticateHuman: (token) => store.authenticateDevice(token),
    authenticateAgent: (token) =>
      authenticateRelayAgentToken(token) ? { id: 'pa-admin', name: store.state.agentName } : null,
    getAuthorityMeta: () => {
      const auth = store.getActiveAuthority();
      return {
        authority_mode: auth.mode,
        authority_fingerprint: auth.fingerprint,
        agent_name: store.state.agentName,
      };
    },
    enrichHumanFrame: (frame, opts) =>
      frame.type === 'chat' ? buildInlineChatContext(frame.userMessageId || frame.id, opts) : null,
    isQueuedFrameObsolete: (role, item) => {
      if (role !== 'agent' || item?.type !== 'chat') return false;
      const id = item.userMessageId || item.retryOf || item.id;
      return store.state.messages.some((m) => m.role === 'user' && m.id === id) &&
        !unansweredChats().some((m) => m.id === id);
    },
    shouldDeliverToAgent: () => true,
    shouldQueueForAgent: (frame) => {
      if (frame.type !== 'chat') return true;
      const mode = store.getEffectiveAgentMode();
      return mode === 'relay' || mode === 'mcp_inbox';
    },
    onHumanFrame: async (frame, session, delivery, sendAck) => {
      if (frame.type === 'chat' && frame.text) {
        const now = Date.now();
        const userMsgId = String(frame.userMessageId || frame.retryMessageId || frame.id);
        const isRetry = Boolean(frame.retry || frame.retryOf || frame.retryMessageId);
        const text = String(frame.text).trim();
        let userMsg = store.state.messages.find((m) => m.id === userMsgId && m.role === 'user');
        const createdNew = !userMsg;

        if (!userMsg) {
          userMsg = {
            id: userMsgId,
            role: 'user',
            text,
            timestamp: frame.ts || now,
            receipt: delivery.delivered ? 'delivered' : delivery.queued ? 'queued' : 'sent',
          };
          store.state.messages.push(userMsg);
        } else if (isRetry) {
          userMsg.receipt = delivery.delivered ? 'delivered' : delivery.queued ? 'queued' : 'sent';
        } else {
          return;
        }

        if (delivery.delivered || delivery.queued) {
          userMsg.relayChat = true;
          userMsg.relayFrameId = frame.id;
          store.state.pendingChat = {
            id: `chat-${userMsg.id}`,
            userMessageId: userMsg.id,
            text: userMsg.text,
            createdAt: isRetry ? now : userMsg.timestamp,
            frameId: frame.id,
            status: 'waiting',
            delivery: delivery.delivered ? 'delivered' : 'queued',
          };
          store.save();
          return;
        }

        // External assistant disconnected before accepting the chat.
        // Unconfigured fallback: do not keep phantom user message if newly created
        if (createdNew) {
          store.state.messages = store.state.messages.filter((m) => m.id !== userMsg.id);
        }
        sendAck?.({
          delivered: false,
          queued: false,
          code: 'NO_AGENT_CONNECTED',
          error: '当前服务端尚未接入外部助手，请先连接 Relay Bridge 或 MCP。',
        });
      } else if (frame.type === 'alert' && frame.text) {
        await handleSecurityAlert(frame, {
          device: (frame.deviceId && store.state.devices?.[frame.deviceId]) || {
            id: frame.deviceId || session.id,
            name: frame.from || session.name || 'Desktop',
          },
          alreadyRelayed: Boolean(delivery.delivered || delivery.queued),
        });
      }
    },
    onAgentOffline: recoverUnreadChat,
    recoverAgentChats: () => recoverableChats().map(recoveryFrame),
    onAgentConnected: (session) => {
      store.markRelayAgentConnected();
      if (session.declaredName) {
        store.setAgentName(session.declaredName);
      }
    },
    onQueueDrained: (role, items) => {
      if (role === 'agent' && Array.isArray(items) && items.length > 0) {
        store.markQueuedMessagesDelivered(
          items.flatMap((i) => [i.userMessageId, i.retryOf, i.id]).filter(Boolean),
        );
      }
    },
    onAgentFrame: async (frame) => {
      if (frame.type === 'seen') {
        const target = frame.id
          ? store.state.messages.find((m) => m.id === frame.id && m.role === 'user')
          : [...store.state.messages].reverse().find((m) => m.role === 'user');
        if (target) {
          target.receipt = 'seen';
          store.saveDeferred();
        }
        return {};
      }

      if (frame.type === 'reply') {
        const text = String(frame.text || '').trim();
        if (!text) throw new Error('Empty reply text');
        const replyTs = Number(frame.ts || Date.now());
        const isProactive = frame.clearPending === false || frame.proactive === true;
        const proposal = await resolveIncomingProposal(frame.proposal, frame.signedProposal, replyTs);
        const requestedId = frame.id ? String(frame.id) : '';
        const collidesWithExisting =
          Boolean(requestedId) &&
          store.state.messages.some((m) => m.id === requestedId && m.role === 'user');
        const replyId =
          !requestedId || collidesWithExisting
            ? createUniqueId('g-rel', replyTs)
            : requestedId;
        const replyTo = isProactive
          ? undefined
          : frame.replyTo || frame.reply_to || (collidesWithExisting ? requestedId : undefined);
        const replyMsg = {
          id: replyId,
          role: 'guardian',
          text,
          timestamp: replyTs,
          ...(replyTo ? { replyTo } : {}),
          ...(isProactive ? { proactive: true } : {}),
          receipt: proposal ? 'signed' : undefined,
          proposal,
        };
        let seenIds = [];
        if (!isProactive) {
          seenIds = markTargetUserMessageSeen(replyTo);
          store.clearPendingChatForReply(replyTo);
        }
        store.state.messages.push(replyMsg);
        store.save();
        if (seenIds.length > 0) {
          relayHub.broadcastToHumans({
            type: 'seen',
            id: seenIds[0],
            ids: seenIds,
            agentName: store.state.agentName,
            ts: replyTs,
          });
        }
        return {
          broadcastExtra: {
            message: replyMsg,
            ...(replyTo ? { replyTo } : {}),
            ...(seenIds.length > 0 ? { seenIds } : {}),
            ...(isProactive ? { clearPending: false, proactive: true } : {}),
          },
        };
      }

      if (frame.type === 'policy_envelope' && frame.envelope) {
        const r = store.applySignedPolicyEnvelope(
          frame.envelope,
          frame.auditTitle || 'Personal Agent 经中继签发新策略',
          frame.auditDetail || '',
        );
        if (!r.ok) throw new Error(r.error);
        return { ackExtra: { revision: r.revision, digest: r.digest } };
      }

      if (frame.type === 'verdict' && frame.token) {
        const token = String(frame.token).trim();
        if (/^group[12]:/.test(token)) {
          const r = store.applySignedGrantToken(token);
          if (!r.ok) throw new Error(r.error);
          return { ackExtra: { kind: 'group_grant' } };
        }
        if (token.startsWith('emergency2:')) {
          const r = store.applySignedEmergencyVerdict(token);
          if (!r.ok) throw new Error(r.error);
          return { ackExtra: { kind: 'emergency' } };
        }
        if (token.startsWith('curfew1:')) {
          const r = store.applySignedCurfewPass(token);
          if (!r.ok) throw new Error(r.error);
          return { ackExtra: { kind: 'curfew_pass' } };
        }
        if (token.startsWith('quit1:')) {
          const r = store.applySignedQuitPass(token);
          if (!r.ok) throw new Error(r.error);
          return { ackExtra: { kind: 'quit_pass' } };
        }
        if (token.startsWith('temp1:')) {
          const r = store.applySignedTempGrant(token);
          if (!r.ok) throw new Error(r.error);
          return { ackExtra: { kind: 'temp_grant', grant: r.grant } };
        }
        if (token.startsWith('bonus1:')) {
          const r = store.applySignedBonusGrant(token);
          if (!r.ok) throw new Error(r.error);
          return { ackExtra: { kind: 'bonus_grant', grant: r.grant } };
        }
        if (token.startsWith('revoke1:')) {
          const r = store.applySignedRevoke(token);
          if (!r.ok) throw new Error(r.error);
          return { ackExtra: { kind: 'revoke', scope: r.scope } };
        }
        if (token.startsWith('veto1:')) {
          const r = store.vetoOrCancelRecovery(true, token);
          if (!r.ok) throw new Error(r.error);
          return { ackExtra: { kind: 'recovery_veto' } };
        }
        throw new Error('Unknown signed verdict token prefix');
      }
      return {};
    },
  });

  store.setRelayHub(relayHub);

  // A socket write may succeed just before the bridge disconnects. Replay once
  // with the original frame ID so bridges with a persisted inbox deduplicate it.
  function recoverUnreadChat() {
    const pending = store.state.pendingChat;
    if (pending?.delivery !== 'delivered' || pending.recoveredAt || store.getEffectiveAgentMode() !== 'relay') return;
    const id = pending.userMessageId;
    const msg = store.state.messages.find((m) => m.role === 'user' && m.id === id);
    if (msg?.receipt !== 'delivered' || !unansweredChats().some((m) => m.id === id)) return;
    if (!relayHub.queues.agent.some((item) => (item.userMessageId || item.id) === id)) {
      relayHub.deliverToAgent(recoveryFrame(msg));
    }
    msg.receipt = 'queued';
    pending.delivery = 'queued';
    pending.status = 'waiting';
    pending.recoveredAt = Date.now();
    delete pending.stalledAt;
    store.save();
  }
  recoverUnreadChat();

  let timerId = null;
  let listeningPort = port;

  function resolveCallbackBaseUrl(req) {
    if (agentBrainConfig.publicUrl) {
      return agentBrainConfig.publicUrl;
    }
    const effectivePort = listeningPort || port;
    const fallbackHost =
      host === '0.0.0.0' || host === '::'
        ? '127.0.0.1'
        : host.includes(':') && !host.startsWith('[')
          ? `[${host}]`
          : host;
    const fallbackBase = `http://${fallbackHost}:${effectivePort}`;
    const rawHost = typeof req?.headers?.host === 'string' ? req.headers.host.trim() : '';
    if (!rawHost || /[\s\\/@?#]/.test(rawHost)) {
      return fallbackBase;
    }
    try {
      const parsed = new URL(`http://${rawHost}`);
      const parsedPort = parsed.port ? Number(parsed.port) : 80;
      if (
        !parsed.username &&
        !parsed.password &&
        parsed.pathname === '/' &&
        isLoopbackBindHost(parsed.hostname) &&
        parsedPort === effectivePort
      ) {
        return `http://${parsed.host}`;
      }
    } catch {
      // ignore malformed Host header
    }
    return fallbackBase;
  }

  const server = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      const origin = req.headers.origin;
      const corsHeaders = buildCorsHeaders(req, extraCorsOrigins, corsOpts);
      if (typeof origin === 'string' && origin.trim() && !corsHeaders['Access-Control-Allow-Origin']) {
        res.writeHead(403, corsHeaders);
        res.end();
        return;
      }
      res.writeHead(204, corsHeaders);
      res.end();
      return;
    }

    try {
      let urlObj;
      try {
        urlObj = new URL(req.url || '/', 'http://localhost');
      } catch {
        sendJson(req, res, 400, { ok: false, error: 'Invalid request URL' });
        return;
      }
      const pathname = urlObj.pathname;
      if (guardian) {
        if (background && pathname === '/api/guardian/stop' && req.method === 'POST' && options.shutdown &&
            timingSafeMatch(getBearerToken(req), proof(store.state.adminToken, 'stop:' + boot))) {
          guardian.freeze();
          res.once('finish', options.shutdown);
          return sendJson(req, res, 200, { ok: true });
        }
        if (pathname === '/api/companion' && req.method === 'POST') {
          if (req.headers.origin) {
            return sendJson(req, res, 401, { ok: false, error: '无效的请求来源' }, { 'Cache-Control': 'no-store' });
          }
          const result = await guardian.companions.dispatch(await readCompanionBody(req), getBearerToken(req), true);
          return sendJson(req, res, 200, { ok: true, result }, { 'Cache-Control': 'no-store' });
        }
        if (pathname === '/api/guardian/companions' && req.method === 'POST') {
          if (!authenticateAdminToken(getBearerToken(req)) || !store.authenticateDevice(req.headers['x-device-token'])) {
            return sendJson(req, res, 403, { ok: false, error: '仅限本机管理' });
          }
          res.setHeader('Cache-Control', 'no-store');
          return sendJson(req, res, 200, { ok: true, ...await guardian.companions.manage(await readJsonBody(req)) });
        }
        // Deny new privileged endpoints by default, including signed artifact imports and 72h key recovery.
        const allowed = ['/health', '/api/health', '/api/pair', '/api/state', '/api/heartbeat',
          '/api/alerts', '/api/guardian', '/api/emergency/start', '/api/emergency/cancel', '/api/focus/complete',
          '/api/presets/external'];
        if (!allowed.includes(pathname) && !(pathname === '/api/setup/initial-policy' && !store.state.onboardingDone)) {
          return sendJson(req, res, 403, { ok: false, error: 'Guardian 模式禁止直接授权' });
        }
      }
      // Public health probe
      if (req.method === 'GET' && (pathname === '/health' || pathname === '/api/health')) {
        const auth = store.getActiveAuthority();
        const presence = relayHub.getPresenceSnapshot();
        const signature = store.verifyCurrentPolicySignature();
        const effectiveMode = store.getEffectiveAgentMode();
        const brainStatus = guardianStatus({
          mode: effectiveMode,
          relayOnline: presence.agentOnline,
        });
        sendJson(req, res, 200, {
          ok: true,
          service: 'vigil-digital-parent',
          runtime: localTrial || background ? { boot, background,
            proof: proof(store.state.adminToken, 'status:' + urlObj.searchParams.get('challenge') + ':' + boot + ':' + background),
          } : undefined,
          version: VIGIL_VERSION,
          protocolVersion: VIGIL_PROTOCOL_VERSION,
          capabilities: [...VIGIL_CAPABILITIES],
          agentName: store.state.agentName,
          fingerprint: auth.fingerprint,
          authorityMode: auth.mode,
          canServerSign: auth.canServerSign,
          localTrial,
          signature,
          relay: {
            wsPath: '/ws/relay',
            tcpPort: relayTcpPort || undefined,
            agentOnline: presence.agentOnline,
            agentCount: presence.agentCount,
            humanOnline: presence.humanOnline,
          },
          agentBrain: {
            mode: effectiveMode,
            localGuardian: Boolean(guardian),
            online: Boolean(guardian) || brainStatus.online,
            relayOnline: presence.agentOnline,
          },
        });
        return;
      }

      // Pair device using 6-char code (rate-limited per IP + global lockout after consecutive failures)
      if (req.method === 'POST' && pathname === '/api/pair') {
        const now = Date.now();
        prunePairIpFailures(now);
        const clientIp = getClientIp(req);
        const ipHistory = (pairIpFailures.get(clientIp) || []).filter((ts) => now - ts < pairWindowMs);
        if (ipHistory.length > 0) pairIpFailures.set(clientIp, ipHistory);
        else pairIpFailures.delete(clientIp);

        while (pairGlobalFailures.length > 0 && now - pairGlobalFailures[0] >= pairWindowMs) {
          pairGlobalFailures.shift();
        }

        if (ipHistory.length >= pairMaxIpFailures) {
          const retryAfter = Math.max(1, Math.ceil((ipHistory[0] + pairWindowMs - now) / 1000));
          sendJson(
            req,
            res,
            429,
            { ok: false, error: '配对失败次数过多，请稍后再试', retryAfter },
            { 'Retry-After': String(retryAfter) },
          );
          return;
        }
        if (pairGlobalFailures.length >= pairGlobalWindowMax) {
          const retryAfter = Math.max(1, Math.ceil((pairGlobalFailures[0] + pairWindowMs - now) / 1000));
          sendJson(
            req,
            res,
            429,
            { ok: false, error: '服务端配对请求过于频繁，请稍后再试', retryAfter },
            { 'Retry-After': String(retryAfter) },
          );
          return;
        }

        const body = await readJsonBody(req);
        if (store.state.pairing?.invalidated) {
          sendJson(req, res, 401, {
            ok: false,
            code: 'PAIRING_CODE_INVALIDATED',
            error: '当前配对码已因多次失败而作废，请管理员重新生成配对码',
          });
          return;
        }

        const paired = store.pairDevice(body.code, body.deviceName, body.platform);
        if (!paired) {
          ipHistory.push(now);
          pairIpFailures.set(clientIp, ipHistory);
          pairGlobalFailures.push(now);
          consecutivePairFailures += 1;

          if (consecutivePairFailures >= pairLockoutThreshold) {
            store.invalidatePairingCode(`连续 ${consecutivePairFailures} 次配对失败，当前 6 位配对码已自动作废`);
            sendJson(req, res, 401, {
              ok: false,
              code: 'PAIRING_CODE_INVALIDATED',
              error: '连续配对失败过多，当前配对码已自动作废，请重新生成配对码',
            });
            return;
          }

          sendJson(req, res, 401, { ok: false, error: '配对码不正确或已过期，请核对后重试' });
          return;
        }

        pairIpFailures.delete(clientIp);
        consecutivePairFailures = 0;
        sendJson(req, res, 200, {
          ok: true,
          deviceId: paired.deviceId,
          deviceToken: paired.deviceToken,
          snapshot: store.getClientSnapshot(),
        });
        return;
      }

      // Admin APIs (for ANY Personal Agent / MCP / Bridge / Self-hosted owner)
      if (pathname.startsWith('/api/admin/')) {
        const token = getBearerToken(req);
        if (!authenticateAdminToken(token)) {
          sendJson(req, res, 401, { ok: false, error: 'Unauthorized admin token' });
          return;
        }

        if (req.method === 'GET' && pathname === '/api/admin/presets/external') {
          const ext = loadExternalPreset({ presetFile: options.presetFile });
          sendJson(req, res, 200, { ok: true, ...ext });
          return;
        }

        if (req.method === 'GET' && pathname === '/api/admin/overview') {
          const presence = relayHub.getPresenceSnapshot();
          const outdatedBridge = (presence.agents || []).find(
            (a) => !Number.isFinite(Number(a?.protocolVersion)) || Number(a.protocolVersion) < VIGIL_PROTOCOL_VERSION,
          );
          const refAgent = outdatedBridge || (presence.agents || [])[0] || null;
          const versionCheck = evaluateComponentVersion({
            serverUrl: resolveCallbackBaseUrl(req),
            serverVersion: VIGIL_VERSION,
            serverProtocolVersion: VIGIL_PROTOCOL_VERSION,
            serverCapabilities: VIGIL_CAPABILITIES,
            bridgeVersion: refAgent?.bridgeVersion || '',
            bridgeProtocolVersion: refAgent ? refAgent.protocolVersion || 0 : null,
            expectedProtocolVersion: VIGIL_PROTOCOL_VERSION,
          });
          sendJson(req, res, 200, {
            ok: true,
            localTrial,
            telemetryFreshness: store.getTelemetryFreshness(),
            relayPresence: presence,
            versionCheck,
            snapshot: store.getClientSnapshot(),
          });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/admin/authority') {
          const body = await readJsonBody(req);
          const r = store.configureExternalAuthority({
            publicKeyPem: body.publicKeyPem,
            agentName: body.agentName,
            initialSignedEnvelope: body.initialSignedEnvelope,
          });
          if (!r.ok) {
            sendJson(req, res, 400, r);
            return;
          }
          sendJson(req, res, 200, { ok: true, fingerprint: r.fingerprint, snapshot: store.getClientSnapshot() });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/admin/profile') {
          const body = await readJsonBody(req);
          const nextName = String(body.agentName || '').trim().slice(0, 48);
          if (!nextName) {
            sendJson(req, res, 400, { ok: false, error: 'agentName 不能为空' });
            return;
          }
          store.setAgentName(nextName);
          relayHub.broadcastToHumans({
            type: 'presence',
            role: 'agent',
            online: relayHub.isPeerOnline('agent'),
            agentName: store.state.agentName,
            presence: relayHub.getPresenceSnapshot(),
            ts: Date.now(),
          });
          sendJson(req, res, 200, {
            ok: true,
            agentName: store.state.agentName,
            snapshot: store.getClientSnapshot(),
          });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/admin/signed-envelope') {
          const body = await readJsonBody(req);
          const r = store.applySignedPolicyEnvelope(body.envelope, body.auditTitle, body.auditDetail);
          if (!r.ok) {
            sendJson(req, res, 400, r);
            return;
          }
          sendJson(req, res, 200, { ok: true, ...r, snapshot: store.getClientSnapshot() });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/admin/signed-grant') {
          const body = await readJsonBody(req);
          const r = store.applySignedGrantToken(body.token);
          if (!r.ok) {
            sendJson(req, res, 400, r);
            return;
          }
          sendJson(req, res, 200, { ok: true, grant: r.grant, snapshot: store.getClientSnapshot() });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/admin/discipline') {
          const pulse = store.disciplinePulse(await readJsonBody(req));
          return sendJson(req,res,200,{ok:true,...pulse});
        }

        if (req.method === 'POST' && pathname === '/api/admin/signed-emergency') {
          const body = await readJsonBody(req);
          const r = store.applySignedEmergencyVerdict(body.token);
          if (!r.ok) {
            sendJson(req, res, 400, r);
            return;
          }
          sendJson(req, res, 200, { ok: true, verdict: r.verdict, snapshot: store.getClientSnapshot() });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/admin/signed-curfew-pass') {
          const body = await readJsonBody(req);
          const r = store.applySignedCurfewPass(body.token);
          if (!r.ok) {
            sendJson(req, res, 400, r);
            return;
          }
          sendJson(req, res, 200, { ok: true, expiresAt: r.expiresAt, snapshot: store.getClientSnapshot() });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/admin/signed-quit') {
          const body = await readJsonBody(req);
          const r = store.applySignedQuitPass(body.token);
          if (!r.ok) {
            sendJson(req, res, 400, r);
            return;
          }
          sendJson(req, res, 200, { ok: true, expiresAt: r.expiresAt, token: r.token, snapshot: store.getClientSnapshot() });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/admin/temp-grant') {
          const body = await readJsonBody(req);
          const r = body.token
            ? store.applySignedTempGrant(body.token)
            : store.issueServerTempGrant({
                kind: body.kind,
                targets: body.targets,
                minutes: body.minutes || 30,
                bypassCurfew: Boolean(body.bypassCurfew),
              });
          if (!r.ok) {
            sendJson(req, res, 400, r);
            return;
          }
          sendJson(req, res, 200, { ok: true, grant: r.grant, snapshot: store.getClientSnapshot() });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/admin/bonus-grant') {
          const body = await readJsonBody(req);
          const r = body.token
            ? store.applySignedBonusGrant(body.token)
            : store.issueServerBonusGrant({
                extraMinutes: body.extraMinutes ?? body.minutes ?? 30,
                reason: body.reason || '',
              });
          if (!r.ok) {
            sendJson(req, res, 400, r);
            return;
          }
          sendJson(req, res, 200, { ok: true, grant: r.grant, snapshot: store.getClientSnapshot() });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/admin/revoke') {
          const body = await readJsonBody(req);
          const scope = body.grantId ? `id:${body.grantId}` : (body.scope || 'all');
          const r = body.token
            ? store.applySignedRevoke(body.token)
            : store.issueServerRevoke(scope);
          if (!r.ok) {
            sendJson(req, res, 400, r);
            return;
          }
          sendJson(req, res, 200, { ok: true, scope: r.scope, snapshot: store.getClientSnapshot() });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/admin/move-to-group') {
          const body = await readJsonBody(req);
          const apps = Array.isArray(body.apps) ? body.apps : body.app ? [body.app] : [];
          const r = store.withWriteLock(() =>
            store.moveAppsToGroup({ apps, groupId: body.groupId ?? body.group }),
          );
          if (!r.ok) {
            sendJson(req, res, 400, r);
            return;
          }
          sendJson(req, res, 200, { ...r, snapshot: store.getClientSnapshot() });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/admin/tasks') {
          const body = await readJsonBody(req);
          const r = store.withWriteLock(() => store.setPolicyTasks(body.tasks));
          if (!r.ok) {
            sendJson(req, res, 400, r);
            return;
          }
          sendJson(req, res, 200, { ...r, snapshot: store.getClientSnapshot() });
          return;
        }

        if (req.method === 'GET' && pathname === '/api/admin/chat-history') {
          const limit = Math.max(1, Math.min(200, Number(urlObj.searchParams.get('limit') || 20) || 20));
          const includeActivity = urlObj.searchParams.get('includeActivity') === '1'
            || urlObj.searchParams.get('includeActivity') === 'true';
          const list = (store.state.messages || []).filter((m) => includeActivity || m.role !== 'activity');
          sendJson(req, res, 200, {
            ok: true,
            total: list.length,
            messages: list.slice(-limit),
          });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/admin/signed-recovery-veto') {
          const body = await readJsonBody(req);
          const r = store.vetoOrCancelRecovery(true, body.token || '', { allowServerSign: true });
          if (!r.ok) {
            sendJson(req, res, 400, r);
            return;
          }
          sendJson(req, res, 200, { ok: true, recovery: r.recovery, snapshot: store.getClientSnapshot() });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/admin/pairing-code') {
          resetPairRateLimiter();
          const pairing = store.ensureValidPairingCode(true);
          sendJson(req, res, 200, { ok: true, pairing });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/admin/policy') {
          store.assertServerCanSign();
          const body = await readJsonBody(req);
          store.withWriteLock(() => {
            const next = sanitizePolicyPatch(store.state.policy, body);
            store.state.policy = next;
            store.state.activeGrant = null;
            store.resignPolicy('Personal Agent 更新了守护策略', `版本 #${store.state.revision + 1}`);
          });
          sendJson(req, res, 200, { ok: true, snapshot: store.getClientSnapshot() });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/admin/domain') {
          store.assertServerCanSign();
          const body = await readJsonBody(req);
          const domain = extractHostname(body.domain);
          if (!domain) {
            sendJson(req, res, 400, { ok: false, error: '无效域名' });
            return;
          }
          let result;
          try {
            result = store.applyDomainAction({
              domain,
              action: body.action,
              minutes: body.minutes,
              durationMinutes: body.durationMinutes,
              durationSeconds: body.durationSeconds,
              reason: body.reason,
              notifyOnExpire: body.notifyOnExpire,
            });
          } catch (err) {
            sendJson(req, res, 400, {
              ok: false,
              error: err instanceof Error ? err.message : '域名操作失败',
            });
            return;
          }
          relayHub.broadcastToHumans({ type: 'policy_updated', ts: Date.now() });
          sendJson(req, res, 200, {
            ok: true,
            ...(result?.tempDomainBlock ? { tempDomainBlock: result.tempDomainBlock } : {}),
            snapshot: store.getClientSnapshot(),
          });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/admin/grant') {
          const body = await readJsonBody(req);
          if (body.token) {
            const r = store.applySignedGrantToken(body.token);
            if (!r.ok) {
              sendJson(req, res, 400, r);
              return;
            }
            sendJson(req, res, 200, { ok: true, grant: r.grant, snapshot: store.getClientSnapshot() });
            return;
          }
          const groupId = String(body.groupId || store.state.policy.appGroups[0]?.id || 'games');
          const extraMinutes = Math.max(5, Math.min(180, Number(body.extraMinutes || 15)));
          const allowOutsideHours = Boolean(body.allowOutsideHours);
          const grant = store.issueServerGrant({ groupId, extraMinutes, allowOutsideHours });
          const now = Date.now();
          const groupObj = (store.state.policy.appGroups || []).find((g) => g.id === groupId);
          const groupLabel = groupObj?.label || groupId;
          store.appendAudit('grant', `数字家长签发临时加时 · ${groupLabel}`, `+${extraMinutes} 分钟`, grant.signature.slice(0, 28));
          let autoMsg = null;
          if (!body.suppressAutoMessage) {
            autoMsg = {
              id: createUniqueId('g-adm', now),
              role: 'guardian',
              text: `我刚给你签发了「${groupLabel}」+${extraMinutes} 分钟的临时使用时间（按实际使用扣减，剩余时间可跨天），用完记得回来继续哦。`,
              timestamp: now,
              receipt: 'signed',
              systemNotice: true,
            };
            store.state.messages.push(autoMsg);
          }
          store.save();
          relayHub.broadcastToHumans({ type: 'verdict', kind: 'group_grant', token: grant.token, ts: now });
          if (autoMsg) {
            relayHub.deliverToHuman({
              type: 'reply',
              id: autoMsg.id,
              text: autoMsg.text,
              message: autoMsg,
              clearPending: false,
              systemNotice: true,
              agentName: store.state.agentName,
              ts: now,
            });
          }
          sendJson(req, res, 200, { ok: true, grant, snapshot: store.getClientSnapshot() });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/admin/curfew-pass') {
          const body = await readJsonBody(req);
          const r = body.token
            ? store.applySignedCurfewPass(body.token)
            : store.issueServerCurfewPass(body.minutes || 30);
          if (!r.ok) {
            sendJson(req, res, 400, r);
            return;
          }
          relayHub.broadcastToHumans({ type: 'policy_updated', ts: Date.now() });
          sendJson(req, res, 200, { ok: true, ...r, snapshot: store.getClientSnapshot() });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/admin/quit-pass') {
          const body = await readJsonBody(req);
          const r = body.token
            ? store.applySignedQuitPass(body.token)
            : store.issueServerQuitPass(body.minutes || 10);
          if (!r.ok) {
            sendJson(req, res, 400, r);
            return;
          }
          relayHub.broadcastToHumans({ type: 'policy_updated', ts: Date.now() });
          sendJson(req, res, 200, { ok: true, ...r, snapshot: store.getClientSnapshot() });
          return;
        }

        const emMatch = pathname.match(/^\/api\/admin\/emergency\/([^/]+)\/decide$/);
        if (req.method === 'POST' && emMatch) {
          const body = await readJsonBody(req);
          const reqId = safeDecodeParam(emMatch[1]);
          if (body.token) {
            const r = store.applySignedEmergencyVerdict(body.token);
            if (!r.ok) {
              sendJson(req, res, 400, r);
              return;
            }
            sendJson(req, res, 200, { ok: true, verdict: r.verdict, snapshot: store.getClientSnapshot() });
            return;
          }
          if (store.state.emergency.requestId !== reqId || store.state.emergency.phase !== 'waiting') {
            sendJson(req, res, 404, { ok: false, error: '未找到对应应急请求' });
            return;
          }
          if (!['receive','deny','approve'].includes(body.decision) || (body.target && body.target !== store.state.emergency.target))
            return sendJson(req,res,400,{ok:false,error:'无效的应急决定或目标'});
          const r = store.issueServerEmergencyVerdict({
            requestId: reqId,
            decision: body.decision,
            minutes: body.minutes || 15,
          });
          if (!r.ok) {
            sendJson(req, res, 400, r);
            return;
          }
          sendJson(req, res, 200, { ok: true, verdict: r.verdict, snapshot: store.getClientSnapshot() });
          return;
        }

        if (req.method === 'GET' && pathname === '/api/admin/inbox') {
          store.expireTempDomainBlocks(Date.now());
          const { recentAudit, activeTempDomainBlocks } = buildRecentAuditContext(Date.now());
          const snap = store.getClientSnapshot();
          sendJson(req, res, 200, {
            ok: true,
            serverVersion: snap.serverVersion,
            serverProtocolVersion: snap.serverProtocolVersion,
            serverCapabilities: snap.serverCapabilities,
            pendingChat: store.state.pendingChat,
            unansweredMessages: recoverableChats().map(({ id, text, timestamp }) => ({ id, text, ts: timestamp })),
            emergency: store.state.emergency,
            disciplineDigest: store.state.signedPolicy.digest,
            disciplineReports: store.disciplineReports(),
            recentMessages: store.state.messages.slice(-20),
            recentAudit,
            tempDomainBlocks: activeTempDomainBlocks,
            stats: store.computeStats(),
            telemetryFreshness: store.getTelemetryFreshness(),
            relayPresence: relayHub.getPresenceSnapshot(),
            devices: snap.devices,
          });
          return;
        }

        if (req.method === 'GET' && pathname === '/api/admin/presence') {
          sendJson(req, res, 200, { ok: true, presence: relayHub.getPresenceSnapshot() });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/admin/presence') {
          const body = await readJsonBody(req);
          const kind = String(body.kind || '');
          if (kind === 'typing') {
            relayHub.liveAgentPresence.typingAt = Date.now();
            relayHub.broadcastToHumans({ type: 'typing', agentName: store.state.agentName, ts: Date.now() });
          } else if (kind === 'activity') {
            relayHub.liveAgentPresence.activity = String(body.text || '').slice(0, 120);
            relayHub.liveAgentPresence.activityAt = Date.now();
            relayHub.broadcastToHumans({
              type: 'activity',
              text: relayHub.liveAgentPresence.activity,
              agentName: store.state.agentName,
              ts: Date.now(),
            });
          } else if (kind === 'seen') {
            const refId = String(body.messageId || '');
            const target = refId
              ? store.state.messages.find((m) => m.id === refId && m.role === 'user')
              : [...store.state.messages].reverse().find((m) => m.role === 'user');
            if (target) {
              target.receipt = 'seen';
              store.save();
            }
            relayHub.broadcastToHumans({
              type: 'seen',
              id: target?.id || refId,
              agentName: store.state.agentName,
              ts: Date.now(),
            });
          }
          sendJson(req, res, 200, { ok: true });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/admin/reply') {
          const body = await readJsonBody(req);
          const text = String(body.text || '').trim();
          if (!text) {
            sendJson(req, res, 400, { ok: false, error: '回复内容不能为空' });
            return;
          }
          const now = Date.now();
          const replyTo = String(body.replyTo || body.reply_to || '').trim() || undefined;
          // MCP retries over HTTP if the relay ACK is lost.
          const replyId = /^pa-[a-f0-9-]{36}$/.test(body.replyId || '') ? body.replyId : undefined;
          const existing = replyId && store.state.messages.find((m) => m.id === replyId);
          if (existing) {
            if (existing.role !== 'guardian' || existing.text !== text || existing.replyTo !== replyTo) {
              sendJson(req, res, 409, { ok: false, error: 'Reply ID conflict' });
              return;
            }
            sendJson(req, res, 200, { ok: true, duplicate: true, reply: existing });
            return;
          }
          const proposal = await resolveIncomingProposal(body.proposal, body.signedProposal, now);
          const replyMsg = {
            id: replyId || createUniqueId('g-adm', now),
            role: 'guardian',
            text,
            timestamp: now,
            ...(replyTo ? { replyTo } : {}),
            receipt: proposal ? 'signed' : undefined,
            proposal,
          };
          const seenIds = markTargetUserMessageSeen(replyTo);
          store.state.messages.push(replyMsg);
          store.clearPendingChatForReply(replyTo);
          relayHub.clearAgentTransientState();
          store.save();
          if (replyId) relayHub.markSeen('human', replyId);
          if (seenIds.length > 0) {
            relayHub.broadcastToHumans({
              type: 'seen',
              id: seenIds[0],
              ids: seenIds,
              agentName: store.state.agentName,
              ts: now,
            });
          }
          relayHub.deliverToHuman({
            type: 'reply',
            id: replyMsg.id,
            ...(replyTo ? { replyTo } : {}),
            ...(seenIds.length > 0 ? { seenIds } : {}),
            text: replyMsg.text,
            message: replyMsg,
            agentName: store.state.agentName,
            ts: replyMsg.timestamp,
          });
          sendJson(req, res, 200, { ok: true, reply: replyMsg, snapshot: store.getClientSnapshot() });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/admin/app') {
          const body = await readJsonBody(req);
          const r = store.withWriteLock(() =>
            store.manageAppRule({
              action: body.action,
              processName: body.processName ?? body.app,
              groupId: body.groupId,
            }),
          );
          if (!r.ok) {
            sendJson(req, res, 400, r);
            return;
          }
          relayHub.broadcastToHumans({ type: 'policy_updated', ts: Date.now() });
          sendJson(req, res, 200, { ok: true, snapshot: store.getClientSnapshot() });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/admin/group-edit/preview') {
          const body = await readJsonBody(req);
          const r = store.previewGroupEdit(body.groupId, body);
          if (!r.ok) {
            sendJson(req, res, 400, r);
            return;
          }
          sendJson(req, res, 200, r);
          return;
        }

        if (req.method === 'POST' && pathname === '/api/admin/group-edit/commit') {
          const body = await readJsonBody(req);
          const r = store.commitGroupEdit(body.groupId, body, body.ticket);
          if (!r.ok) {
            sendJson(req, res, r.code || 400, r);
            return;
          }
          relayHub.broadcastToHumans({ type: 'policy_updated', ts: Date.now() });
          sendJson(req, res, 200, { ...r, snapshot: store.getClientSnapshot() });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/admin/group') {
          const body = await readJsonBody(req);
          const r = store.withWriteLock(() => store.updateGroupRule(body.groupId, body));
          if (!r.ok) {
            sendJson(req, res, 400, r);
            return;
          }
          sendJson(req, res, 200, { ok: true, snapshot: store.getClientSnapshot() });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/admin/message') {
          const body = await readJsonBody(req);
          const text = String(body.text || '').trim();
          if (!text) {
            sendJson(req, res, 400, { ok: false, error: '消息不能为空' });
            return;
          }
          const now = Date.now();
          const shouldClearPending = body.clearPending === true;
          const msg = {
            id: createUniqueId('g-push', now),
            role: 'guardian',
            text,
            timestamp: now,
            ...(!shouldClearPending ? { proactive: true } : {}),
          };
          store.state.messages.push(msg);
          if (shouldClearPending) {
            store.state.pendingChat = null;
          }
          store.save();
          relayHub.deliverToHuman({
            type: 'reply',
            id: msg.id,
            text: msg.text,
            message: msg,
            ...(!shouldClearPending ? { clearPending: false, proactive: true } : {}),
            agentName: store.state.agentName,
            ts: msg.timestamp,
          });
          sendJson(req, res, 200, { ok: true, snapshot: store.getClientSnapshot() });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/admin/lock-now') {
          store.assertServerCanSign();
          const body = await readJsonBody(req);
          const scope = body.grantId ? `id:${body.grantId}` : String(body.scope || 'all');
          if (scope !== 'all') {
            const r = store.issueServerRevoke(scope);
            if (!r.ok) {
              sendJson(req, res, 400, r);
              return;
            }
            sendJson(req, res, 200, { ok: true, scope: r.scope, snapshot: store.getClientSnapshot() });
            return;
          }
          store.withWriteLock(() => {
            store.state.activeGrant = null;
            store.state.bonusGrant = null;
            store.state.tempGrants = [];
            store.state.curfewPassUntil = 0;
            store.state.curfewPassToken = '';
            if (store.state.emergency.phase !== 'idle') {
              store.state.emergency = {
                phase: 'idle',
                requestId: '',
                startedAt: 0,
                waitEndsAt: 0,
                releaseEndsAt: 0,
                reason: '',
              };
              store.state.emergencyDecisionToken = '';
            }
            store.resignPolicy(
              '数字家长立即收紧守护',
              String(body.reason || '已收回所有临时放行并恢复常规规则'),
            );
          });
          const revokeToken = store.issueServerRevoke('all');
          sendJson(req, res, 200, { ok: true, scope: revokeToken.scope || 'all', snapshot: store.getClientSnapshot() });
          return;
        }

        sendJson(req, res, 404, { ok: false, error: 'Admin endpoint not found' });
        return;
      }

      // Device authenticated routes
      const deviceToken = req.headers['x-device-token'] || getBearerToken(req);
      const device = store.authenticateDevice(deviceToken);
      if (!device) {
        sendJson(req, res, 401, { ok: false, error: '设备未配对或令牌无效' });
        return;
      }

      if (guardian && req.method === 'POST' && pathname === '/api/guardian') {
        const input = await readJsonBody(req);
        const result = input?.action === 'overview' ? undefined : await guardian.request(input, device.id);
        return sendJson(req, res, 200, { ok: true, result, ...guardian.overview(device.id),
          snapshot: store.getClientSnapshot() });
      }

      if (req.method === 'GET' && pathname === '/api/state') {
        sendJson(req, res, 200, { ok: true, snapshot: store.getClientSnapshot() });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/presets/external') {
        const ext = loadExternalPreset({ presetFile: options.presetFile });
        sendJson(req, res, 200, { ok: true, ...ext });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/heartbeat') {
        const body = await readJsonBody(req);
        store.recordHeartbeat(device, body);
        guardian?.heartbeat(device, body);
        const disciplineAck = store.recordDiscipline(device,body.disciplineReports);
        sendJson(req, res, 200, { ok: true, disciplineAck, snapshot: store.getClientSnapshot() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/alerts') {
        const body = await readJsonBody(req);
        const text = String(body.text || '').trim().slice(0, 400);
        if (!text) {
          sendJson(req, res, 400, { ok: false, error: '告警内容不能为空' });
          return;
        }
        const alertId = String(body.id || createUniqueId('alert')).trim().slice(0, 96);
        const result = await handleSecurityAlert(
          {
            ...body,
            type: 'alert',
            id: alertId,
            text,
            kind: String(body.kind || 'security_alert').slice(0, 64),
            deviceId: device.id,
            from: device.name || 'Desktop',
            ts: Number(body.ts || Date.now()),
          },
          { device, alreadyRelayed: false },
        );
        sendJson(req, res, 200, {
          ok: true,
          id: alertId,
          ...result,
          snapshot: store.getClientSnapshot(),
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/setup/initial-policy') {
        if (
          store.state.onboardingDone &&
          (!store.clientPolicyEditable || (!localTrial && process.env.VIGIL_ALLOW_CLIENT_POLICY_EDIT !== '1'))
        ) {
          sendJson(req, res, 403, {
            ok: false,
            error: '已完成初始规则设定，当前由远程数字家长托管规则，无法直接覆盖策略',
          });
          return;
        }
        const body = await readJsonBody(req);
        if (guardian && store.state.onboardingDone) return sendJson(req, res, 403, { ok: false });
        if (body.keepExisting === true) {
          store.state.onboardingDone = true;
          store.save();
          sendJson(req, res, 200, { ok: true, snapshot: store.getClientSnapshot() });
          return;
        }
        const presetKey = String(body.presetKey || '').trim().toLowerCase();
        const isLocalCustom = presetKey === 'local_custom';
        const isAgentLock = presetKey === 'agentlock';
        const isFocusStudy = presetKey === 'focus_study' || presetKey === 'study';
        const isPresetFactory = [
          'focus_study',
          'study',
          'developer_focus',
          'developer',
          'light_blacklist',
          'blacklist',
        ].includes(presetKey);

        let base;
        if (isLocalCustom) {
          const ext = loadExternalPreset({ presetFile: options.presetFile });
          const seed = ext.mode === 'whitelist'
            ? createPolicyFromPreset('focus_study', store.state.agentName)
            : createEmptyPolicy(store.state.agentName);
          base = applyExternalPresetToPolicy(seed, ext);
        } else if (isAgentLock) {
          base = createAgentLockPolicy(store.state.agentName, body.blockedApps ?? body.agentApps);
        } else if (isPresetFactory) {
          base = createPolicyFromPreset(presetKey, store.state.agentName, {
            includeAgentGroup: body.includeAgentGroup,
            agentApps: body.agentApps,
            blockedApps: body.blockedApps,
            dailyLimitMinutes: body.dailyLimitMinutes,
            appGroupMinutes: body.appGroupMinutes,
          });
        } else {
          base = createEmptyPolicy(store.state.agentName);
        }

        if (body.mode === 'whitelist' || body.mode === 'blacklist') {
          base.mode = body.mode;
        }
        if (body.dailyLimitMinutes !== undefined && Number.isFinite(Number(body.dailyLimitMinutes))) {
          base.dailyLimitMinutes = Math.max(0, Math.min(1440, Math.round(Number(body.dailyLimitMinutes))));
        }
        if (body.curfew && typeof body.curfew === 'object') {
          const mergedCurfew = { ...base.curfew };
          if (body.curfew.enabled !== undefined) mergedCurfew.enabled = Boolean(body.curfew.enabled);
          for (const f of ['weekdayStart', 'weekendStart', 'end']) {
            if (typeof body.curfew[f] === 'string' && parseClockMinutes(body.curfew[f]) >= 0) {
              mergedCurfew[f] = body.curfew[f].trim();
            }
          }
          base.curfew = mergedCurfew;
        }
        if (Array.isArray(body.allowed) || Array.isArray(body.allowedApps)) {
          const normalizedAllowed = [
            ...new Set(
              (body.allowed ?? body.allowedApps)
                .map((a) => normalizeProcessName(a))
                .filter(Boolean),
            ),
          ];
          base.allowed =
            body.replaceAllowed === true
              ? normalizedAllowed
              : [...new Set([...(base.allowed || []), ...normalizedAllowed])];
        }
        if (Array.isArray(body.appGroups) && body.appGroups.length > 0) {
          base.appGroups = sanitizePolicyPatch(base, { appGroups: body.appGroups }).appGroups;
        } else {
          // For local_custom, honor user edits to agentApps
          if (isLocalCustom && Array.isArray(body.agentApps)) {
            const cleanAgents = [...new Set(body.agentApps.map((a) => normalizeProcessName(a)).filter(Boolean))];
            if (cleanAgents.length > 0) {
              const existingAgentGroup = base.appGroups.find((g) => g.id === 'ai-agents');
              if (existingAgentGroup) {
                existingAgentGroup.apps = cleanAgents;
              } else {
                base.appGroups.push({
                  id: 'ai-agents',
                  label: 'AI Agent 应用',
                  apps: cleanAgents,
                  start: '00:00',
                  end: '00:00',
                  minutes: 0,
                  usedMinutes: 0,
                  color: '#C85A32',
                });
              }
            } else {
              base.appGroups = base.appGroups.filter((g) => g.id !== 'ai-agents');
            }
          }
          // Apply blockedApps for focus_study, local_custom, or default custom setup
          if ((isFocusStudy || isLocalCustom || (!isAgentLock && !isPresetFactory)) && Array.isArray(body.blockedApps)) {
            const apps = Array.from(
              new Set(body.blockedApps.map((a) => normalizeProcessName(a)).filter(Boolean)),
            );
            base.patterns = apps;
            if (apps.length > 0) {
              const existingGuarded = base.appGroups.find((g) => g.id === 'guarded-apps');
              const groupMinutes = Math.max(0, Math.min(1440, Number(body.appGroupMinutes ?? 30)));
              if (existingGuarded) {
                existingGuarded.apps = apps;
                existingGuarded.minutes = groupMinutes;
              } else {
                base.appGroups.push({
                  id: 'guarded-apps',
                  label: '受控应用',
                  apps,
                  start: '00:00',
                  end: '00:00',
                  minutes: groupMinutes,
                  usedMinutes: 0,
                  color: '#C85A32',
                });
              }
            } else {
              base.appGroups = base.appGroups.filter((g) => g.id !== 'guarded-apps');
            }
          }
        }
        // Honor explicit empty arrays to allow clearing preset domains
        if (Array.isArray(body.blockedDomains)) {
          base.blockedDomains = normalizeDomainList(body.blockedDomains);
        }
        if (Array.isArray(body.allowedDomains)) {
          base.allowedDomains = normalizeDomainList(body.allowedDomains);
        }
        if (Array.isArray(body.assistantDomains) || typeof body.assistantDomains === 'string') {
          base.assistantDomains = normalizeDomainList(body.assistantDomains);
        } else if (!base.assistantDomains?.length) {
          const envAssistant = normalizeDomainList(process.env.VIGIL_ASSISTANT_DOMAINS || '');
          if (envAssistant.length) base.assistantDomains = envAssistant;
        }
        if (Array.isArray(body.tasks)) {
          base.tasks = normalizeTasks(body.tasks);
        }
        if (store.getActiveAuthority().canServerSign) {
          store.withWriteLock(() => {
            store.state.policy = base;
            store.state.onboardingDone = true;
            store.resignPolicy('完成初始规则设定', '守护规则已生效');
          });
        } else {
          // In external_pa mode, do NOT mutate unsigned store.state.policy in place; forward to PA for signing
          relayHub.deliverToAgent({
            type: 'alert',
            kind: 'initial_policy_requested',
            id: createUniqueId('init'),
            policy: base,
            text: '用户完成初次规则设定，请 Personal Agent 签发并下发策略。',
            ts: Date.now(),
          });
        }
        sendJson(req, res, 200, { ok: true, snapshot: store.getClientSnapshot() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/policy/update') {
        if (!store.clientPolicyEditable) {
          sendJson(req, res, 403, {
            ok: false,
            error: '当前由远程数字家长托管规则，请在「对话」中向守护者提议调整',
          });
          return;
        }
        store.assertServerCanSign();
        const body = await readJsonBody(req);
        if (!body.policy) {
          sendJson(req, res, 400, { ok: false, error: 'Missing policy' });
          return;
        }
        store.withWriteLock(() => {
          if (body.baseDigest !== undefined && body.baseDigest !== store.state.signedPolicy?.digest) {
            throw Object.assign(new Error('规则已有新版本，请同步后重新编辑'), { statusCode: 409 });
          }
          const next = sanitizePolicyPatch(store.state.policy, body.policy);
          store.resignPolicy(body.auditTitle || '更新守护规则', body.auditDetail || '', 'sign', next);
        });
        sendJson(req, res, 200, { ok: true, snapshot: store.getClientSnapshot() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/chat') {
        const body = await readJsonBody(req);
        const text = String(body.text || '').trim();
        if (!text) {
          sendJson(req, res, 400, { ok: false, error: '消息不能为空' });
          return;
        }
        if (text.length > MAX_CHAT_TEXT_LENGTH) {
          sendJson(req, res, 400, {
            ok: false,
            code: 'MESSAGE_TOO_LONG',
            error: `消息长度不能超过 ${MAX_CHAT_TEXT_LENGTH} 字`,
            maxLength: MAX_CHAT_TEXT_LENGTH,
          });
          return;
        }
        const now = Date.now();
        const effectiveMode = store.getEffectiveAgentMode();
        const relayAgentOnline = relayHub.isPeerOnline('agent');

        // Check PA connectivity BEFORE recording any chat message
        if (!['relay', 'mcp_inbox'].includes(effectiveMode) && !relayAgentOnline) {
          sendJson(req, res, 409, {
            ok: false,
            code: 'NO_AGENT_CONNECTED',
            error: '当前服务端尚未接入外部助手，请先连接 Relay Bridge 或 MCP。',
          });
          return;
        }

        const retryMsgId = typeof body.retryMessageId === 'string' ? body.retryMessageId.trim().slice(0, 80) : '';
        const rawId =
          typeof body.messageId === 'string' && body.messageId.trim()
            ? body.messageId.trim().slice(0, 80)
            : typeof body.id === 'string' && body.id.trim()
              ? body.id.trim().slice(0, 80)
              : '';
        const isRetry = Boolean(retryMsgId || body.retry === true);
        const lookupId = retryMsgId || rawId;

        let userMsg = null;
        if (lookupId) {
          const existing = store.state.messages.find((m) => m.id === lookupId && m.role === 'user');
          if (existing) {
            if (!isRetry) {
              sendJson(req, res, 200, {
                ok: true,
                duplicate: true,
                messageId: existing.id,
                delivery: existing.receipt || 'delivered',
                delivered: existing.receipt === 'delivered' || existing.receipt === 'seen',
                queued: existing.receipt === 'queued',
                snapshot: store.getClientSnapshot(),
              });
              return;
            }
            // Retry reuses the existing stalled user message without creating a duplicate
            userMsg = existing;
            userMsg.receipt = 'sent';
          }
        }

        if (!userMsg) {
          userMsg = {
            id: lookupId || createUniqueId('u', now),
            role: 'user',
            text,
            timestamp: now,
            receipt: 'sent',
          };
          store.state.messages.push(userMsg);
        }

        // Priority 1: Live external assistant over /ws/relay or explicit relay mode.
        if (effectiveMode === 'relay' || relayAgentOnline) {
          relayHub.clearAgentTransientState();
          const outboundFrameId = isRetry
            ? `${userMsg.id}-r-${crypto.randomBytes(3).toString('hex')}`
            : userMsg.id;
          relayHub.markSeen('agent', userMsg.id);
          if (outboundFrameId !== userMsg.id) relayHub.markSeen('agent', outboundFrameId);
          const delivery = relayHub.deliverToAgent({
            type: 'chat',
            id: outboundFrameId,
            userMessageId: userMsg.id,
            ...(isRetry ? { retry: true, retryOf: userMsg.id, retryMessageId: userMsg.id } : {}),
            text: userMsg.text,
            app: device.activeProcess || '',
            deviceId: device.id,
            deviceName: device.name,
            ts: now,
            ...buildInlineChatContext(userMsg.id),
          });
          userMsg.receipt = delivery.delivered ? 'delivered' : 'queued';
          userMsg.relayChat = true;
          userMsg.relayFrameId = outboundFrameId;
          store.state.pendingChat = {
            id: `chat-${userMsg.id}`,
            userMessageId: userMsg.id,
            text: userMsg.text,
            createdAt: now,
            frameId: outboundFrameId,
            status: 'waiting',
            delivery: delivery.delivered ? 'delivered' : 'queued',
          };
          store.save();
          sendJson(req, res, 200, {
            ok: true,
            pending: true,
            messageId: userMsg.id,
            delivery: delivery.delivered ? 'delivered' : 'queued',
            delivered: delivery.delivered,
            queued: delivery.queued,
            snapshot: store.getClientSnapshot(),
          });
          return;
        }

        // Priority 2: MCP Inbox polling mode for an external assistant.
        if (effectiveMode === 'mcp_inbox') {
          userMsg.receipt = 'queued';
          userMsg.relayChat = true;
          store.state.pendingChat = {
            id: createUniqueId('chat', now),
            userMessageId: userMsg.id,
            text: userMsg.text,
            createdAt: now,
            status: 'waiting',
            delivery: 'queued',
          };
          store.save();
          sendJson(req, res, 200, { ok: true, pending: true, messageId: userMsg.id, snapshot: store.getClientSnapshot() });
          return;
        }

        store.state.messages = store.state.messages.filter((m) => m.id !== userMsg.id);
        sendJson(req, res, 409, {
          ok: false,
          code: 'NO_AGENT_CONNECTED',
          error: '当前服务端尚未接入外部助手，请先连接 Relay Bridge 或 MCP。',
        });
        return;
      }

      const applyMatch = pathname.match(/^\/api\/proposals\/([^/]+)\/apply$/);
      if (req.method === 'POST' && applyMatch) {
        const proposalId = safeDecodeParam(applyMatch[1]);
        const now = Date.now();
        store.expireStaleProposals(now);
        const msg = store.state.messages.find((m) => m.proposal?.id === proposalId);
        if (!msg?.proposal) {
          sendJson(req, res, 404, { ok: false, error: '提案不存在或已处理' });
          return;
        }
        const expiresAt = Number(msg.proposal.expiresAt || (Number(msg.timestamp || 0) + PROPOSAL_TTL_MS));
        if (msg.proposal.status === 'expired' || (msg.proposal.status === 'pending' && expiresAt > 0 && now > expiresAt)) {
          msg.proposal.expiresAt = expiresAt;
          msg.proposal.status = 'expired';
          store.save();
          sendJson(req, res, 410, {
            ok: false,
            code: 'PROPOSAL_EXPIRED',
            error: '提案已超过 15 分钟有效期，请重新发起对话',
            snapshot: store.getClientSnapshot(),
          });
          return;
        }
        if (msg.proposal.status !== 'pending') {
          sendJson(req, res, 404, { ok: false, error: '提案不存在或已处理', snapshot: store.getClientSnapshot() });
          return;
        }
        const auth = store.getActiveAuthority();
        if (msg.proposal.signedEnvelope) {
          const r = store.applySignedPolicyEnvelope(
            msg.proposal.signedEnvelope,
            msg.proposal.title || '应用 PA 预签名策略提案',
            msg.proposal.summary || '',
          );
          if (!r.ok) {
            sendJson(req, res, 400, { ...r, snapshot: store.getClientSnapshot() });
            return;
          }
          msg.proposal.status = 'applied';
          store.save();
          sendJson(req, res, 200, { ok: true, snapshot: store.getClientSnapshot() });
          return;
        }
        if (msg.proposal.signedToken) {
          const r = applyPreSignedVerdictToken(msg.proposal.signedToken);
          if (!r.ok) {
            sendJson(req, res, 400, { ...r, snapshot: store.getClientSnapshot() });
            return;
          }
          msg.proposal.status = 'applied';
          store.save();
          sendJson(req, res, 200, { ok: true, snapshot: store.getClientSnapshot() });
          return;
        }
        sendJson(req, res, 400, { ok: false, error: '提案缺少外部模型签名' });
        return;
      }

      const dismissMatch = pathname.match(/^\/api\/proposals\/([^/]+)\/dismiss$/);
      if (req.method === 'POST' && dismissMatch) {
        const proposalId = safeDecodeParam(dismissMatch[1]);
        const msg = store.state.messages.find((m) => m.proposal?.id === proposalId);
        if (msg?.proposal && msg.proposal.status === 'pending') {
          msg.proposal.status = 'dismissed';
          store.save();
        }
        sendJson(req, res, 200, { ok: true, snapshot: store.getClientSnapshot() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/emergency/start') {
        const body = await readJsonBody(req);
        const now = Date.now();
        const target = emergencyTarget(body.target);
        if (!target) return sendJson(req,res,400,{ok:false,error:'请指定单个应用或网站'});
        const requestId = typeof body.requestId === 'string' && /^[A-Za-z0-9_-]{4,48}$/.test(body.requestId)
          ? body.requestId : 'EMG-' + crypto.randomUUID();
        const prior = store.state.emergency;
        if (['waiting','approved','auto_released'].includes(prior.phase)) {
          if (prior.requestId === requestId && prior.target === target)
            return sendJson(req,res,200,{ok:true,snapshot:store.getClientSnapshot()});
          return sendJson(req,res,409,{ok:false,error:'已有应急申请，请先取消'});
        }
        const startedAt = now;
        const waitEndsAt = 0;

        store.state.emergency = {
          phase: 'waiting',
          requestId, target,
          startedAt,
          waitEndsAt,
          releaseEndsAt: 0,
          reason: String(body.reason || '遇到紧急事务需要临时解除限制').slice(0, 500),
        };
        store.state.emergencyDecisionToken = '';
        store.appendAudit('emergency', `发起紧急放行申请 · ${requestId}`, store.state.emergency.reason);
        store.save();

        // Always alert PA via outbound relay (queued if PA offline)
        relayHub.deliverToAgent({
          type: 'alert',
          kind: 'emergency_request',
          id: `emg-${requestId}`,
          requestId, target,
          reason: store.state.emergency.reason,
          waitEndsAt,
          deviceId: device.id,
          deviceName: device.name,
          text: 'VIGIL ' + requestId + ' · ' + emergencyTargetLabel(target) + ' · ' + store.state.emergency.reason + ' | target=' + target + ' · vigil_decide_emergency: receive, then approve/deny',

          ts: now,
        });

        sendJson(req, res, 200, { ok: true, snapshot: store.getClientSnapshot() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/emergency/cancel') {
        const wasActive =
          store.state.emergency.phase === 'approved' ||
          store.state.emergency.phase === 'auto_released';
        const prevId = store.state.emergency.requestId;
        store.state.emergency = {
          phase: 'idle',
          requestId: '',
          startedAt: 0,
          waitEndsAt: 0,
          releaseEndsAt: 0,
          reason: '',
        };
        store.state.emergencyDecisionToken = '';
        store.appendAudit(
          'emergency',
          wasActive ? '提前结束应急放行' : '取消应急申请',
          '常规守护已恢复',
        );
        store.save();
        if (prevId) {
          relayHub.deliverToAgent({
            type: 'alert',
            kind: 'emergency_ended',
            id: createUniqueId('emg-end'),
            requestId: prevId,
            text: `VIGIL emergency ${prevId} ${wasActive ? 'ended' : 'cancelled'} by user`,
            ts: Date.now(),
          });
        }
        sendJson(req, res, 200, { ok: true, snapshot: store.getClientSnapshot() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/usage/grace') {
        store.ensureTodayRollover();
        const p = store.state.policy;
        if (store.state.usage.graceUsedToday >= p.gracePerDay) {
          sendJson(req, res, 200, { ok: true, granted: false, snapshot: store.getClientSnapshot() });
          return;
        }
        store.state.usage.graceUsedToday += 1;
        store.syncUsageIntoPolicy();
        store.appendAudit(
          'grant',
          '启用 1 分钟收尾宽限',
          `今日已用 ${store.state.usage.graceUsedToday} / ${p.gracePerDay} 次`,
        );
        store.save();
        sendJson(req, res, 200, {
          ok: true,
          granted: true,
          graceMinutes: p.graceMinutes,
          graceEndsAt: Date.now() + p.graceMinutes * 60_000,
          snapshot: store.getClientSnapshot(),
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/focus/complete') {
        const body = await readJsonBody(req);
        const mins = Math.max(1, Math.min(240, Number(body.minutes || 25)));
        const taskName = String(body.taskName || '深度专注').slice(0, 32 * 501 - 1);
        const now = Date.now();
        store.state.usage.sessions.push({
          id: createUniqueId('sess', now),
          date: store.state.usage?.date || todayIsoDate(now),
          minutes: mins,
          taskName,
          completedAt: now,
        });
        store.appendAudit('focus', `完成 ${mins} 分钟专注`, `目标：${taskName}`);
        store.save();
        sendJson(req, res, 200, { ok: true, snapshot: store.getClientSnapshot() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/recovery/challenge') {
        store.startRecoveryChallenge();
        sendJson(req, res, 200, { ok: true, snapshot: store.getClientSnapshot() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/recovery/inspect') {
        const body = await readJsonBody(req);
        const updated = store.inspectRecoveryPackage(body.packageText);
        if (!updated) {
          sendJson(req, res, 400, {
            ok: false,
            error: '接续包格式或自签名验证无效，请使用新 PA 生成的 handover1 包',
          });
          return;
        }
        sendJson(req, res, 200, { ok: true, snapshot: store.getClientSnapshot() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/recovery/confirm') {
        const body = await readJsonBody(req);
        const result = store.confirmRecovery72h(body.tail);
        if (!result.ok) {
          sendJson(req, res, 400, { ok: false, error: result.error });
          return;
        }
        sendJson(req, res, 200, { ok: true, snapshot: store.getClientSnapshot() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/recovery/veto') {
        const body = await readJsonBody(req);
        const r = store.vetoOrCancelRecovery(true, body.token || '', { allowServerSign: false });
        if (!r.ok) {
          sendJson(req, res, 400, r);
          return;
        }
        sendJson(req, res, 200, { ok: true, snapshot: store.getClientSnapshot() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/recovery/cancel') {
        store.vetoOrCancelRecovery(false);
        sendJson(req, res, 200, { ok: true, snapshot: store.getClientSnapshot() });
        return;
      }

      sendJson(req, res, 404, { ok: false, error: 'Route not found' });
    } catch (err) {
      const status = Number(err?.statusCode) || 500;
      sendJson(req, res, status, {
        ok: false,
        error: err instanceof Error ? err.message : 'Internal server error',
      });
    }
  });

  // WebSocket Relay Upgrade on the same HTTP(S) port: /ws/relay
  const openSockets = new Set();
  server.on('connection', (socket) => {
    openSockets.add(socket);
    socket.once('close', () => openSockets.delete(socket));
  });

  server.on('upgrade', (req, socket, head) => {
    try {
      const u = new URL(req.url || '/', 'http://localhost');
      if (!guardian && u.pathname === '/ws/relay') {
        const origin = req.headers.origin;
        if (typeof origin === 'string' && origin.trim() !== '') {
          if (!isAllowedCorsOrigin(origin, extraCorsOrigins, corsOpts)) {
            socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
            socket.destroy();
            return;
          }
        }
        relayHub.handleHttpUpgrade(req, socket, head);
        return;
      }
    } catch {
      // ignore malformed URL
    }
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    socket.destroy();
  });

  async function start() {
    timerId = setInterval(() => store.tickTimers(), 1000);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    if (!guardian && relayTcpPort > 0) {
      await relayHub.startTcpServer(host, relayTcpPort);
    }
    const addr = server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : port;
    listeningPort = actualPort;
    await guardian?.companions.start();
    return {
      host,
      port: actualPort,
      url: `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${actualPort}`,
      relayWsUrl: `ws://${host === '0.0.0.0' ? '127.0.0.1' : host}:${actualPort}/ws/relay`,
      pairingCode: store.ensureValidPairingCode().code,
      adminToken: store.state.adminToken,
      fingerprint: store.getActiveAuthority().fingerprint,
      authorityMode: store.getActiveAuthority().mode,
    };
  }

  async function stop() {
    if (timerId) {
      clearInterval(timerId);
      timerId = null;
    }
    guardian?.freeze();
    store.flushSave();
    guardian?.companions.stop();
    relayHub.stop();
    for (const sock of openSockets) {
      try {
        sock.destroy();
      } catch {
        // ignore
      }
    }
    openSockets.clear();
    await new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  return { server, store, relayHub, start, stop };
}

const isDirectEntry =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectEntry) {
  const directory = process.env.VIGIL_DATA_DIR || path.join(path.dirname(fileURLToPath(import.meta.url)), 'data');
  const release = await acquireDirectory(directory);
  const instance = createVigilServer({ shutdown: () => shutdown() });
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void instance.stop().then(release).finally(() => process.exit(0));
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);

  instance
    .start()
    .then((info) => {
      const brain = getAgentBrainConfig();
      console.log(formatStartupBanner(info, brain));
    })
    .catch((err) => {
      console.error('Failed to start VIGIL server:', err);
      process.exit(1);
    });
}
