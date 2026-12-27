import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createVigilServer } from '../server/index.mjs';
import { createRouteTable } from '../server/route-table.mjs';

const dir = mkdtempSync(join(tmpdir(), 'vigil-http-bench-'));
let app;
try {
  app = createVigilServer({ dataDir: dir, host: '127.0.0.1', port: 0, relayTcpPort: 0, localTrial: true });
  const { url, pairingCode } = await app.start();
  const { store } = app;
  const { deviceToken } = store.pairDevice(pairingCode);
  const at = Date.now() - 120000;
  const report = { at, until: at + 60000, target: 'docs.example.org', id: 'SELF-12345678-1234-1234-1234-123456789abc' };
  const sessions = Array.from({ length: 500 }, (_, i) => ({ date: store.state.usage.date, minutes: 5, id: String(i) }));
  store.state.usage.sessions = sessions;
  store.state.messages = sessions.map(({ id }) => ({ id, role: 'user', text: 'x'.repeat(120) }));
  const router = createRouteTable({ guardian: null });
  for (const [label, count, operation] of [
    ['route lookup', 100000, () => router.match('POST', '/api/heartbeat')],
    ['snapshot', 2000, () => store.getClientSnapshot()],
  ]) {
    const samples = [];
    for (let round = 0; round < 8; round++) {
      const start = performance.now();
      for (let i = 0; i < count; i++) operation();
      if (round) samples.push(performance.now() - start);
    }
    console.log(label, count, 'median ms', samples.sort((a,b) => a-b)[3].toFixed(2));
  }
  const save = store.save.bind(store);
  let writes = 0;
  store.save = () => { writes++; return save(); };
  for (const [label, path, body] of [
    ['state', '/api/state'],
    ['heartbeat', '/api/heartbeat', {}],
    ['heartbeat + report', '/api/heartbeat', { disciplineReports: [report] }],
  ]) {
    const samples = [];
    const options = { method: body ? 'POST' : 'GET', redirect: 'error', headers: { 'x-device-token': deviceToken },
      body: JSON.stringify(body) };
    for (let i = -10; i < 100; i++) {
      if (!i) {
        store.flushSave();
        writes = 0;
      }
      const start = performance.now();
      const response = await fetch(url + path, options);
      assert.equal(response.status, 200);
      const data = await response.json();
      assert.equal(data.snapshot.sessions.length, sessions.length);
      if (body?.disciplineReports) assert.deepEqual(data.disciplineAck, [report.id]);
      if (i >= 0) samples.push(performance.now() - start);
    }
    store.flushSave();
    samples.sort((a,b) => a-b);
    console.log(label, 'p50/p95 ms', samples[49].toFixed(2), samples[94].toFixed(2), 'saves', writes);
  }
} finally {
  await app?.stop();
  rmSync(dir, { recursive: true, force: true });
}
