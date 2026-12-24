import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createVigilServer } from './index.mjs';
import { ACCESS, guardianAllowedPaths } from './http-router.mjs';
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
