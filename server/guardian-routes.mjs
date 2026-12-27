import { readCompanionBody } from './goal-inbox.mjs';
import { proof } from './service-control.mjs';
import { timingSafeMatch } from './relay.mjs';
import { ACCESS } from './http-router.mjs';

export function guardianRoutes(ctx) {
  const {
    store, guardian, background, boot, options, relayHub,
    authenticateAdminToken, getBearerToken, sendJson, readJsonBody,
  } = ctx;
  const localAdminAuthorized = (req) =>
    authenticateAdminToken(getBearerToken(req)) && Boolean(store.authenticateDevice(req.headers['x-device-token']));

  return [
    {
      method: 'GET',
      path: '/api/guardian/devices',
      access: ACCESS.GUARDIAN_ADMIN,
      when: () => Boolean(guardian),
      handler: async (req, res) => {
        if (!localAdminAuthorized(req)) {
          sendJson(req, res, 403, { ok: false, error: '仅限本机管理' });
          return;
        }
        sendJson(req, res, 200, { ok: true, devices: store.listDevices() });
      },
    },
    {
      method: 'POST',
      path: '/api/guardian/devices/revoke',
      access: ACCESS.GUARDIAN_ADMIN,
      when: () => Boolean(guardian),
      handler: async (req, res) => {
        if (!localAdminAuthorized(req)) {
          sendJson(req, res, 403, { ok: false, error: '仅限本机管理' });
          return;
        }
        const body = await readJsonBody(req);
        const r = store.withWriteLock(() => store.revokeDevice(body.deviceId));
        if (!r.ok) {
          sendJson(req, res, 404, r);
          return;
        }
        relayHub?.disconnectHuman?.(r.deviceId);
        sendJson(req, res, 200, { ok: true, ...r, devices: store.listDevices() });
      },
    },
    {
      method: 'POST',
      path: '/api/guardian/devices/rotate',
      access: ACCESS.GUARDIAN_ADMIN,
      when: () => Boolean(guardian),
      handler: async (req, res) => {
        if (!localAdminAuthorized(req)) {
          sendJson(req, res, 403, { ok: false, error: '仅限本机管理' });
          return;
        }
        const body = await readJsonBody(req);
        const r = store.withWriteLock(() => store.rotateDeviceToken(body.deviceId));
        if (!r.ok) {
          sendJson(req, res, 404, r);
          return;
        }
        relayHub?.disconnectHuman?.(r.deviceId);
        sendJson(req, res, 200, { ok: true, deviceId: r.deviceId, deviceToken: r.deviceToken, devices: store.listDevices() });
      },
    },
    {
      method: 'GET',
      path: '/api/guardian/contact',
      access: ACCESS.GUARDIAN_DEVICE,
      when: () => Boolean(guardian),
      handler: async (req, res) => {
        const deviceToken = req.headers['x-device-token'] || getBearerToken(req);
        if (!store.authenticateDevice(deviceToken)) {
          sendJson(req, res, 401, { ok: false, error: '设备未配对或令牌无效' }, { 'Cache-Control': 'no-store' });
          return;
        }
        sendJson(req, res, 200, {
          ok: true,
          disciplineToken: store.state.disciplineToken || '',
          disciplineRevocations: store.state.disciplineRevocations || [],
        }, { 'Cache-Control': 'no-store' });
      },
    },
    {
      method: 'POST',
      path: '/api/guardian/stop',
      access: ACCESS.GUARDIAN_SYSTEM,
      when: () => Boolean(guardian),
      handler: async (req, res) => {
        if (
          background &&
          options.shutdown &&
          timingSafeMatch(getBearerToken(req), proof(store.state.adminToken, 'stop:' + boot))
        ) {
          guardian.freeze();
          res.once('finish', options.shutdown);
          sendJson(req, res, 200, { ok: true });
          return;
        }
        sendJson(req, res, 403, { ok: false, error: 'Guardian 模式禁止直接授权' });
      },
    },
    {
      method: 'POST',
      path: '/api/companion',
      access: ACCESS.GUARDIAN_COMPANION,
      when: () => Boolean(guardian),
      handler: async (req, res) => {
        if (req.headers.origin) {
          sendJson(req, res, 401, { ok: false, error: '无效的请求来源' }, { 'Cache-Control': 'no-store' });
          return;
        }
        const result = await guardian.companions.dispatch(await readCompanionBody(req), getBearerToken(req), true);
        sendJson(req, res, 200, { ok: true, result }, { 'Cache-Control': 'no-store' });
      },
    },
    {
      method: 'POST',
      path: '/api/guardian/companions',
      access: ACCESS.GUARDIAN_ADMIN,
      when: () => Boolean(guardian),
      handler: async (req, res) => {
        const device = store.authenticateDevice(req.headers['x-device-token']);
        if (!authenticateAdminToken(getBearerToken(req)) || !device) {
          sendJson(req, res, 403, { ok: false, error: '仅限本机管理' });
          return;
        }
        res.setHeader('Cache-Control', 'no-store');
        const input = await readJsonBody(req);
        if (res.destroyed) return;
        const result = await guardian.companions.manage(input, device.id, res);
        if (!res.destroyed && result !== undefined) sendJson(req, res, 200, { ok: true, ...result });
      },
    },
  ];
}
