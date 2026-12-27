import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { createVigilServer } from '../server/index.mjs';
import { createVigilBridge } from '../server/bridge.mjs';

const dir = fs.mkdtempSync(join(tmpdir(), 'vigil-io-'));
const app = createVigilServer({ dataDir: dir, host: '127.0.0.1', port: 0, relayTcpPort: 0, localTrial: true });
const { store } = app;
const threadFile = join(dir, 'thread.jsonl');
const eventsLog = join(dir, 'events.log');
const rename = fs.renameSync;
const append = fs.promises.appendFile;
let replacements = 0, bytes = 0, appends = 0, bridge;
try {
  const { url, adminToken, pairingCode } = await app.start();
  const { deviceId } = store.pairDevice(pairingCode);
  const device = store.state.devices[deviceId];
  store.state.messages = Array.from({length: 500}, (_, i) => ({ id: String(i), role: 'user', text: 'x'.repeat(200) }));
  store.save();
  fs.renameSync = (from, to) => {
    rename(from, to);
    if (to === store.statePath) {
      replacements++;
      bytes += fs.statSync(to).size;
    }
  };
  fs.promises.appendFile = (file, ...args) => {
    if (file === threadFile || file === eventsLog) appends++;
    return append(file, ...args);
  };
  function measure(label, count, operation) {
    replacements = bytes = 0;
    const start = performance.now();
    for (let i = 0; i < count; i++) operation(i);
    store.flushSave();
    console.log(label, { count, replacements, bytes, ms: +(performance.now() - start).toFixed(1) });
  }
  const sample = { date: store.state.usage.date, groupSeconds: {}, legacySeconds: 0, graceUsedToday: 0 };
  measure('unchanged usage burst', 100, i => store.recordHeartbeat(device, { sampleEpoch: 1000 + i, usageSeconds: sample }));
  assert.equal(JSON.parse(fs.readFileSync(store.statePath)).devices[deviceId].sampleEpoch, 1099);
  measure('increasing usage', 30, i => store.recordHeartbeat(device, { usageSeconds: { ...sample, legacySeconds: i + 1 } }));
  assert.equal(JSON.parse(fs.readFileSync(store.statePath)).usage.legacyUsedMinutes, 0.5);
  measure('three expired passes', 1, () => {
    Object.assign(store.state, { activeGrant: { expiresAt: 1 }, curfewPassUntil: 1, quitPassUntil: 1 });
    store.getClientSnapshot();
  });
  let received = 0;
  bridge = createVigilBridge({ serverUrl: url, token: adminToken, controlPort: 0, threadFile, eventsLog,
    proxy: '', localHookUrl: '', onEventCmd: '', onEvent: () => { received++; } });
  await bridge.start();
  async function until(test) {
    const deadline = performance.now() + 15000;
    while (!test()) {
      assert.ok(performance.now() < deadline, 'Bridge timeout');
      await wait(5);
    }
  }
  await until(() => bridge.getStatus().connected);
  const start = performance.now();
  for (let i = 0; i < 120; i++) {
    assert.ok(app.relayHub.deliverToAgent({ type: 'chat', id: 'evt-' + i, text: 'fixture' }).delivered);
  }
  await until(() => received === 120);
  await bridge.stop();
  bridge = null;
  console.log('Bridge burst', { received, appends, ms: +(performance.now() - start).toFixed(1) });
  assert.deepEqual(fs.readFileSync(threadFile, 'utf8').trim().split('\n').map(line => JSON.parse(line).id),
    Array.from({ length: 120 }, (_, i) => 'evt-' + i));
  assert.equal(fs.readFileSync(eventsLog, 'utf8').trim().split('\n').length, 120);
} finally {
  fs.renameSync = rename;
  fs.promises.appendFile = append;
  await bridge?.stop();
  await app.stop();
  fs.rmSync(dir, { recursive: true, force: true });
}
