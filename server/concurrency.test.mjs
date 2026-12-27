import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { readJsonBody } from './http-helpers.mjs';
import { readCompanionBody } from './goal-inbox.mjs';
import { WsConnection } from './ws-lite.mjs';
import { VigilRelayHub } from './relay.mjs';
import {
  MAX_HTTP_BODY_POOL_BYTES, MAX_RELAY_CHANNELS, MAX_RELAY_INFLIGHT,
  MAX_RELAY_INFLIGHT_BYTES, MAX_RELAY_SEEN_IDS,
} from './limits.js';

const cleanup = [];
afterEach(() => { while (cleanup.length) cleanup.pop()(); });

it('reads split UTF-8 and enforces the byte limit even when length is missing or wrong', async () => {
  const value = { name: '台北', action: 'status' };
  const data = Buffer.from(JSON.stringify(value));
  const request = () => Readable.from(Array.from(data, b => Buffer.from([b])));
  expect(await readJsonBody(request(), data.length)).toEqual(value);
  expect(await readCompanionBody(request())).toEqual(value);
  await expect(readCompanionBody(Readable.from([Buffer.alloc(8193)]), 'pair'))
    .rejects.toMatchObject({ statusCode: 413, message: '请求过大' });
  const req = request();
  req.headers = { 'content-length': '1' };
  await expect(readJsonBody(req, data.length - 1)).rejects.toMatchObject({ statusCode: 413 });
  const declared = request();
  declared.headers = { 'content-length': String(data.length + 1) };
  await expect(readJsonBody(declared, data.length)).rejects.toMatchObject({ statusCode: 413 });
  expect(await readJsonBody(Readable.from([]))).toEqual({});
});

it('shares capacity only within one server and returns it on abort and parse errors', async () => {
  const server = {};
  const make = (source, owner = server) => Object.assign(Readable.from(source), { socket: { server: owner } });
  const size = 1024 * 1024;
  const waiting = [];
  const pending = [];
  const ready = [];
  for (let i = 0; i < MAX_HTTP_BODY_POOL_BYTES / size; i++) {
    const gate = Promise.withResolvers();
    const started = Promise.withResolvers();
    waiting.push(gate);
    ready.push(started.promise);
    async function* slow() {
      yield Buffer.alloc(size, 32);
      started.resolve();
      await gate.promise;
      throw new Error('aborted');
    }
    pending.push(readJsonBody(make(slow())));
  }
  try {
    await Promise.all(ready);
    await expect(readJsonBody(make([Buffer.from('{}')]))).rejects.toMatchObject({ statusCode: 503 });
    expect(await readJsonBody(make([Buffer.from('{}')], {}))).toEqual({});
  } finally {
    for (const gate of waiting) gate.resolve();
    const results = await Promise.allSettled(pending);
    expect(results.every(r => r.status === 'rejected' && r.reason.message === 'aborted')).toBe(true);
  }
  await expect(readJsonBody(make([Buffer.from('{')]))).rejects.toThrow();
  expect(await readJsonBody(make([Buffer.from('{}')]))).toEqual({});
});

function socket() {
  return Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn(), destroy: vi.fn(), setNoDelay() {} });
}

it('parses tiny chunks, masked frames and coalesced frame tails without retaining input after close', () => {
  const transport = socket();
  const ws = new WsConnection(transport);
  const messages = [];
  ws.on('message', data => messages.push(data));
  const mask = Buffer.from([1, 2, 3, 4]);
  const payload = Buffer.alloc(65536, 97);
  const header = Buffer.alloc(10);
  header[0] = 0x82;
  header[1] = 0xff;
  header.writeBigUInt64BE(BigInt(payload.length), 2);
  const frame = Buffer.concat([header, mask, payload.map((b,i) => b ^ mask[i % 4])]);
  const end = frame.length - frame.length % 8;
  for (let i = 0; i < end; i += 8) transport.emit('data', frame.subarray(i, i + 8));
  const tail = Buffer.from([0x81, 0x81, ...mask, 120 ^ mask[0]]);
  transport.emit('data', Buffer.concat([frame.subarray(end), tail, tail.subarray(0,1)]));
  transport.emit('data', tail.subarray(1));
  expect(messages[0].equals(payload)).toBe(true);
  expect(messages.slice(1)).toEqual(['x', 'x']);
  transport.emit('data', Buffer.from([0x01, 0x81, ...mask, 42, 0x80]));
  expect(ws.fragBytes).toBe(1);
  transport.emit('close');
  expect(ws.fragChunks).toEqual([]);
  expect(ws.input.buffer).toBeNull();
});

function hub(options = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'vigil-relay-load-'));
  const relay = new VigilRelayHub({ dataDir, authenticateAgent: () => ({ name: 'A' }), ...options });
  cleanup.push(() => {
    relay.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return relay;
}

it('bounds burst IDs before flushing, protects active replies and restores the existing JSON format', async () => {
  const gate = Promise.withResolvers();
  const onAgentFrame = vi.fn(() => gate.promise);
  const relay = hub({ onAgentFrame });
  const session = { role: 'agent', channel: { sendJson: vi.fn() } };
  const msg = { type: 'reply', id: 'active', text: 'ok' };
  const first = relay._handlePeerMessage(session, msg);
  for (let i = 0; i < MAX_RELAY_SEEN_IDS * 2; i++) relay.markSeen('human', 'r' + i);
  expect(relay.seen.human.size).toBe(MAX_RELAY_SEEN_IDS);
  expect(relay._isDuplicate('human', 'r0')).toBe(false);
  await relay._handlePeerMessage(session, msg);
  gate.resolve({});
  await first;
  expect(onAgentFrame).toHaveBeenCalledTimes(1);
  expect(relay.pendingReplies.size).toBe(0);
  relay.markSeen('agent', '__proto__');
  relay.stop();
  const disk = JSON.parse(readFileSync(relay.seenPath, 'utf8'));
  expect(Object.keys(disk.human)).toHaveLength(MAX_RELAY_SEEN_IDS);
  const restored = new VigilRelayHub({ dataDir: relay.dataDir });
  try {
    expect(restored._isDuplicate('human', 'active')).toBe(true);
    expect(restored._isDuplicate('agent', '__proto__')).toBe(true);
    expect(restored._isDuplicate('agent', 'constructor')).toBe(false);
  } finally {
    restored.stop();
  }
});

function channel(relay) {
  const ch = Object.assign(new EventEmitter(), { sendJson: () => true, close: vi.fn(() => ch.emit('close')) });
  relay._attachChannel(ch, 'ws');
  return ch;
}

it('bounds unauthenticated channels and closes pending handshakes on stop', () => {
  const relay = hub();
  const pending = Array.from({ length: MAX_RELAY_CHANNELS }, () => channel(relay));
  expect(channel(relay).close).toHaveBeenCalledWith(1013, 'Relay busy');
  pending[0].close();
  const replacement = channel(relay);
  expect(replacement.close).not.toHaveBeenCalled();
  relay.stop();
  expect(replacement.close).toHaveBeenCalledOnce();
  expect(relay.channels.size).toBe(0);
});

it('releases in-flight slots after asynchronous callbacks settle', async () => {
  const gate = Promise.withResolvers();
  const relay = hub({ onAgentFrame: () => gate.promise });
  const ch = channel(relay);
  ch.emit('message', JSON.stringify({ type: 'hello', role: 'agent', token: 'fixture' }));
  for (let i = 0; i < MAX_RELAY_INFLIGHT; i++) ch.emit('message', '{"type":"seen"}');
  expect(relay.inflight).toBe(MAX_RELAY_INFLIGHT);
  ch.emit('message', '{"type":"seen"}');
  expect(ch.close).toHaveBeenCalledWith(1013, 'Relay busy');
  gate.resolve();
  await new Promise(resolve => setImmediate(resolve));
  expect(relay.inflight).toBe(0);
  expect(relay.inflightBytes).toBe(0);
});

it('shares the in-flight byte limit across channels and releases it after callback failures', async () => {
  const gate = Promise.withResolvers();
  const relay = hub({ onAgentFrame: () => gate.promise });
  const [a, b] = ['a', 'b'].map(agentId => {
    const ch = channel(relay);
    ch.emit('message', JSON.stringify({ type: 'hello', role: 'agent', agentId, token: 'fixture' }));
    return ch;
  });
  const frame = '{"type":"seen"}'.padEnd(1024 * 1024);
  for (let i = 0; i < MAX_RELAY_INFLIGHT_BYTES / frame.length; i++) a.emit('message', frame);
  expect(relay.inflightBytes).toBe(MAX_RELAY_INFLIGHT_BYTES);
  b.emit('message', '{"type":"seen"}');
  expect(b.close).toHaveBeenCalledWith(1013, 'Relay busy');
  gate.reject(new Error('offline'));
  await new Promise(resolve => setImmediate(resolve));
  expect(relay.inflightBytes).toBe(0);
  expect(a.close).not.toHaveBeenCalled();
});
