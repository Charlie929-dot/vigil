import { loadExternalPreset } from './preset-loader.mjs';
import { createUniqueId } from './store.mjs';
import { sanitizePolicyPatch } from './policy-patch.mjs';
import { extractHostname } from './policy.mjs';
import {
  VIGIL_CAPABILITIES,
  VIGIL_PROTOCOL_VERSION,
  VIGIL_VERSION,
  evaluateComponentVersion,
} from './version.mjs';
import { safeDecodeParam } from './http-helpers.mjs';
import { ACCESS } from './http-router.mjs';
import { MAX_CHAT_TEXT_LENGTH, MAX_MESSAGE_ID_LENGTH } from './limits.js';

export function adminRoutes(ctx) {
  const {
    store, relayHub, options, localTrial, sendJson, readJsonBody,
    resolveCallbackBaseUrl, resolveIncomingProposal, markTargetUserMessageSeen,
    buildRecentAuditContext, recoverableChats, resetPairRateLimiter,
  } = ctx;
  return [
  {
    method: 'GET',
    path: '/api/admin/presets/external',
    access: ACCESS.ADMIN,
    handler: async (req, res, urlObj, params, device) => {
          const ext = loadExternalPreset({ presetFile: options.presetFile });
          sendJson(req, res, 200, { ok: true, ...ext });
          return;
    },
  },
  {
    method: 'GET',
    path: '/api/admin/overview',
    access: ACCESS.ADMIN,
    handler: async (req, res, urlObj, params, device) => {
          const presence = relayHub.getPresenceSnapshot();
          const outdatedBridge = (presence.agents || []).find(
            (a) => !Number.isFinite(Number(a?.protocolVersion)) || Number(a.protocolVersion) < VIGIL_PROTOCOL_VERSION,
          );
          const refAgent = outdatedBridge || (presence.agents || [])[0] || null;
          const versionCheck = evaluateComponentVersion({
            serverUrl: resolveCallbackBaseUrl(req),
            serverVersion: VIGIL_VERSION,
            serverProtocolVersion: VIGIL_PROTOCOL_VERSION,
            serverCapabilities: VIGIL_CAPABILITIES,
            bridgeVersion: refAgent?.bridgeVersion || '',
            bridgeProtocolVersion: refAgent ? refAgent.protocolVersion || 0 : null,
            expectedProtocolVersion: VIGIL_PROTOCOL_VERSION,
          });
          sendJson(req, res, 200, {
            ok: true,
            localTrial,
            telemetryFreshness: store.getTelemetryFreshness(),
            relayPresence: presence,
            versionCheck,
            snapshot: store.getClientSnapshot(),
          });
          return;
    },
  },
  {
    method: 'POST',
    path: '/api/admin/authority',
    access: ACCESS.ADMIN,
    handler: async (req, res, urlObj, params, device) => {
          const body = await readJsonBody(req);
          const r = store.configureExternalAuthority({
            publicKeyPem: body.publicKeyPem,
            agentName: body.agentName,
            initialSignedEnvelope: body.initialSignedEnvelope,
          });
          if (!r.ok) {
            sendJson(req, res, 400, r);
            return;
          }
          sendJson(req, res, 200, { ok: true, fingerprint: r.fingerprint, snapshot: store.getClientSnapshot() });
          return;
    },
  },
  {
    method: 'POST',
    path: '/api/admin/profile',
    access: ACCESS.ADMIN,
    handler: async (req, res, urlObj, params, device) => {
          const body = await readJsonBody(req);
          const nextName = String(body.agentName || '').trim().slice(0, 48);
          if (!nextName) {
            sendJson(req, res, 400, { ok: false, error: 'agentName 不能为空' });
            return;
          }
          store.setAgentName(nextName);
          relayHub.broadcastToHumans({
            type: 'presence',
            role: 'agent',
            online: relayHub.isPeerOnline('agent'),
            agentName: store.state.agentName,
            presence: relayHub.getPresenceSnapshot(),
            ts: Date.now(),
          });
          sendJson(req, res, 200, {
            ok: true,
            agentName: store.state.agentName,
            snapshot: store.getClientSnapshot(),
          });
          return;
    },
  },
  {
    method: 'POST',
    path: '/api/admin/signed-envelope',
    access: ACCESS.ADMIN,
    handler: async (req, res, urlObj, params, device) => {
          const body = await readJsonBody(req);
          const r = store.applySignedPolicyEnvelope(body.envelope, body.auditTitle, body.auditDetail);
          if (!r.ok) {
            sendJson(req, res, 400, r);
            return;
          }
          sendJson(req, res, 200, { ok: true, ...r, snapshot: store.getClientSnapshot() });
          return;
    },
  },
  {
    method: 'POST',
    path: '/api/admin/signed-grant',
    access: ACCESS.ADMIN,
    handler: async (req, res, urlObj, params, device) => {
          const body = await readJsonBody(req);
          const r = store.applySignedGrantToken(body.token);
          if (!r.ok) {
            sendJson(req, res, 400, r);
            return;
          }
          sendJson(req, res, 200, { ok: true, grant: r.grant, snapshot: store.getClientSnapshot() });
          return;
    },
  },
  {
    method: 'POST',
    path: '/api/admin/discipline',
    access: ACCESS.ADMIN,
    handler: async (req, res, urlObj, params, device) => {
          const pulse = store.disciplinePulse(await readJsonBody(req));
          return sendJson(req,res,200,{ok:true,...pulse});
    },
  },
  {
    method: 'POST',
    path: '/api/admin/signed-emergency',
    access: ACCESS.ADMIN,
    handler: async (req, res, urlObj, params, device) => {
          const body = await readJsonBody(req);
          const r = store.applySignedEmergencyVerdict(body.token);
          if (!r.ok) {
            sendJson(req, res, 400, r);
            return;
          }
          sendJson(req, res, 200, { ok: true, verdict: r.verdict, snapshot: store.getClientSnapshot() });
          return;
    },
  },
  {
    method: 'POST',
    path: '/api/admin/signed-curfew-pass',
    access: ACCESS.ADMIN,
    handler: async (req, res, urlObj, params, device) => {
          const body = await readJsonBody(req);
          const r = store.applySignedCurfewPass(body.token);
          if (!r.ok) {
            sendJson(req, res, 400, r);
            return;
          }
          sendJson(req, res, 200, { ok: true, expiresAt: r.expiresAt, snapshot: store.getClientSnapshot() });
          return;
    },
  },
  {
    method: 'POST',
    path: '/api/admin/signed-quit',
    access: ACCESS.ADMIN,
    handler: async (req, res, urlObj, params, device) => {
          const body = await readJsonBody(req);
          const r = store.applySignedQuitPass(body.token);
          if (!r.ok) {
            sendJson(req, res, 400, r);
            return;
          }
          sendJson(req, res, 200, { ok: true, expiresAt: r.expiresAt, token: r.token, snapshot: store.getClientSnapshot() });
          return;
    },
  },
  {
    method: 'POST',
    path: '/api/admin/temp-grant',
    access: ACCESS.ADMIN,
    handler: async (req, res, urlObj, params, device) => {
          const body = await readJsonBody(req);
          const r = body.token
            ? store.applySignedTempGrant(body.token)
            : store.issueServerTempGrant({
                kind: body.kind,
                targets: body.targets,
                minutes: body.minutes || 30,
                bypassCurfew: Boolean(body.bypassCurfew),
              });
          if (!r.ok) {
            sendJson(req, res, 400, r);
            return;
          }
          sendJson(req, res, 200, { ok: true, grant: r.grant, snapshot: store.getClientSnapshot() });
          return;
    },
  },
  {
    method: 'POST',
    path: '/api/admin/bonus-grant',
    access: ACCESS.ADMIN,
    handler: async (req, res, urlObj, params, device) => {
          const body = await readJsonBody(req);
          const r = body.token
            ? store.applySignedBonusGrant(body.token)
            : store.issueServerBonusGrant({
                extraMinutes: body.extraMinutes ?? body.minutes ?? 30,
                reason: body.reason || '',
              });
          if (!r.ok) {
            sendJson(req, res, 400, r);
            return;
          }
          sendJson(req, res, 200, { ok: true, grant: r.grant, snapshot: store.getClientSnapshot() });
          return;
    },
  },
  {
    method: 'POST',
    path: '/api/admin/revoke',
    access: ACCESS.ADMIN,
    handler: async (req, res, urlObj, params, device) => {
          const body = await readJsonBody(req);
          const scope = body.grantId ? `id:${body.grantId}` : (body.scope || 'all');
          const r = body.token
            ? store.applySignedRevoke(body.token)
            : store.issueServerRevoke(scope);
          if (!r.ok) {
            sendJson(req, res, 400, r);
            return;
          }
          sendJson(req, res, 200, { ok: true, scope: r.scope, snapshot: store.getClientSnapshot() });
          return;
    },
  },
  {
    method: 'POST',
    path: '/api/admin/move-to-group',
    access: ACCESS.ADMIN,
    handler: async (req, res, urlObj, params, device) => {
          const body = await readJsonBody(req);
          const apps = Array.isArray(body.apps) ? body.apps : body.app ? [body.app] : [];
          const r = store.withWriteLock(() =>
            store.moveAppsToGroup({ apps, groupId: body.groupId ?? body.group }),
          );
          if (!r.ok) {
            sendJson(req, res, 400, r);
            return;
          }
          sendJson(req, res, 200, { ...r, snapshot: store.getClientSnapshot() });
          return;
    },
  },
  {
    method: 'POST',
    path: '/api/admin/tasks',
    access: ACCESS.ADMIN,
    handler: async (req, res, urlObj, params, device) => {
          const body = await readJsonBody(req);
          const r = store.withWriteLock(() => store.setPolicyTasks(body.tasks));
          if (!r.ok) {
            sendJson(req, res, 400, r);
            return;
          }
          sendJson(req, res, 200, { ...r, snapshot: store.getClientSnapshot() });
          return;
    },
  },
  {
    method: 'GET',
    path: '/api/admin/chat-history',
    access: ACCESS.ADMIN,
    handler: async (req, res, urlObj, params, device) => {
          const limit = Math.max(1, Math.min(200, Number(urlObj.searchParams.get('limit') || 20) || 20));
          const includeActivity = urlObj.searchParams.get('includeActivity') === '1'
            || urlObj.searchParams.get('includeActivity') === 'true';
          const list = (store.state.messages || []).filter((m) => includeActivity || m.role !== 'activity');
          sendJson(req, res, 200, {
            ok: true,
            total: list.length,
            messages: list.slice(-limit),
          });
          return;
    },
  },
  {
    method: 'POST',
    path: '/api/admin/signed-recovery-veto',
    access: ACCESS.ADMIN,
    handler: async (req, res, urlObj, params, device) => {
          const body = await readJsonBody(req);
          const r = store.vetoOrCancelRecovery(true, body.token || '', { allowServerSign: true });
          if (!r.ok) {
            sendJson(req, res, 400, r);
            return;
          }
          sendJson(req, res, 200, { ok: true, recovery: r.recovery, snapshot: store.getClientSnapshot() });
          return;
    },
  },
  {
    method: 'POST',
    path: '/api/admin/pairing-code',
    access: ACCESS.ADMIN,
    handler: async (req, res, urlObj, params, device) => {
          resetPairRateLimiter();
          const pairing = store.ensureValidPairingCode(true);
          sendJson(req, res, 200, { ok: true, pairing });
          return;
    },
  },
  {
    method: 'POST',
    path: '/api/admin/policy',
    access: ACCESS.ADMIN,
    handler: async (req, res, urlObj, params, device) => {
          store.assertServerCanSign();
          const body = await readJsonBody(req);
          store.withWriteLock(() => {
            const next = sanitizePolicyPatch(store.state.policy, body);
            store.state.policy = next;
            store.state.activeGrant = null;
            store.resignPolicy('Personal Agent 更新了守护策略', `版本 #${store.state.revision + 1}`);
          });
          sendJson(req, res, 200, { ok: true, snapshot: store.getClientSnapshot() });
          return;
    },
  },
  {
    method: 'POST',
    path: '/api/admin/domain',
    access: ACCESS.ADMIN,
    handler: async (req, res, urlObj, params, device) => {
          store.assertServerCanSign();
          const body = await readJsonBody(req);
          const domain = extractHostname(body.domain);
          if (!domain) {
            sendJson(req, res, 400, { ok: false, error: '无效域名' });
            return;
          }
          let result;
          try {
            result = store.applyDomainAction({
              domain,
              action: body.action,
              minutes: body.minutes,
              durationMinutes: body.durationMinutes,
              durationSeconds: body.durationSeconds,
              reason: body.reason,
              notifyOnExpire: body.notifyOnExpire,
            });
          } catch (err) {
            sendJson(req, res, 400, {
              ok: false,
              error: err instanceof Error ? err.message : '域名操作失败',
            });
            return;
          }
          relayHub.broadcastToHumans({ type: 'policy_updated', ts: Date.now() });
          sendJson(req, res, 200, {
            ok: true,
            ...(result?.tempDomainBlock ? { tempDomainBlock: result.tempDomainBlock } : {}),
            snapshot: store.getClientSnapshot(),
          });
          return;
    },
  },
  {
    method: 'POST',
    path: '/api/admin/grant',
    access: ACCESS.ADMIN,
    handler: async (req, res, urlObj, params, device) => {
          const body = await readJsonBody(req);
          if (body.token) {
            const r = store.applySignedGrantToken(body.token);
            if (!r.ok) {
              sendJson(req, res, 400, r);
              return;
            }
            sendJson(req, res, 200, { ok: true, grant: r.grant, snapshot: store.getClientSnapshot() });
            return;
          }
          const groupId = String(body.groupId || store.state.policy.appGroups[0]?.id || 'games');
          const extraMinutes = Math.max(5, Math.min(180, Number(body.extraMinutes || 15)));
          const allowOutsideHours = Boolean(body.allowOutsideHours);
          const grant = store.issueServerGrant({ groupId, extraMinutes, allowOutsideHours });
          const now = Date.now();
          const groupObj = (store.state.policy.appGroups || []).find((g) => g.id === groupId);
          const groupLabel = groupObj?.label || groupId;
          store.appendAudit('grant', `数字家长签发临时加时 · ${groupLabel}`, `+${extraMinutes} 分钟`, grant.signature.slice(0, 28));
          let autoMsg = null;
          if (!body.suppressAutoMessage) {
            autoMsg = {
              id: createUniqueId('g-adm', now),
              role: 'guardian',
              text: `我刚给你签发了「${groupLabel}」+${extraMinutes} 分钟的临时使用时间（按实际使用扣减，剩余时间可跨天），用完记得回来继续哦。`,
              timestamp: now,
              receipt: 'signed',
              systemNotice: true,
            };
            store.state.messages.push(autoMsg);
          }
          store.save();
          relayHub.broadcastToHumans({ type: 'verdict', kind: 'group_grant', token: grant.token, ts: now });
          if (autoMsg) {
            relayHub.deliverToHuman({
              type: 'reply',
              id: autoMsg.id,
              text: autoMsg.text,
              message: autoMsg,
              clearPending: false,
              systemNotice: true,
              agentName: store.state.agentName,
              ts: now,
            });
          }
          sendJson(req, res, 200, { ok: true, grant, snapshot: store.getClientSnapshot() });
          return;
    },
  },
  {
    method: 'POST',
    path: '/api/admin/curfew-pass',
    access: ACCESS.ADMIN,
    handler: async (req, res, urlObj, params, device) => {
          const body = await readJsonBody(req);
          const r = body.token
            ? store.applySignedCurfewPass(body.token)
            : store.issueServerCurfewPass(body.minutes || 30);
          if (!r.ok) {
            sendJson(req, res, 400, r);
            return;
          }
          relayHub.broadcastToHumans({ type: 'policy_updated', ts: Date.now() });
          sendJson(req, res, 200, { ok: true, ...r, snapshot: store.getClientSnapshot() });
          return;
    },
  },
  {
    method: 'POST',
    path: '/api/admin/quit-pass',
    access: ACCESS.ADMIN,
    handler: async (req, res, urlObj, params, device) => {
          const body = await readJsonBody(req);
          const r = body.token
            ? store.applySignedQuitPass(body.token)
            : store.issueServerQuitPass(body.minutes || 10);
          if (!r.ok) {
            sendJson(req, res, 400, r);
            return;
          }
          relayHub.broadcastToHumans({ type: 'policy_updated', ts: Date.now() });
          sendJson(req, res, 200, { ok: true, ...r, snapshot: store.getClientSnapshot() });
          return;
    },
  },
  {
    method: 'POST',
    path: '/api/admin/emergency/:id/decide',
    access: ACCESS.ADMIN,
    handler: async (req, res, urlObj, params, device) => {
          const body = await readJsonBody(req);
          const reqId = safeDecodeParam(params[0]);
          if (body.token) {
            const r = store.applySignedEmergencyVerdict(body.token);
            if (!r.ok) {
              sendJson(req, res, 400, r);
              return;
            }
            sendJson(req, res, 200, { ok: true, verdict: r.verdict, snapshot: store.getClientSnapshot() });
            return;
          }
          if (store.state.emergency.requestId !== reqId || store.state.emergency.phase !== 'waiting') {
            sendJson(req, res, 404, { ok: false, error: '未找到对应应急请求' });
            return;
          }
          if (!['receive','deny','approve'].includes(body.decision) || (body.target && body.target !== store.state.emergency.target))
            return sendJson(req,res,400,{ok:false,error:'无效的应急决定或目标'});
          const r = store.issueServerEmergencyVerdict({
            requestId: reqId,
            decision: body.decision,
            minutes: body.minutes,
          });
          if (!r.ok) {
            sendJson(req, res, 400, r);
            return;
          }
          sendJson(req, res, 200, { ok: true, verdict: r.verdict, snapshot: store.getClientSnapshot() });
          return;
    },
  },
  {
    method: 'GET',
    path: '/api/admin/inbox',
    access: ACCESS.ADMIN,
    handler: async (req, res, urlObj, params, device) => {
          store.expireTempDomainBlocks(Date.now());
          const { recentAudit, activeTempDomainBlocks } = buildRecentAuditContext(Date.now());
          const snap = store.getClientSnapshot();
          sendJson(req, res, 200, {
            ok: true,
            serverVersion: snap.serverVersion,
            serverProtocolVersion: snap.serverProtocolVersion,
            serverCapabilities: snap.serverCapabilities,
            pendingChat: store.state.pendingChat,
            unansweredMessages: recoverableChats().map(({ id, text, timestamp }) => ({ id, text, ts: timestamp })),
            emergency: store.state.emergency,
            disciplineDigest: store.state.signedPolicy.digest,
            disciplineReports: store.disciplineReports(),
            recentMessages: store.state.messages.slice(-20),
            recentAudit,
            tempDomainBlocks: activeTempDomainBlocks,
            stats: store.computeStats(),
            telemetryFreshness: store.getTelemetryFreshness(),
            relayPresence: relayHub.getPresenceSnapshot(),
            devices: snap.devices,
          });
          return;
    },
  },
  {
    method: 'GET',
    path: '/api/admin/presence',
    access: ACCESS.ADMIN,
    handler: async (req, res, urlObj, params, device) => {
          sendJson(req, res, 200, { ok: true, presence: relayHub.getPresenceSnapshot() });
          return;
    },
  },
  {
    method: 'POST',
    path: '/api/admin/presence',
    access: ACCESS.ADMIN,
    handler: async (req, res, urlObj, params, device) => {
          const body = await readJsonBody(req);
          const kind = String(body.kind || '');
          if (kind === 'typing') {
            relayHub.liveAgentPresence.typingAt = Date.now();
            relayHub.broadcastToHumans({ type: 'typing', agentName: store.state.agentName, ts: Date.now() });
          } else if (kind === 'activity') {
            relayHub.liveAgentPresence.activity = String(body.text || '').slice(0, 120);
            relayHub.liveAgentPresence.activityAt = Date.now();
            relayHub.broadcastToHumans({
              type: 'activity',
              text: relayHub.liveAgentPresence.activity,
              agentName: store.state.agentName,
              ts: Date.now(),
            });
          } else if (kind === 'seen') {
            const refId = String(body.messageId || '');
            const target = refId
              ? store.state.messages.find((m) => m.id === refId && m.role === 'user')
              : [...store.state.messages].reverse().find((m) => m.role === 'user');
            if (target) {
              target.receipt = 'seen';
              store.save();
            }
            relayHub.broadcastToHumans({
              type: 'seen',
              id: target?.id || refId,
              agentName: store.state.agentName,
              ts: Date.now(),
            });
          }
          sendJson(req, res, 200, { ok: true });
          return;
    },
  },
  {
    method: 'POST',
    path: '/api/admin/reply',
    access: ACCESS.ADMIN,
    handler: async (req, res, urlObj, params, device) => {
          const body = await readJsonBody(req);
          const text = String(body.text || '').trim();
          if (!text) {
            sendJson(req, res, 400, { ok: false, error: '回复内容不能为空' });
            return;
          }
          if (text.length > MAX_CHAT_TEXT_LENGTH) {
            sendJson(req, res, 400, { ok: false, error: `回复长度不能超过 ${MAX_CHAT_TEXT_LENGTH} 字` });
            return;
          }
          const now = Date.now();
          const replyToRaw = String(body.replyTo || body.reply_to || '').trim();
          if (replyToRaw.length > MAX_MESSAGE_ID_LENGTH) {
            sendJson(req, res, 400, { ok: false, error: '回复目标编号过长' });
            return;
          }
          const replyTo = replyToRaw || undefined;
          // MCP retries over HTTP if the relay ACK is lost.
          const replyId = /^pa-[a-f0-9-]{36}$/.test(body.replyId || '') ? body.replyId : undefined;
          const existing = replyId && store.state.messages.find((m) => m.id === replyId);
          if (existing) {
            if (existing.role !== 'guardian' || existing.text !== text || existing.replyTo !== replyTo) {
              sendJson(req, res, 409, { ok: false, error: 'Reply ID conflict' });
              return;
            }
            sendJson(req, res, 200, { ok: true, duplicate: true, reply: existing });
            return;
          }
          // Keep duplicate check and append in one synchronous section (no await between).
          const proposal = resolveIncomingProposal(body.proposal, body.signedProposal, now);
          const replyMsg = {
            id: replyId || createUniqueId('g-adm', now),
            role: 'guardian',
            text,
            timestamp: now,
            ...(replyTo ? { replyTo } : {}),
            receipt: proposal ? 'signed' : undefined,
            proposal,
          };
          const seenIds = markTargetUserMessageSeen(replyTo);
          store.state.messages.push(replyMsg);
          store.clearPendingChatForReply(replyTo);
          relayHub.clearAgentTransientState();
          store.save();
          if (replyId) relayHub.markSeen('human', replyId);
          if (seenIds.length > 0) {
            relayHub.broadcastToHumans({
              type: 'seen',
              id: seenIds[0],
              ids: seenIds,
              agentName: store.state.agentName,
              ts: now,
            });
          }
          relayHub.deliverToHuman({
            type: 'reply',
            id: replyMsg.id,
            ...(replyTo ? { replyTo } : {}),
            ...(seenIds.length > 0 ? { seenIds } : {}),
            text: replyMsg.text,
            message: replyMsg,
            agentName: store.state.agentName,
            ts: replyMsg.timestamp,
          });
          sendJson(req, res, 200, { ok: true, reply: replyMsg, snapshot: store.getClientSnapshot() });
          return;
    },
  },
  {
    method: 'POST',
    path: '/api/admin/app',
    access: ACCESS.ADMIN,
    handler: async (req, res, urlObj, params, device) => {
          const body = await readJsonBody(req);
          const r = store.withWriteLock(() =>
            store.manageAppRule({
              action: body.action,
              processName: body.processName ?? body.app,
              groupId: body.groupId,
            }),
          );
          if (!r.ok) {
            sendJson(req, res, 400, r);
            return;
          }
          relayHub.broadcastToHumans({ type: 'policy_updated', ts: Date.now() });
          sendJson(req, res, 200, { ok: true, snapshot: store.getClientSnapshot() });
          return;
    },
  },
  {
    method: 'POST',
    path: '/api/admin/group-edit/preview',
    access: ACCESS.ADMIN,
    handler: async (req, res, urlObj, params, device) => {
          const body = await readJsonBody(req);
          const r = store.previewGroupEdit(body.groupId, body);
          if (!r.ok) {
            sendJson(req, res, 400, r);
            return;
          }
          sendJson(req, res, 200, r);
          return;
    },
  },
  {
    method: 'POST',
    path: '/api/admin/group-edit/commit',
    access: ACCESS.ADMIN,
    handler: async (req, res, urlObj, params, device) => {
          const body = await readJsonBody(req);
          const r = store.commitGroupEdit(body.groupId, body, body.ticket);
          if (!r.ok) {
            sendJson(req, res, r.code || 400, r);
            return;
          }
          relayHub.broadcastToHumans({ type: 'policy_updated', ts: Date.now() });
          sendJson(req, res, 200, { ...r, snapshot: store.getClientSnapshot() });
          return;
    },
  },
  {
    method: 'POST',
    path: '/api/admin/group',
    access: ACCESS.ADMIN,
    handler: async (req, res, urlObj, params, device) => {
          const body = await readJsonBody(req);
          const r = store.withWriteLock(() => store.updateGroupRule(body.groupId, body));
          if (!r.ok) {
            sendJson(req, res, 400, r);
            return;
          }
          sendJson(req, res, 200, { ok: true, snapshot: store.getClientSnapshot() });
          return;
    },
  },
  {
    method: 'POST',
    path: '/api/admin/message',
    access: ACCESS.ADMIN,
    handler: async (req, res, urlObj, params, device) => {
          const body = await readJsonBody(req);
          const text = String(body.text || '').trim();
          if (!text) {
            sendJson(req, res, 400, { ok: false, error: '消息不能为空' });
            return;
          }
          if (text.length > MAX_CHAT_TEXT_LENGTH) {
            sendJson(req, res, 400, { ok: false, error: `消息长度不能超过 ${MAX_CHAT_TEXT_LENGTH} 字` });
            return;
          }
          const now = Date.now();
          const shouldClearPending = body.clearPending === true;
          const msg = {
            id: createUniqueId('g-push', now),
            role: 'guardian',
            text,
            timestamp: now,
            ...(!shouldClearPending ? { proactive: true } : {}),
          };
          store.state.messages.push(msg);
          if (shouldClearPending) {
            store.state.pendingChat = null;
          }
          store.save();
          relayHub.deliverToHuman({
            type: 'reply',
            id: msg.id,
            text: msg.text,
            message: msg,
            ...(!shouldClearPending ? { clearPending: false, proactive: true } : {}),
            agentName: store.state.agentName,
            ts: msg.timestamp,
          });
          sendJson(req, res, 200, { ok: true, snapshot: store.getClientSnapshot() });
          return;
    },
  },
  {
    method: 'GET',
    path: '/api/admin/devices',
    access: ACCESS.ADMIN,
    handler: async (req, res) => {
          sendJson(req, res, 200, { ok: true, devices: store.listDevices() });
          return;
    },
  },
  {
    method: 'POST',
    path: '/api/admin/devices/revoke',
    access: ACCESS.ADMIN,
    handler: async (req, res) => {
          const body = await readJsonBody(req);
          const r = store.withWriteLock(() => store.revokeDevice(body.deviceId));
          if (!r.ok) {
            sendJson(req, res, 404, r);
            return;
          }
          relayHub.disconnectHuman?.(r.deviceId);
          sendJson(req, res, 200, { ok: true, ...r, devices: store.listDevices() });
          return;
    },
  },
  {
    method: 'POST',
    path: '/api/admin/devices/rotate',
    access: ACCESS.ADMIN,
    handler: async (req, res) => {
          const body = await readJsonBody(req);
          const r = store.withWriteLock(() => store.rotateDeviceToken(body.deviceId));
          if (!r.ok) {
            sendJson(req, res, 404, r);
            return;
          }
          relayHub.disconnectHuman?.(r.deviceId);
          sendJson(req, res, 200, { ok: true, deviceId: r.deviceId, deviceToken: r.deviceToken, devices: store.listDevices() });
          return;
    },
  },
  {
    method: 'POST',
    path: '/api/admin/lock-now',
    access: ACCESS.ADMIN,
    handler: async (req, res, urlObj, params, device) => {
          store.assertServerCanSign();
          const body = await readJsonBody(req);
          const scope = body.grantId ? `id:${body.grantId}` : String(body.scope || 'all');
          if (scope !== 'all') {
            const r = store.issueServerRevoke(scope);
            if (!r.ok) {
              sendJson(req, res, 400, r);
              return;
            }
            sendJson(req, res, 200, { ok: true, scope: r.scope, snapshot: store.getClientSnapshot() });
            return;
          }
          let emergencyReset = false;
          store.withWriteLock(() => {
            store.state.activeGrant = null;
            store.state.bonusGrant = null;
            store.state.tempGrants = [];
            store.clearGoalExpectationCredentials?.();
            store._revokeTimedPasses();
            store.clearDisciplinePreauth();
            if (store.state.emergency.phase !== 'idle') {
              store.state.emergency = {
                phase: 'idle',
                requestId: '',
                startedAt: 0,
                waitEndsAt: 0,
                releaseEndsAt: 0,
                reason: '',
              };
              store.state.emergencyDecisionToken = '';
              emergencyReset = true;
            }
            store.resignPolicy(
              '数字家长立即收紧守护',
              String(body.reason || '已收回所有临时放行并恢复常规规则'),
            );
          });
          if (emergencyReset) {
            try { store.onEmergencyChange?.(); } catch { /* event streams are best-effort */ }
          }
          const revokeToken = store.issueServerRevoke('all');
          sendJson(req, res, 200, { ok: true, scope: revokeToken.scope || 'all', snapshot: store.getClientSnapshot() });
          return;
    },
  },
  ];
}
