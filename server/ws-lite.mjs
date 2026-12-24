import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import tls from 'node:tls';
import { MAX_WS_OUTBOUND_BYTES } from './limits.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_BYTES = 2 * 1024 * 1024;
const MAX_FRAGMENTS = 256;
const MAX_INBOUND_BUFFER_BYTES = MAX_FRAME_BYTES + 65536;

function encodeFrame(opcode, payloadBuf, masked) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf || '', 'utf8');
  const len = payload.length;
  let headerLen = 2;
  if (len >= 126 && len < 65536) headerLen += 2;
  else if (len >= 65536) headerLen += 8;

  const maskLen = masked ? 4 : 0;
  const frame = Buffer.allocUnsafe(headerLen + maskLen + len);
  frame[0] = 0x80 | (opcode & 0x0f);

  let offset = 2;
  if (len < 126) {
    frame[1] = (masked ? 0x80 : 0) | len;
  } else if (len < 65536) {
    frame[1] = (masked ? 0x80 : 0) | 126;
    frame.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    frame[1] = (masked ? 0x80 : 0) | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
    offset = 10;
  }

  if (masked) {
    const mask = crypto.randomBytes(4);
    mask.copy(frame, offset);
    offset += 4;
    for (let i = 0; i < len; i++) {
      frame[offset + i] = payload[i] ^ mask[i & 3];
    }
  } else {
    payload.copy(frame, offset);
  }
  return frame;
}

export class WsConnection extends EventEmitter {
  constructor(socket, { isClient = false, expectMasked = !isClient, initialBuffer = null } = {}) {
    super();
    this.socket = socket;
    this.isClient = isClient;
    this.expectMasked = Boolean(expectMasked);
    this.closed = false;
    this._inChunks = initialBuffer && initialBuffer.length ? [Buffer.from(initialBuffer)] : [];
    this._inBytes = this._inChunks.length ? this._inChunks[0].length : 0;
    this.fragOpcode = null;
    this.fragChunks = [];
    this.fragBytes = 0;

    try {
      socket.setNoDelay(true);
      socket.setKeepAlive?.(true, 15_000);
    } catch {
      // ignore
    }

    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._handleClose());
    socket.on('end', () => this._handleClose());
    socket.on('error', (err) => {
      if (this.listenerCount('error') > 0) {
        this.emit('error', err);
      }
      this._handleClose();
    });

    if (this._inBytes > 0) {
      queueMicrotask(() => this._drainFrames());
    }
  }

  get readyState() {
    return this.closed || this.socket.destroyed ? 3 : 1;
  }

  send(text) {
    if (this.closed || this.socket.destroyed) return false;
    try {
      const payload = Buffer.from(String(text), 'utf8');
      if (payload.length > MAX_FRAME_BYTES) {
        this.close(1009, 'Message too big');
        return false;
      }
      const frame = encodeFrame(0x1, payload, this.isClient);
      if ((this.socket.writableLength || 0) + frame.length > MAX_WS_OUTBOUND_BYTES) {
        this.close(1008, 'Slow consumer');
        return false;
      }
      this.socket.write(frame);
      return true;
    } catch {
      this._handleClose();
      return false;
    }
  }

  sendJson(obj) {
    return this.send(JSON.stringify(obj));
  }

  ping(payload = '') {
    if (this.closed || this.socket.destroyed) return false;
    try {
      const frame = encodeFrame(0x9, Buffer.from(String(payload), 'utf8'), this.isClient);
      if ((this.socket.writableLength || 0) + frame.length > MAX_WS_OUTBOUND_BYTES) {
        this.close(1008, 'Slow consumer');
        return false;
      }
      this.socket.write(frame);
      return true;
    } catch {
      return false;
    }
  }

  pong(payloadBuf = Buffer.alloc(0)) {
    if (this.closed || this.socket.destroyed) return false;
    try {
      const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf || '');
      const frame = encodeFrame(0xa, payload, this.isClient);
      if ((this.socket.writableLength || 0) + frame.length > MAX_WS_OUTBOUND_BYTES) {
        this.close(1008, 'Slow consumer');
        return false;
      }
      this.socket.write(frame);
      return true;
    } catch {
      return false;
    }
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    try {
      // RFC 6455 §5.5: control frame payload max 125 bytes (2-byte code + <=123 UTF-8 bytes)
      let reasonStr = String(reason || '');
      let reasonBuf = Buffer.from(reasonStr, 'utf8');
      if (reasonBuf.length > 123) {
        while (reasonStr.length > 0 && Buffer.byteLength(reasonStr, 'utf8') > 123) {
          reasonStr = reasonStr.slice(0, -1);
        }
        reasonBuf = Buffer.from(reasonStr, 'utf8');
      }
      const body = Buffer.allocUnsafe(2 + reasonBuf.length);
      body.writeUInt16BE(code, 0);
      reasonBuf.copy(body, 2);
      if (!this.socket.destroyed) {
        this.socket.write(encodeFrame(0x8, body, this.isClient));
      }
    } catch {
      // ignore
    }
    this._handleClose();
    try {
      this.socket.end();
      setTimeout(() => {
        if (!this.socket.destroyed) this.socket.destroy();
      }, 150).unref?.();
    } catch {
      // ignore
    }
  }

  _handleClose() {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }

  _onData(chunk) {
    if (this.closed || !chunk || chunk.length === 0) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this._inChunks.push(buf);
    this._inBytes += buf.length;
    if (this._inBytes > MAX_INBOUND_BUFFER_BYTES) {
      this.close(1009, 'Frame buffer overflow');
      return;
    }
    this._drainFrames();
  }

  _peekHeaderBytes(need) {
    if (this._inBytes < need) return null;
    if (this._inChunks[0].length >= need) return this._inChunks[0];
    const head = Buffer.allocUnsafe(need);
    let copied = 0;
    for (const c of this._inChunks) {
      const take = Math.min(c.length, need - copied);
      c.copy(head, copied, 0, take);
      copied += take;
      if (copied >= need) break;
    }
    return head;
  }

  _consumeBytes(totalLen) {
    let flat;
    if (this._inChunks.length === 1) {
      flat = this._inChunks[0];
    } else {
      flat = Buffer.concat(this._inChunks, this._inBytes);
    }
    const frameBuf = flat.subarray(0, totalLen);
    const rest = flat.subarray(totalLen);
    this._inChunks = rest.length > 0 ? [rest] : [];
    this._inBytes = rest.length;
    return frameBuf;
  }

  _drainFrames() {
    while (!this.closed && this._inBytes >= 2) {
      const hdr2 = this._peekHeaderBytes(2);
      if (!hdr2) return;
      const b0 = hdr2[0];
      const b1 = hdr2[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (this.expectMasked && !masked) {
        this.close(1002, 'Client frames must be masked');
        return;
      }

      if (payloadLen === 126) {
        const hdr4 = this._peekHeaderBytes(4);
        if (!hdr4) return;
        payloadLen = hdr4.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        const hdr10 = this._peekHeaderBytes(10);
        if (!hdr10) return;
        const big = hdr10.readBigUInt64BE(2);
        if (big > BigInt(MAX_FRAME_BYTES)) {
          this.close(1009, 'Frame too large');
          return;
        }
        payloadLen = Number(big);
        offset = 10;
      }

      if ((opcode & 0x08) !== 0 && (!fin || payloadLen > 125)) {
        this.close(1002, 'Invalid control frame');
        return;
      }

      if (payloadLen > MAX_FRAME_BYTES) {
        this.close(1009, 'Frame too large');
        return;
      }

      const maskLen = masked ? 4 : 0;
      const totalLen = offset + maskLen + payloadLen;
      if (this._inBytes < totalLen) return;

      const frameBuf = this._consumeBytes(totalLen);
      let payload = frameBuf.subarray(offset + maskLen, totalLen);
      if (masked) {
        const mask = frameBuf.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) {
          unmasked[i] = payload[i] ^ mask[i & 3];
        }
        payload = unmasked;
      } else {
        payload = Buffer.from(payload);
      }

      if (opcode === 0x8) {
        this.close(1000);
        return;
      }
      if (opcode === 0x9) {
        this.pong(payload);
        this.emit('ping', payload);
        continue;
      }
      if (opcode === 0xa) {
        this.emit('pong', payload);
        continue;
      }

      if (opcode === 0x1 || opcode === 0x2) {
        if (this.fragOpcode !== null) {
          this.close(1002, 'Unexpected data frame during fragmentation');
          return;
        }
        if (fin) {
          this.emit('message', opcode === 0x1 ? payload.toString('utf8') : payload);
        } else {
          this.fragOpcode = opcode;
          this.fragChunks = [payload];
          this.fragBytes = payload.length;
        }
      } else if (opcode === 0x0) {
        if (this.fragOpcode === null) {
          this.close(1002, 'Unexpected continuation frame');
          return;
        }
        if (this.fragChunks.length >= MAX_FRAGMENTS) {
          this.close(1009, 'Too many fragments');
          return;
        }
        this.fragBytes += payload.length;
        if (this.fragBytes > MAX_FRAME_BYTES) {
          this.close(1009, 'Message too large');
          return;
        }
        this.fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(this.fragChunks, this.fragBytes);
          const op = this.fragOpcode;
          this.fragOpcode = null;
          this.fragChunks = [];
          this.fragBytes = 0;
          this.emit('message', op === 0x1 ? full.toString('utf8') : full);
        }
      }
    }
  }
}

export function acceptWebSocketUpgrade(req, socket, head) {
  const upgrade = String(req.headers.upgrade || '').toLowerCase();
  const key = String(req.headers['sec-websocket-key'] || '').trim();
  if (upgrade !== 'websocket' || !key) {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return null;
  }

  const accept = crypto.createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '\r\n',
    ].join('\r\n'),
  );

  return new WsConnection(socket, { isClient: false, initialBuffer: head });
}

function parseProxySpec(proxySpec) {
  const raw = String(proxySpec || '').trim();
  if (!raw) return null;
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
  const u = new URL(withScheme);
  return {
    host: u.hostname.replace(/^\[|\]$/g, ''),
    port: Number(u.port || (u.protocol === 'https:' ? 443 : 3128)),
    auth:
      u.username || u.password
        ? `Basic ${Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64')}`
        : '',
  };
}

function readHttpHeaderBlock(socket, timeoutMs) {
  return new Promise((resolve, reject) => {
    let acc = Buffer.alloc(0);
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('HTTP handshake timed out'));
    }, timeoutMs);

    const onData = (chunk) => {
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
        reject(new Error('HTTP response headers too large'));
      }
    };

    const onError = (err) => {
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
      socket.off('error', onError);
      socket.off('close', onClose);
    };

    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('close', onClose);
  });
}

export async function connectWebSocket(rawUrl, options = {}) {
  const normalized = String(rawUrl || '')
    .trim()
    .replace(/^http:\/\//i, 'ws://')
    .replace(/^https:\/\//i, 'wss://');
  const u = new URL(normalized);
  if (u.protocol !== 'ws:' && u.protocol !== 'wss:') {
    throw new Error(`Unsupported WebSocket protocol: ${u.protocol}`);
  }
  const isTls = u.protocol === 'wss:';
  const targetHostHeader = u.hostname; // preserves [::1] for Host / CONNECT headers
  const targetHost = u.hostname.replace(/^\[|\]$/g, '');
  const targetPort = Number(u.port || (isTls ? 443 : 80));
  const pathAndQuery = `${u.pathname || '/'}${u.search || ''}`;
  const timeoutMs = Number(options.timeoutMs || 10_000);
  const proxy = parseProxySpec(options.proxy);

  let rawSocket;
  if (proxy) {
    rawSocket = await new Promise((resolve, reject) => {
      const s = net.connect({ host: proxy.host, port: proxy.port });
      const timer = setTimeout(() => {
        s.destroy();
        reject(new Error(`Proxy connect timeout (${proxy.host}:${proxy.port})`));
      }, timeoutMs);
      s.once('connect', () => {
        clearTimeout(timer);
        resolve(s);
      });
      s.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    const connectLines = [
      `CONNECT ${targetHostHeader}:${targetPort} HTTP/1.1`,
      `Host: ${targetHostHeader}:${targetPort}`,
      'Proxy-Connection: Keep-Alive',
    ];
    if (proxy.auth) {
      connectLines.push(`Proxy-Authorization: ${proxy.auth}`);
    }
    rawSocket.write(`${connectLines.join('\r\n')}\r\n\r\n`);

    let proxyRes;
    try {
      proxyRes = await readHttpHeaderBlock(rawSocket, timeoutMs);
    } catch (err) {
      rawSocket.destroy();
      throw err;
    }
    const firstLine = proxyRes.headerText.split('\r\n')[0] || '';
    if (!/^HTTP\/1\.[01]\s+200(?:\s|$)/i.test(firstLine)) {
      rawSocket.destroy();
      throw new Error(`HTTP CONNECT proxy refused tunnel: ${firstLine}`);
    }
    if (proxyRes.rest && proxyRes.rest.length > 0) {
      rawSocket.unshift(proxyRes.rest);
    }
  } else {
    rawSocket = await new Promise((resolve, reject) => {
      const s = net.connect({ host: targetHost, port: targetPort });
      const timer = setTimeout(() => {
        s.destroy();
        reject(new Error(`TCP connect timeout (${targetHost}:${targetPort})`));
      }, timeoutMs);
      s.once('connect', () => {
        clearTimeout(timer);
        resolve(s);
      });
      s.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  let transportSocket = rawSocket;
  if (isTls) {
    try {
      transportSocket = await new Promise((resolve, reject) => {
        const tlsOpts = {
          socket: rawSocket,
          rejectUnauthorized: options.rejectUnauthorized ?? true,
        };
        if (!net.isIP(targetHost)) {
          tlsOpts.servername = targetHost;
        }
        const t = tls.connect(tlsOpts);
        const timer = setTimeout(() => {
          t.destroy();
          reject(new Error('TLS handshake timeout'));
        }, timeoutMs);
        t.once('secureConnect', () => {
          clearTimeout(timer);
          resolve(t);
        });
        t.once('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
    } catch (err) {
      rawSocket.destroy();
      throw err;
    }
  }

  const wsKey = crypto.randomBytes(16).toString('base64');
  const expectedAccept = crypto.createHash('sha1').update(`${wsKey}${WS_GUID}`).digest('base64');
  const hostHeader =
    (isTls && targetPort === 443) || (!isTls && targetPort === 80)
      ? targetHostHeader
      : `${targetHostHeader}:${targetPort}`;

  const reqLines = [
    `GET ${pathAndQuery} HTTP/1.1`,
    `Host: ${hostHeader}`,
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Key: ${wsKey}`,
    'Sec-WebSocket-Version: 13',
  ];

  if (options.headers && typeof options.headers === 'object') {
    for (const [k, v] of Object.entries(options.headers)) {
      if (v !== undefined && v !== null && String(v) !== '') {
        const cleanK = String(k).replace(/[\r\n]/g, '');
        const cleanV = String(v).replace(/[\r\n]/g, '');
        if (cleanK) reqLines.push(`${cleanK}: ${cleanV}`);
      }
    }
  }

  transportSocket.write(`${reqLines.join('\r\n')}\r\n\r\n`);
  let upgradeRes;
  try {
    upgradeRes = await readHttpHeaderBlock(transportSocket, timeoutMs);
  } catch (err) {
    transportSocket.destroy();
    throw err;
  }
  const statusLine = upgradeRes.headerText.split('\r\n')[0] || '';
  if (!/^HTTP\/1\.[01]\s+101(?:\s|$)/i.test(statusLine)) {
    transportSocket.destroy();
    throw new Error(`WebSocket upgrade failed: ${statusLine}`);
  }

  const acceptMatch = upgradeRes.headerText.match(/^sec-websocket-accept:\s*(.+)$/im);
  const gotAccept = acceptMatch ? acceptMatch[1].trim() : '';
  if (gotAccept !== expectedAccept) {
    transportSocket.destroy();
    throw new Error('Invalid Sec-WebSocket-Accept from server');
  }

  return new WsConnection(transportSocket, { isClient: true, initialBuffer: upgradeRes.rest });
}
