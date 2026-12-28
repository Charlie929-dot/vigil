import { request } from 'node:http';
import { MAX_HTTP_BODY_POOL_BYTES, MAX_HTTP_CONNECTIONS } from './limits.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createVigilServer } from './index.mjs';
import { ACCESS, createRouter, guardianAllowedPaths } from './http-router.mjs';
import { createRouteTable } from './route-table.mjs';

const cleanup = [];
afterEach(async () => {
  while (cleanup.length) {
    const item = cleanup.pop();
    await item();
  }
});

function temporaryDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startServer(dir, options = {}) {
  const app = createVigilServer({ dataDir: dir, host: '127.0.0.1', port: 0, localTrial: true, ...options });
  const info = await app.start();
  cleanup.push(() => app.stop());
  return { app, info };
}

describe('HTTP route table contract', () => {
  const router = createRouteTable({ guardian: { overview() {}, request() {}, companions: {} } });
  const routes = router.describe();

  it('declares every route with a known access class and no duplicate method/path', () => {
    const allowedAccess = new Set(Object.values(ACCESS));
    const seen = new Set();
    for (const route of routes) {
      expect(route.path.startsWith('/')).toBe(true);
      expect(allowedAccess.has(route.access)).toBe(true);
      const key = `${route.method} ${route.path}`;
      expect(seen.has(key), `duplicate route ${key}`).toBe(false);
      seen.add(key);
    }
  });

  it('keeps admin routes behind the admin token zone', () => {
    const adminRoutes = routes.filter((route) => route.access === ACCESS.ADMIN);
    expect(adminRoutes.length).toBeGreaterThan(20);
    for (const route of adminRoutes) {
      expect(route.path.startsWith('/api/admin/')).toBe(true);
      expect(route.guardianAllowed).toBe(false);
    }
    const adminPathOutsideZone = routes.filter(
      (route) => route.path.startsWith('/api/admin/') && route.access !== ACCESS.ADMIN,
    );
    expect(adminPathOutsideZone).toEqual([]);
  });

  it('marks only explicitly allowed public and device routes as reachable in Guardian mode', () => {
    expect(guardianAllowedPaths(router.routes).sort()).toEqual([
      '/api/alerts',
      '/api/emergency/cancel',
      '/api/emergency/start',
      '/api/focus/complete',
      '/api/guardian',
      '/api/health',
      '/api/heartbeat',
      '/api/pair',
      '/api/presets/external',
      '/api/state',
      '/health',
    ]);
    const allowed = new Set(guardianAllowedPaths(router.routes));
    for (const sensitive of [
      '/api/policy/update',
      '/api/setup/initial-policy',
      '/api/chat',
      '/api/proposals/:id/apply',
      '/api/proposals/:id/dismiss',
      '/api/usage/grace',
      '/api/recovery/challenge',
      '/api/recovery/inspect',
      '/api/recovery/confirm',
      '/api/recovery/veto',
      '/api/recovery/cancel',
      '/api/guardian/stop',
      '/api/guardian/companions',
      '/api/companion',
    ]) {
      expect(allowed.has(sensitive), `${sensitive} must not be guardian-allowlisted`).toBe(false);
    }
  });

  it('routes guardian-only endpoints through dedicated access classes', () => {
    const special = routes.filter((route) => route.access.startsWith('guardian-'));
    expect(special.map((route) => `${route.method} ${route.path} ${route.access}`).sort()).toEqual([
      'GET /api/guardian/contact guardian-device',
      'GET /api/guardian/devices guardian-admin',
      'POST /api/companion guardian-companion',
      'POST /api/guardian/companions guardian-admin',
      'POST /api/guardian/devices/revoke guardian-admin',
      'POST /api/guardian/devices/rotate guardian-admin',
      'POST /api/guardian/stop guardian-system',
    ]);
    for (const route of special) expect(route.guardianAllowed).toBe(false);
  });

  it('matches methods, parameterized paths and Guardian conditions consistently', () => {
    expect(router.match('GET', '/api/state')).not.toBeNull();
    expect(router.match('DELETE', '/api/state')).toBeNull();
    const proposal = router.match('POST', '/api/proposals/req%20one/apply');
    expect(proposal?.route.path).toBe('/api/proposals/:id/apply');
    expect(proposal?.params).toEqual(['req%20one']);
    expect(router.match('POST', '/api/guardian/companions')).not.toBeNull();
    expect(createRouteTable({}).match('POST', '/api/guardian/companions')).toBeNull();
    expect(createRouteTable({ guardian: {} }).match('POST', '/api/guardian/companions')?.route.path)
      .toBe('/api/guardian/companions');
  });
});

describe('HTTP route authorization zones', () => {
  it('returns zone-specific 401/404 responses and keeps tokens separated', async () => {
    const dir = temporaryDir('vigil-route-contract-');
    const { app, info } = await startServer(dir);
    const paired = app.store.pairDevice(info.pairingCode);
    const deviceHeaders = { 'X-Device-Token': paired.deviceToken };
    const adminHeaders = { Authorization: `Bearer ${info.adminToken}` };

    expect((await fetch(info.url + '/api/health')).status).toBe(200);

    const adminNoAuth = await fetch(info.url + '/api/admin/overview');
    expect(adminNoAuth.status).toBe(401);
    expect((await fetch(info.url + '/api/admin/unknown', { headers: deviceHeaders })).status).toBe(401);
    const adminUnknown = await fetch(info.url + '/api/admin/unknown', { headers: adminHeaders });
    expect(adminUnknown.status).toBe(404);
    expect((await adminUnknown.json()).error).toBe('Admin endpoint not found');
    expect((await fetch(info.url + '/api/admin/overview', { headers: adminHeaders })).status).toBe(200);

    expect((await fetch(info.url + '/api/state')).status).toBe(401);
    expect((await fetch(info.url + '/api/state', { headers: adminHeaders })).status).toBe(401);
    expect((await fetch(info.url + '/api/unknown', { headers: deviceHeaders })).status).toBe(404);
    expect((await fetch(info.url + '/api/state', { headers: deviceHeaders })).status).toBe(200);
  });

  it('fails closed for non-allowlisted routes while Guardian mode is active', async () => {
    const dir = temporaryDir('vigil-route-guardian-');
    fs.writeFileSync(
      path.join(dir, 'guardian.json'),
      JSON.stringify({ enabled: true, dailyMinutes: 5, companionPort: 0, companionToken: 'c'.repeat(40) }),
    );
    const { app, info } = await startServer(dir);
    const paired = app.store.pairDevice(info.pairingCode);
    const deviceHeaders = { 'X-Device-Token': paired.deviceToken };
    const adminHeaders = { Authorization: `Bearer ${info.adminToken}` };

    for (const [method, route, headers] of [
      ['POST', '/api/admin/grant', adminHeaders],
      ['POST', '/api/policy/update', deviceHeaders],
      ['POST', '/api/recovery/challenge', deviceHeaders],
      ['POST', '/api/usage/grace', deviceHeaders],
      ['GET', '/api/unknown-route', deviceHeaders],
    ]) {
      const response = await fetch(info.url + route, {
        method,
        headers: { 'Content-Type': 'application/json', ...headers },
        body: method === 'GET' ? undefined : '{}',
      });
      expect(response.status, `${method} ${route}`).toBe(403);
    }

    expect((await fetch(info.url + '/api/state', { headers: deviceHeaders })).status).toBe(200);
    expect((await fetch(info.url + '/api/presets/external', { headers: deviceHeaders })).status).toBe(200);
    expect((await fetch(info.url + '/api/health')).status).toBe(200);
  });
});

describe('indexed dispatch and heartbeat persistence', () => {
  it('preserves priority, live predicates, parameters and method isolation', () => {
    let enabled = true;
    const router = createRouter([[
      { method: 'GET', path: '/x/:id', access: ACCESS.ADMIN, when: () => enabled },
      { method: 'GET', path: '/x/state', access: ACCESS.DEVICE },
      { method: 'GET', path: '/x/:fallback', access: ACCESS.PUBLIC },
      { method: 'POST', path: '/x/state', access: ACCESS.ADMIN },
    ]]);
    expect(router.match('GET', '/x/state')).toMatchObject({ route: { access: ACCESS.ADMIN }, params: ['state'] });
    enabled = false;
    expect(router.match('GET', '/x/state')).toMatchObject({ route: { access: ACCESS.DEVICE }, params: [] });
    expect(router.match('GET', '/x/a%20b').params).toEqual(['a%20b']);
    expect(router.match('POST', '/x/state').route.access).toBe(ACCESS.ADMIN);
    expect(router.match('DELETE', '/x/state')).toBeNull();
    expect(router.match('GET', '/x/state/')).toBeNull();
  });

  it('commits reports with usage once and refuses a receipt on disk failure', async () => {
    const { app, info } = await startServer(temporaryDir('vigil-heartbeat-'));
    const { store } = app;
    const { deviceToken, deviceId } = store.pairDevice(info.pairingCode);
    const at = Date.now() - 120000;
    const report = { at, until: at + 60000, id: 'SELF-12345678-1234-1234-1234-123456789abc', target: 'docs.example.org' };
    const post = (row) => fetch(info.url + '/api/heartbeat', {
      method: 'POST', headers: { 'X-Device-Token': deviceToken },
      body: JSON.stringify({ disciplineReports: [row], usageSeconds: { date: store.state.usage.date, legacySeconds: 120 } }),
    });
    const save = vi.spyOn(store, 'save');
    try {
      const res = await post(report);
      expect(res.status).toBe(200);
      expect((await res.json()).disciplineAck).toEqual([report.id]);
      expect(save).toHaveBeenCalledTimes(1);
      const disk = JSON.parse(fs.readFileSync(store.statePath, 'utf8'));
      expect(disk.usage.legacyUsedMinutes).toBe(2);
      expect(disk.disciplineReports).toEqual([{ ...report, deviceId }]);
      save.mockImplementationOnce(() => { throw new Error('disk full'); });
      const failed = await post({ ...report, until: at + 30000 });
      expect(failed.status).toBe(500);
      expect(await failed.json()).not.toHaveProperty('disciplineAck');
      expect(store.disciplineReports()).toEqual(disk.disciplineReports);
      expect((await (await post({ ...report, until: at + 30000 })).json()).disciplineAck).toEqual([report.id]);
      expect(store.disciplineReports()[0].until).toBe(at + 30000);
    } finally {
      save.mockRestore();
    }
  });
});

it('sheds excess uploads without blocking state reads and releases capacity on disconnect', async () => {
  const { app, info } = await startServer(temporaryDir('vigil-upload-'));
  expect(app.server.maxConnections).toBe(MAX_HTTP_CONNECTIONS);
  const { deviceToken } = app.store.pairDevice(info.pairingCode);
  const headers = { 'X-Device-Token': deviceToken };
  const url = info.url + '/api/heartbeat';
  const post = body => fetch(url, { method: 'POST', headers, body });
  const chunk = Buffer.alloc(1024 * 1024, 32);
  const slow = [];
  const full = Promise.withResolvers();
  let received = 0;
  app.server.on('request', req => {
    if (!req.headers['x-slow-test']) return;
    req.on('data', data => {
      received += data.length;
      if (received === MAX_HTTP_BODY_POOL_BYTES) full.resolve();
    });
  });
  try {
    for (let i = 0; i < MAX_HTTP_BODY_POOL_BYTES / chunk.length; i++) {
      const upload = request(url, { method: 'POST', headers: { ...headers, 'x-slow-test': '1' } });
      upload.on('error', err => full.reject(err));
      slow.push(upload);
      upload.write(chunk);
    }
    await full.promise;
    const denied = await post('{}');
    expect(denied.status).toBe(503);
    await denied.text();
    const state = await fetch(info.url + '/api/state', { headers });
    expect(state.status).toBe(200);
    await state.text();
  } finally {
    for (const upload of slow) upload.destroy();
  }
  await vi.waitFor(async () => {
    const retry = await post('{}');
    await retry.text();
    expect(retry.status).toBe(200);
  });
  // Test early rejection without racing a large in-flight write against Connection: close.
  // Then omit Content-Length so the server must read the actual byte over the limit.
  for (const declared of [true, false]) {
    const status = await new Promise((resolve, reject) => {
      const upload = request(url, {
        method: 'POST', agent: false,
        headers: { ...headers, ...(declared
          ? { 'Content-Length': chunk.length + 1 }
          : { 'Transfer-Encoding': 'chunked' }) },
      }, res => {
        res.on('error', reject);
        res.on('end', () => {
          resolve(res.statusCode);
          upload.destroy();
        });
        res.resume();
      });
      upload.on('error', reject);
      if (declared) upload.flushHeaders();
      else upload.end(Buffer.alloc(chunk.length + 1));
    });
    expect(status).toBe(413);
  }
}, 15000);
