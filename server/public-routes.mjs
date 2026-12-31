import { guardianStatus } from './status.js';
import { proof } from './service-control.mjs';
import {
  VIGIL_CAPABILITIES,
  VIGIL_PROTOCOL_VERSION,
  VIGIL_VERSION,
} from './version.mjs';
import { CATALOG_REVISION } from './assistant-discovery.mjs';
import { ACCESS } from './http-router.mjs';

export function publicRoutes(ctx) {
  const {
    store, relayHub, localTrial, background, boot, relayTcpPort,
    pairLimiter, sendJson, readJsonBody,
    isAllowedCorsOrigin, extraCorsOrigins, corsOpts,
  } = ctx;
  const guardian = ctx.guardian;

  const healthHandler = async (req, res, urlObj) => {
    const auth = store.getActiveAuthority();
    const presence = relayHub.getPresenceSnapshot();
    const signature = store.verifyCurrentPolicySignature();
    const effectiveMode = store.getEffectiveAgentMode();
    const brainStatus = guardianStatus({
      mode: effectiveMode,
      relayOnline: presence.agentOnline,
    });
    sendJson(req, res, 200, {
      ok: true,
      service: 'vigil-digital-parent',
      runtime: localTrial || background ? { boot, background,
        proof: proof(store.state.adminToken, 'status:' + urlObj.searchParams.get('challenge') + ':' + boot + ':' + background),
      } : undefined,
      version: VIGIL_VERSION,
      protocolVersion: VIGIL_PROTOCOL_VERSION,
      catalogRevision: CATALOG_REVISION,
      capabilities: [...VIGIL_CAPABILITIES],
      agentName: store.state.agentName,
      fingerprint: auth.fingerprint,
      authorityMode: auth.mode,
      canServerSign: auth.canServerSign,
      localTrial,
      signature,
      relay: {
        wsPath: '/ws/relay',
        tcpPort: relayTcpPort || undefined,
        agentOnline: presence.agentOnline,
        agentCount: presence.agentCount,
        humanOnline: presence.humanOnline,
      },
      agentBrain: {
        mode: effectiveMode,
        localGuardian: Boolean(guardian),
        online: Boolean(guardian) || brainStatus.online,
        relayOnline: presence.agentOnline,
      },
    });
  };

  return [
    {
      method: 'GET',
      path: '/health',
      access: ACCESS.PUBLIC,
      guardianAllowed: true,
      handler: healthHandler,
    },
    {
      method: 'GET',
      path: '/api/health',
      access: ACCESS.PUBLIC,
      guardianAllowed: true,
      handler: healthHandler,
    },
    {
      method: 'POST',
      path: '/api/pair',
      access: ACCESS.PUBLIC,
      guardianAllowed: true,
      handler: async (req, res) => {
        const contentType = String(req.headers['content-type'] || '').toLowerCase();
        if (!contentType.startsWith('application/json')) {
          sendJson(req, res, 415, { ok: false, error: '配对请求必须使用 application/json' });
          return;
        }
        const origin = req.headers.origin;
        if (typeof origin === 'string' && origin.trim()) {
          const allowed = typeof isAllowedCorsOrigin === 'function'
            ? isAllowedCorsOrigin(origin, extraCorsOrigins, corsOpts)
            : false;
          if (!allowed) {
            sendJson(req, res, 403, { ok: false, error: '不允许的请求来源' });
            return;
          }
        }
        const attempt = pairLimiter.begin(req);
        if (attempt.limited) {
          sendJson(req, res, attempt.status, attempt.payload, attempt.headers);
          return;
        }
        const now = attempt.now;

        const body = await readJsonBody(req);
        if (store.state.pairing?.invalidated) {
          sendJson(req, res, 401, {
            ok: false,
            code: 'PAIRING_CODE_INVALIDATED',
            error: '当前配对码已因多次失败而作废，请管理员重新生成配对码',
          });
          return;
        }

        const paired = store.pairDevice(body.code, body.deviceName, body.platform);
        if (!paired) {
          const failure = pairLimiter.recordFailure(attempt, now);
          if (failure.lockedOut) {
            store.invalidatePairingCode(`连续 ${failure.consecutivePairFailures} 次配对失败，当前 6 位配对码已自动作废`);
            sendJson(req, res, 401, {
              ok: false,
              code: 'PAIRING_CODE_INVALIDATED',
              error: '连续配对失败过多，当前配对码已自动作废，请重新生成配对码',
            });
            return;
          }

          sendJson(req, res, 401, { ok: false, error: '配对码不正确或已过期，请核对后重试' });
          return;
        }

        pairLimiter.recordSuccess(attempt);
        sendJson(req, res, 200, {
          ok: true,
          deviceId: paired.deviceId,
          deviceToken: paired.deviceToken,
          snapshot: store.getClientSnapshot(),
        });
      },
    },
  ];
}
