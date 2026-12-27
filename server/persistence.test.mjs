import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { writeJsonAtomic } from './atomic-file.mjs';
import { createBridgeLog } from './bridge-log.mjs';
import { VigilStore } from './store.mjs';
import { VigilRelayHub } from './relay.mjs';
import { createVigilServer } from './index.mjs';

const dirs = [];
const temp = () => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'vigil-persistence-'));
  dirs.push(dir);
  return dir;
};
const read = path => JSON.parse(fs.readFileSync(path, 'utf8'));
const full = () => Object.assign(new Error('disk full'), { code: 'ENOSPC' });
it('keeps the previous quota and audit until rollover commits', () => {
  const store = new VigilStore(temp(), true);
  store.state.usage.legacyUsedMinutes = 17;
  const before = structuredClone(store.state.usage);
  const audit = store.state.auditLog;
  vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => { throw full(); });
  expect(() => store._rolloverUsageDate('2099-01-01')).toThrow('disk full');
  expect(store.state.usage).toEqual(before);
  expect(store.state.auditLog).toBe(audit);
  store._rolloverUsageDate('2099-01-01');
  expect(read(store.statePath).usage.legacyUsedMinutes).toBe(0);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

it.each(['writeFileSync', 'fsyncSync', 'renameSync'])('preserves the previous file on %s failure', operation => {
  const dir = temp();
  const file = join(dir, 'state.json');
  writeJsonAtomic(file, { generation: 1 });
  const failure = vi.spyOn(fs, operation).mockImplementationOnce(() => { throw full(); });
  expect(() => writeJsonAtomic(file, { generation: 2 })).toThrow('disk full');
  failure.mockRestore();
  expect(read(file)).toEqual({ generation: 1 });
  expect(fs.readdirSync(dir)).toEqual(['state.json']);
});

it('does not remove or write through a pre-existing temporary path', () => {
  const dir = temp();
  const file = join(dir, 'state.json');
  const original = fs.openSync;
  let collision;
  vi.spyOn(fs, 'openSync').mockImplementationOnce((name, flags, mode) => {
    collision = name;
    fs.writeFileSync(name, 'other owner');
    return original(name, flags, mode);
  });
  expect(() => writeJsonAtomic(file, { generation: 2 })).toThrow(/EEXIST/);
  expect(fs.readFileSync(collision, 'utf8')).toBe('other owner');
  expect(fs.existsSync(file)).toBe(false);
});

function paired() {
  const store = new VigilStore(temp(), true);
  const { deviceId } = store.pairDevice(store.ensureValidPairingCode().code);
  return { store, device: store.state.devices[deviceId] };
}

it('keeps a fixed telemetry deadline, honors earlier writes and commits changes synchronously', () => {
  vi.useFakeTimers();
  const { store, device } = paired();
  const replace = vi.spyOn(fs, 'renameSync');
  const usageSeconds = { date: store.state.usage.date, legacySeconds: 0, groupSeconds: {}, graceUsedToday: 0 };
  for (let i = 0; i < 4; i++) {
    if (i) vi.advanceTimersByTime(4000);
    store.recordHeartbeat(device, { sampleEpoch: i + 1, usageSeconds });
  }
  expect(replace).not.toHaveBeenCalled();
  vi.advanceTimersByTime(3000);
  expect(replace).toHaveBeenCalledTimes(1);
  expect(read(store.statePath).devices[device.id].sampleEpoch).toBe(4);
  store.recordHeartbeat(device, { sampleEpoch: 5 });
  store.saveDeferred();
  vi.advanceTimersByTime(250);
  expect(replace).toHaveBeenCalledTimes(2);
  store.recordHeartbeat(device, { sampleEpoch: 6 });
  store.recordHeartbeat(device, { activeProcess: 'editor', usageSeconds: { ...usageSeconds, legacySeconds: 60 } });
  expect(read(store.statePath).usage.legacyUsedMinutes).toBe(1);
  expect(read(store.statePath).devices[device.id].activeProcess).toBe('editor');
  store.recordHeartbeat(device, { activeProcess: '' });
  expect(read(store.statePath).devices[device.id].activeProcess).toBe('');
  vi.advanceTimersByTime(20000);
  expect(replace).toHaveBeenCalledTimes(4);
});

it('rolls back usage, grant spending, device changes and reports on a failed commit', () => {
  const { store, device } = paired();
  store.state.activeGrant = { id: 'test', usedSeconds: 0, extraMinutes: 1 };
  store.save();
  const before = read(store.statePath);
  const at = Date.now() - 100000;
  const report = { at, until: at + 20000, target: 'docs.example.org', id: 'SELF-12345678-1234-1234-1234-123456789abc' };
  const body = { activeProcess: 'editor', legacyDeltaMinutes: 1, blockedDelta: 2,
    grantUsage: { id: 'test', seconds: 60 }, disciplineReports: [report] };
  vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw full(); });
  expect(() => store.recordHeartbeat(device, body)).toThrow('disk full');
  expect(read(store.statePath)).toEqual(before);
  expect(device.activeProcess).toBe(before.devices[device.id].activeProcess);
  expect(store.state.usage).toEqual(before.usage);
  expect(store.state.activeGrant.usedSeconds).toBe(0);
  expect(store.state.grantSpentSeconds?.test).toBeUndefined();
  expect(store.disciplineReports()).toEqual([]);
  expect(store.recordHeartbeat(device, body)).toEqual([report.id]);
  const restored = new VigilStore(store.dataDir, true);
  expect(restored.state.usage).toMatchObject({ legacyUsedMinutes: 1, blockedAttemptsToday: 2 });
  expect(restored.state.grantSpentSeconds.test).toBe(60);
  expect(restored.state.exhaustedGrantIds).toContain('test');
  expect(restored.disciplineReports()).toHaveLength(1);
});

it('caps delayed retries and keeps failed data available for a later explicit flush', () => {
  vi.useFakeTimers();
  const { store, device } = paired();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const replace = vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw full(); });
  store.recordHeartbeat(device, { sampleEpoch: 98765 });
  vi.advanceTimersByTime(60000);
  expect(replace).toHaveBeenCalledTimes(4);
  expect(store._saveTimer).toBeNull();
  expect(() => store.flushSave()).toThrow('disk full');
  replace.mockRestore();
  store.flushSave();
  expect(read(store.statePath).devices[device.id].sampleEpoch).toBe(98765);
});

it('commits simultaneous pass expiry once, and flushes pending timestamps on stop', async () => {
  const app = createVigilServer({ dataDir: temp(), host: '127.0.0.1', port: 0, relayTcpPort: 0, localTrial: true });
  const { store } = app;
  const { pairingCode } = await app.start();
  const { deviceId } = store.pairDevice(pairingCode);
  try {
    Object.assign(store.state, { activeGrant: { expiresAt: 1 }, curfewPassUntil: 1, quitPassUntil: 1 });
    const replace = vi.spyOn(fs, 'renameSync');
    store.getClientSnapshot();
    expect(replace).toHaveBeenCalledTimes(1);
    expect(read(store.statePath)).toMatchObject({ activeGrant: null, curfewPassUntil: 0, quitPassUntil: 0 });
    store.recordHeartbeat(store.state.devices[deviceId], { sampleEpoch: 123 });
  } finally { await app.stop(); }
  expect(read(store.statePath).devices[deviceId].sampleEpoch).toBe(123);
});

it('refuses a failed offline enqueue and allows the same HTTP message ID to retry', async () => {
  const app = createVigilServer({ agentMode: 'relay', dataDir: temp(), host: '127.0.0.1', port: 0, relayTcpPort: 0, localTrial: true });
  const { url, pairingCode } = await app.start();
  const { deviceToken } = app.store.pairDevice(pairingCode);
  const post = () => fetch(url + '/api/chat', { method: 'POST', headers: { 'X-Device-Token': deviceToken },
    body: JSON.stringify({ id: 'retry-io', text: 'fixture' }) });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw full(); });
    const response = await post();
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ ok: false, queued: false });
    expect(app.store.state.messages.some(row => row.id === 'retry-io')).toBe(false);
    expect(app.relayHub._isDuplicate('agent', 'retry-io')).toBe(false);
    expect(app.relayHub.queues.agent).toHaveLength(0);
    expect(await (await post()).json()).toMatchObject({ ok: true, queued: true });
  } finally { await app.stop(); }
  const restored = new VigilRelayHub({ dataDir: app.store.dataDir });
  try { expect(restored.queues.agent.map(row => row.id)).toEqual(['retry-io']); }
  finally { restored.stop(); }
});

it('defers no-op queue drains and retries a failed drain without resending delivered entries', () => {
  const hub = new VigilRelayHub({ dataDir: temp() });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    hub.deliverToAgent({ id: 'item', type: 'chat' });
    const sendJson = vi.fn(() => false);
    hub.peers.agent.set('fixture', { lastSeen: Date.now(), channel: { sendJson } });
    const replace = vi.spyOn(fs, 'renameSync');
    hub._drainQueueFor('agent');
    expect(replace).not.toHaveBeenCalled();
    sendJson.mockReturnValue(true);
    replace.mockImplementationOnce(() => { throw full(); });
    hub._drainQueueFor('agent');
    expect(read(hub.queuePath).agent).toHaveLength(1);
    hub._maintenanceTick();
    expect(read(hub.queuePath).agent).toHaveLength(0);
    expect(sendJson.mock.calls.filter(([f]) => f.id === 'item')).toHaveLength(2);
  } finally { hub.stop(); }
});

it('batches ordered appends and surfaces a partial failure without duplicating the successful file', async () => {
  const dir = temp();
  const file = join(dir, 'events.jsonl');
  const log = join(dir, 'events.log');
  const report = vi.fn();
  const writer = createBridgeLog(file, log, () => {}, report);
  const append = fs.promises.appendFile;
  const spy = vi.spyOn(fs.promises, 'appendFile').mockImplementation(async (path, ...args) => {
    if (path === log) throw full();
    return append(path, ...args);
  });
  for (let i = 0; i < 40; i++) writer.append(i + '\n', i + '\n');
  await expect(writer.flush()).rejects.toThrow('ENOSPC');
  expect(report).toHaveBeenCalledOnce();
  expect(spy).toHaveBeenCalledTimes(4);
  expect(fs.readFileSync(file,'utf8').trim().split('\n').map(Number)).toEqual(Array.from({length:40}, (_,i) => i));
  spy.mockRestore();
  writer.append('40\n', '40\n');
  await writer.flush();
  expect(fs.readFileSync(log,'utf8')).toBe('40\n');
});

it.each([
  ['relay-queue.json', '{"human":[{"secret":"private"}'],
  ['relay-queue.json', '{"human":[],"agent":[null]}'],
  ['relay-queue.json', '{"human":[]}'],
  ['relay-seen.json', '{"human":{},"agent":{"id":null}}'],
  ['relay-seen.json', '{"human":[],"agent":{}}'],
  ['relay-queue.json', Buffer.from([0xff])],
])('preserves invalid %s on startup without printing its contents', (name, contents) => {
  const dataDir = temp();
  const file = join(dataDir, name);
  fs.writeFileSync(file, contents);
  expect(() => new VigilRelayHub({ dataDir })).toThrow('Invalid relay snapshot: ' + name);
  expect(fs.readFileSync(file)).toEqual(Buffer.from(contents));
});

it('rejects oversized relay files before reading their contents', () => {
  const dataDir = temp();
  const file = join(dataDir, 'relay-queue.json');
  fs.writeFileSync(file, '');
  fs.truncateSync(file, 16 * 1024 * 1024);
  const readSync = vi.spyOn(fs, 'readSync');
  expect(() => new VigilRelayHub({ dataDir })).toThrow('Oversized relay snapshot');
  expect(readSync).not.toHaveBeenCalled();
});

it('propagates read errors and can restore the untouched queue after recovery', () => {
  const dataDir = temp();
  fs.writeFileSync(join(dataDir, 'relay-queue.json'), JSON.stringify({ human: [], agent: [{ id: 'old' }] }));
  vi.spyOn(fs, 'readSync').mockImplementationOnce(() => { throw new Error('EIO'); });
  expect(() => new VigilRelayHub({ dataDir })).toThrow('EIO');
  const hub = new VigilRelayHub({ dataDir });
  expect(hub.queues.agent).toEqual([{ id: 'old' }]);
  hub.stop();
});
