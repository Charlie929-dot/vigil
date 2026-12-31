import { createBridgeLog } from './bridge-log.mjs';
import { BRIDGE_HISTORY_BYTES, ConsumerCursors, readThreadTail } from './bridge-history.mjs';
import { DEFAULT_SERVER_URL, DEFAULT_BRIDGE_PORT, MAX_HTTP_CONNECTIONS } from './limits.js';
import { readJsonBody } from './http-helpers.mjs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  VIGIL_PROTOCOL_VERSION,
  VIGIL_VERSION,
  evaluateComponentVersion,
  normalizeProtocolVersion,
} from './version.mjs';
import { CATALOG_REVISION, evaluateAdapterVersion } from './assistant-discovery.mjs';
import { connectWebSocket } from './ws-lite.mjs';

const MAX_HOOK_REQUESTS = 8;
// Allow a full history replay plus its SSE headers before dropping slow readers.
const MAX_STREAM_BYTES = BRIDGE_HISTORY_BYTES + 65536;

function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function buildRelayWsUrl(serverUrl) {
  const clean = String(serverUrl || DEFAULT_SERVER_URL).trim().replace(/\/$/, '');
  if (/^wss?:\/\//i.test(clean)) {
    return clean.endsWith('/ws/relay') ? clean : `${clean}/ws/relay`;
  }
  const wsBase = clean.replace(/^http:\/\//i, 'ws://').replace(/^https:\/\//i, 'wss://');
  return wsBase.endsWith('/ws/relay') ? wsBase : `${wsBase}/ws/relay`;
}

function parseCliFlag(argv, flag) {
  const idx = argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < argv.length) {
    return String(argv[idx + 1] || '').trim();
  }
  const eq = argv.find((a) => a.startsWith(`${flag}=`));
  return eq ? eq.slice(flag.length + 1).trim() : '';
}

function timingSafeSecretMatch(provided, expected) {
  const a = String(provided || '').trim();
  const b = String(expected || '').trim();
  if (!a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isPrivateOrIntranetHost(host) {
  if (!host) return false;
  const h = String(host).trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1') return true;
  if (!h.includes('.')) return true; // single-label LAN hostname such as "my-server"
  if (
    h.endsWith('.local') ||
    h.endsWith('.lan') ||
    h.endsWith('.internal') ||
    h.endsWith('.home.arpa')
  ) {
    return true;
  }
  const ipv4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (a === 10 || a === 127) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // Tailscale CGNAT
    if (a === 169 && b === 254) return true;
  }
  return false;
}

/**
 * Universal Personal Agent (PA) Outbound Sidecar Bridge.
 *
 * Works with ANY Personal Agent even inside sandboxed VMs that accept ZERO inbound connections
 * and egress only via an HTTP CONNECT proxy.
 *
 * - Holds ONE persistent outbound WebSocket connection to VIGIL Server `/ws/relay`
 * - Declares its own PA name in `hello` so VIGIL displays it automatically without hardcoding
 * - Appends deduplicated events to `eventsLog` + `threadFile` (triggers local PA file hooks immediately)
 * - Optionally calls `localHookUrl` (loopback HTTP) or `onEventCmd` (local CLI) on every user event
 * - Exposes localhost-only HTTP control API on `127.0.0.1:<controlPort>` so MCP tools / scripts can
 *   push live `reply`, `typing`, `seen`, `activity`, `verdict`, and `policy_envelope` frames and get
 *   real relay delivery ACKs (`delivered: true|false`, latencyMs).
 */
export function createVigilBridge(options = {}) {
  const defaultStateDir = path.join(os.homedir(), '.vigil');
  const serverUrl = String(options.serverUrl || process.env.VIGIL_SERVER_URL || DEFAULT_SERVER_URL).trim();
  const token = String(
    options.token ||
      options.adminToken ||
      process.env.VIGIL_ADMIN_TOKEN ||
      process.env.VIGIL_RELAY_TOKEN ||
      '',
  ).trim();
  const declaredAgentName = String(options.agentName || process.env.VIGIL_AGENT_NAME || '')
    .trim()
    .slice(0, 48);
  const agentName = declaredAgentName || 'Personal Agent';
  const agentId = String(options.agentId || process.env.VIGIL_AGENT_ID || `pa-${os.hostname()}`).trim();
  const explicitProxy = String(options.proxy ?? options.proxyUrl ?? process.env.VIGIL_PROXY ?? '').trim();
  const envProxy = String(
    process.env.HTTPS_PROXY ?? process.env.https_proxy ?? process.env.HTTP_PROXY ?? process.env.http_proxy ?? '',
  ).trim();
  const noProxyRaw = String(process.env.NO_PROXY ?? process.env.no_proxy ?? '').trim();

  function shouldBypassEnvProxy(targetUrlStr) {
    try {
      const targetHost = new URL(targetUrlStr).hostname.toLowerCase();
      if (isPrivateOrIntranetHost(targetHost)) {
        return true;
      }
      if (!noProxyRaw) return false;
      for (const token of noProxyRaw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)) {
        if (token === '*') return true;
        const clean = token.replace(/:\d+$/, '');
        if (clean.startsWith('.')) {
          if (targetHost.endsWith(clean) || targetHost === clean.slice(1)) return true;
        } else if (targetHost === clean || targetHost.endsWith(`.${clean}`)) {
          return true;
        }
      }
      return false;
    } catch {
      return false;
    }
  }

  const proxy = explicitProxy || (envProxy && !shouldBypassEnvProxy(serverUrl) ? envProxy : '');
  const verboseLog = Boolean(options.verbose);
  const controlPort = Number(options.controlPort ?? process.env.VIGIL_BRIDGE_PORT ?? DEFAULT_BRIDGE_PORT);
  const controlSecret =
    String(options.controlSecret ?? options.bridgeSecret ?? process.env.VIGIL_BRIDGE_SECRET ?? '').trim() ||
    crypto.randomBytes(24).toString('hex');
  const eventsLog =
    options.eventsLog ||
    options.eventsLogPath ||
    process.env.VIGIL_EVENTS_LOG ||
    path.join(defaultStateDir, 'agent-events.log');
  const threadFile =
    options.threadFile ||
    options.threadJsonlPath ||
    process.env.VIGIL_THREAD_FILE ||
    path.join(defaultStateDir, 'agent-thread.jsonl');
  const localHookUrl = String(options.localHookUrl ?? process.env.VIGIL_LOCAL_HOOK_URL ?? '').trim();
  const onEventCmd = String(options.onEventCmd ?? process.env.VIGIL_ON_EVENT_CMD ?? '').trim();
  const authorityFingerprint = String(options.authorityFingerprint || '').trim();
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : null;

  let ws = null;
  let handshake;
  let connected = false;
  let peerOnline = false;
  let authorityMode = 'server';
  let serverVersion = '';
  let serverCatalogRevision = '';
  let adapterUpgrade = null;
  let serverProtocolVersion = 0;
  let serverCapabilities = null;
  let stopped = false;
  let reconnectTimer = null;
  let pingTimer = null;
  let backoffMs = 1000;
  let lastError = '';
  let lastErrorAt = 0;
  let lastConnectedAt = 0;
  let lastActivityAt = 0;
  let connectAttempts = 0;
  let lastLoggedErrMsg = '';

  const seenIds = new Set();
  const recentEvents = [];
  const consumerCursors = new ConsumerCursors();
  const sizes = [];
  let historyBytes = 0;
  function retainEvent(entry, bytes) {
    recentEvents.push(entry);
    sizes.push(bytes);
    historyBytes += bytes;
    while (recentEvents.length > 200 || historyBytes > BRIDGE_HISTORY_BYTES) {
      recentEvents.shift();
      historyBytes -= sizes.shift();
    }
  }

  function resetHistory() {
    consumerCursors.clear();
    seenIds.clear();
    recentEvents.length = sizes.length = historyBytes = 0;
  }
  let eventSeq = 0;
  const journal = createBridgeLog(threadFile, eventsLog, updateReader, error => {
    lastError = error.message;
    lastErrorAt = Date.now();
    console.error('[vigil-bridge]', lastError);
  });
  const hooks = new Set();
  function updateReader() {
    if (stopped || !ws) return;
    if (journal.full || hooks.size >= MAX_HOOK_REQUESTS) {
      ws.pauseReading();
    } else {
      ws.resumeReading();
    }
  }
  const waiters = new Set();
  const sseClients = new Set();
  const openControlSockets = new Set();
  const pendingAcks = new Map(); // id -> { resolve, reject, timer, startedAt }

  function loadExistingSeen() {
    resetHistory();
    try {
      if (!fs.existsSync(threadFile)) return;
      const lines = readThreadTail(threadFile, 500);
      let maxSeq = 0;
      let count = 0;
      const loaded = [];
      for (const line of lines) {
        try {
          const item = JSON.parse(line);
          if (item?.id) seenIds.add(item.id);
          if (item && typeof item === 'object') {
            count += 1;
            const s = Number(item.seq);
            if (Number.isFinite(s) && s > maxSeq) maxSeq = s;
            loaded.push({ item, bytes: Buffer.byteLength(line) });
          }
        } catch {
          // ignore malformed line
        }
      }
      eventSeq = Math.max(maxSeq, count);
      if (loaded.length > 0) {
        for (const { item, bytes } of loaded.slice(-100)) retainEvent(item, bytes);
      }
    } catch {
      // ignore
    }
  }

  function recordInboundEvent(msg) {
    const id = String(msg.id || `evt-${Date.now()}`);
    if (seenIds.has(id)) return false;
    seenIds.add(id);
    if (seenIds.size > 1500) {
      const first = seenIds.values().next().value;
      if (first) seenIds.delete(first);
    }

    const seq = ++eventSeq;
    const entry = {
      seq,
      id,
      ...(msg.userMessageId ? { userMessageId: String(msg.userMessageId) } : {}),
      type: msg.type,
      kind: msg.kind || msg.type,
      from: msg.from || msg.deviceName || 'user',
      app: msg.app || '',
      text: msg.text || '',
      requestId: msg.requestId || '',
      challenge: msg.challenge || '',
      candidateFingerprint: msg.candidateFingerprint || '',
      late: Boolean(msg.late),
      ts: msg.ts || Date.now(),
      receivedAt: Date.now(),
      recentMessages: Array.isArray(msg.recentMessages) ? msg.recentMessages : [],
      unansweredMessages: Array.isArray(msg.unansweredMessages) ? msg.unansweredMessages : [],
      ...(Array.isArray(msg.recentAudit) ? { recentAudit: msg.recentAudit } : {}),
      ...(Array.isArray(msg.activeTempDomainBlocks)
        ? { activeTempDomainBlocks: msg.activeTempDomainBlocks }
        : {}),
      ...(msg.latestUserMessageId ? { latestUserMessageId: String(msg.latestUserMessageId) } : {}),
      ...(msg.superseded
        ? { superseded: true, supersededBy: String(msg.supersededBy || msg.latestUserMessageId || '') }
        : {}),
    };

    const encoded = JSON.stringify(entry);
    retainEvent(entry, Buffer.byteLength(encoded));

    // 1) Wake in-memory subscribers & hooks IMMEDIATELY (<1 ms) before any disk I/O
    for (const waiter of [...waiters]) {
      if (entry.seq > waiter.afterSeq) {
        waiter.flush();
      }
    }

    if (sseClients.size > 0) {
      const sseFrame = `event: vigil\nid: ${entry.seq}\ndata: ${encoded}\n\n`;
      for (const client of [...sseClients]) {
        try {
          client.write(sseFrame);
        } catch {
          client.cleanup();
        }
      }
    }

    if (onEvent) {
      try {
        onEvent(entry);
      } catch {
        // ignore callback error
      }
    }

    if (localHookUrl && !stopped) {
      const controller = new AbortController();
      hooks.add(controller);
      void fetch(localHookUrl, {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: encoded,
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
      })
        .then((r) => r.body?.cancel?.())
        .catch(() => {})
        .finally(() => {
          hooks.delete(controller);
          updateReader();
        });
    }

    if (onEventCmd) {
      try {
        const child = spawn(onEventCmd, { shell: true, stdio: ['pipe', 'ignore', 'ignore'] });
        child.on('error', () => {});
        child.stdin?.on('error', () => {});
        child.stdin?.write(`${encoded}\n`);
        child.stdin?.end();
        child.unref?.();
      } catch {
        // ignore
      }
    }

    // 2) Persist sequentially to JSONL/log files asynchronously without blocking hot path
    const tag = entry.type === 'alert' ? 'alert' : 'chat';
    const lateMark = entry.late ? ' [late]' : '';
    const appPart = entry.app ? ` app=${entry.app}` : '';
    const cleanText = String(entry.text || '').replace(/\r?\n/g, ' ').slice(0, 600);
    const logLine = `${new Date(entry.receivedAt).toISOString()} [${tag}]${lateMark} id=${entry.id}${appPart} ${cleanText}\n`;
    const threadLine = `${encoded}\n`;
    journal.append(threadLine, logLine);

    return true;
  }

  function resolveAfterCursor(afterRaw, consumerRaw = '') {
    const clean = String(afterRaw || '').trim();
    const consumer = String(consumerRaw || '').trim();
    if (!clean) {
      if (consumer) {
        if (consumerCursors.has(consumer)) {
          const savedSeq = consumerCursors.get(consumer);
          return { afterSeq: savedSeq, events: recentEvents.filter((e) => e.seq > savedSeq) };
        }
        consumerCursors.set(consumer, eventSeq);
      }
      return { afterSeq: eventSeq, events: [] };
    }
    if (/^\d+$/.test(clean)) {
      const n = Number(clean);
      if (n > eventSeq) {
        return { afterSeq: 0, events: recentEvents.slice(-20) };
      }
      return { afterSeq: n, events: recentEvents.filter((e) => e.seq > n) };
    }
    const idx = recentEvents.findIndex((e) => e.id === clean);
    if (idx >= 0) {
      const seq = recentEvents[idx].seq;
      return { afterSeq: seq, events: recentEvents.slice(idx + 1) };
    }
    return { afterSeq: eventSeq, events: [] };
  }

  function buildWaitBatchPayload(events) {
    if (!Array.isArray(events) || events.length === 0) {
      return { events: [] };
    }
    const chatEvents = events.filter((e) => e && e.type === 'chat');
    if (chatEvents.length === 0) {
      return { events };
    }
    const latestChat = chatEvents[chatEvents.length - 1];
    const latestUserMessageId = String(
      latestChat.latestUserMessageId || latestChat.userMessageId || latestChat.id || '',
    );
    const annotatedEvents = events.map((e) => {
      if (!e || e.type !== 'chat') return e;
      const eUserId = String(e.userMessageId || e.id || '');
      const isSuperseded = Boolean(
        e.superseded || (latestUserMessageId && eUserId && eUserId !== latestUserMessageId),
      );
      return {
        ...e,
        ...(latestUserMessageId ? { latestUserMessageId } : {}),
        ...(isSuperseded ? { superseded: true, supersededBy: latestUserMessageId } : {}),
      };
    });

    const unansweredById = new Map();
    const seedUnanswered = Array.isArray(latestChat.unansweredMessages) ? latestChat.unansweredMessages : [];
    for (const u of seedUnanswered) {
      if (u && u.id) {
        unansweredById.set(String(u.id), {
          id: String(u.id),
          text: String(u.text || '').slice(0, 300),
          ts: Number(u.ts || 0),
        });
      }
    }
    for (const c of chatEvents) {
      const cid = String(c.userMessageId || c.id || '');
      if (cid) {
        unansweredById.set(cid, {
          id: cid,
          text: String(c.text || '').slice(0, 300),
          ts: Number(c.ts || c.receivedAt || 0),
        });
      }
    }

    const versionCheck = getVersionCheck();
    return {
      events: annotatedEvents,
      ...(latestUserMessageId ? { latestUserMessageId } : {}),
      unansweredMessages: Array.from(unansweredById.values()),
      ...(Array.isArray(latestChat.recentAudit) ? { recentAudit: latestChat.recentAudit } : {}),
      ...(Array.isArray(latestChat.activeTempDomainBlocks)
        ? { activeTempDomainBlocks: latestChat.activeTempDomainBlocks }
        : {}),
      ...(versionCheck?.needsUpgrade ? { versionCheck } : {}),
    };
  }

  function getVersionCheck() {
    if (!connected && !lastConnectedAt) return null;
    return evaluateComponentVersion({
      serverUrl,
      serverVersion,
      serverProtocolVersion,
      serverCapabilities,
      bridgeVersion: VIGIL_VERSION,
      bridgeProtocolVersion: VIGIL_PROTOCOL_VERSION,
      expectedProtocolVersion: VIGIL_PROTOCOL_VERSION,
    });
  }

  function sendOverRelay(frame, { expectAck = true, timeoutMs = 6000 } = {}) {
    return new Promise((resolve, reject) => {
      if (!connected || !ws || ws.readyState !== 1) {
        reject(new Error('Bridge is not connected to VIGIL relay'));
        return;
      }

      const frameType = String(frame.type || 'reply');
      const rawTarget = frameType === 'seen' ? frame.messageId || frame.refId || frame.id || '' : frame.id;
      const isCollidingUserId =
        frameType === 'reply' &&
        typeof rawTarget === 'string' &&
        (rawTarget.startsWith('u-') || rawTarget.startsWith('msg-'));
      const id =
        frameType === 'seen'
          ? String(rawTarget)
          : isCollidingUserId || !rawTarget
            ? `pa-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`
            : String(rawTarget);
      const replyTo = frame.replyTo || frame.reply_to || (isCollidingUserId ? String(rawTarget) : undefined);
      const payload =
        frameType === 'seen'
          ? { ...frame, type: frameType, id, messageId: id, ts: frame.ts || Date.now() }
          : {
              ...frame,
              type: frameType,
              id,
              ...(replyTo ? { replyTo } : {}),
              ts: frame.ts || Date.now(),
            };
      const startedAt = Date.now();

      if (!expectAck) {
        const ok = ws.sendJson(payload);
        if (!ok) reject(new Error('Failed to write frame to relay'));
        else resolve({ ok: true, id, delivered: peerOnline, queued: false, latencyMs: Date.now() - startedAt });
        return;
      }

      if (pendingAcks.has(id) || pendingAcks.size >= MAX_HTTP_CONNECTIONS) {
        reject(new Error('Relay acknowledgement already pending or at capacity'));
        return;
      }
      const timer = setTimeout(() => {
        pendingAcks.delete(id);
        reject(new Error('Relay ack timeout'));
      }, timeoutMs);
      timer.unref?.();

      pendingAcks.set(id, { resolve, reject, timer, startedAt });
      const ok = ws.sendJson(payload);
      if (!ok) {
        clearTimeout(timer);
        pendingAcks.delete(id);
        reject(new Error('Failed to send frame over relay socket'));
      }
    });
  }

  function scheduleReconnect() {
    if (stopped || reconnectTimer) return;
    const wait = backoffMs;
    backoffMs = Math.min(backoffMs * 2, 10_000);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connectLoop();
    }, wait);
    reconnectTimer.unref?.();
  }

  async function connectLoop() {
    if (stopped) return;
    if (!token) {
      lastError = 'Missing VIGIL_ADMIN_TOKEN or VIGIL_RELAY_TOKEN';
      lastErrorAt = Date.now();
      scheduleReconnect();
      return;
    }

    connectAttempts += 1;
    const wsUrl = buildRelayWsUrl(serverUrl);
    let conn = null;
    let closedHandled = false;

    function cleanupDisconnectedConn(targetConn) {
      if (closedHandled) return;
      closedHandled = true;
      if (targetConn && ws === targetConn) {
        ws = null;
        connected = false;
        peerOnline = false;
        if (verboseLog) {
          console.error(`[vigil-bridge] disconnected from ${wsUrl}, will reconnect`);
        }
      } else if (!targetConn || !ws || ws.readyState !== 1) {
        ws = null;
        connected = false;
        peerOnline = false;
      }
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      for (const [id, waiter] of pendingAcks.entries()) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error('Relay disconnected'));
        pendingAcks.delete(id);
      }
      scheduleReconnect();
    }

    try {
      handshake = new AbortController();
      conn = await connectWebSocket(wsUrl, {
        signal: handshake.signal,
        proxy: proxy || undefined,
        timeoutMs: 10_000,
      });
      handshake = undefined;
      conn.on('error', () => {
        // Handled via close event; prevent uncaught EventEmitter error crash
      });

      if (stopped) {
        closedHandled = true;
        conn.close();
        return;
      }

      ws = conn;
      updateReader();

      await new Promise((resolve, reject) => {
        let settled = false;
        const helloTimer = setTimeout(() => {
          if (!settled) {
            settled = true;
            try {
              conn.close();
            } catch {
              // ignore
            }
            reject(new Error('Relay welcome timeout'));
          }
        }, 8000);

        // Attach single persistent close handler BEFORE sending `hello` so closes
        // before `welcome`, in the same tick right after `welcome`, or later ALWAYS clean up & reconnect.
        conn.on('close', () => {
          if (!settled) {
            settled = true;
            clearTimeout(helloTimer);
            reject(new Error('Relay closed before welcome'));
            return;
          }
          cleanupDisconnectedConn(conn);
        });

        // Single unified message handler attached BEFORE `hello` so queued `late: true`
        // frames drained immediately after `welcome` in the same TCP packet are NEVER lost.
        conn.on('message', (raw) => {
          if (stopped || conn !== ws) return;
          lastActivityAt = Date.now();
          let msg;
          try {
            msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
          } catch {
            return;
          }
          if (!msg || typeof msg !== 'object') return;

          if (!settled) {
            if (msg.type === 'welcome') {
              settled = true;
              clearTimeout(helloTimer);
              connected = true;
              peerOnline = Boolean(msg.peer_online);
              authorityMode = String(msg.authority_mode || 'server');
              serverVersion = String(msg.serverVersion || msg.version || '').trim();
              serverProtocolVersion = normalizeProtocolVersion(msg.protocolVersion);
              serverCatalogRevision = typeof msg.catalogRevision === 'string' ? msg.catalogRevision.trim() : '';
              adapterUpgrade = msg.adapterUpgrade && typeof msg.adapterUpgrade === 'object'
                ? msg.adapterUpgrade
                : (serverCatalogRevision
                  ? evaluateAdapterVersion({
                      adapterVersion: VIGIL_VERSION,
                      catalogRevision: CATALOG_REVISION,
                      expectedVersion: serverVersion || VIGIL_VERSION,
                      expectedCatalogRevision: serverCatalogRevision,
                    }).notice || null
                  : null);
              serverCapabilities = Array.isArray(msg.capabilities) ? msg.capabilities : null;
              backoffMs = 1000;
              lastError = '';
              lastErrorAt = 0;
              lastConnectedAt = Date.now();
              lastLoggedErrMsg = '';
              if (verboseLog) {
                console.log(
                  `[vigil-bridge] connected to ${wsUrl} (agent=${declaredAgentName || 'unnamed'}, peerOnline=${peerOnline}, serverProto=v${serverProtocolVersion || 1})`,
                );
                const vc = getVersionCheck();
                if (vc?.needsUpgrade) {
                  console.warn(`[vigil-bridge] version mismatch (${vc.status}): ${vc.summary}`);
                }
                if (adapterUpgrade?.message) {
                  console.warn(`[vigil-bridge] ${adapterUpgrade.message}`);
                }
              }
              resolve(msg);
              return;
            }
            if (msg.type === 'error') {
              settled = true;
              clearTimeout(helloTimer);
              reject(new Error(msg.error || 'Relay rejected hello'));
              return;
            }
          }

          if (msg.type === 'ping') {
            conn.sendJson({ type: 'pong', ts: Date.now() });
            return;
          }
          if (msg.type === 'pong') return;

          if (msg.type === 'presence') {
            peerOnline = Boolean(msg.online);
            return;
          }

          if (msg.type === 'ack' && msg.id) {
            const waiter = pendingAcks.get(msg.id);
            if (waiter) {
              clearTimeout(waiter.timer);
              pendingAcks.delete(msg.id);
              if (msg.error) {
                waiter.reject(new Error(msg.error));
              } else {
                waiter.resolve({
                  ok: true,
                  id: msg.id,
                  delivered: Boolean(msg.delivered),
                  queued: Boolean(msg.queued),
                  late: Boolean(msg.late),
                  latencyMs: Date.now() - waiter.startedAt,
                });
              }
            }
            return;
          }

          if (msg.type === 'chat' || msg.type === 'alert') {
            recordInboundEvent(msg);
          }
        });

        const helloSent = conn.sendJson({
          type: 'hello',
          role: 'agent',
          token,
          agentId,
          name: declaredAgentName,
          client: 'vigil-pa-bridge',
          bridgeVersion: VIGIL_VERSION,
          adapterVersion: VIGIL_VERSION,
          catalogRevision: CATALOG_REVISION,
          protocolVersion: VIGIL_PROTOCOL_VERSION,
          authorityFingerprint,
        });
        if (!helloSent && !settled) {
          settled = true;
          clearTimeout(helloTimer);
          reject(new Error('Failed to send hello frame over relay socket'));
        }
      });

      // Guard if socket already closed between `welcome` resolution and microtask continuation
      if (stopped || ws !== conn || conn.closed || conn.readyState !== 1) {
        if (!stopped) cleanupDisconnectedConn(conn);
        return;
      }

      if (pingTimer) clearInterval(pingTimer);
      lastActivityAt = Date.now();
      pingTimer = setInterval(() => {
        if (!connected) return;
        if (!ws || ws.readyState !== 1) {
          cleanupDisconnectedConn(ws || conn);
          return;
        }
        if (lastActivityAt > 0 && Date.now() - lastActivityAt > 35_000) {
          try {
            ws.close();
          } catch {
            // ignore
          }
          cleanupDisconnectedConn(ws);
          return;
        }
        const pingSent = ws.sendJson({ type: 'ping', ts: Date.now() });
        if (!pingSent) {
          try {
            ws.close();
          } catch {
            // ignore
          }
          cleanupDisconnectedConn(ws);
        }
      }, 10_000);
      pingTimer.unref?.();
    } catch (err) {
      handshake = undefined;
      closedHandled = true;
      if (conn) {
        try {
          conn.close();
        } catch {
          // ignore
        }
        if (ws === conn) ws = null;
      }
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      for (const [id, waiter] of pendingAcks.entries()) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error('Relay disconnected'));
        pendingAcks.delete(id);
      }
      connected = false;
      peerOnline = false;
      lastError = err instanceof Error ? err.message : String(err);
      lastErrorAt = Date.now();
      if (verboseLog && lastError !== lastLoggedErrMsg) {
        lastLoggedErrMsg = lastError;
        console.error(`[vigil-bridge] connect failed (${wsUrl}): ${lastError}`);
      }
      scheduleReconnect();
    }
  }

  function readControlAuthSecret(req) {
    const headerSecret = req.headers['x-vigil-bridge-secret'];
    if (typeof headerSecret === 'string' && headerSecret.trim()) {
      return headerSecret.trim();
    }
    const auth = String(req.headers.authorization || '').trim();
    if (auth.toLowerCase().startsWith('bearer ')) {
      return auth.slice(7).trim();
    }
    return '';
  }

  // Localhost-only HTTP control server (never binds 0.0.0.0)
  const controlServer = http.createServer(async (req, res) => {
    try {
      // Reject all browser cross-origin requests (CSRF defense)
      const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
      if (origin) {
        sendJson(res, 403, { ok: false, error: 'Cross-origin requests are forbidden on bridge control API' });
        return;
      }

      if (!timingSafeSecretMatch(readControlAuthSecret(req), controlSecret)) {
        sendJson(res, 401, { ok: false, error: 'Unauthorized bridge control secret' });
        return;
      }

      let urlObj;
      try {
        urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      } catch {
        sendJson(res, 400, { ok: false, error: 'Invalid request URL' });
        return;
      }

      if (req.method === 'GET' && urlObj.pathname === '/status') {
        sendJson(res, 200, {
          ok: true,
          connected,
          peerOnline,
          authorityMode,
          serverUrl,
          agentName,
          declaredAgentName,
          agentId,
          bridgeVersion: VIGIL_VERSION,
          adapterVersion: VIGIL_VERSION,
          catalogRevision: CATALOG_REVISION,
          protocolVersion: VIGIL_PROTOCOL_VERSION,
          serverVersion,
          serverCatalogRevision,
          serverProtocolVersion,
          versionCheck: getVersionCheck(),
          ...(adapterUpgrade ? { adapterUpgrade } : {}),
          proxyConfigured: Boolean(proxy),
          lastError,
          lastErrorAt,
          lastConnectedAt,
          connectAttempts,
          eventsLog,
          threadFile,
        });
        return;
      }

      if (req.method === 'GET' && urlObj.pathname === '/events') {
        const parsedLimit = Number(urlObj.searchParams.get('limit'));
        const limit =
          Number.isFinite(parsedLimit) && parsedLimit > 0
            ? Math.max(1, Math.min(100, Math.round(parsedLimit)))
            : 20;
        if (recentEvents.length > 0) {
          sendJson(res, 200, { ok: true, events: recentEvents.slice(-limit), cursor: eventSeq });
          return;
        }
        let events = [];
        try {
          if (fs.existsSync(threadFile)) {
            events = readThreadTail(threadFile, limit)
              .map((line) => JSON.parse(line));
          }
        } catch {
          events = [];
        }
        sendJson(res, 200, { ok: true, events, cursor: eventSeq });
        return;
      }

      if (req.method === 'GET' && urlObj.pathname === '/wait') {
        const timeoutMs = Math.max(
          100,
          Math.min(120_000, Number(urlObj.searchParams.get('timeout') || 30_000) || 30_000),
        );
        const consumer = String(urlObj.searchParams.get('consumer') || '').trim();
        const { afterSeq, events: immediate } = resolveAfterCursor(urlObj.searchParams.get('after'), consumer);
        if (immediate.length > 0) {
          if (consumer) consumerCursors.set(consumer, eventSeq);
          sendJson(res, 200, { ok: true, ...buildWaitBatchPayload(immediate), cursor: eventSeq });
          return;
        }

        let settled = false;
        const cleanup = () => {
          clearTimeout(timer);
          waiters.delete(waiter);
          req.off('close', onAbort);
          res.off('close', onAbort);
        };
        const flush = () => {
          if (settled) return;
          settled = true;
          cleanup();
          const matched = recentEvents.filter((e) => e.seq > afterSeq);
          if (consumer) consumerCursors.set(consumer, eventSeq);
          sendJson(res, 200, { ok: true, ...buildWaitBatchPayload(matched), cursor: eventSeq });
        };
        const onAbort = () => {
          if (settled) return;
          settled = true;
          cleanup();
        };
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          if (consumer) consumerCursors.set(consumer, eventSeq);
          sendJson(res, 200, { ok: true, events: [], timeout: true, cursor: eventSeq });
        }, timeoutMs);
        timer.unref?.();

        const waiter = { afterSeq, flush, stop: onAbort };
        waiters.add(waiter);
        req.on('close', onAbort);
        res.on('close', onAbort);
        return;
      }

      if (req.method === 'GET' && urlObj.pathname === '/stream') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(`: connected cursor=${eventSeq}\n\n`);
        const ping = setInterval(() => {
          try {
            client.write(`: ping ${Date.now()}\n\n`);
          } catch {
            cleanup();
          }
        }, 15_000);
        ping.unref?.();
        const cleanup = () => {
          if (!sseClients.delete(client)) return;
          clearInterval(ping);
          req.off('close', cleanup);
          res.off('close', cleanup);
          try {
            res.end();
          } catch {
            // ignore
          }
        };
        const client = {
          cleanup,
          write(frame) {
            if (res.destroyed || res.writableEnded || res.writableLength + Buffer.byteLength(frame) > MAX_STREAM_BYTES) {
              res.destroy();
              cleanup();
              return false;
            }
            res.write(frame);
            return true;
          },
        };
        sseClients.add(client);
        req.on('close', cleanup);
        res.on('close', cleanup);
        const afterParam = urlObj.searchParams.get('after');
        if (afterParam) {
          const { events: backlog } = resolveAfterCursor(afterParam);
          for (const entry of backlog) {
            if (!client.write(`event: vigil\nid: ${entry.seq}\ndata: ${JSON.stringify(entry)}\n\n`)) break;
          }
        }
        return;
      }

      if (req.method === 'POST' && urlObj.pathname === '/send') {
        const contentType = String(req.headers['content-type'] || '').toLowerCase();
        if (!contentType.startsWith('application/json')) {
          sendJson(res, 415, { ok: false, error: 'Content-Type must be application/json' });
          return;
        }
        const body = await readJsonBody(req);
        const type = String(body.type || 'reply');
        const expectAck = !['typing', 'seen', 'activity', 'reply_chunk'].includes(type);
        const result = await sendOverRelay({ ...body, type }, { expectAck, timeoutMs: 6000 });
        sendJson(res, 200, result);
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (err) {
      sendJson(res, [413, 503].includes(err?.statusCode) ? err.statusCode : 502, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  controlServer.maxConnections = MAX_HTTP_CONNECTIONS;
  controlServer.on('connection', (socket) => {
    openControlSockets.add(socket);
    socket.once('close', () => openControlSockets.delete(socket));
  });

  let starting;
  let stopping;
  function start() {
    if (stopping) return Promise.reject(new Error('Bridge is stopping'));
    return starting ??= bind().catch(error => {
      starting = undefined;
      resetHistory();
      throw error;
    });
  }

  async function bind() {
    stopped = false;
    loadExistingSeen();
    controlServer.listen(controlPort, '127.0.0.1');
    await once(controlServer, 'listening');
    if (stopped) throw new Error('Bridge stopped during startup');
    const addr = controlServer.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : controlPort;
    void connectLoop();
    return {
      controlPort: actualPort,
      controlUrl: `http://127.0.0.1:${actualPort}`,
      controlSecret,
      eventsLog,
      threadFile,
    };
  }

  function stop() {
    return stopping ??= shutdown().finally(() => {
      starting = stopping = undefined;
    });
  }

  async function shutdown() {
    stopped = true;
    handshake?.abort();
    await starting?.catch(() => {});
    for (const controller of hooks) controller.abort();
    for (const waiter of [...waiters]) {
      waiter.stop?.();
    }
    waiters.clear();
    for (const client of [...sseClients]) {
      client.cleanup();
    }
    sseClients.clear();
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    if (ws) {
      try {
        ws.close();
      } catch {
        // ignore
      }
      ws = null;
    }
    connected = false;
    resetHistory();
    for (const sock of openControlSockets) {
      try {
        sock.destroy();
      } catch {
        // ignore
      }
    }
    openControlSockets.clear();
    await new Promise((resolve) => {
      controlServer.close(() => resolve());
      controlServer.closeAllConnections?.();
    });
    await journal.flush();
  }

  return {
    start,
    stop,
    sendOverRelay,
    getControlSecret: () => controlSecret,
    getStatus: () => ({
      connected,
      peerOnline,
      authorityMode,
      serverUrl,
      agentName,
      declaredAgentName,
      proxyConfigured: Boolean(proxy),
      lastError,
      lastErrorAt,
      lastConnectedAt,
      connectAttempts,
      eventsLog,
      threadFile,
    }),
  };
}

const isDirectEntry =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectEntry) {
  if (!process.env.VIGIL_ADMIN_TOKEN && !process.env.VIGIL_RELAY_TOKEN) {
    console.error('Error: set VIGIL_ADMIN_TOKEN (or VIGIL_RELAY_TOKEN) and VIGIL_SERVER_URL');
    process.exit(2);
  }
  const cliName = parseCliFlag(process.argv.slice(2), '--name');
  const bridge = createVigilBridge({
    ...(cliName ? { agentName: cliName } : {}),
    verbose: true,
  });
  bridge
    .start()
    .then((info) => {
      try {
        const secretPath = path.join(os.homedir(), '.vigil', 'bridge-secret');
        fs.mkdirSync(path.dirname(secretPath), { recursive: true });
        fs.writeFileSync(secretPath, `${info.controlSecret}\n`, { encoding: 'utf8', mode: 0o600 });
      } catch {
        // ignore secret file write errors
      }
      const st = bridge.getStatus();
      console.log('');
      console.log('=======================================================');
      console.log('  VIGIL Universal Personal Agent Bridge');
      console.log('=======================================================');
      console.log(`  Target Server : ${process.env.VIGIL_SERVER_URL || DEFAULT_SERVER_URL}`);
      console.log(`  Agent Name    : ${st.declaredAgentName || '(未声明)'}`);
      console.log(`  Control API   : ${info.controlUrl} (localhost only, auth required)`);
      console.log(`  Events Hook   : ${info.eventsLog}`);
      console.log(`  Thread JSONL  : ${info.threadFile}`);
      console.log('=======================================================');
      console.log('');
      const shutdown = () => {
        void bridge.stop().then(() => process.exit(0), error => {
          console.error('Failed to stop Bridge:', error.message);
          process.exit(1);
        });
      };
      process.once('SIGTERM', shutdown);
      process.once('SIGINT', shutdown);
    })
    .catch((err) => {
      console.error('Failed to start VIGIL PA Bridge:', err);
      process.exit(1);
    });
}
