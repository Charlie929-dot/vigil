import { afterEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createVigilServer } from './index.mjs';
import { createLightBlacklistPolicy } from './policy.mjs';
import { VigilRelayHub } from './relay.mjs';
import { VIGIL_VERSION } from './version.mjs';
import {
  ADAPTER_UPGRADE_HEADER,
  ADAPTER_VERSION,
  ADAPTER_VERSION_HEADER,
  CATALOG_REVISION,
  CATALOG_REVISION_HEADER,
  evaluateAdapterVersion,
  extractAdapterReport,
  normalizeAdapterVersion,
  normalizeCatalogRevision,
} from './assistant-discovery.mjs';

const adapterScript = fileURLToPath(new URL('./companion-mcp.mjs', import.meta.url));
const STALE_CATALOG = `${VIGIL_VERSION}/0000cafe`;
const OLD_VERSION = '0.9.0';
const OLD_CATALOG = '0.9.0/12345678';
const NEWER_VERSION = '999.0.0';

async function waitFor(predicate, timeoutMs = 4000, intervalMs = 30) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw new Error('Timed out waiting for condition');
}

function runAdapter(args, env = {}) {
  const child = spawn(process.execPath, [adapterScript, ...args], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const closed = new Promise(resolve => {
    child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  return { child, closed, getStdout: () => stdout, getStderr: () => stderr };
}

function startFakeCompanionServer(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body;
      try { body = raw ? JSON.parse(raw) : undefined; } catch { body = raw; }
      const entry = { method: req.method, url: req.url, headers: req.headers, body };
      requests.push(entry);
      handler(entry, res);
    });
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        base: `http://127.0.0.1:${port}`,
        requests,
        close: () => new Promise(done => { server.closeAllConnections?.(); server.close(() => done()); }),
      });
    });
  });
}

describe('adapter version evaluation & extraction (single source of truth)', () => {
  it('exports single-source constants and validates semver and catalogRevision strictly', () => {
    expect(ADAPTER_VERSION).toBe(VIGIL_VERSION);
    expect(normalizeAdapterVersion(VIGIL_VERSION)).toBe(VIGIL_VERSION);
    expect(normalizeAdapterVersion(`  ${VIGIL_VERSION}  `)).toBe(VIGIL_VERSION);
    expect(normalizeAdapterVersion('invalid')).toBe('');
    expect(normalizeAdapterVersion('1.2')).toBe('');
    expect(normalizeAdapterVersion('1.2.3\nevil')).toBe('');
    expect(normalizeAdapterVersion(null)).toBe('');

    expect(normalizeCatalogRevision(CATALOG_REVISION)).toBe(CATALOG_REVISION);
    expect(normalizeCatalogRevision(STALE_CATALOG)).toBe(STALE_CATALOG);
    expect(normalizeCatalogRevision('bad/rev')).toBe('');
    expect(normalizeCatalogRevision(`${VIGIL_VERSION}/GGGGGGGG`)).toBe('');
    expect(normalizeCatalogRevision(undefined)).toBe('');
  });

  it('does not false-positive when version and catalogRevision match', () => {
    const res = evaluateAdapterVersion({
      adapterVersion: VIGIL_VERSION,
      catalogRevision: CATALOG_REVISION,
    });
    expect(res.status).toBe('ok');
    expect(res.mismatch).toBe(false);
    expect(res.upgradeAvailable).toBe(false);
    expect(res.notice).toBeUndefined();
  });

  it('detects outdated adapterVersion, catalogRevision mismatch, and newer adapterVersion', () => {
    const outdated = evaluateAdapterVersion({ adapterVersion: OLD_VERSION, catalogRevision: OLD_CATALOG });
    expect(outdated.status).toBe('adapter_outdated');
    expect(outdated.mismatch).toBe(true);
    expect(outdated.upgradeAvailable).toBe(true);
    expect(outdated.notice?.upgradeRequired).toBe(true);
    expect(outdated.notice?.command).toBe('~/.vigil-companion/vigil-upgrade');
    expect(outdated.notice?.message).toContain(OLD_VERSION);

    const catalogOnly = evaluateAdapterVersion({ adapterVersion: VIGIL_VERSION, catalogRevision: STALE_CATALOG });
    expect(catalogOnly.status).toBe('catalog_mismatch');
    expect(catalogOnly.mismatch).toBe(true);
    expect(catalogOnly.upgradeAvailable).toBe(true);
    expect(catalogOnly.notice?.upgradeRequired).toBe(true);
    expect(catalogOnly.notice?.message).toContain(STALE_CATALOG);

    const newer = evaluateAdapterVersion({ adapterVersion: NEWER_VERSION });
    expect(newer.status).toBe('server_outdated');
    expect(newer.mismatch).toBe(true);
    expect(newer.upgradeAvailable).toBe(false);
    expect(newer.notice?.upgradeRequired).toBe(false);
  });

  it('handles missing and invalid values gracefully without false alarms', () => {
    for (const input of [
      {},
      { adapterVersion: undefined, catalogRevision: undefined },
      { adapterVersion: 'invalid', catalogRevision: 'not-a-rev' },
      { adapterVersion: '', catalogRevision: '' },
      { adapterVersion: 123, catalogRevision: null },
    ]) {
      const res = evaluateAdapterVersion(input);
      expect(res.status).toBe('unknown');
      expect(res.mismatch).toBe(false);
      expect(res.upgradeAvailable).toBeUndefined();
      expect(res.notice).toBeUndefined();
    }
  });

  it('extracts reports with precedence body > _meta > headers > vigil-* clientInfo and ignores generic MCP hosts', () => {
    expect(extractAdapterReport(
      { 'x-vigil-adapter-version': '1.0.0', 'x-vigil-catalog-revision': OLD_CATALOG },
      { adapterVersion: '2.0.0' },
    )).toEqual({ adapterVersion: '2.0.0', catalogRevision: OLD_CATALOG });

    expect(extractAdapterReport(
      {},
      undefined,
      { 'vigil/adapterVersion': OLD_VERSION, 'vigil/catalogRevision': OLD_CATALOG },
    )).toEqual({ adapterVersion: OLD_VERSION, catalogRevision: OLD_CATALOG });

    // Generic MCP host (e.g. Claude Desktop v0.8.0) must NOT be treated as an outdated VIGIL adapter.
    expect(extractAdapterReport({}, undefined, undefined, { name: 'claude-desktop', version: '0.8.0' })).toEqual({});
    // A VIGIL-branded clientInfo is accepted as fallback.
    expect(extractAdapterReport({}, undefined, undefined, { name: 'vigil-companion', version: OLD_VERSION }))
      .toEqual({ adapterVersion: OLD_VERSION });
  });
});

describe('full-mode server & companion integration', () => {
  let dir;
  let app;
  let info;
  let deviceToken;
  let companionUrl;

  async function setupServer() {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-ver-'));
    fs.writeFileSync(path.join(dir, 'guardian.json'), JSON.stringify({
      enabled: true,
      dailyMinutes: 5,
      companionEnabled: true,
      companionPort: 0,
    }));
    app = createVigilServer({ dataDir: dir, host: '127.0.0.1', port: 0, localTrial: true });
    info = await app.start();
    deviceToken = app.store.pairDevice(info.pairingCode).deviceToken;
    app.store.resignPolicy('test', '', 'sign', createLightBlacklistPolicy('PA', { blockedApps: ['steam'], dailyLimitMinutes: 10 }));
    app.store.state.onboardingDone = true;
    app.store.save();
    const list = await manage({ action: 'list' });
    companionUrl = list.localUrl;
  }

  async function manage(body) {
    const res = await fetch(`${info.url}/api/guardian/companions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${info.adminToken}`,
        'X-Device-Token': deviceToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    return res.json();
  }

  async function pairNewPeer(name = 'TestAgent') {
    const invited = await manage({ action: 'invite', name, transport: 'mcp' });
    const inviteToken = JSON.parse(invited.prompt).mcpServers['vigil-companion'].env.VIGIL_COMPANION_INVITE;
    const claimed = await (await fetch(`${companionUrl}/api/companion/pair`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${inviteToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'claim', name }),
    })).json();
    const list = await manage({ action: 'list' });
    const pending = list.pending.find(p => p.code === claimed.code);
    await manage({ action: 'approve', id: pending.id, goalScope: 'all', emergency: true, ruleScope: 'collab' });
    const polled = await (await fetch(`${companionUrl}/api/companion/pair`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${claimed.session}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'poll' }),
    })).json();
    return { id: polled.id, token: polled.token };
  }

  afterEach(async () => {
    if (app) await app.stop();
    app = undefined;
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('reports and alerts on version/catalog mismatch across HTTP /api/companion, /pair, /mcp, SSE, manifest, and /api/health', async () => {
    await setupServer();
    const peer = await pairNewPeer('MultiMode');

    // 1. /api/health and manifest.json expose catalogRevision
    const health = await (await fetch(`${info.url}/api/health`)).json();
    expect(health.version).toBe(VIGIL_VERSION);
    expect(health.catalogRevision).toBe(CATALOG_REVISION);

    const manifest = await (await fetch(`${companionUrl}/api/companion/adapter/manifest.json`, {
      headers: { Authorization: `Bearer ${peer.token}` },
    })).json();
    expect(manifest.version).toBe(VIGIL_VERSION);
    expect(manifest.catalogRevision).toBe(CATALOG_REVISION);

    // 2. HTTP /api/companion with matching headers -> no adapterUpgrade
    const okRes = await fetch(`${companionUrl}/api/companion`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${peer.token}`,
        'Content-Type': 'application/json',
        [ADAPTER_VERSION_HEADER]: VIGIL_VERSION,
        [CATALOG_REVISION_HEADER]: CATALOG_REVISION,
      },
      body: JSON.stringify({ action: 'status' }),
    });
    expect(okRes.headers.get(ADAPTER_UPGRADE_HEADER)).toBeNull();
    const okData = await okRes.json();
    expect(okData.result.server.catalogRevision).toBe(CATALOG_REVISION);
    expect(okData.result.adapterUpgrade).toBeUndefined();

    let desktopList = await manage({ action: 'list' });
    expect(desktopList.serverVersion).toBe(VIGIL_VERSION);
    expect(desktopList.catalogRevision).toBe(CATALOG_REVISION);
    let peerRow = desktopList.active.find(p => p.id === peer.id);
    expect(peerRow.adapterStatus).toBe('ok');
    expect(peerRow.upgradeAvailable).toBe(false);
    expect(peerRow.adapterUpgrade).toBeUndefined();

    // 3. HTTP /api/companion with stale catalogRevision -> alerts both assistant & desktop
    const catRes = await fetch(`${companionUrl}/api/companion`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${peer.token}`,
        'Content-Type': 'application/json',
        [ADAPTER_VERSION_HEADER]: VIGIL_VERSION,
        [CATALOG_REVISION_HEADER]: STALE_CATALOG,
      },
      body: JSON.stringify({ action: 'targets' }),
    });
    expect(catRes.headers.get(ADAPTER_UPGRADE_HEADER)).toBe('catalog_mismatch');
    const catData = await catRes.json();
    expect(catData.result.adapterUpgrade?.status).toBe('catalog_mismatch');
    expect(catData.result.adapterUpgrade?.upgradeRequired).toBe(true);

    desktopList = await manage({ action: 'list' });
    peerRow = desktopList.active.find(p => p.id === peer.id);
    expect(peerRow.adapterStatus).toBe('catalog_mismatch');
    expect(peerRow.upgradeAvailable).toBe(true);
    expect(peerRow.catalogRevision).toBe(STALE_CATALOG);
    expect(peerRow.adapterUpgrade?.status).toBe('catalog_mismatch');

    // 4. Streamable HTTP /mcp with outdated adapter header -> initialize instructions + _meta + tools/call adapterUpgrade
    const mcpInitRes = await fetch(`${companionUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${peer.token}`,
        'Content-Type': 'application/json',
        [ADAPTER_VERSION_HEADER]: OLD_VERSION,
        [CATALOG_REVISION_HEADER]: OLD_CATALOG,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', clientInfo: { name: 'custom-mcp', version: '1.0.0' }, capabilities: {} },
      }),
    });
    expect(mcpInitRes.headers.get(ADAPTER_UPGRADE_HEADER)).toBe('adapter_outdated');
    const mcpInit = await mcpInitRes.json();
    expect(mcpInit.result.serverInfo.catalogRevision).toBe(CATALOG_REVISION);
    expect(mcpInit.result.instructions).toContain(OLD_VERSION);
    expect(mcpInit.result._meta?.['vigil/adapterUpgrade']?.status).toBe('adapter_outdated');

    const mcpCall = await (await fetch(`${companionUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${peer.token}`,
        'Content-Type': 'application/json',
        [ADAPTER_VERSION_HEADER]: OLD_VERSION,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'vigil_targets', arguments: {} },
      }),
    })).json();
    const callPayload = JSON.parse(mcpCall.result.content[0].text);
    expect(callPayload.adapterUpgrade?.status).toBe('adapter_outdated');

    // 5. SSE /api/companion/events receives adapterUpgrade in event: catalog
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${companionUrl}/api/companion/events`, {
      headers: {
        Authorization: `Bearer ${peer.token}`,
        [ADAPTER_VERSION_HEADER]: OLD_VERSION,
        [CATALOG_REVISION_HEADER]: OLD_CATALOG,
      },
      signal: sseAbort.signal,
    });
    const reader = sseRes.body.getReader();
    let sseText = '';
    try {
      while (!sseText.includes('event: catalog')) {
        const { done, value } = await reader.read();
        if (done) break;
        sseText += new TextDecoder().decode(value);
      }
    } finally {
      sseAbort.abort();
      await reader.cancel().catch(() => {});
    }
    expect(sseText).toContain('event: catalog');
    expect(sseText).toContain('"adapterUpgrade"');
    expect(sseText).toContain('"adapter_outdated"');

    // 6. /api/companion/pair status with invalid version clears mismatch gracefully
    const invalidPair = await (await fetch(`${companionUrl}/api/companion/pair`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${peer.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'status', adapterVersion: 'invalid', catalogRevision: 'bad' }),
    })).json();
    expect(invalidPair.adapterUpgrade).toBeUndefined();
    desktopList = await manage({ action: 'list' });
    peerRow = desktopList.active.find(p => p.id === peer.id);
    expect(peerRow.upgradeAvailable).toBeUndefined();
    expect(peerRow.adapterStatus).toBeUndefined();
  });

  it('omits todayGoals on goal write actions while attaching adapterUpgrade on version/catalog mismatch', async () => {
    await setupServer();
    const peer = await pairNewPeer('WriteMismatchAgent');

    const mismatchRes = await fetch(`${companionUrl}/api/companion`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${peer.token}`,
        'Content-Type': 'application/json',
        [ADAPTER_VERSION_HEADER]: OLD_VERSION,
        [CATALOG_REVISION_HEADER]: OLD_CATALOG,
      },
      body: JSON.stringify({ action: 'vigil_create_goal', id: 'write-mismatch-1', name: '版本不一致写入回归' }),
    });
    expect(mismatchRes.status).toBe(200);
    expect(mismatchRes.headers.get(ADAPTER_UPGRADE_HEADER)).toBe('adapter_outdated');
    const mismatchData = await mismatchRes.json();
    expect(mismatchData.ok).toBe(true);
    expect('todayGoals' in mismatchData.result).toBe(false);
    expect(mismatchData.result.todayGoals).toBeUndefined();
    expect(mismatchData.result.adapterUpgrade?.status).toBe('adapter_outdated');
    expect(mismatchData.result.adapterUpgrade?.upgradeRequired).toBe(true);

    const matchedRes = await fetch(`${companionUrl}/api/companion`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${peer.token}`,
        'Content-Type': 'application/json',
        [ADAPTER_VERSION_HEADER]: VIGIL_VERSION,
        [CATALOG_REVISION_HEADER]: CATALOG_REVISION,
      },
      body: JSON.stringify({ action: 'vigil_create_goal', id: 'write-matched-1', name: '版本一致写入回归' }),
    });
    expect(matchedRes.status).toBe(200);
    expect(matchedRes.headers.get(ADAPTER_UPGRADE_HEADER)).toBeNull();
    const matchedData = await matchedRes.json();
    expect(matchedData.ok).toBe(true);
    expect('todayGoals' in matchedData.result).toBe(false);
    expect(matchedData.result.todayGoals).toBeUndefined();
    expect(matchedData.result.adapterUpgrade).toBeUndefined();
  });

  it('evaluates adapterVersion & catalogRevision in RelayHub hello/welcome and presence snapshot', async () => {
    const relayDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-relay-'));
    const relay = new VigilRelayHub({
      dataDir: relayDir,
      authenticateAgent: () => ({ id: 'a1', name: 'RelayAgent' }),
      authenticateHuman: () => null,
    });
    try {
      const sent = [];
      const channel = Object.assign(new EventEmitter(), {
        isOpen: () => true,
        sendJson: frame => { sent.push(frame); return true; },
        close: () => {},
      });
      relay._attachChannel(channel, 'ws');
      channel.emit('message', JSON.stringify({
        type: 'hello',
        role: 'agent',
        token: 'tok',
        agentId: 'a1',
        name: 'RelayAgent',
        bridgeVersion: VIGIL_VERSION,
        adapterVersion: VIGIL_VERSION,
        catalogRevision: STALE_CATALOG,
        protocolVersion: 3,
      }));
      const welcome = await waitFor(() => sent.find(m => m.type === 'welcome'), 2000);
      expect(welcome.catalogRevision).toBe(CATALOG_REVISION);
      expect(welcome.adapterUpgrade?.status).toBe('catalog_mismatch');
      const snap = relay.getPresenceSnapshot();
      expect(snap.agents[0].adapterVersion).toBe(VIGIL_VERSION);
      expect(snap.agents[0].catalogRevision).toBe(STALE_CATALOG);
      expect(snap.agents[0].adapterUpgrade?.status).toBe('catalog_mismatch');
    } finally {
      relay.stop?.();
      fs.rmSync(relayDir, { recursive: true, force: true });
    }
  });
});

describe('companion-mcp.mjs client modes (--doctor, --call, --heartbeat, stdio MCP)', () => {
  it('reports adapterVersion & catalogRevision in --doctor and flags mismatch as warning', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-doc-'));
    const token = crypto.randomBytes(32).toString('base64url');
    const mismatchNotice = evaluateAdapterVersion({ adapterVersion: VIGIL_VERSION, catalogRevision: STALE_CATALOG }).notice;
    const fake = await startFakeCompanionServer((entry, res) => {
      if (entry.url === '/api/companion/pair' && entry.body?.action === 'status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          status: 'paired',
          serverVersion: VIGIL_VERSION,
          catalogRevision: STALE_CATALOG,
          adapterUpgrade: mismatchNotice,
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    try {
      const proc = runAdapter(['--doctor'], {
        HOME: home,
        USERPROFILE: home,
        VIGIL_SERVER_URL: fake.base,
        VIGIL_COMPANION_TOKEN: token,
      });
      const out = await proc.closed;
      expect(out.code).toBe(0);
      const report = JSON.parse(out.stdout.trim());
      expect(report.adapterVersion).toBe(VIGIL_VERSION);
      expect(report.catalogRevision).toBe(CATALOG_REVISION);
      expect(report.adapterUpgrade?.status).toBe('catalog_mismatch');
      expect(report.checks.find(c => c.name === 'adapterVersion')?.status).toBe('warn');
      const req = fake.requests.find(r => r.body?.action === 'status');
      expect(req.body.adapterVersion).toBe(VIGIL_VERSION);
      expect(req.body.catalogRevision).toBe(CATALOG_REVISION);
      expect(req.headers['x-vigil-adapter-version']).toBe(VIGIL_VERSION);
      expect(req.headers['x-vigil-catalog-revision']).toBe(CATALOG_REVISION);
    } finally {
      await fake.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('reports headers in --call and surfaces adapterUpgrade in output', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-call-'));
    const token = crypto.randomBytes(32).toString('base64url');
    const notice = evaluateAdapterVersion({ adapterVersion: OLD_VERSION }).notice;
    const fake = await startFakeCompanionServer((entry, res) => {
      if (entry.url === '/api/companion') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { targets: [], adapterUpgrade: notice } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    try {
      const proc = runAdapter(['--call', JSON.stringify({ action: 'targets' })], {
        HOME: home,
        USERPROFILE: home,
        VIGIL_SERVER_URL: fake.base,
        VIGIL_COMPANION_TOKEN: token,
      });
      const out = await proc.closed;
      expect(out.code).toBe(0);
      const parsed = JSON.parse(out.stdout.trim());
      expect(parsed.result.adapterUpgrade?.status).toBe('adapter_outdated');
      expect(fake.requests[0].headers['x-vigil-adapter-version']).toBe(VIGIL_VERSION);
      expect(fake.requests[0].headers['x-vigil-catalog-revision']).toBe(CATALOG_REVISION);
    } finally {
      await fake.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('emits MCP notifications/message warning and appends upgrade notice to instructions in stdio mode', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-stdio-'));
    const token = crypto.randomBytes(32).toString('base64url');
    const notice = evaluateAdapterVersion({ adapterVersion: VIGIL_VERSION, catalogRevision: STALE_CATALOG }).notice;
    const fake = await startFakeCompanionServer((entry, res) => {
      if (entry.url === '/api/companion/pair' && entry.body?.action === 'status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, status: 'paired', serverVersion: VIGIL_VERSION, catalogRevision: STALE_CATALOG, adapterUpgrade: notice }));
        return;
      }
      if (entry.url === '/api/companion' && entry.body?.action === 'discover') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          result: {
            apiVersion: 3,
            catalogRevision: STALE_CATALOG,
            accessRevision: '1',
            adapterUpgrade: notice,
            instructions: '基础指令',
            tools: [{
              name: 'vigil_request',
              description: 'test',
              inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['status'] } } },
            }],
          },
        }));
        return;
      }
      if (entry.url === '/api/companion/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(': connected\n\n');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const proc = runAdapter([], {
      HOME: home,
      USERPROFILE: home,
      VIGIL_SERVER_URL: fake.base,
      VIGIL_COMPANION_TOKEN: token,
    });
    try {
      proc.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
      await waitFor(() => proc.getStdout().includes('"id":1'), 4000);
      await waitFor(() => proc.getStdout().includes('"kind":"adapter_upgrade"'), 4000);
      const lines = proc.getStdout().trim().split('\n').map(line => JSON.parse(line));
      const initReply = lines.find(m => m.id === 1);
      expect(initReply.result.instructions).toContain(STALE_CATALOG);
      const warningNotif = lines.find(m => m.method === 'notifications/message' && m.params?.data?.kind === 'adapter_upgrade');
      expect(warningNotif?.params?.data?.status).toBe('catalog_mismatch');
    } finally {
      proc.child.stdin.end();
      proc.child.kill();
      await Promise.race([proc.closed, new Promise(resolve => setTimeout(resolve, 1000))]);
      await fake.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  }, 15000);
});
