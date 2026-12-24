import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import os from 'node:os';
import tls from 'node:tls';
import { sanitizeOutboundPayload } from './privacy';
import { assertOutboundUrl } from './outboundGuard';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_BYTES = 2 * 1024 * 1024;

function encodeClientFrame(opcode: number, payloadBuf: Buffer): Buffer {
  const len = payloadBuf.length;
  let headerLen = 2;
  if (len >= 126 && len < 65536) headerLen += 2;
  else if (len >= 65536) headerLen += 8;

  const frame = Buffer.allocUnsafe(headerLen + 4 + len);
  frame[0] = 0x80 | (opcode & 0x0f);
  let offset = 2;
  if (len < 126) {
    frame[1] = 0x80 | len;
  } else if (len < 65536) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
    offset = 10;
  }

  const mask = crypto.randomBytes(4);
  mask.copy(frame, offset);
  offset += 4;
  for (let i = 0; i < len; i++) {
    frame[offset + i] = payloadBuf[i] ^ mask[i & 3];
  }
  return frame;
}

function readHttpHeaderBlock(socket: net.Socket, timeoutMs: number): Promise<{ headerText: string; rest: Buffer }> {
  return new Promise((resolve, reject) => {
    let acc = Buffer.alloc(0);
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('WebSocket handshake timeout'));
    }, timeoutMs);

    const onData = (chunk: Buffer) => {
      acc = acc.length ? Buffer.concat([acc, chunk]) : Buffer.from(chunk);
      const idx = acc.indexOf('\r\n\r\n');
      if (idx >= 0) {
        cleanup();
        resolve({
          headerText: acc.subarray(0, idx).toString('utf8'),
          rest: acc.subarray(idx + 4),
        });
      } else if (acc.length > 65536) {
        cleanup();
        reject(new Error('HTTP header block too large'));
      }
    };
    const onErr = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      reject(new Error('Socket closed during handshake'));
    };
    const cleanup = () => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onErr);
      socket.off('close', onClose);
    };

    socket.on('data', onData);
    socket.on('error', onErr);
    socket.on('close', onClose);
  });
}

/**
 * Outbound-only WebSocket Relay Client for Electron Desktop (absorbed from AgentLock RelayClient).
 *
 * - Never blocks Electron's main/UI loop
 * - Queues outbound alerts/chats while disconnected and flushes automatically on reconnect
 * - Delivers real peer presence, delivery ACKs, typing/seen/activity, replies, and signed verdicts
 */
export class DesktopRelayClient extends EventEmitter {
  private serverUrl = '';
  private deviceToken = '';
  private socket: net.Socket | null = null;
  private connectGen = 0;
  private buffer = Buffer.alloc(0);
  private outbox: string[] = [];
  private stopped = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private typingTimer: NodeJS.Timeout | null = null;
  private activityTimer: NodeJS.Timeout | null = null;
  private backoffMs = 1000;
  private lastActivityAt = 0;
  private fragOpcode: number | null = null;
  private fragChunks: Buffer[] = [];
  private fragBytes = 0;

  public connected = false;
  public agentOnline = false;
  public agentTyping = false;
  public agentActivity = '';
  public agentName = '';
  public privacyMode = false;

  public setPrivacyMode(enabled: boolean): void {
    this.privacyMode = Boolean(enabled);
  }

  public clearOutbox(): void {
    this.outbox = [];
  }

  public configure(serverUrl: string, deviceToken: string): void {
    const cleanUrl = String(serverUrl || '').trim().replace(/\/$/, '');
    const cleanTok = String(deviceToken || '').trim();
    const targetChanged = this.serverUrl !== cleanUrl || this.deviceToken !== cleanTok;
    if (!targetChanged && (this.connected || this.reconnectTimer)) {
      return;
    }
    if (targetChanged || !cleanUrl || !cleanTok) {
      this.outbox = [];
      this.agentName = '';
    }
    this.serverUrl = cleanUrl;
    this.deviceToken = cleanTok;
    this.disconnectSocket();
    if (this.serverUrl && this.deviceToken) {
      this.stopped = false;
      this.backoffMs = 1000;
      void this.connect();
    }
  }

  public enqueue(frame: Record<string, unknown>): void {
    const safeFrame = sanitizeOutboundPayload(frame, this.privacyMode);
    this.outbox.push(JSON.stringify(safeFrame));
    if (this.outbox.length > 100) this.outbox.shift();
    this.flushOutbox();
  }

  public sendAlert(id: string, text: string, extra?: Record<string, unknown>): void {
    this.enqueue({ type: 'alert', id, text, ts: Date.now(), ...(extra || {}) });
  }

  public sendChat(id: string, text: string, app?: string, extra?: Record<string, unknown>): boolean {
    this.enqueue({ type: 'chat', id, text, app: app || '', ts: Date.now(), ...(extra || {}) });
    return this.connected;
  }

  public stop(): void {
    this.stopped = true;
    this.outbox = [];
    this.disconnectSocket();
  }

  public clearTransientActivity(): void {
    this.clearTransientTimers();
    const changed = this.agentTyping || Boolean(this.agentActivity);
    this.agentTyping = false;
    this.agentActivity = '';
    if (changed) {
      this.emit('state-changed');
    }
  }

  private clearTransientTimers(): void {
    if (this.typingTimer) {
      clearTimeout(this.typingTimer);
      this.typingTimer = null;
    }
    if (this.activityTimer) {
      clearTimeout(this.activityTimer);
      this.activityTimer = null;
    }
  }

  private disconnectSocket(): void {
    this.connectGen += 1;
    this.clearTransientTimers();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.socket) {
      try {
        this.socket.destroy();
      } catch {
        // ignore
      }
      this.socket = null;
    }
    this.buffer = Buffer.alloc(0);
    this.lastActivityAt = 0;
    this.fragOpcode = null;
    this.fragChunks = [];
    this.fragBytes = 0;
    const wasConnected =
      this.connected ||
      this.agentOnline ||
      this.agentTyping ||
      Boolean(this.agentActivity) ||
      Boolean(this.agentName);
    this.connected = false;
    this.agentOnline = false;
    this.agentTyping = false;
    this.agentActivity = '';
    this.agentName = '';
    if (wasConnected) {
      this.emit('state-changed');
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || !this.serverUrl || !this.deviceToken || this.reconnectTimer) return;
    const wait = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, 30_000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, wait);
  }

  private writeJson(obj: Record<string, unknown>): boolean {
    return this.writeRawText(JSON.stringify(obj));
  }

  private writeRawText(text: string): boolean {
    if (!this.socket || this.socket.destroyed) return false;
    try {
      this.socket.write(encodeClientFrame(0x1, Buffer.from(text, 'utf8')));
      return true;
    } catch {
      return false;
    }
  }

  private flushOutbox(): void {
    if (!this.connected || !this.socket || this.socket.destroyed) return;
    while (this.outbox.length > 0) {
      const head = this.outbox[0];
      if (!this.writeRawText(head)) {
        this.disconnectSocket();
        this.scheduleReconnect();
        return;
      }
      this.outbox.shift();
    }
  }

  private async connect(): Promise<void> {
    if (this.stopped || !this.serverUrl || !this.deviceToken) return;
    const gen = ++this.connectGen;
    let u: URL;
    try {
      await assertOutboundUrl(this.serverUrl, { requireHttpsUnlessLoopback: true });
      const wsUrl = this.serverUrl.replace(/^http:\/\//i, 'ws://').replace(/^https:\/\//i, 'wss://') + '/ws/relay';
      u = new URL(wsUrl);
    } catch {
      return;
    }
    if (this.stopped || gen !== this.connectGen) return;

    const isTls = u.protocol === 'wss:';
    const rawHost = u.hostname;
    const connectHost = rawHost.replace(/^\[|\]$/g, '');
    const port = Number(u.port || (isTls ? 443 : 80));

    let sock: net.Socket | null = null;
    try {
      sock = await new Promise<net.Socket>((resolve, reject) => {
        const s = net.connect({ host: connectHost, port });
        const timer = setTimeout(() => {
          s.destroy();
          reject(new Error('Relay connect timeout'));
        }, 8000);
        s.once('connect', () => {
          clearTimeout(timer);
          resolve(s);
        });
        s.once('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });

      if (this.stopped || gen !== this.connectGen) {
        sock?.destroy();
        return;
      }

      if (isTls) {
        const tcpSock = sock;
        sock = await new Promise<net.Socket>((resolve, reject) => {
          const tlsOpts: tls.ConnectionOptions = { socket: tcpSock };
          if (!net.isIP(connectHost)) {
            tlsOpts.servername = connectHost;
          }
          const t = tls.connect(tlsOpts);
          const timer = setTimeout(() => {
            t.destroy();
            reject(new Error('Relay TLS timeout'));
          }, 8000);
          t.once('secureConnect', () => {
            clearTimeout(timer);
            resolve(t);
          });
          t.once('error', (err) => {
            clearTimeout(timer);
            reject(err);
          });
        });
      }

      if (this.stopped || gen !== this.connectGen) {
        sock?.destroy();
        return;
      }
      const activeSock = sock;
      if (!activeSock) throw new Error('Relay socket unavailable');

      try {
        activeSock.setNoDelay(true);
        activeSock.setKeepAlive?.(true, 15_000);
      } catch {
        // ignore
      }

      const wsKey = crypto.randomBytes(16).toString('base64');
      const expectedAccept = crypto.createHash('sha1').update(`${wsKey}${WS_GUID}`).digest('base64');
      const hostHeader = (isTls && port === 443) || (!isTls && port === 80) ? rawHost : `${rawHost}:${port}`;

      activeSock.write(
        [
          `GET ${u.pathname}${u.search} HTTP/1.1`,
          `Host: ${hostHeader}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${wsKey}`,
          'Sec-WebSocket-Version: 13',
          '\r\n',
        ].join('\r\n'),
      );

      const { headerText, rest } = await readHttpHeaderBlock(activeSock, 8000);
      if (this.stopped || gen !== this.connectGen) {
        activeSock.destroy();
        return;
      }

      const statusLine = headerText.split('\r\n')[0] || '';
      const acceptMatch = headerText.match(/^sec-websocket-accept:\s*(.+)$/im);
      if (!/\s101\b/.test(statusLine) || (acceptMatch ? acceptMatch[1].trim() : '') !== expectedAccept) {
        activeSock.destroy();
        throw new Error('Relay WebSocket handshake rejected');
      }

      if (this.socket && this.socket !== activeSock) {
        try {
          this.socket.destroy();
        } catch {
          // ignore
        }
      }
      if (this.pingTimer) {
        clearInterval(this.pingTimer);
        this.pingTimer = null;
      }

      this.socket = activeSock;
      this.buffer = rest.length ? Buffer.from(rest) : Buffer.alloc(0);
      this.lastActivityAt = Date.now();

      activeSock.on('data', (chunk) => this.onSocketData(chunk));
      activeSock.on('close', () => this.handleClosed(activeSock));
      activeSock.on('end', () => this.handleClosed(activeSock));
      activeSock.on('error', () => this.handleClosed(activeSock));

      this.writeJson({
        type: 'hello',
        role: 'human',
        token: this.deviceToken,
        name: this.privacyMode ? 'VIGIL Desktop' : os.hostname() || 'Windows Desktop',
        client: 'vigil-desktop',
      });

      if (this.buffer.length > 0) {
        this.drainFrames();
      }

      this.pingTimer = setInterval(() => {
        if (this.lastActivityAt > 0 && Date.now() - this.lastActivityAt > 45_000) {
          this.disconnectSocket();
          this.scheduleReconnect();
          return;
        }
        if (!this.connected) return;
        if (!this.socket || this.socket.destroyed || !this.writeJson({ type: 'ping', ts: Date.now() })) {
          this.disconnectSocket();
          this.scheduleReconnect();
        }
      }, 10_000);
    } catch {
      try {
        if (sock && sock !== this.socket && !sock.destroyed) sock.destroy();
      } catch {
        // ignore
      }
      if (gen !== this.connectGen) return;
      this.disconnectSocket();
      this.scheduleReconnect();
    }
  }

  private handleClosed(sock: net.Socket): void {
    if (this.socket !== sock) return;
    this.disconnectSocket();
    this.scheduleReconnect();
  }

  private onSocketData(chunk: Buffer): void {
    this.lastActivityAt = Date.now();
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : Buffer.from(chunk);
    this.drainFrames();
  }

  private drainFrames(): void {
    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buffer.length < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return;
        const big = this.buffer.readBigUInt64BE(2);
        if (big > BigInt(MAX_FRAME_BYTES)) {
          this.disconnectSocket();
          this.scheduleReconnect();
          return;
        }
        payloadLen = Number(big);
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      const totalLen = offset + maskLen + payloadLen;
      if (this.buffer.length < totalLen) return;

      let payload = this.buffer.subarray(offset + maskLen, totalLen);
      if (masked) {
        const mask = this.buffer.subarray(offset, offset + 4);
        const out = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) out[i] = payload[i] ^ mask[i & 3];
        payload = out;
      } else {
        payload = Buffer.from(payload);
      }
      this.buffer = this.buffer.subarray(totalLen);

      if (opcode === 0x8) {
        this.disconnectSocket();
        this.scheduleReconnect();
        return;
      }
      if (opcode === 0x9) {
        try {
          this.socket?.write(encodeClientFrame(0xa, payload));
        } catch {
          // ignore
        }
        continue;
      }
      if (opcode === 0xa) continue;
      if (opcode === 0x1 || opcode === 0x2) {
        this.fragOpcode = null;
        this.fragChunks = [];
        this.fragBytes = 0;
        if (fin) {
          if (opcode === 0x1) {
            this.handleTextMessage(payload.toString('utf8'));
          }
        } else {
          this.fragOpcode = opcode;
          this.fragChunks = [payload];
          this.fragBytes = payload.length;
        }
      } else if (opcode === 0x0 && this.fragOpcode !== null) {
        this.fragBytes += payload.length;
        if (this.fragBytes > MAX_FRAME_BYTES) {
          this.disconnectSocket();
          this.scheduleReconnect();
          return;
        }
        this.fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(this.fragChunks);
          const op = this.fragOpcode;
          this.fragOpcode = null;
          this.fragChunks = [];
          this.fragBytes = 0;
          if (op === 0x1) {
            this.handleTextMessage(full.toString('utf8'));
          }
        }
      }
    }
  }

  private handleTextMessage(raw: string): void {
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'welcome') {
      this.connected = true;
      this.agentOnline = Boolean(msg.peer_online);
      const liveAgentName = String(
        msg.presence?.agents?.find((a: any) => a?.name && a.name !== 'Personal Agent')?.name || '',
      ).trim();
      const welcomeName = String(msg.agent_name || '').trim();
      if (liveAgentName) {
        this.agentName = liveAgentName;
      } else if (welcomeName && welcomeName !== 'Personal Agent') {
        this.agentName = welcomeName;
      } else {
        this.agentName = '';
      }
      this.backoffMs = 1000;
      this.flushOutbox();
      this.emit('welcome', msg);
      this.emit('state-changed');
      return;
    }

    if (msg.type === 'ping') {
      this.writeJson({ type: 'pong', ts: Date.now() });
      return;
    }
    if (msg.type === 'pong') return;

    if (msg.type === 'presence') {
      this.agentOnline = Boolean(msg.online);
      const liveAgentName = String(
        msg.presence?.agents?.find((a: any) => a?.name && a.name !== 'Personal Agent')?.name || '',
      ).trim();
      const nextName = liveAgentName || String(msg.agentName || '').trim();
      if (nextName && nextName !== 'Personal Agent') {
        this.agentName = nextName;
      } else if (!this.agentOnline) {
        this.agentName = '';
      }
      if (!this.agentOnline) {
        this.clearTransientTimers();
        this.agentTyping = false;
        this.agentActivity = '';
      }
      this.emit('presence', msg);
      this.emit('state-changed');
      return;
    }

    if (msg.type === 'ack') {
      this.emit('ack', msg);
      return;
    }

    if (msg.type === 'typing') {
      if (this.typingTimer) clearTimeout(this.typingTimer);
      this.agentTyping = true;
      this.emit('typing', msg);
      this.emit('state-changed');
      this.typingTimer = setTimeout(() => {
        this.typingTimer = null;
        this.agentTyping = false;
        this.emit('state-changed');
      }, 10_000);
      this.typingTimer.unref?.();
      return;
    }

    if (msg.type === 'activity') {
      if (this.activityTimer) clearTimeout(this.activityTimer);
      const text = String(msg.text || '').trim().slice(0, 120);
      this.agentActivity = text;
      this.emit('activity', msg);
      this.emit('state-changed');
      if (text) {
        this.activityTimer = setTimeout(() => {
          this.activityTimer = null;
          this.agentActivity = '';
          this.emit('state-changed');
        }, 25_000);
        this.activityTimer.unref?.();
      } else {
        this.activityTimer = null;
      }
      return;
    }

    if (msg.type === 'seen') {
      this.emit('seen', msg);
      return;
    }

    if (msg.type === 'reply_chunk') {
      this.clearTransientTimers();
      this.agentTyping = false;
      this.agentActivity = '';
      this.emit('reply_chunk', msg);
      this.emit('state-changed');
      return;
    }

    if (msg.type === 'reply') {
      this.clearTransientTimers();
      this.agentTyping = false;
      this.agentActivity = '';
      this.emit('reply', msg);
      this.emit('state-changed');
      return;
    }

    if (msg.type === 'verdict' || msg.type === 'policy_updated') {
      this.emit(msg.type, msg);
    }
  }
}
