import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { writeJsonAtomic } from './atomic-file.mjs';
import {
  MAX_CHAT_TEXT_LENGTH,
  MAX_MESSAGE_ID_LENGTH,
  MAX_RELAY_QUEUE_BYTES,
  MAX_REPLY_CHUNK_LENGTH,
} from './limits.js';
import {
  VIGIL_CAPABILITIES,
  VIGIL_PROTOCOL_VERSION,
  VIGIL_VERSION,
  normalizeProtocolVersion,
} from './version.mjs';
import { acceptWebSocketUpgrade } from './ws-lite.mjs';

const PEER_TTL_MS = 45_000;
const PEER_EVICT_MS = 50_000;
const PING_INTERVAL_MS = 15_000;
const MAX_QUEUE_PER_SIDE = 200;
const MAX_SEEN_IDS = 1200;
const SEEN_TTL_MS = 7 * 24 * 3600 * 1000;

function frameBytes(frame) {
  try {
    return Buffer.byteLength(JSON.stringify(frame), 'utf8');
  } catch {
    return MAX_RELAY_QUEUE_BYTES + 1;
  }
}

function trimQueue(queue) {
  while (queue.length > MAX_QUEUE_PER_SIDE) queue.shift();
  let total = 0;
  let start = 0;
  for (const item of queue) total += frameBytes(item);
  while (total > MAX_RELAY_QUEUE_BYTES && start < queue.length) {
    total -= frameBytes(queue[start]);
    start += 1;
  }
  if (start > 0) queue.splice(0, start);
}

function boundedId(raw) {
  return String(raw ?? '').slice(0, MAX_MESSAGE_ID_LENGTH);
}

function readJsonSafe(filePath, fallback) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    }
  } catch {
    // ignore corrupt cache
  }
  return fallback;
}

function timingSafeMatch(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

class TcpLineChannel {
  constructor(socket) {
    this.socket = socket;
    this.closed = false;
    this.buf = '';
    this.decoder = new StringDecoder('utf8');
    this.listeners = { message: [], close: [], error: [] };
    try {
      socket.setNoDelay(true);
    } catch {
      // ignore
    }
    socket.on('data', (chunk) => {
      this.buf += this.decoder.write(chunk);
      while (true) {
        const nl = this.buf.indexOf('\n');
        if (nl < 0) break;
        const line = this.buf.slice(0, nl).replace(/\r$/, '');
        this.buf = this.buf.slice(nl + 1);
        if (line.trim()) {
          for (const fn of this.listeners.message) fn(line);
        }
      }
      if (this.buf.length > 2 * 1024 * 1024) {
        this.close();
      }
    });
    const done = () => {
      if (this.closed) return;
      this.closed = true;
      for (const fn of this.listeners.close) fn();
    };
    socket.on('close', done);
    socket.on('end', done);
    socket.on('error', done);
  }

  on(evt, fn) {
    if (this.listeners[evt]) this.listeners[evt].push(fn);
  }

  sendJson(obj) {
    if (this.closed || this.socket.destroyed) return false;
    try {
      const line = `${JSON.stringify(obj)}\n`;
      if ((this.socket.writableLength || 0) + Buffer.byteLength(line, 'utf8') > MAX_RELAY_QUEUE_BYTES) {
        this.close();
        return false;
      }
      this.socket.write(line);
      return true;
    } catch {
      return false;
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.socket.destroy();
    } catch {
      // ignore
    }
    for (const fn of this.listeners.close) fn();
  }
}

/**
 * Outbound-only bidirectional Relay Hub (absorbed from AgentLock's relay.py architecture).
 *
 * Key invariants:
 * - Neither the Personal Agent VM (behind egress proxy / NAT) nor the human desktop
 *   needs to accept inbound connections. Both connect OUTBOUND to this relay.
 * - Relay has ZERO cryptographic authority when external PA authority is active:
 *   chat messages cannot unlock desktop or mutate rules without a valid authority signature.
 * - Real presence (<40s lastSeen), real delivery ACKs (delivered vs queued + late drain),
 *   and idempotent dedup (relay-seen.json).
 */
export class VigilRelayHub {
  constructor({
    dataDir,
    authenticateHuman,
    authenticateAgent,
    getAuthorityMeta,
    enrichHumanFrame,
    isQueuedFrameObsolete,
    shouldDeliverToAgent,
    shouldQueueForAgent,
    onHumanFrame,
    onAgentFrame,
    onAgentConnected,
    onAgentOffline,
    recoverAgentChats,
    onQueueDrained,
  }) {
    this.dataDir = dataDir;
    this.queuePath = path.join(dataDir, 'relay-queue.json');
    this.seenPath = path.join(dataDir, 'relay-seen.json');
    for (const filePath of [this.queuePath, this.seenPath]) {
      try {
        if (fs.existsSync(filePath)) fs.chmodSync(filePath, 0o600);
      } catch {
        // ignore chmod errors on non-POSIX filesystems
      }
    }
    this.authenticateHuman = authenticateHuman;
    this.authenticateAgent = authenticateAgent;
    this.getAuthorityMeta = getAuthorityMeta || (() => ({}));
    this.enrichHumanFrame = enrichHumanFrame || null;
    this.isQueuedFrameObsolete = isQueuedFrameObsolete || null;
    this.shouldDeliverToAgent = shouldDeliverToAgent || null;
    this.shouldQueueForAgent = shouldQueueForAgent || null;
    this.onHumanFrame = onHumanFrame || null;
    this.onAgentFrame = onAgentFrame || null;
    this.onAgentOffline = onAgentOffline;
    this.recoverAgentChats = recoverAgentChats;
    this.onAgentConnected = onAgentConnected || null;
    this.onQueueDrained = onQueueDrained || null;

    const loadedQueue = readJsonSafe(this.queuePath, { human: [], agent: [] });
    this.queues = {
      human: Array.isArray(loadedQueue?.human) ? loadedQueue.human.slice(-MAX_QUEUE_PER_SIDE) : [],
      agent: Array.isArray(loadedQueue?.agent) ? loadedQueue.agent.slice(-MAX_QUEUE_PER_SIDE) : [],
    };
    trimQueue(this.queues.human);
    trimQueue(this.queues.agent);

    const loadedSeen = readJsonSafe(this.seenPath, { human: {}, agent: {} });
    this.seen = {
      human: loadedSeen?.human && typeof loadedSeen.human === 'object' ? loadedSeen.human : {},
      agent: loadedSeen?.agent && typeof loadedSeen.agent === 'object' ? loadedSeen.agent : {},
    };

    this.peers = {
      human: new Map(), // peerId -> PeerSession
      agent: new Map(),
    };
    this._lastBroadcastOnline = {
      human: false,
      agent: false,
    };

    this.liveAgentPresence = {
      online: false,
      count: 0,
      agents: [],
      lastSeenAt: 0,
      typingAt: 0,
      activity: '',
      activityAt: 0,
    };

    this.tcpServer = null;
    this._seenSaveTimer = null;
    this._seenDirty = false;
    this.pingTimer = setInterval(() => this._maintenanceTick(), PING_INTERVAL_MS);
    this.pingTimer.unref?.();
  }

  _persistQueues() {
    try {
      writeJsonAtomic(this.queuePath, this.queues);
    } catch (error) {
      console.error('[relay] failed to persist queue:', error instanceof Error ? error.message : error);
    }
  }

  _persistSeen() {
    const now = Date.now();
    for (const side of ['human', 'agent']) {
      const entries = Object.entries(this.seen[side]).filter(([, ts]) => now - Number(ts) < SEEN_TTL_MS);
      if (entries.length > MAX_SEEN_IDS) {
        entries.sort((a, b) => Number(a[1]) - Number(b[1]));
        entries.splice(0, entries.length - MAX_SEEN_IDS);
      }
      this.seen[side] = Object.fromEntries(entries);
    }
    try {
      writeJsonAtomic(this.seenPath, this.seen);
    } catch (error) {
      console.error('[relay] failed to persist seen ids:', error instanceof Error ? error.message : error);
    }
  }

  _isDuplicate(side, msgId) {
    if (!msgId) return false;
    return Boolean(this.seen[side][msgId]);
  }

  _schedulePersistSeen(delayMs = 300) {
    this._seenDirty = true;
    if (this._seenSaveTimer) return;
    this._seenSaveTimer = setTimeout(() => {
      this._seenSaveTimer = null;
      this._flushPersistSeen();
    }, delayMs);
    this._seenSaveTimer.unref?.();
  }

  _flushPersistSeen() {
    if (this._seenSaveTimer) {
      clearTimeout(this._seenSaveTimer);
      this._seenSaveTimer = null;
    }
    if (this._seenDirty) {
      this._seenDirty = false;
      this._persistSeen();
    }
  }

  _markSeenInMemory(side, msgId) {
    if (!msgId) return;
    this.seen[side][msgId] = Date.now();
    this._schedulePersistSeen();
  }

  markSeen(side, msgId) {
    if (side !== 'human' && side !== 'agent') return;
    this._markSeenInMemory(side, msgId);
  }

  _livePeers(role) {
    const now = Date.now();
    const list = [];
    for (const peer of this.peers[role].values()) {
      if (!peer.closed && now - peer.lastSeen < PEER_TTL_MS) {
        list.push(peer);
      }
    }
    return list;
  }

  isPeerOnline(role) {
    return this._livePeers(role).length > 0;
  }

  clearAgentTransientState() {
    this.liveAgentPresence.typingAt = 0;
    this.liveAgentPresence.activity = '';
    this.liveAgentPresence.activityAt = 0;
  }

  getPresenceSnapshot() {
    const liveAgents = this._livePeers('agent');
    const liveHumans = this._livePeers('human');
    const now = Date.now();
    const typingActive = this.liveAgentPresence.typingAt > 0 && now - this.liveAgentPresence.typingAt < 12_000;
    const activityActive =
      this.liveAgentPresence.activity &&
      this.liveAgentPresence.activityAt > 0 &&
      now - this.liveAgentPresence.activityAt < 25_000;

    return {
      agentOnline: liveAgents.length > 0,
      agentCount: liveAgents.length,
      agents: liveAgents.map((a) => ({
        id: a.id,
        name: a.name,
        client: a.client || 'bridge',
        bridgeVersion: a.bridgeVersion || '',
        protocolVersion: a.protocolVersion || 0,
        connectedAt: a.connectedAt,
        lastSeenAt: a.lastSeen,
        authorityFingerprint: a.authorityFingerprint || '',
      })),
      humanOnline: liveHumans.length > 0,
      humanCount: liveHumans.length,
      queuedForAgent: this.queues.agent.length,
      queuedForHuman: this.queues.human.length,
      agentTyping: typingActive,
      agentActivity: activityActive ? this.liveAgentPresence.activity : '',
      lastAgentSeenAt:
        liveAgents.reduce((max, a) => Math.max(max, a.lastSeen), this.liveAgentPresence.lastSeenAt) || 0,
    };
  }

  handleHttpUpgrade(req, socket, head) {
    const ws = acceptWebSocketUpgrade(req, socket, head);
    if (!ws) return;
    this._attachChannel(ws, 'ws');
  }

  async startTcpServer(host, port) {
    if (!port || port <= 0) return null;
    this.tcpServer = net.createServer((socket) => {
      const ch = new TcpLineChannel(socket);
      this._attachChannel(ch, 'tcp');
    });
    await new Promise((resolve, reject) => {
      this.tcpServer.once('error', reject);
      this.tcpServer.listen(port, host, () => {
        this.tcpServer.off('error', reject);
        resolve();
      });
    });
    return this.tcpServer.address();
  }

  _attachChannel(channel, transport) {
    let session = null;
    const authTimer = setTimeout(() => {
      if (!session) {
        channel.sendJson({ type: 'error', error: 'hello timeout' });
        channel.close();
      }
    }, 10_000);
    authTimer.unref?.();

    channel.on('error', () => {
      // Prevent unhandled EventEmitter error crashes; socket close cleans up session
    });

    channel.on('message', async (raw) => {
      try {
        let msg;
        try {
          msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
        } catch {
          channel.sendJson({ type: 'error', error: 'invalid json' });
          return;
        }
        if (!msg || typeof msg !== 'object') return;

        if (!session) {
          clearTimeout(authTimer);
          if (msg.type !== 'hello') {
            channel.sendJson({ type: 'error', error: 'expected hello first' });
            channel.close();
            return;
          }
          const role = msg.role === 'agent' ? 'agent' : msg.role === 'human' ? 'human' : '';
          const token = String(msg.token || '').trim();
          if (!role || !token) {
            channel.sendJson({ type: 'error', error: 'missing role or token' });
            channel.close();
            return;
          }

          let authInfo = null;
          if (role === 'human') {
            authInfo = this.authenticateHuman(token);
          } else {
            authInfo = this.authenticateAgent(token);
          }
          if (!authInfo) {
            channel.sendJson({ type: 'error', error: 'unauthorized' });
            channel.close();
            return;
          }

          const now = Date.now();
          const peerId =
            role === 'human'
              ? authInfo.id || `human-${crypto.randomBytes(4).toString('hex')}`
              : String(msg.agentId || msg.name || `agent-${crypto.randomBytes(4).toString('hex')}`).slice(0, 64);

          const existing = this.peers[role].get(peerId);
          if (existing) {
            existing.replaced = true;
            existing.channel.close();
          }

          const declaredName = role === 'agent' ? String(msg.name || '').trim().slice(0, 48) : '';
          session = {
            id: peerId,
            role,
            declaredName,
            name: declaredName || String(authInfo.name || (role === 'agent' ? 'Personal Agent' : 'Desktop')).slice(0, 64),
            client: String(msg.client || transport),
            bridgeVersion: String(msg.bridgeVersion || msg.version || '').trim().slice(0, 32),
            protocolVersion: normalizeProtocolVersion(msg.protocolVersion),
            authorityFingerprint: String(msg.authorityFingerprint || ''),
            authInfo,
            channel,
            connectedAt: now,
            lastSeen: now,
            closed: false,
            replaced: false,
          };
          this.peers[role].set(peerId, session);
          if (role === 'agent') {
            this.liveAgentPresence.lastSeenAt = now;
            if (this.onAgentConnected) {
              try {
                this.onAgentConnected(session);
              } catch {
                // keep relay resilient
              }
            }
          }

          const otherRole = role === 'human' ? 'agent' : 'human';
          channel.sendJson({
            type: 'welcome',
            role,
            peer_id: peerId,
            peer_online: this.isPeerOnline(otherRole),
            server_time: now,
            serverVersion: VIGIL_VERSION,
            protocolVersion: VIGIL_PROTOCOL_VERSION,
            capabilities: VIGIL_CAPABILITIES,
            ...(role === 'human' ? { presence: this.getPresenceSnapshot() } : {}),
            ...this.getAuthorityMeta(),
          });

          this._broadcastPresence(otherRole);
          this._drainQueueFor(role, { connecting: true });
          return;
        }

        session.lastSeen = Date.now();
        if (session.role === 'agent') {
          this.liveAgentPresence.lastSeenAt = session.lastSeen;
        }

        const type = String(msg.type || '');
        if (type === 'ping') {
          channel.sendJson({ type: 'pong', ts: Date.now() });
          return;
        }
        if (type === 'pong') {
          return;
        }

        await this._handlePeerMessage(session, msg);
      } catch {
        // Never allow async message handler errors to crash relay hub
      }
    });

    channel.on('close', () => {
      clearTimeout(authTimer);
      if (!session) return;
      session.closed = true;
      const cur = this.peers[session.role].get(session.id);
      if (cur === session) {
        this.peers[session.role].delete(session.id);
      }
      if (!session.replaced) {
        const otherRole = session.role === 'human' ? 'agent' : 'human';
        this._broadcastPresence(otherRole);
      }
    });
  }

  _broadcastPresence(targetRole) {
    const sourceRole = targetRole === 'human' ? 'agent' : 'human';
    const online = this.isPeerOnline(sourceRole);
    if (sourceRole === 'agent' && !online && this._lastBroadcastOnline.agent) {
      this.onAgentOffline?.();
    }
    this._lastBroadcastOnline[sourceRole] = online;
    const presenceSnap = this.getPresenceSnapshot();
    const meta = this.getAuthorityMeta() || {};
    const frame = {
      type: 'presence',
      role: sourceRole,
      online,
      agentName: meta.agent_name || '',
      presence: presenceSnap,
      ts: Date.now(),
    };
    for (const peer of this._livePeers(targetRole)) {
      peer.channel.sendJson(frame);
    }
  }

  _drainQueueFor(role, { connecting = false } = {}) {
    const queue = this.queues[role];
    const live = this._livePeers(role);
    if (!live.length) return;
    if (connecting && role === 'agent' && this.recoverAgentChats && live.length === 1) {
      // A socket write is not a reply. A replacement VM has no local event log.
      const queued = new Set(queue.filter((item) => item.type === 'chat').map((item) => item.userMessageId || item.id));
      queue.unshift(...this.recoverAgentChats().filter((item) => !queued.has(item.userMessageId || item.id)));
      trimQueue(queue);
    }
    if (!queue.length) return;
    const pending = queue.splice(0, queue.length);
    const senderRole = role === 'human' ? 'agent' : 'human';
    const liveSenders = this._livePeers(senderRole);

    const delivered = [];
    const undelivered = [];
    for (const item of pending) {
      if (this.isQueuedFrameObsolete) {
        try {
          if (this.isQueuedFrameObsolete(role, item)) {
            continue;
          }
        } catch {
          // keep relay resilient
        }
      }
      const payload = { ...item, late: true };
      if (role === 'agent' && item.type === 'chat' && this.enrichHumanFrame) {
        try {
          const extra = this.enrichHumanFrame(payload, { isDrain: true });
          if (extra && typeof extra === 'object') {
            for (const [k, v] of Object.entries(extra)) {
              if (k !== 'id' && k !== 'type' && k !== 'from' && k !== 'deviceId') {
                payload[k] = v;
              }
            }
          }
        } catch {
          // keep relay resilient
        }
      }
      let sentToAny = false;
      for (const peer of live) {
        if (peer.channel.sendJson(payload)) {
          sentToAny = true;
        }
      }
      if (sentToAny) {
        delivered.push(item);
        if (item.id && liveSenders.length) {
          for (const sender of liveSenders) {
            sender.channel.sendJson({ type: 'ack', id: item.id, delivered: true, late: true });
          }
        }
      } else {
        undelivered.push(item);
      }
    }

    if (undelivered.length > 0) {
      queue.unshift(...undelivered);
      trimQueue(queue);
    }
    this._persistQueues();

    if (delivered.length > 0 && this.onQueueDrained) {
      try {
        this.onQueueDrained(role, delivered);
      } catch {
        // keep relay resilient
      }
    }
  }

  async _handlePeerMessage(session, msg) {
    const type = String(msg.type || '');
    const msgId = boundedId(
      msg.id || msg.messageId || `${session.role[0]}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
    );

    if (session.role === 'human') {
      if (type === 'chat' || type === 'alert') {
        if (type === 'chat') {
          const chatText = typeof msg.text === 'string' ? msg.text.trim() : String(msg.text || '').trim();
          if (chatText.length > MAX_CHAT_TEXT_LENGTH) {
            session.channel.sendJson({
              type: 'ack',
              id: msgId,
              delivered: false,
              queued: false,
              code: 'MESSAGE_TOO_LONG',
              error: `消息长度不能超过 ${MAX_CHAT_TEXT_LENGTH} 字`,
              maxLength: MAX_CHAT_TEXT_LENGTH,
              ts: Date.now(),
            });
            return;
          }
        }

        const retryMessageId =
          type === 'chat' && typeof msg.retryMessageId === 'string'
            ? msg.retryMessageId.trim().slice(0, 80)
            : '';
        const isRetry = type === 'chat' && Boolean(retryMessageId || msg.retry === true);
        const userMessageId = retryMessageId || msgId;

        if (!isRetry) {
          if (this._isDuplicate('agent', msgId)) {
            session.channel.sendJson({
              type: 'ack',
              id: msgId,
              delivered: this.isPeerOnline('agent'),
              duplicate: true,
            });
            return;
          }
        } else if (msg.id && msg.id !== userMessageId && this._isDuplicate('agent', msg.id)) {
          session.channel.sendJson({
            type: 'ack',
            id: msgId,
            delivered: this.isPeerOnline('agent'),
            duplicate: true,
          });
          return;
        }

        const outboundId =
          isRetry && msgId === userMessageId
            ? `${userMessageId}-r-${crypto.randomBytes(3).toString('hex')}`
            : msgId;

        this._markSeenInMemory('agent', outboundId);
        if (userMessageId && userMessageId !== outboundId) {
          this._markSeenInMemory('agent', userMessageId);
        }

        const normalized = {
          ...msg,
          type,
          id: outboundId,
          ...(type === 'chat' ? { userMessageId } : {}),
          ...(isRetry ? { retry: true, retryOf: userMessageId, retryMessageId: userMessageId } : {}),
          from: session.name,
          deviceId: session.id,
          ts: Number(msg.ts || Date.now()),
        };

        if (type === 'chat') {
          this.clearAgentTransientState();
        }
        if (this.enrichHumanFrame) {
          try {
            const extra = this.enrichHumanFrame(normalized);
            if (extra && typeof extra === 'object') {
              for (const [k, v] of Object.entries(extra)) {
                if (k !== 'id' && k !== 'type' && k !== 'from' && k !== 'deviceId') {
                  normalized[k] = v;
                }
              }
            }
          } catch {
            // keep relay resilient
          }
        }

        const deliverLive = this.shouldDeliverToAgent ? Boolean(this.shouldDeliverToAgent(normalized)) : true;
        const queueIfOffline = this.shouldQueueForAgent ? Boolean(this.shouldQueueForAgent(normalized)) : true;
        const delivery = deliverLive
          ? this.deliverToAgent(normalized, { queueIfOffline })
          : { delivered: false, queued: false };

        if (delivery.delivered || delivery.queued) {
          if (this.onHumanFrame) {
            try {
              await this.onHumanFrame(normalized, session, delivery);
            } catch {
              session.channel.sendJson({ type: 'ack', id: msgId, delivered: false, error: 'Failed to record message' });
              return;
            }
          }
          session.channel.sendJson({
            type: 'ack',
            id: msgId,
            delivered: delivery.delivered,
            queued: delivery.queued,
            ts: Date.now(),
          });

          return;
        }

        if (!this.onHumanFrame) {
          session.channel.sendJson({
            type: 'ack',
            id: msgId,
            delivered: false,
            queued: false,
            ts: Date.now(),
          });
          return;
        }

        let ackSent = false;
        const sendAck = (extra = {}) => {
          if (ackSent) return;
          ackSent = true;
          session.channel.sendJson({
            type: 'ack',
            id: msgId,
            delivered: false,
            queued: false,
            ts: Date.now(),
            ...extra,
          });
        };
        try {
          await this.onHumanFrame(normalized, session, delivery, sendAck);
        } catch {
          // keep relay resilient
        }
        if (!ackSent) sendAck();
        return;
      }
    }

    if (session.role === 'agent') {
      if (type === 'typing') {
        this.liveAgentPresence.typingAt = Date.now();
        this.broadcastToHumans({ type: 'typing', agentName: session.name, ts: Date.now() });
        return;
      }
      if (type === 'activity') {
        this.liveAgentPresence.activity = String(msg.text || '').slice(0, 120);
        this.liveAgentPresence.activityAt = Date.now();
        this.broadcastToHumans({
          type: 'activity',
          text: this.liveAgentPresence.activity,
          agentName: session.name,
          ts: Date.now(),
        });
        return;
      }
      if (type === 'reply_chunk') {
        const delta = String(msg.delta || '');
        const text = typeof msg.text === 'string' ? msg.text : undefined;
        if (delta.length > MAX_REPLY_CHUNK_LENGTH ||
            (text !== undefined && text.length > MAX_CHAT_TEXT_LENGTH)) {
          session.channel.sendJson({
            type: 'ack',
            id: boundedId(msg.id),
            delivered: false,
            error: `回复分片不能超过 ${MAX_REPLY_CHUNK_LENGTH} 字`,
          });
          return;
        }
        this.clearAgentTransientState();
        this.broadcastToHumans({
          type: 'reply_chunk',
          id: boundedId(msg.id),
          delta,
          text,
          done: Boolean(msg.done),
          agentName: session.name,
          ts: Date.now(),
        });
        return;
      }
      if (type === 'seen') {
        const rawId = String(msg.messageId || msg.refId || msg.id || '').trim();
        const refId = rawId.startsWith('pa-') ? '' : rawId;
        this.broadcastToHumans({ type: 'seen', id: refId, agentName: session.name, ts: Date.now() });
        if (this.onAgentFrame) {
          try {
            await this.onAgentFrame({ ...msg, type: 'seen', id: refId }, session);
          } catch {
            // ignore
          }
        }
        return;
      }

      if (type === 'reply' || type === 'verdict' || type === 'policy_envelope') {
        if (type === 'reply') {
          const replyText = typeof msg.text === 'string' ? msg.text.trim() : '';
          if (!replyText) {
            session.channel.sendJson({ type: 'ack', id: boundedId(msg.id || msgId), delivered: false, error: 'Empty reply text' });
            return;
          }
          if (replyText.length > MAX_CHAT_TEXT_LENGTH) {
            session.channel.sendJson({
              type: 'ack',
              id: boundedId(msg.id || msgId),
              delivered: false,
              error: `回复长度不能超过 ${MAX_CHAT_TEXT_LENGTH} 字`,
            });
            return;
          }
        }
        this.clearAgentTransientState();
        const ackId = boundedId(msg.id || msgId);
        const collidesWithUserId = type === 'reply' && (msgId.startsWith('u-') || msgId.startsWith('msg-'));
        const resolvedId = collidesWithUserId
          ? `pa-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`
          : msgId;
        const resolvedReplyTo = msg.replyTo || msg.reply_to || (collidesWithUserId ? msgId : undefined);
        const normalized = {
          ...msg,
          type,
          id: resolvedId,
          ...(resolvedReplyTo ? { replyTo: boundedId(resolvedReplyTo) } : {}),
          agentName: session.name,
          ts: Number(msg.ts || Date.now()),
        };

        if (this._isDuplicate('human', resolvedId)) {
          session.channel.sendJson({
            type: 'ack',
            id: ackId,
            replyId: resolvedId,
            delivered: this.isPeerOnline('human'),
            duplicate: true,
          });
          return;
        }

        let handlerResult = null;
        // Reserve the reply ID before awaiting the handler so concurrent duplicates cannot
        // both pass the duplicate check and append twice.
        this._markSeenInMemory('human', resolvedId);
        if (this.onAgentFrame) {
          try {
            handlerResult = await this.onAgentFrame(normalized, session);
          } catch (err) {
            delete this.seen.human[resolvedId];
            this._schedulePersistSeen();
            session.channel.sendJson({
              type: 'ack',
              id: ackId,
              delivered: false,
              error: err instanceof Error ? err.message : String(err),
            });
            return;
          }
        }

        const finalFrame = {
          ...normalized,
          ...(handlerResult?.broadcastExtra || {}),
        };
        const delivery = this.deliverToHuman(finalFrame);
        session.channel.sendJson({
          type: 'ack',
          id: ackId,
          replyId: handlerResult?.broadcastExtra?.message?.id || resolvedId,
          delivered: delivery.delivered,
          queued: delivery.queued,
          ...(handlerResult?.ackExtra || {}),
        });
      }
    }
  }

  deliverToAgent(frame, opts = {}) {
    const live = this._livePeers('agent');
    let sent = false;
    for (const peer of live) {
      if (peer.channel.sendJson(frame)) sent = true;
    }
    if (sent) return { delivered: true, queued: false };
    if (opts.queueIfOffline === false) {
      return { delivered: false, queued: false };
    }
    this.queues.agent.push(frame);
    trimQueue(this.queues.agent);
    this._persistQueues();
    return { delivered: false, queued: true };
  }

  deliverToHuman(frame) {
    const live = this._livePeers('human');
    if (live.length > 0) {
      for (const peer of live) {
        peer.channel.sendJson(frame);
      }
      return { delivered: true, queued: false };
    }
    this.queues.human.push(frame);
    trimQueue(this.queues.human);
    this._persistQueues();
    return { delivered: false, queued: true };
  }

  disconnectHuman(deviceId) {
    const id = String(deviceId || '');
    const peer = this.peers.human.get(id);
    if (!peer) return false;
    peer.closed = true;
    this.peers.human.delete(id);
    try {
      peer.channel.close();
    } catch {
      // ignore
    }
    this._broadcastPresence('agent');
    return true;
  }

  broadcastToHumans(frame) {
    const live = this._livePeers('human');
    for (const peer of live) {
      peer.channel.sendJson(frame);
    }
    return live.length;
  }

  _maintenanceTick() {
    const now = Date.now();
    for (const role of ['human', 'agent']) {
      const wasOnline = this._lastBroadcastOnline[role];
      let dropped = false;
      for (const [id, peer] of this.peers[role].entries()) {
        if (peer.closed || now - peer.lastSeen > PEER_EVICT_MS) {
          peer.closed = true;
          this.peers[role].delete(id);
          try {
            peer.channel.close();
          } catch {
            // ignore
          }
          dropped = true;
        } else if (!peer.channel.sendJson({ type: 'ping', ts: now })) {
          peer.closed = true;
          this.peers[role].delete(id);
          try {
            peer.channel.close();
          } catch {
            // ignore
          }
          dropped = true;
        }
      }
      const nowOnline = this._livePeers(role).length > 0;
      if (nowOnline && this.queues[role].length) this._drainQueueFor(role);
      if (dropped || wasOnline !== nowOnline) {
        this._broadcastPresence(role === 'human' ? 'agent' : 'human');
      }
    }
  }

  stop() {
    this._flushPersistSeen();
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    for (const role of ['human', 'agent']) {
      for (const peer of this.peers[role].values()) {
        try {
          peer.channel.close();
        } catch {
          // ignore
        }
      }
      this.peers[role].clear();
    }
    if (this.tcpServer) {
      try {
        this.tcpServer.close();
      } catch {
        // ignore
      }
      this.tcpServer = null;
    }
  }
}

export { timingSafeMatch };
