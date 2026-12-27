import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createVigilServer } from '../server/index.mjs';
import { WsConnection } from '../server/ws-lite.mjs';

const concurrency = 32;
const mib = n => +(n / 1048576).toFixed(2);
if (process.argv[2] === '--client' && process.send) {
  const [{ url, token }] = await once(process, 'message');
  const headers = { 'x-device-token': token };
  async function request() {
    const start = performance.now();
    const res = await fetch(url + '/api/state', { headers, redirect: 'error', signal: AbortSignal.timeout(15000) });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).snapshot.sessions.length, 500);
    return performance.now() - start;
  }
  await Promise.all(Array.from({ length: concurrency }, request));
  process.send('warm');
  await once(process, 'message');
  const timings = [];
  const start = performance.now();
  await Promise.all(Array.from({ length: concurrency }, async () => {
    for (let i = 0; i < 32; i++) timings.push(await request());
  }));
  const rate = timings.length * 1000 / (performance.now() - start);
  timings.sort((a,b) => a-b);
  console.log('GET /api/state', { concurrency, requests: timings.length, rps: Math.round(rate),
    p95ms: +timings[Math.ceil(timings.length * .95) - 1].toFixed(2) });
  process.disconnect();
} else {
  assert.ok(global.gc, 'Run node --expose-gc scripts/bench-concurrency.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'vigil-concurrency-'));
  let app, child, timer;
  try {
    app = createVigilServer({ dataDir: dir, host: '127.0.0.1', port: 0, relayTcpPort: 0, localTrial: true });
    const { url, pairingCode } = await app.start();
    const { store, relayHub } = app;
    const { deviceToken: token } = store.pairDevice(pairingCode);
    store.state.usage.sessions = Array.from({ length: 500 }, () => ({ date: store.state.usage.date, minutes: 5 }));
    store.state.messages = Array.from({ length: 500 }, (_, i) => ({ id: String(i), role: 'user', text: 'x'.repeat(120) }));
    child = fork(new URL(import.meta.url), ['--client'], { execArgv: [], timeout: 60000 });
    const exit = once(child, 'exit');
    child.send({ url, token });
    assert.equal(await Promise.race([once(child, 'message'), exit]).then(args => args[0]), 'warm');
    global.gc();
    const base = process.memoryUsage();
    let rss = base.rss, heap = base.heapUsed;
    timer = setInterval(() => {
      const m = process.memoryUsage();
      rss = Math.max(rss, m.rss);
      heap = Math.max(heap, m.heapUsed);
    }, 5);
    child.send('run');
    assert.equal((await exit)[0], 0);
    clearInterval(timer);
    console.log('server sampled peak growth MiB', { rss: mib(rss-base.rss), heap: mib(heap-base.heapUsed) });
    global.gc();
    const before = process.memoryUsage();
    const sockets = Array.from({ length: concurrency }, () => {
      const socket = new EventEmitter();
      const ws = new WsConnection(socket, { isClient: true });
      socket.emit('data', Buffer.from([0x82, 126, 0xff, 0xff]));
      for (let i = 0; i < 8191; i++) socket.emit('data', Buffer.alloc(8));
      assert.equal(ws.closed, false);
      return socket;
    });
    global.gc();
    const after = process.memoryUsage();
    console.log('incomplete WS frames retained MiB', { heap: mib(after.heapUsed-before.heapUsed),
      buffers: mib(after.arrayBuffers-before.arrayBuffers) });
    for (const socket of sockets) socket.emit('close');
    for (let i = 0; i < 50000; i++) relayHub.markSeen('agent', 'id-' + i);
    const seen = relayHub.seen.agent;
    console.log('dedup IDs before flush', seen instanceof Map ? seen.size : Object.keys(seen).length);
  } finally {
    clearInterval(timer);
    if (child?.exitCode === null) child.kill();
    await app?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}
