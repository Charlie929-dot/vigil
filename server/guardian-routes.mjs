import { readCompanionBody } from './goal-inbox.mjs';
import { proof } from './service-control.mjs';
import { timingSafeMatch } from './relay.mjs';
import { ACCESS } from './http-router.mjs';

export function guardianRoutes(ctx) {
  const {
    store, guardian, background, boot, options,
    authenticateAdminToken, getBearerToken, sendJson, readJsonBody,
  } = ctx;

  return [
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
        if (!authenticateAdminToken(getBearerToken(req)) || !store.authenticateDevice(req.headers['x-device-token'])) {
          sendJson(req, res, 403, { ok: false, error: '仅限本机管理' });
          return;
        }
        res.setHeader('Cache-Control', 'no-store');
        sendJson(req, res, 200, { ok: true, ...await guardian.companions.manage(await readJsonBody(req)) });
      },
    },
  ];
}
