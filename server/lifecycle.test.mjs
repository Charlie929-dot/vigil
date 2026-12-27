import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createVigilServer } from './index.mjs';
import { createVigilBridge } from './bridge.mjs';
import { createCompanions } from './companion.mjs';
import { createAssistantRequests } from './assistant-requests.mjs';
import { ConsumerCursors, readThreadTail, BRIDGE_HISTORY_BYTES } from './bridge-history.mjs';
import { WsConnection } from './ws-lite.mjs';

const host = '127.0.0.1';
const cleanup = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (cleanup.length) await cleanup.pop()();
});

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-life-'));
  cleanup.push(() => fs.rmSync(dir, { force: true, recursive: true }));
  return dir;
}

function appFor(overrides = {}) {
  const app = createVigilServer({ host, port: 0, relayTcpPort: 0, dataDir: tempDir(), localTrial: true, ...overrides });
  cleanup.push(() => app.stop().catch(() => {}));
  return app;
}

it('rolls back both HTTP and relay bind failures without leaving maintenance timers', async () => {
  const blocker = net.createServer();
  blocker.listen(0, host);
  await once(blocker, 'listening');
  cleanup.push(() => new Promise(resolve => blocker.close(resolve)));
  const port = blocker.address().port;
  for (const options of [{ port }, { relayTcpPort: port }]) {
    const app = appFor(options);
    const initialListeners = app.server.listeners('listening');
    await expect(app.start()).rejects.toMatchObject({ code: 'EADDRINUSE' });
    expect(app.server.listening).toBe(false);
    expect(app.server.listeners('listening')).toEqual(initialListeners);
    expect(app.relayHub.tcpServer).toBeNull();
    expect(app.relayHub.pingTimer).toBeNull();
    await app.stop();
  }
});

it('shares concurrent lifecycle calls and cancels startup on immediate stop', async () => {
  const app = appFor();
  const first = app.start();
  expect(app.start()).toBe(first);
  await first;
  const stop = app.stop();
  expect(app.stop()).toBe(stop);
  await stop;
  await expect(app.start()).rejects.toThrow(/stopped/);
  const other = appFor();
  const binding = other.start();
  const stopping = other.stop();
  await expect(binding).rejects.toThrow(/stopped/);
  await stopping;
  expect(other.server.listening).toBe(false);
  expect(other.relayHub.pingTimer).toBeNull();
});

it('reports flush failures after releasing sockets and timers', async () => {
  const app = appFor();
  const { port } = await app.start();
  const socket = net.connect(port, host);
  await once(socket, 'connect');
  const closed = once(socket, 'close');
  vi.spyOn(app.store, 'flushSave').mockImplementation(() => { throw new Error('write failed'); });
  await expect(app.stop()).rejects.toThrow('write failed');
  await closed;
  expect(app.server.listening).toBe(false);
  expect(app.relayHub.pingTimer).toBeNull();
});

it('frees all long-poll slots on disconnect or stop and leaves no idle assistant timer', async () => {
  vi.useFakeTimers();
  const api = createCompanions({ state: { companionPeers: [] } }, { companionEnabled: true, companionPort: 0 });
  const list = { action: 'list' };
  const input = { ...list, waitMs: 25000, since: api.manage(list).revision };
  const before = vi.getTimerCount();
  for (let i = 0; i < 30; i++) {
    const response = new EventEmitter();
    const pending = api.manage(input, 'device', response);
    expect(response.listenerCount('close')).toBe(1);
    response.emit('close');
    expect(await pending).toBeUndefined();
    expect(response.listenerCount('close')).toBe(0);
  }
  const outstanding = api.manage(input, 'device', new EventEmitter());
  expect(vi.getTimerCount()).toBe(before + 1);
  api.stop();
  expect(await outstanding).toBeUndefined();
  expect(vi.getTimerCount()).toBe(before);
});

it('runs a single expiry timer only while desktop leases exist', () => {
  vi.useFakeTimers();
  const before = vi.getTimerCount();
  const api = createAssistantRequests({ state: { devices: { local: {} } } });
  expect(vi.getTimerCount()).toBe(before);
  api.listen('local');
  vi.advanceTimersByTime(30000);
  api.listen('local');
  vi.advanceTimersByTime(60000);
  expect(vi.getTimerCount()).toBe(before + 1);
  vi.advanceTimersByTime(30000);
  expect(vi.getTimerCount()).toBe(before);
  api.stop();
  api.listen('local');
  expect(vi.getTimerCount()).toBe(before);
});

it('bounds consumer cursors and reads only complete recent lines across UTF-8 boundaries', () => {
  const cursors = new ConsumerCursors();
  for (let i = 0; i < 256; i++) cursors.set(String(i), i);
  cursors.set('0', 300);
  cursors.set('new', 301);
  expect(cursors.size).toBe(256);
  expect(cursors.get('0')).toBe(300);
  expect(cursors.has('1')).toBe(false);
  const file = path.join(tempDir(), 'events.jsonl');
  const long = JSON.stringify({ text: '学习'.repeat(20000) });
  fs.writeFileSync(file, 'x'.repeat(BRIDGE_HISTORY_BYTES + 1) + '\n' + long + '\n{}\n');
  expect(readThreadTail(file, 3)).toEqual([long, '{}']);
  expect(readThreadTail(file, 1)).toEqual(['{}']);
  fs.writeFileSync(file, 'a\nb\nc');
  expect(readThreadTail(file, 2)).toEqual(['b','c']);
});

it('pauses between coalesced WebSocket frames and never resumes after close', () => {
  const socket = Object.assign(new EventEmitter(), { pause: vi.fn(), resume: vi.fn(), setNoDelay() {} });
  const ws = new WsConnection(socket, { isClient: true });
  const messages = [];
  ws.on('message', msg => {
    messages.push(msg);
    if (msg === 'a') ws.pauseReading();
  });
  socket.emit('data', Buffer.from([129,1,97,129,1,98]));
  expect(messages).toEqual(['a']);
  ws.resumeReading();
  expect(messages).toEqual(['a','b']);
  ws.pauseReading();
  socket.emit('close');
  ws.resumeReading();
  expect(socket.resume).toHaveBeenCalledTimes(1);
});

it('bounds the pending log queue and resumes in order after a slow disk', async () => {
  const app = appFor();
  const { url, adminToken } = await app.start();
  const dir = tempDir();
  const threadFile = path.join(dir, 'thread.jsonl');
  const eventsLog = path.join(dir, 'events.log');
  const seen = [];
  const bridge = createVigilBridge({ serverUrl: url, proxy: '', token: adminToken, controlPort: 0,
    threadFile, eventsLog, onEventCmd: '', localHookUrl: '', onEvent: msg => seen.push(msg.id) });
  const gate = Promise.withResolvers();
  const append = fs.promises.appendFile;
  vi.spyOn(fs.promises, 'appendFile').mockImplementation(async (file, ...args) => {
    if (file === threadFile) await gate.promise;
    return append(file, ...args);
  });
  try {
    await bridge.start();
    await vi.waitFor(() => expect(bridge.getStatus().connected).toBe(true), { timeout: 5000 });
    for (let i = 0; i < 150; i++) {
      expect(app.relayHub.deliverToAgent({ type: 'chat', id: 'id-' + i, text: 'fixture' }).delivered).toBe(true);
    }
    await vi.waitFor(() => expect(seen.length).toBe(128), { timeout: 5000 });
    gate.resolve();
    await vi.waitFor(() => expect(seen.length).toBe(150), { timeout: 5000 });
  } finally {
    gate.resolve();
    await bridge.stop();
  }
  expect(fs.readFileSync(threadFile, 'utf8').trim().split('\n').map(line => JSON.parse(line).id))
    .toEqual(Array.from({ length: 150 }, (_, i) => 'id-' + i));
}, 20000);

it('aborts an unfinished upgrade when the bridge stops and can bind again', async () => {
  const server = net.createServer(socket => socket.resume());
  server.listen(0, host);
  await once(server, 'listening');
  cleanup.push(() => new Promise(resolve => server.close(resolve)));
  const dir = tempDir();
  const bridge = createVigilBridge({ serverUrl: 'http://127.0.0.1:' + server.address().port,
    token: 'fixture', controlPort: 0, threadFile: path.join(dir, 'history'), eventsLog: path.join(dir, 'log'),
    localHookUrl: '', onEventCmd: '' });
  cleanup.push(() => bridge.stop());
  for (let i = 0; i < 2; i++) {
    const connected = once(server, 'connection');
    const start = bridge.start();
    expect(bridge.start()).toBe(start);
    await start;
    const [socket] = await connected;
    const closed = once(socket, 'close');
    const stop = bridge.stop();
    expect(bridge.stop()).toBe(stop);
    await stop;
    await closed;
    expect(bridge.getStatus().connected).toBe(false);
  }
}, 5000);
