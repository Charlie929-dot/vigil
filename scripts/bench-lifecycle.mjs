import assert from 'node:assert/strict';
import { once } from 'node:events';
import { appendFileSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as turn, setTimeout as settle } from 'node:timers/promises';
import { createVigilServer } from '../server/index.mjs';
import { createVigilBridge } from '../server/bridge.mjs';
import { connectWebSocket } from '../server/ws-lite.mjs';

assert.ok(global.gc, 'Run node --expose-gc scripts/bench-lifecycle.mjs');
const rounds = Number(process.argv[2] ?? 100);
assert.ok(Number.isInteger(rounds) && rounds >= 1 && rounds <= 5000);
const withRelay = process.argv.includes('--relay');
const steady = process.argv.includes('--steady');
assert.ok(!steady || withRelay, '--steady requires --relay');
const dir = mkdtempSync(join(tmpdir(), 'vigil-lifetime-'));
const host = '127.0.0.1';
const blocked = createServer();
const timers = () => process.getActiveResourcesInfo().filter(name => name === 'Timeout').length;
const mib = bytes => +(bytes / 1048576).toFixed(2);
const options = { dataDir: dir, host, port: 0, relayTcpPort: 0, localTrial: true };
const refs = [];
const persistent = steady ? createVigilServer({ ...options, dataDir: join(dir, 'steady') }) : null;
async function cycle() {
  const app = persistent ?? createVigilServer(options);
  if (!steady) refs.push(new WeakRef(app.store));
  try {
    const { url, relayWsUrl, adminToken } = await app.start();
    const res = await fetch(url + '/health', { redirect: 'error', signal: AbortSignal.timeout(5000) });
    assert.equal(res.status, 200);
    await res.text();
    if (withRelay) {
      const socket = await connectWebSocket(relayWsUrl, { timeoutMs: 5000 });
      try {
        const welcome = once(socket, 'message', { signal: AbortSignal.timeout(5000) });
        socket.sendJson({ type: 'hello', role: 'agent', agentId: 'fixture', token: adminToken });
        assert.equal(JSON.parse((await welcome)[0]).type, 'welcome');
        if (steady) refs.push(new WeakRef(app.relayHub.peers.agent.get('fixture').channel));
      } finally {
        socket.close();
      }
    }
  } finally {
    if (!steady) await app.stop();
  }
}
async function collect() {
  await turn();
  global.gc();
  await turn();
  global.gc();
  return process.memoryUsage().heapUsed;
}
try {
  blocked.listen(0, host);
  await once(blocked, 'listening');
  const failed = [];
  const initial = timers();
  try {
    for (let i = 0; i < 10; i++) {
      const app = createVigilServer({ ...options, port: blocked.address().port });
      failed.push(app);
      await assert.rejects(app.start(), { code: 'EADDRINUSE' });
    }
    console.log('10 bind failures, extra referenced timers', timers() - initial,
      'relay intervals', failed.filter(app => app.relayHub.pingTimer).length);
  } finally {
    await Promise.all(failed.map(app => app.stop()));
    failed.length = 0;
  }
  for (let i = 0; i < (steady ? 100 : 5); i++) await cycle();
  refs.length = 0;
  const label = steady ? 'relay channels' : 'stores';
  const base = await collect();
  for (let batch = 1; batch <= Math.min(rounds, 4); batch++) {
    while (refs.length < Math.ceil(rounds * batch / Math.min(rounds, 4))) await cycle();
    const heap = await collect();
    console.log('cycles', refs.length, 'live', label, refs.filter(r => r.deref()).length,
      'heap growth MiB', mib(heap - base));
  }
  await settle(5500);
  const settled = await collect();
  console.log('after idle, live', label, refs.filter(r => r.deref()).length,
    'heap growth MiB', mib(settled - base));
  refs.length = 0;
  await persistent?.stop();
  const final = await collect();
  console.log('after releasing probes and stopping, heap growth MiB', mib(final - base),
    'extra referenced timers', timers() - initial);
  const threadFile = join(dir, 'thread.jsonl');
  const line = JSON.stringify({ seq: 1, type: 'chat', text: 'x'.repeat(4096) }) + '\n';
  for (let i = 0; i < 32; i++) appendFileSync(threadFile, line.repeat(256));
  const bridge = createVigilBridge({ threadFile, eventsLog: join(dir, 'events.log'), token: ' ',
    serverUrl: 'http://127.0.0.1:1', controlPort: 0, onEventCmd: '', localHookUrl: '' });
  try {
    const before = await collect();
    const t = performance.now();
    await bridge.start();
    console.log('log MiB', mib(statSync(threadFile).size), 'startup ms', +(performance.now()-t).toFixed(1),
      'heap delta before GC MiB', mib(process.memoryUsage().heapUsed-before));
  } finally {
    await bridge.stop();
  }
} finally {
  await persistent?.stop();
  blocked.close();
  rmSync(dir, { recursive: true, force: true });
}
