import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildSignedProposal,
  MAX_LLM_BONUS_GRANT_MINUTES,
  MAX_LLM_TEMP_GRANT_MINUTES,
  negotiateWithGuardianServer,
  testLlmConnection,
} from './guardian.mjs';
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
import { todayIsoDate, VigilStore } from './store.mjs';
import { dispatchAgentWebhook, getAgentBrainConfig, validateOutboundHttpUrl } from './webhook.mjs';

const PROPOSAL_TTL_MS = 15 * 60 * 1000;
const MAX_PAIR_IP_ENTRIES = 2000;
const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty']);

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

function sameOrigin(urlA, urlB) {
  try {
    return new URL(String(urlA || '').trim()).origin === new URL(String(urlB || '').trim()).origin;
  } catch {
    return false;
  }
}

function sanitizePolicyPatch(current, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw Object.assign(new Error('Invalid policy payload'), { statusCode: 400 });
  }
  const bad = (msg) => Object.assign(new Error(msg), { statusCode: 400 });
  const next = { ...current };

  if (patch.mode !== undefined) {
    if (patch.mode !== 'whitelist' && patch.mode !== 'blacklist') throw bad('Invalid policy mode');
    next.mode = patch.mode;
  }
  if (patch.presetName !== undefined) next.presetName = String(patch.presetName).slice(0, 60);
  if (patch.agentName !== undefined) next.agentName = String(patch.agentName).slice(0, 48);
  if (patch.title !== undefined) next.title = String(patch.title).slice(0, 120);
  if (patch.message !== undefined) next.message = String(patch.message).slice(0, 500);

  if (patch.allowed !== undefined) {
    if (!Array.isArray(patch.allowed)) throw bad('allowed must be an array');
    next.allowed = [...new Set(patch.allowed.map((a) => normalizeProcessName(a)).filter(Boolean))];
  }
  if (patch.patterns !== undefined) {
    if (!Array.isArray(patch.patterns)) throw bad('patterns must be an array');
    next.patterns = [...new Set(patch.patterns.map((a) => String(a || '').trim().toLowerCase()).filter(Boolean))];
  }
  if (patch.allowedTitles !== undefined) {
    if (!Array.isArray(patch.allowedTitles)) throw bad('allowedTitles must be an array');
    next.allowedTitles = [...new Set(patch.allowedTitles.map((t) => String(t || '').trim()).filter(Boolean))];
  }
  if (patch.allowedDomains !== undefined) {
    if (!Array.isArray(patch.allowedDomains)) throw bad('allowedDomains must be an array');
    next.allowedDomains = normalizeDomainList(patch.allowedDomains);
  }
  if (patch.blockedDomains !== undefined) {
    if (!Array.isArray(patch.blockedDomains)) throw bad('blockedDomains must be an array');
    next.blockedDomains = normalizeDomainList(patch.blockedDomains);
  }
  if (patch.allowedFrameDomains !== undefined) {
    if (!Array.isArray(patch.allowedFrameDomains)) throw bad('allowedFrameDomains must be an array');
    next.allowedFrameDomains = normalizeDomainList(patch.allowedFrameDomains);
  }
  if (patch.assistantDomains !== undefined) {
    if (!Array.isArray(patch.assistantDomains) && typeof patch.assistantDomains !== 'string') {
      throw bad('assistantDomains must be an array or string');
    }
    next.assistantDomains = normalizeDomainList(patch.assistantDomains);
  }
  if (patch.tasks !== undefined) {
    if (!Array.isArray(patch.tasks)) throw bad('tasks must be an array');
    next.tasks = normalizeTasks(patch.tasks);
  }

  const numField = (key, min, max) => {
    if (patch[key] !== undefined) {
      const v = Number(patch[key]);
      if (!Number.isFinite(v)) throw bad(`Invalid ${key}`);
      next[key] = Math.max(min, Math.min(max, Math.round(v)));
    }
  };
  numField('dailyLimitMinutes', 0, 1440);
  numField('graceMinutes', 1, 15);
  numField('gracePerDay', 0, 20);
  numField('warnSeconds', 0, 300);
  numField('alertMinutes', 5, 240);

  if (patch.curfew !== undefined) {
    if (!patch.curfew || typeof patch.curfew !== 'object' || Array.isArray(patch.curfew)) {
      throw bad('curfew must be an object');
    }
    const mergedCurfew = { ...current.curfew };
    if (patch.curfew.enabled !== undefined) mergedCurfew.enabled = Boolean(patch.curfew.enabled);
    for (const f of ['weekdayStart', 'weekendStart', 'end']) {
      if (patch.curfew[f] !== undefined) {
        if (typeof patch.curfew[f] !== 'string' || parseClockMinutes(patch.curfew[f]) < 0) {
          throw bad(`Invalid curfew.${f}`);
        }
        mergedCurfew[f] = patch.curfew[f].trim();
      }
    }
    next.curfew = mergedCurfew;
  }

  if (patch.appGroups !== undefined) {
    if (!Array.isArray(patch.appGroups)) throw bad('appGroups must be an array');
    next.appGroups = patch.appGroups.map((g, idx) => {
      if (!g || typeof g !== 'object' || !g.id || !Array.isArray(g.apps)) {
        throw bad('Invalid appGroups entry');
      }
      const start = typeof g.start === 'string' && parseClockMinutes(g.start) >= 0 ? g.start.trim() : '00:00';
      const end = typeof g.end === 'string' && parseClockMinutes(g.end) >= 0 ? g.end.trim() : '00:00';
      const mins = Number(g.minutes ?? 0);
      if (!Number.isFinite(mins) || mins < 0 || mins > 1440) throw bad('Invalid appGroups.minutes');
      const cleanId = String(g.id).trim().slice(0, 40);
      if (!cleanId || FORBIDDEN_OBJECT_KEYS.has(cleanId)) {
        throw bad('Invalid appGroups.id');
      }
      return {
        id: cleanId,
        label: String(g.label || g.id).trim().slice(0, 40),
        apps: [...new Set(g.apps.map((a) => normalizeProcessName(a)).filter(Boolean))],
        start,
        end,
        minutes: Math.round(mins),
        usedMinutes: Number.isFinite(Number(g.usedMinutes)) ? Math.max(0, Number(g.usedMinutes)) : 0,
        color: typeof g.color === 'string' && g.color.trim() ? g.color.trim() : ['#C85A32', '#2A6F5B', '#4E6B8A'][idx % 3],
      };
    });
  }

  return next;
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
      ? 'relay (全出站 PA Bridge 模式)'
      : brain.mode === 'webhook'
        ? `webhook → ${brain.webhookUrlMasked}`
        : brain.mode === 'mcp_inbox'
          ? 'mcp_inbox（等待 PA 通过 MCP 回复）'
          : brain.mode === 'llm'
            ? 'llm（内置 OpenAI 兼容模型）'
            : 'unconfigured（待接入 PA Bridge / MCP / Webhook / LLM）';

  return [
    '',
    '=======================================================',
    '  VIGIL Personal Agent Digital Parent Server v2.2',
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

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 1024 * 1024) throw new Error('Body too large');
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

  const store = new VigilStore(dataDir);
  if (options.llm && typeof options.llm === 'object') {
    store.initLlmConfig(options.llm);
  }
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

  function buildInlineChatContext(currentMsgId = '') {
    const msgs = Array.isArray(store.state.messages) ? store.state.messages : [];
    const prior = currentMsgId ? msgs.filter((m) => m.id !== currentMsgId) : msgs;
    const recentMessages = prior.slice(-6).map((m) => ({
      id: m.id,
      role: m.role,
      text: String(m.text || '').slice(0, 300),
      ts: m.timestamp,
    }));
    let lastGuardianIdx = -1;
    for (let i = prior.length - 1; i >= 0; i--) {
      if (prior[i].role === 'guardian') {
        lastGuardianIdx = i;
        break;
      }
    }
    const unansweredMessages = prior
      .slice(lastGuardianIdx + 1)
      .filter((m) => m.role === 'user')
      .slice(-5)
      .map((m) => ({
        id: m.id,
        text: String(m.text || '').slice(0, 300),
        ts: m.timestamp,
      }));
    return { recentMessages, unansweredMessages };
  }

  function markTargetUserMessageSeen(replyToId = '') {
    const msgs = Array.isArray(store.state.messages) ? store.state.messages : [];
    const targetId = String(replyToId || '').trim();
    if (targetId) {
      const explicit = msgs.find((m) => m.role === 'user' && m.id === targetId);
      if (explicit && explicit.receipt !== 'queued') {
        explicit.receipt = 'seen';
      }
      return;
    }
    const pendingId = String(store.state.pendingChat?.userMessageId || '').trim();
    if (pendingId) {
      const pendingMsg = msgs.find((m) => m.role === 'user' && m.id === pendingId);
      if (pendingMsg) {
        if (pendingMsg.receipt !== 'queued') {
          pendingMsg.receipt = 'seen';
        }
        return;
      }
    }
    let lastGuardianIdx = -1;
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i].role === 'guardian') {
        lastGuardianIdx = i;
        break;
      }
    }
    for (let i = msgs.length - 1; i > lastGuardianIdx; i--) {
      const m = msgs[i];
      if (m.role === 'user' && m.receipt !== 'queued') {
        if (m.receipt !== 'seen') m.receipt = 'seen';
        return;
      }
    }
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
    enrichHumanFrame: (frame) => (frame.type === 'chat' ? buildInlineChatContext(frame.id) : null),
    onHumanFrame: async (frame, session, delivery) => {
      if (frame.type === 'chat' && frame.text) {
        const existing = store.state.messages.find((m) => m.id === frame.id);
        if (!existing) {
          const userMsg = {
            id: frame.id,
            role: 'user',
            text: String(frame.text).trim(),
            timestamp: frame.ts || Date.now(),
            receipt: delivery.delivered ? 'delivered' : 'queued',
          };
          store.state.messages.push(userMsg);
          store.state.pendingChat = {
            id: `chat-${frame.id}`,
            userMessageId: userMsg.id,
            text: userMsg.text,
            createdAt: userMsg.timestamp,
            status: 'waiting',
            delivery: delivery.delivered ? 'delivered' : 'queued',
          };
          store.saveDeferred();
        }
      } else if (frame.type === 'alert' && frame.text) {
        store.appendAudit('emergency', '桌面端经中继上报安全告警', String(frame.text).slice(0, 140));
        store.save();
      }
    },
    onAgentConnected: (session) => {
      if (session.declaredName) {
        store.setAgentName(session.declaredName);
      }
    },
    onQueueDrained: (role, items) => {
      if (role === 'agent' && Array.isArray(items) && items.length > 0) {
        store.markQueuedMessagesDelivered(items.map((i) => i.id).filter(Boolean));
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
        const proposal =
          frame.proposal && store.getActiveAuthority().canServerSign
            ? await buildSignedProposal(store.identity, store.state.policy, frame.proposal)
            : frame.signedProposal || undefined;
        const requestedId = frame.id ? String(frame.id) : '';
        const collidesWithExisting =
          Boolean(requestedId) &&
          store.state.messages.some((m) => m.id === requestedId && m.role === 'user');
        const replyId =
          !requestedId || collidesWithExisting
            ? `g-rel-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
            : requestedId;
        const replyTo = frame.replyTo || frame.reply_to || (collidesWithExisting ? requestedId : undefined);
        const replyMsg = {
          id: replyId,
          role: 'guardian',
          text,
          timestamp: frame.ts || Date.now(),
          ...(replyTo ? { replyTo } : {}),
          receipt: proposal ? 'signed' : undefined,
          proposal,
        };
        markTargetUserMessageSeen(replyTo);
        store.state.messages.push(replyMsg);
        store.state.pendingChat = null;
        if (proposal) {
          store.save();
        } else {
          store.saveDeferred();
        }
        return { broadcastExtra: { message: replyMsg } };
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
        if (token.startsWith('emergency1:')) {
          const r = store.applySignedEmergencyVerdict(token);
          if (!r.ok) throw new Error(r.error);
          return { ackExtra: { kind: 'emergency' } };
        }
        if (token.startsWith('curfew1:')) {
          const r = store.applySignedCurfewPass(token);
          if (!r.ok) throw new Error(r.error);
          return { ackExtra: { kind: 'curfew_pass' } };
        }
        if (token.startsWith('unlock1:')) {
          const r = store.applySignedLegacyUnlock(token);
          if (!r.ok) throw new Error(r.error);
          return { ackExtra: { kind: 'legacy_unlock' } };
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

  function buildWebhookContext(req) {
    const nowDate = new Date();
    const minNow = nowDate.getHours() * 60 + nowDate.getMinutes();
    const p = store.state.policy;
    const baseUrl = resolveCallbackBaseUrl(req);

    return {
      context: {
        stats: store.computeStats(),
        telemetryFreshness: store.getTelemetryFreshness(),
        curfewActive: isCurfewActiveAt(p.curfew, minNow, nowDate.getDay()),
        policySummary: {
          mode: p.mode,
          digest: store.state.signedPolicy?.digest || '',
          revision: store.state.revision,
          allowed: p.allowed,
          blockedDomains: p.blockedDomains,
          allowedDomains: p.allowedDomains,
          assistantDomains: p.assistantDomains || [],
          curfew: p.curfew,
          appGroups: p.appGroups,
        },
        recentMessages: store.state.messages.slice(-8).map((m) => ({
          role: m.role,
          text: m.text,
          timestamp: m.timestamp,
        })),
      },
      callback: {
        relayWsUrl: `${baseUrl.replace(/^http/i, 'ws')}/ws/relay`,
        replyUrl: `${baseUrl}/api/admin/reply`,
        messageUrl: `${baseUrl}/api/admin/message`,
        grantUrl: `${baseUrl}/api/admin/grant`,
        domainUrl: `${baseUrl}/api/admin/domain`,
        appUrl: `${baseUrl}/api/admin/app`,
        groupUrl: `${baseUrl}/api/admin/group`,
        emergencyDecideUrl: `${baseUrl}/api/admin/emergency/:requestId/decide`,
      },
    };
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
      // Public health probe
      if (req.method === 'GET' && (pathname === '/health' || pathname === '/api/health')) {
        const auth = store.getActiveAuthority();
        const presence = relayHub.getPresenceSnapshot();
        const signature = store.verifyCurrentPolicySignature();
        const llmPub = store.getPublicLlmConfig();
        const effectiveMode = store.getEffectiveAgentMode();
        sendJson(req, res, 200, {
          ok: true,
          service: 'vigil-digital-parent',
          version: '2.2.0',
          agentName: store.state.agentName,
          fingerprint: auth.fingerprint,
          authorityMode: auth.mode,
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
            online: Boolean(presence.agentOnline || llmPub.configured || agentBrainConfig.webhookConfigured),
            relayOnline: presence.agentOnline,
            webhookConfigured: agentBrainConfig.webhookConfigured,
            llmConfigured: llmPub.configured,
            llmModel: llmPub.model,
            llmPersona: llmPub.persona,
            llmGuardianName: llmPub.guardianName,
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

        if (req.method === 'GET' && pathname === '/api/admin/llm/config') {
          sendJson(req, res, 200, {
            ok: true,
            config: store.getPublicLlmConfig(),
          });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/admin/llm/config') {
          const body = await readJsonBody(req);
          if (typeof body?.baseUrl === 'string' && body.baseUrl.trim()) {
            const urlCheck = validateOutboundHttpUrl(body.baseUrl);
            if (!urlCheck.ok) {
              sendJson(req, res, 400, { ok: false, error: `无效的 LLM Base URL：${urlCheck.error}` });
              return;
            }
          }
          const config = store.updateLlmConfig(body || {});
          sendJson(req, res, 200, {
            ok: true,
            config,
            snapshot: store.getClientSnapshot(),
          });
          return;
        }

        if (req.method === 'POST' && pathname === '/api/admin/llm/test') {
          const body = await readJsonBody(req);
          const saved = store.getLlmRuntimeConfig();
          const requestedBaseUrl =
            typeof body?.baseUrl === 'string' && body.baseUrl.trim() ? body.baseUrl.trim() : saved.baseUrl;
          if (!requestedBaseUrl) {
            sendJson(req, res, 400, { ok: false, latencyMs: 0, error: '请先填写 LLM Base URL' });
            return;
          }
          const urlCheck = validateOutboundHttpUrl(requestedBaseUrl);
          if (!urlCheck.ok) {
            sendJson(req, res, 400, { ok: false, latencyMs: 0, error: `无效的 LLM Base URL：${urlCheck.error}` });
            return;
          }
          const explicitApiKey = typeof body?.apiKey === 'string' && body.apiKey.trim() ? body.apiKey.trim() : '';
          // Only reuse saved.apiKey when target origin matches saved.baseUrl origin (prevents key exfiltration)
          const canReuseSavedKey = Boolean(saved.baseUrl && sameOrigin(requestedBaseUrl, saved.baseUrl));
          const candidate = {
            baseUrl: requestedBaseUrl,
            apiKey: explicitApiKey || (canReuseSavedKey ? saved.apiKey : ''),
            model: typeof body?.model === 'string' && body.model.trim() ? body.model.trim() : saved.model,
          };
          const result = await testLlmConnection(candidate);
          const status = result.ok ? 200 : result.upstreamStatus ? 502 : 400;
          sendJson(req, res, status, result);
          return;
        }

        if (req.method === 'GET' && pathname === '/api/admin/presets/external') {
          const ext = loadExternalPreset({ presetFile: options.presetFile });
          sendJson(req, res, 200, { ok: true, ...ext });
          return;
        }

        if (req.method === 'GET' && pathname === '/api/admin/overview') {
          sendJson(req, res, 200, {
            ok: true,
            localTrial,
            telemetryFreshness: store.getTelemetryFreshness(),
            relayPresence: relayHub.getPresenceSnapshot(),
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

        if (req.method === 'POST' && pathname === '/api/admin/signed-unlock') {
          const body = await readJsonBody(req);
          const r = store.applySignedLegacyUnlock(body.token);
          if (!r.ok) {
            sendJson(req, res, 400, r);
            return;
          }
          sendJson(req, res, 200, { ok: true, expiresAt: r.expiresAt, snapshot: store.getClientSnapshot() });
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
          store.withWriteLock(() => {
            const action = body.action;
            const p = store.state.policy;
            if (action === 'allow') {
              p.blockedDomains = p.blockedDomains.filter((d) => d !== domain);
              if (!p.allowedDomains.includes(domain)) p.allowedDomains.push(domain);
              store.resignPolicy(`允许访问网站 · ${domain}`, '由 Personal Agent 签发白名单');
            } else if (action === 'block') {
              p.allowedDomains = p.allowedDomains.filter((d) => d !== domain);
              if (!p.blockedDomains.includes(domain)) p.blockedDomains.push(domain);
              store.resignPolicy(`已拦截网站 · ${domain}`, '由 Personal Agent 设为禁止访问');
            } else if (action === 'unallow') {
              p.allowedDomains = p.allowedDomains.filter((d) => d !== domain);
              store.resignPolicy(`移除允许网站 · ${domain}`, '');
            } else if (action === 'unblock') {
              p.blockedDomains = p.blockedDomains.filter((d) => d !== domain);
              store.resignPolicy(`解除网站拦截 · ${domain}`, '');
            }
          });
          relayHub.broadcastToHumans({ type: 'policy_updated', ts: Date.now() });
          sendJson(req, res, 200, { ok: true, snapshot: store.getClientSnapshot() });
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
          store.appendAudit('grant', `数字家长签发临时加时 · ${groupId}`, `+${extraMinutes} 分钟`, grant.signature.slice(0, 28));
          store.state.messages.push({
            id: `g-adm-${now}`,
            role: 'guardian',
            text: `我刚给你签发了「${groupId}」+${extraMinutes} 分钟的临时使用时间（按实际使用扣减，剩余时间可跨天），用完记得回来继续哦。`,
            timestamp: now,
            receipt: 'signed',
          });
          store.save();
          relayHub.broadcastToHumans({ type: 'verdict', kind: 'group_grant', token: grant.token, ts: now });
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
          const r = store.issueServerEmergencyVerdict({
            requestId: reqId,
            decision: body.decision === 'deny' ? 'deny' : 'approve',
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
          sendJson(req, res, 200, {
            ok: true,
            pendingChat: store.state.pendingChat,
            emergency: store.state.emergency,
            recentMessages: store.state.messages.slice(-20),
            stats: store.computeStats(),
            telemetryFreshness: store.getTelemetryFreshness(),
            relayPresence: relayHub.getPresenceSnapshot(),
            devices: store.getClientSnapshot().devices,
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
          const proposal =
            body.proposal && store.getActiveAuthority().canServerSign
              ? await buildSignedProposal(store.identity, store.state.policy, body.proposal)
              : body.signedProposal || undefined;
          const replyMsg = {
            id: `g-adm-${Date.now()}`,
            role: 'guardian',
            text,
            timestamp: Date.now(),
            receipt: proposal ? 'signed' : undefined,
            proposal,
          };
          markTargetUserMessageSeen(body.replyTo || body.reply_to);
          store.state.messages.push(replyMsg);
          store.state.pendingChat = null;
          relayHub.clearAgentTransientState();
          store.save();
          relayHub.deliverToHuman({
            type: 'reply',
            id: replyMsg.id,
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
              processName: body.processName,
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
          const msg = {
            id: `g-push-${Date.now()}`,
            role: 'guardian',
            text,
            timestamp: Date.now(),
          };
          store.state.messages.push(msg);
          if (body.clearPending !== false) {
            store.state.pendingChat = null;
          }
          store.save();
          relayHub.deliverToHuman({
            type: 'reply',
            id: msg.id,
            text: msg.text,
            message: msg,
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
            store.state.legacyUnlockUntil = 0;
            store.state.legacyUnlockToken = '';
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
        sendJson(req, res, 200, { ok: true, snapshot: store.getClientSnapshot() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/setup/initial-policy') {
        if (store.state.onboardingDone && !localTrial && process.env.VIGIL_ALLOW_CLIENT_POLICY_EDIT !== '1') {
          sendJson(req, res, 403, {
            ok: false,
            error: '已完成初始规则设定，当前由远程数字家长托管规则，无法直接覆盖策略',
          });
          return;
        }
        const body = await readJsonBody(req);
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
            id: `init-${Date.now()}`,
            policy: base,
            text: '用户完成初次规则设定，请 Personal Agent 签发并下发策略。',
            ts: Date.now(),
          });
        }
        sendJson(req, res, 200, { ok: true, snapshot: store.getClientSnapshot() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/policy/update') {
        if (!localTrial && process.env.VIGIL_ALLOW_CLIENT_POLICY_EDIT !== '1') {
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
          const next = sanitizePolicyPatch(store.state.policy, body.policy);
          store.state.policy = next;
          store.state.activeGrant = null;
          store.resignPolicy(body.auditTitle || '更新守护规则', body.auditDetail || '');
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
        const now = Date.now();
        const effectiveMode = store.getEffectiveAgentMode();
        const relayAgentOnline = relayHub.isPeerOnline('agent');

        // Check PA connectivity BEFORE recording any chat message
        if (!['relay', 'webhook', 'mcp_inbox', 'llm'].includes(effectiveMode) && !relayAgentOnline) {
          sendJson(req, res, 409, {
            ok: false,
            code: 'NO_AGENT_CONNECTED',
            error: '当前服务端尚未接入 Personal Agent，请先连接 Relay Bridge、Webhook 或 LLM。',
          });
          return;
        }

        const rawId = typeof body.id === 'string' ? body.id.trim().slice(0, 80) : '';
        if (rawId) {
          const existing = store.state.messages.find((m) => m.id === rawId && m.role === 'user');
          if (existing) {
            sendJson(req, res, 200, {
              ok: true,
              duplicate: true,
              delivery: existing.receipt || 'delivered',
              delivered: existing.receipt === 'delivered' || existing.receipt === 'seen',
              queued: existing.receipt === 'queued',
              snapshot: store.getClientSnapshot(),
            });
            return;
          }
        }

        const userMsg = {
          id: rawId || `u-${now}`,
          role: 'user',
          text,
          timestamp: now,
          receipt: 'sent',
        };
        store.state.messages.push(userMsg);

        // Priority 1: Live PA Bridge on /ws/relay OR explicit relay mode (outbound-only PA!)
        if (effectiveMode === 'relay' || relayAgentOnline) {
          relayHub.clearAgentTransientState();
          const delivery = relayHub.deliverToAgent({
            type: 'chat',
            id: userMsg.id,
            text,
            app: device.activeProcess || '',
            deviceId: device.id,
            deviceName: device.name,
            ts: now,
            ...buildInlineChatContext(userMsg.id),
          });
          userMsg.receipt = delivery.delivered ? 'delivered' : 'queued';
          store.state.pendingChat = {
            id: `chat-${userMsg.id}`,
            userMessageId: userMsg.id,
            text,
            createdAt: now,
            status: 'waiting',
            delivery: delivery.delivered ? 'delivered' : 'queued',
          };
          store.saveDeferred();
          sendJson(req, res, 200, {
            ok: true,
            pending: true,
            delivery: delivery.delivered ? 'delivered' : 'queued',
            delivered: delivery.delivered,
            queued: delivery.queued,
            snapshot: store.getClientSnapshot(),
          });
          return;
        }

        // Priority 2: Inbound HTTP Webhook (for PAs exposing an HTTP hook)
        if (effectiveMode === 'webhook') {
          const chatReqId = `chat-${now}`;
          store.state.pendingChat = {
            id: chatReqId,
            userMessageId: userMsg.id,
            text,
            createdAt: now,
            status: 'waiting',
            delivery: 'delivered',
          };
          store.save();

          const hookRes = await dispatchAgentWebhook(
            'user_message',
            {
              requestId: chatReqId,
              agentName: store.state.agentName,
              message: userMsg,
              device: {
                id: device.id,
                name: device.name,
                activeProcess: device.activeProcess,
                activeUrl: device.activeUrl,
              },
              ...buildWebhookContext(req),
            },
            agentBrainConfig,
          );

          store.state.webhookStatus = {
            lastEvent: 'user_message',
            lastSentAt: Date.now(),
            lastOk: hookRes.kind !== 'error',
            lastError: hookRes.kind === 'error' ? hookRes.error : '',
          };

          if (hookRes.kind === 'reply') {
            userMsg.receipt = 'seen';
            const proposal =
              hookRes.proposal && store.getActiveAuthority().canServerSign
                ? await buildSignedProposal(store.identity, store.state.policy, hookRes.proposal)
                : undefined;
            const replyMsg = {
              id: `g-${Date.now()}`,
              role: 'guardian',
              text: hookRes.reply,
              timestamp: Date.now(),
              receipt: proposal ? 'signed' : undefined,
              proposal,
            };
            store.state.messages.push(replyMsg);
            store.state.pendingChat = null;
            store.save();
            sendJson(req, res, 200, { ok: true, reply: replyMsg, snapshot: store.getClientSnapshot() });
            return;
          }

          if (hookRes.kind === 'accepted') {
            userMsg.receipt = 'delivered';
            store.save();
            sendJson(req, res, 200, { ok: true, pending: true, snapshot: store.getClientSnapshot() });
            return;
          }

          store.state.pendingChat = {
            ...store.state.pendingChat,
            status: 'error',
            error: hookRes.error,
          };
          store.save();
          sendJson(req, res, 200, {
            ok: true,
            webhookError: hookRes.error,
            snapshot: store.getClientSnapshot(),
          });
          return;
        }

        // Priority 3: MCP Inbox polling mode
        if (effectiveMode === 'mcp_inbox') {
          userMsg.receipt = 'queued';
          store.state.pendingChat = {
            id: `chat-${now}`,
            userMessageId: userMsg.id,
            text,
            createdAt: now,
            status: 'waiting',
            delivery: 'queued',
          };
          store.save();
          sendJson(req, res, 200, { ok: true, pending: true, snapshot: store.getClientSnapshot() });
          return;
        }

        // Priority 4: Real LLM endpoint (never fake regex fallback)
        const blockedTarget = String(
          body.blockedTarget || body.target || device.activeUrl || device.activeProcess || '',
        )
          .trim()
          .slice(0, 160);
        const reply = await negotiateWithGuardianServer(text, store, {
          currentUserMessageId: userMsg.id,
          blockedTarget,
        });
        if (!reply) {
          store.state.messages = store.state.messages.filter((m) => m.id !== userMsg.id);
          store.state.pendingChat = null;
          store.save();
          sendJson(req, res, 502, {
            ok: false,
            error: '大模型接口调用失败或返回格式无效，请检查 LLM 配置',
          });
          return;
        }
        userMsg.receipt = 'seen';
        store.state.pendingChat = null;
        store.state.messages.push(reply);
        store.save();
        sendJson(req, res, 200, { ok: true, reply, snapshot: store.getClientSnapshot() });
        return;
      }

      const applyMatch = pathname.match(/^\/api\/proposals\/([^/]+)\/apply$/);
      if (req.method === 'POST' && applyMatch) {
        const proposalId = safeDecodeParam(applyMatch[1]);
        const msg = store.state.messages.find((m) => m.proposal?.id === proposalId);
        if (!msg?.proposal || msg.proposal.status !== 'pending') {
          sendJson(req, res, 404, { ok: false, error: '提案不存在或已处理' });
          return;
        }
        const now = Date.now();
        if (msg.timestamp && now - Number(msg.timestamp) > PROPOSAL_TTL_MS) {
          msg.proposal.status = 'dismissed';
          store.save();
          sendJson(req, res, 410, { ok: false, error: '提案已超过 15 分钟有效期，请重新发起对话' });
          return;
        }
        store.assertServerCanSign();
        const { action } = msg.proposal;
        const nowDate = new Date(now);
        const curfewActiveNow = isCurfewActiveAt(
          store.state.policy.curfew,
          nowDate.getHours() * 60 + nowDate.getMinutes(),
          nowDate.getDay(),
        );
        const assistantDomains = normalizeDomainList(store.state.policy.assistantDomains);
        if (curfewActiveNow) {
          const forbiddenDuringCurfew =
            action.type === 'allow_app' ||
            action.type === 'group_grant' ||
            action.type === 'legacy_unlock' ||
            action.type === 'set_curfew' ||
            (action.type === 'temp_grant' &&
              (action.kind === 'app' ||
                (action.targets || []).some((d) => !isAssistantHost(d, assistantDomains)))) ||
            (action.type === 'allow_domain' && !isAssistantHost(action.domain, assistantDomains));
          if (forbiddenDuringCurfew) {
            sendJson(req, res, 403, { ok: false, error: '宵禁期间无法应用该放行提案' });
            return;
          }
        }

        if (action.type === 'temp_grant') {
          const cappedMinutes = Math.max(
            1,
            Math.min(MAX_LLM_TEMP_GRANT_MINUTES, Math.round(Number(action.minutes || 15))),
          );
          const r = store.issueServerTempGrant({
            kind: action.kind,
            targets: action.targets,
            minutes: cappedMinutes,
          });
          if (!r.ok) {
            sendJson(req, res, 400, r);
            return;
          }
        } else if (action.type === 'bonus_grant') {
          const cappedMinutes = Math.max(
            1,
            Math.min(MAX_LLM_BONUS_GRANT_MINUTES, Math.round(Number(action.extraMinutes || 15))),
          );
          const r = store.issueServerBonusGrant({
            extraMinutes: cappedMinutes,
            reason: action.reason || '',
          });
          if (!r.ok) {
            sendJson(req, res, 400, r);
            return;
          }
        } else if (action.type === 'set_tasks') {
          store.withWriteLock(() => store.setPolicyTasks(action.tasks));
        } else if (action.type === 'revoke_grant') {
          const scope = action.grantId ? `id:${action.grantId}` : action.scope || 'temp';
          const r = store.issueServerRevoke(scope);
          if (!r.ok) {
            sendJson(req, res, 400, r);
            return;
          }
        } else if (action.type === 'group_grant') {
          const grant = store.issueServerGrant({
            groupId: action.groupId,
            extraMinutes: action.extraMinutes,
            allowOutsideHours: action.allowOutsideHours,
          });
          store.appendAudit(
            'grant',
            `已应用临时加时 · ${action.groupId}`,
            `+${action.extraMinutes} 分钟（按使用时间扣减）`,
            grant.signature.slice(0, 28),
          );
          relayHub.broadcastToHumans({ type: 'verdict', kind: 'group_grant', token: grant.token, ts: now });
        } else if (action.type === 'edit_group') {
          store.withWriteLock(() => {
            store.state.policy.appGroups = store.state.policy.appGroups.map((g) =>
              g.id === action.groupId ? { ...g, minutes: action.after.minutes } : g,
            );
            store.state.activeGrant = null;
            store.resignPolicy(
              `已调整应用组额度 · ${action.groupId}`,
              `每日上限 ${action.before.minutes} → ${action.after.minutes} 分钟`,
              'group_edit',
            );
          });
        } else if (action.type === 'allow_domain') {
          store.withWriteLock(() => {
            store.state.policy.blockedDomains = store.state.policy.blockedDomains.filter(
              (d) => d !== action.domain,
            );
            if (!store.state.policy.allowedDomains.includes(action.domain)) {
              store.state.policy.allowedDomains.push(action.domain);
            }
            store.resignPolicy(`已放行学习网站 · ${action.domain}`, '已加入允许站点清单');
          });
        } else if (action.type === 'allow_app') {
          store.withWriteLock(() => {
            store.manageAppRule({ action: 'allow', processName: action.processName });
          });
        } else if (action.type === 'set_curfew') {
          store.withWriteLock(() => {
            store.state.policy.curfew = {
              enabled: Boolean(action.enabled),
              weekdayStart: action.weekdayStart,
              weekendStart: action.weekendStart,
              end: action.end,
            };
            store.resignPolicy('已更新夜间休息时间', `${action.weekdayStart}–${action.end}`);
          });
        } else if (action.type === 'legacy_unlock') {
          if (store.state.policy.mode === 'whitelist') {
            sendJson(req, res, 400, { ok: false, error: '白名单模式下不支持 legacy_unlock，请使用 temp_grant 或 bonus_grant' });
            return;
          }
          store.issueServerLegacyUnlock(action.minutes);
        }

        msg.proposal.status = 'applied';
        store.save();
        sendJson(req, res, 200, { ok: true, snapshot: store.getClientSnapshot() });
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
        const rawReqId = typeof body.requestId === 'string' ? body.requestId.trim() : '';
        const requestId = /^[A-Za-z0-9_-]{4,48}$/.test(rawReqId)
          ? rawReqId
          : `EMG-${Math.floor(now / 1000).toString(36).toUpperCase()}`;
        // Always enforce the 60-second escrow window server-side (never trust client timestamps)
        const startedAt = now;
        const waitEndsAt = now + 60_000;

        store.state.emergency = {
          phase: 'waiting',
          requestId,
          startedAt,
          waitEndsAt,
          releaseEndsAt: 0,
          reason: String(body.reason || '遇到紧急事务需要临时解除限制'),
        };
        store.state.emergencyDecisionToken = '';
        store.appendAudit('emergency', `发起紧急放行申请 · ${requestId}`, store.state.emergency.reason);
        store.save();

        // Always alert PA via outbound relay (queued if PA offline)
        relayHub.deliverToAgent({
          type: 'alert',
          kind: 'emergency_request',
          id: `emg-${requestId}`,
          requestId,
          reason: store.state.emergency.reason,
          waitEndsAt,
          deviceId: device.id,
          deviceName: device.name,
          text: `VIGIL emergency ${requestId} waiting (deadline ${Math.floor(waitEndsAt / 1000)}) — ${store.state.emergency.reason} | respond via vigil_decide_emergency`,
          ts: now,
        });

        if (agentBrainConfig.webhookUrl) {
          void dispatchAgentWebhook(
            'emergency_request',
            {
              requestId,
              reason: store.state.emergency.reason,
              waitEndsAt,
              device: { id: device.id, name: device.name },
              ...buildWebhookContext(req),
            },
            agentBrainConfig,
          ).then((hookRes) => {
            store.state.webhookStatus = {
              lastEvent: 'emergency_request',
              lastSentAt: Date.now(),
              lastOk: hookRes.kind !== 'error',
              lastError: hookRes.kind === 'error' ? hookRes.error : '',
            };
            store.save();
          });
        }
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
            id: `emg-end-${Date.now()}`,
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
        const taskName = String(body.taskName || '深度专注').slice(0, 80);
        const now = Date.now();
        store.state.usage.sessions.push({
          id: `sess-${now}`,
          date: todayIsoDate(now),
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
      if (u.pathname === '/ws/relay') {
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
    if (relayTcpPort > 0) {
      await relayHub.startTcpServer(host, relayTcpPort);
    }
    const addr = server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : port;
    listeningPort = actualPort;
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
    store.flushSave();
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
  const instance = createVigilServer();
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void instance.stop().finally(() => process.exit(0));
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
