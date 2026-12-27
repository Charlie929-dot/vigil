import { once } from 'node:events';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireDirectory } from './directory-lease.js';
import { timingSafeMatch, VigilRelayHub } from './relay.mjs';
import { createUniqueId, VigilStore } from './store.mjs';
import { MAX_HTTP_CONNECTIONS, MAX_CHAT_TEXT_LENGTH, MAX_MESSAGE_ID_LENGTH, PROPOSAL_TTL_MS } from './limits.js';
import { getAgentBrainConfig } from './agent-brain.mjs';
import {
  buildCorsHeaders,
  formatStartupBanner,
  getBearerToken,
  isAllowedCorsOrigin,
  isLoopbackBindHost,
  parseCorsOrigins,
  readJsonBody,
} from './http-helpers.mjs';
import { ACCESS, guardianAllowedPaths } from './http-router.mjs';
import { createPairLimiter } from './pair-limiter.mjs';
import { createRouteTable } from './route-table.mjs';

export { formatStartupBanner, isAllowedCorsOrigin };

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
  const pairLimiter = createPairLimiter({
    trustProxy,
    pairWindowMs,
    pairMaxIpFailures,
    pairLockoutThreshold,
    pairGlobalWindowMax,
  });
  function resetPairRateLimiter() {
    pairLimiter.reset();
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
      relayDelivery = relayHub.deliverToAgent(normalized, { queueIfOffline: true });
      if (relayDelivery.error) {
        handledAlertIds.delete(alertId);
        throw Object.assign(new Error(relayDelivery.error), { statusCode: 503 });
      }
      relayHub.markSeen('agent', alertId);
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
        if (text.length > MAX_CHAT_TEXT_LENGTH) {
          throw new Error(`回复长度不能超过 ${MAX_CHAT_TEXT_LENGTH} 字`);
        }
        const replyTs = Number(frame.ts || Date.now());
        const isProactive = frame.clearPending === false || frame.proactive === true;
        const proposal = resolveIncomingProposal(frame.proposal, frame.signedProposal, replyTs);
        const requestedIdRaw = frame.id ? String(frame.id) : '';
        if (requestedIdRaw.length > MAX_MESSAGE_ID_LENGTH) throw new Error('Invalid reply id');
        const requestedId = requestedIdRaw;
        const replyToRaw = String(frame.replyTo || frame.reply_to || '');
        if (replyToRaw.length > MAX_MESSAGE_ID_LENGTH) throw new Error('Invalid reply target');
        const collidesWithExisting =
          Boolean(requestedId) &&
          store.state.messages.some((m) => m.id === requestedId && m.role === 'user');
        const replyId =
          !requestedId || collidesWithExisting
            ? createUniqueId('g-rel', replyTs)
            : requestedId;
        const replyTo = isProactive
          ? undefined
          : replyToRaw || (collidesWithExisting ? requestedId : undefined);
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
      if (relayHub.deliverToAgent(recoveryFrame(msg)).error) return;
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

  const ctx = {
    store, relayHub, guardian, background, boot, options, localTrial, relayTcpPort,
    pairLimiter, sendJson, readJsonBody, getBearerToken,
    isAllowedCorsOrigin, extraCorsOrigins, corsOpts,
    authenticateAdminToken, authenticateRelayAgentToken,
    resolveCallbackBaseUrl, buildRecentAuditContext, recoverableChats,
    buildInlineChatContext, markTargetUserMessageSeen, resolveIncomingProposal,
    applyPreSignedVerdictToken, handleSecurityAlert, resetPairRateLimiter,
  };
  const router = createRouteTable(ctx);
  const guardianAllowedSet = new Set(guardianAllowedPaths(router.routes));

  const server = http.createServer({ requestTimeout: 30000, headersTimeout: 15000, connectionsCheckingInterval: 5000 }, async (req, res) => {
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

      const matched = router.match(req.method, pathname);
      if (guardian) {
        if (matched && matched.route.access.startsWith('guardian-')) {
          await matched.route.handler(req, res, urlObj, matched.params);
          return;
        }
        // Deny new privileged endpoints by default, including signed artifact imports and 72h key recovery.
        const setupPending = pathname === '/api/setup/initial-policy' && !store.state.onboardingDone;
        if (!guardianAllowedSet.has(pathname) && !setupPending) {
          sendJson(req, res, 403, { ok: false, error: 'Guardian 模式禁止直接授权' });
          return;
        }
      }

      if (matched && matched.route.access === ACCESS.PUBLIC) {
        await matched.route.handler(req, res, urlObj, matched.params);
        return;
      }

      // Admin APIs (for ANY Personal Agent / MCP / Bridge / Self-hosted owner)
      if (pathname.startsWith('/api/admin/')) {
        const token = getBearerToken(req);
        if (!authenticateAdminToken(token)) {
          sendJson(req, res, 401, { ok: false, error: 'Unauthorized admin token' });
          return;
        }
        if (matched && matched.route.access === ACCESS.ADMIN) {
          await matched.route.handler(req, res, urlObj, matched.params);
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

      if (matched && matched.route.access === ACCESS.DEVICE) {
        await matched.route.handler(req, res, urlObj, matched.params, device);
        return;
      }

      sendJson(req, res, 404, { ok: false, error: 'Route not found' });
    } catch (err) {
      const status = Number(err?.statusCode) || 500;
      if (!req.complete && (status === 413 || status === 503)) res.setHeader('Connection', 'close');
      sendJson(req, res, status, {
        ok: false,
        error: err instanceof Error ? err.message : 'Internal server error',
      });
    }
  });

  // WebSocket Relay Upgrade on the same HTTP(S) port: /ws/relay
  server.maxConnections = MAX_HTTP_CONNECTIONS;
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

  let binding;
  let starting;
  let stopping;

  function checkRunning() {
    if (stopping) throw new Error('VIGIL server stopped during startup');
  }

  async function bind() {
    server.listen(port, host);
    await once(server, 'listening');
    checkRunning();
    if (!guardian && relayTcpPort > 0) {
      await relayHub.startTcpServer(host, relayTcpPort);
      checkRunning();
    }
    const addr = server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : port;
    listeningPort = actualPort;
    await guardian?.companions.start();
    checkRunning();
    relayHub.startMaintenance();
    timerId = setInterval(() => store.tickTimers(), 1000);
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

  function start() {
    if (stopping) return Promise.reject(new Error('VIGIL server has stopped'));
    if (!starting) {
      binding = bind();
      starting = binding.catch(async error => {
        try { await stop(); }
        catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Startup and cleanup failed'); }
        throw error;
      });
    }
    return starting;
  }

  function stop() {
    return stopping ??= shutdown();
  }

  async function shutdown() {
    // Await the raw bind, not start() which itself awaits cleanup on failure.
    await binding?.catch(() => {});
    clearInterval(timerId);
    timerId = null;
    const errors = [];
    const cleanup = fn => {
      try { fn(); } catch (error) { errors.push(error); }
    };
    if (server.listening) cleanup(() => guardian?.freeze());
    cleanup(() => store.flushSave());
    cleanup(() => guardian?.companions.stop());
    cleanup(() => relayHub.stop());
    for (const socket of openSockets) cleanup(() => socket.destroy());
    openSockets.clear();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'Shutdown failed');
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
    void instance.stop().finally(release).then(() => process.exit(0), err => {
      console.error('Failed to stop VIGIL server:', err);
      process.exit(1);
    });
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
