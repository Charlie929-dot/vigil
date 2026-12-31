import crypto from 'node:crypto';
import { emergencyTarget, emergencyTargetLabel } from './policy.js';
import {
  applyExternalPresetToPolicy,
  loadExternalPreset,
} from './preset-loader.mjs';
import {
  createAgentLockPolicy,
  createEmptyPolicy,
  createPolicyFromPreset,
  normalizeDomainList,
  normalizeProcessName,
  normalizeTasks,
  parseClockMinutes,
} from './policy.mjs';
import { GOAL_ID_MAX_LENGTH, MAX_CHAT_TEXT_LENGTH, MAX_TASK_NAME_LENGTH, PROPOSAL_TTL_MS } from './limits.js';
import { createUniqueId, todayIsoDate } from './store.mjs';
import { sanitizePolicyPatch } from './policy-patch.mjs';
import { safeDecodeParam } from './http-helpers.mjs';
import { ACCESS } from './http-router.mjs';

export function deviceRoutes(ctx) {
  const {
    store, relayHub, guardian, options, localTrial, sendJson, readJsonBody,
    buildInlineChatContext, handleSecurityAlert, resolveIncomingProposal,
    markTargetUserMessageSeen, applyPreSignedVerdictToken,
  } = ctx;
  let lastEmergencyStartedAt = 0;
  return [
  {
    method: 'POST',
    path: '/api/guardian',
    access: ACCESS.DEVICE,
    guardianAllowed: true,
    when: () => Boolean(guardian),
    handler: async (req, res, urlObj, params, device) => {
        const input = await readJsonBody(req);
        const result = input?.action === 'overview' ? undefined : await guardian.request(input, device.id);
        return sendJson(req, res, 200, { ok: true, result, ...guardian.overview(device.id),
          snapshot: store.getClientSnapshot() });
    },
  },
  {
    method: 'GET',
    path: '/api/state',
    access: ACCESS.DEVICE,
    guardianAllowed: true,
    handler: async (req, res, urlObj, params, device) => {
        sendJson(req, res, 200, { ok: true, snapshot: store.getClientSnapshot() });
        return;
    },
  },
  {
    method: 'GET',
    path: '/api/presets/external',
    access: ACCESS.DEVICE,
    guardianAllowed: true,
    handler: async (req, res, urlObj, params, device) => {
        const ext = loadExternalPreset({ presetFile: options.presetFile });
        sendJson(req, res, 200, { ok: true, ...ext });
        return;
    },
  },
  {
    method: 'POST',
    path: '/api/heartbeat',
    access: ACCESS.DEVICE,
    guardianAllowed: true,
    handler: async (req, res, urlObj, params, device) => {
        const body = await readJsonBody(req);
        const disciplineAck = store.recordHeartbeat(device, body);
        guardian?.heartbeat(device, body);
        sendJson(req, res, 200, { ok: true, disciplineAck, snapshot: store.getClientSnapshot(body?.goalChallenge) });
        return;
    },
  },
  {
    method: 'POST',
    path: '/api/alerts',
    access: ACCESS.DEVICE,
    guardianAllowed: true,
    handler: async (req, res, urlObj, params, device) => {
        const body = await readJsonBody(req);
        const text = String(body.text || '').trim().slice(0, 400);
        if (!text) {
          sendJson(req, res, 400, { ok: false, error: '告警内容不能为空' });
          return;
        }
        const alertId = String(body.id || createUniqueId('alert')).trim().slice(0, 96);
        const result = await handleSecurityAlert(
          {
            ...body,
            type: 'alert',
            id: alertId,
            text,
            kind: String(body.kind || 'security_alert').slice(0, 64),
            deviceId: device.id,
            from: device.name || 'Desktop',
            ts: Number(body.ts || Date.now()),
          },
          { device, alreadyRelayed: false },
        );
        sendJson(req, res, 200, {
          ok: true,
          id: alertId,
          ...result,
          snapshot: store.getClientSnapshot(),
        });
        return;
    },
  },
  {
    method: 'POST',
    path: '/api/setup/initial-policy',
    access: ACCESS.DEVICE,
    handler: async (req, res, urlObj, params, device) => {
        if (
          store.state.onboardingDone &&
          (!store.clientPolicyEditable || (!localTrial && process.env.VIGIL_ALLOW_CLIENT_POLICY_EDIT !== '1'))
        ) {
          sendJson(req, res, 403, {
            ok: false,
            error: '已完成初始规则设定，当前由远程数字家长托管规则，无法直接覆盖策略',
          });
          return;
        }
        const body = await readJsonBody(req);
        if (guardian && store.state.onboardingDone) return sendJson(req, res, 403, { ok: false });
        if (body.keepExisting === true) {
          store.state.onboardingDone = true;
          store.save();
          sendJson(req, res, 200, { ok: true, snapshot: store.getClientSnapshot() });
          return;
        }
        const presetKey = String(body.presetKey || '').trim().toLowerCase();
        const isLocalCustom = presetKey === 'local_custom';
        const isAgentLock = presetKey === 'agentlock';
        const isFocusStudy = presetKey === 'focus_study' || presetKey === 'study';
        const isPresetFactory = [
          'focus_study',
          'study',
          'developer_focus',
          'developer',
          'light_blacklist',
          'blacklist',
        ].includes(presetKey);

        let base;
        if (isLocalCustom) {
          const ext = loadExternalPreset({ presetFile: options.presetFile });
          const seed = ext.mode === 'whitelist'
            ? createPolicyFromPreset('focus_study', store.state.agentName)
            : createEmptyPolicy(store.state.agentName);
          base = applyExternalPresetToPolicy(seed, ext);
        } else if (isAgentLock) {
          base = createAgentLockPolicy(store.state.agentName, body.blockedApps ?? body.agentApps);
        } else if (isPresetFactory) {
          base = createPolicyFromPreset(presetKey, store.state.agentName, {
            includeAgentGroup: body.includeAgentGroup,
            agentApps: body.agentApps,
            blockedApps: body.blockedApps,
            dailyLimitMinutes: body.dailyLimitMinutes,
            appGroupMinutes: body.appGroupMinutes,
          });
        } else {
          base = createEmptyPolicy(store.state.agentName);
        }

        if (body.mode === 'whitelist' || body.mode === 'blacklist') {
          base.mode = body.mode;
        }
        if (body.dailyLimitMinutes !== undefined && Number.isFinite(Number(body.dailyLimitMinutes))) {
          base.dailyLimitMinutes = Math.max(0, Math.min(1440, Math.round(Number(body.dailyLimitMinutes))));
        }
        if (body.curfew && typeof body.curfew === 'object') {
          const mergedCurfew = { ...base.curfew };
          if (body.curfew.enabled !== undefined) mergedCurfew.enabled = Boolean(body.curfew.enabled);
          for (const f of ['weekdayStart', 'weekendStart', 'end']) {
            if (typeof body.curfew[f] === 'string' && parseClockMinutes(body.curfew[f]) >= 0) {
              mergedCurfew[f] = body.curfew[f].trim();
            }
          }
          base.curfew = mergedCurfew;
        }
        if (Array.isArray(body.allowed) || Array.isArray(body.allowedApps)) {
          const normalizedAllowed = [
            ...new Set(
              (body.allowed ?? body.allowedApps)
                .map((a) => normalizeProcessName(a))
                .filter(Boolean),
            ),
          ];
          base.allowed =
            body.replaceAllowed === true
              ? normalizedAllowed
              : [...new Set([...(base.allowed || []), ...normalizedAllowed])];
        }
        if (Array.isArray(body.appGroups) && body.appGroups.length > 0) {
          base.appGroups = sanitizePolicyPatch(base, { appGroups: body.appGroups }).appGroups;
        } else {
          // For local_custom, honor user edits to agentApps
          if (isLocalCustom && Array.isArray(body.agentApps)) {
            const cleanAgents = [...new Set(body.agentApps.map((a) => normalizeProcessName(a)).filter(Boolean))];
            if (cleanAgents.length > 0) {
              const existingAgentGroup = base.appGroups.find((g) => g.id === 'ai-agents');
              if (existingAgentGroup) {
                existingAgentGroup.apps = cleanAgents;
              } else {
                base.appGroups.push({
                  id: 'ai-agents',
                  label: 'AI Agent 应用',
                  apps: cleanAgents,
                  start: '00:00',
                  end: '00:00',
                  minutes: 0,
                  usedMinutes: 0,
                  color: '#C85A32',
                });
              }
            } else {
              base.appGroups = base.appGroups.filter((g) => g.id !== 'ai-agents');
            }
          }
          // Apply blockedApps for focus_study, local_custom, or default custom setup
          if ((isFocusStudy || isLocalCustom || (!isAgentLock && !isPresetFactory)) && Array.isArray(body.blockedApps)) {
            const apps = Array.from(
              new Set(body.blockedApps.map((a) => normalizeProcessName(a)).filter(Boolean)),
            );
            base.patterns = apps;
            if (apps.length > 0) {
              const existingGuarded = base.appGroups.find((g) => g.id === 'guarded-apps');
              const groupMinutes = Math.max(0, Math.min(1440, Number(body.appGroupMinutes ?? 30)));
              if (existingGuarded) {
                existingGuarded.apps = apps;
                existingGuarded.minutes = groupMinutes;
              } else {
                base.appGroups.push({
                  id: 'guarded-apps',
                  label: '受控应用',
                  apps,
                  start: '00:00',
                  end: '00:00',
                  minutes: groupMinutes,
                  usedMinutes: 0,
                  color: '#C85A32',
                });
              }
            } else {
              base.appGroups = base.appGroups.filter((g) => g.id !== 'guarded-apps');
            }
          }
        }
        // Honor explicit empty arrays to allow clearing preset domains
        if (Array.isArray(body.blockedDomains)) {
          base.blockedDomains = normalizeDomainList(body.blockedDomains);
        }
        if (Array.isArray(body.allowedDomains)) {
          base.allowedDomains = normalizeDomainList(body.allowedDomains);
        }
        if (Array.isArray(body.assistantDomains) || typeof body.assistantDomains === 'string') {
          base.assistantDomains = normalizeDomainList(body.assistantDomains);
        } else if (!base.assistantDomains?.length) {
          const envAssistant = normalizeDomainList(process.env.VIGIL_ASSISTANT_DOMAINS || '');
          if (envAssistant.length) base.assistantDomains = envAssistant;
        }
        if (Array.isArray(body.tasks)) {
          base.tasks = normalizeTasks(body.tasks);
        }
        if (store.getActiveAuthority().canServerSign) {
          store.withWriteLock(() => {
            store.state.policy = base;
            store.state.onboardingDone = true;
            store.resignPolicy('完成初始规则设定', '守护规则已生效');
          });
        } else {
          // In external_pa mode, do NOT mutate unsigned store.state.policy in place; forward to PA for signing
          relayHub.deliverToAgent({
            type: 'alert',
            kind: 'initial_policy_requested',
            id: createUniqueId('init'),
            policy: base,
            text: '用户完成初次规则设定，请 Personal Agent 签发并下发策略。',
            ts: Date.now(),
          });
        }
        sendJson(req, res, 200, { ok: true, snapshot: store.getClientSnapshot() });
        return;
    },
  },
  {
    method: 'POST',
    path: '/api/policy/update',
    access: ACCESS.DEVICE,
    handler: async (req, res, urlObj, params, device) => {
        if (!store.clientPolicyEditable) {
          sendJson(req, res, 403, {
            ok: false,
            error: '当前由远程数字家长托管规则，请在「对话」中向守护者提议调整',
          });
          return;
        }
        store.assertServerCanSign();
        const body = await readJsonBody(req);
        if (!body.policy) {
          sendJson(req, res, 400, { ok: false, error: 'Missing policy' });
          return;
        }
        store.withWriteLock(() => {
          if (body.baseDigest !== undefined && body.baseDigest !== store.state.signedPolicy?.digest) {
            throw Object.assign(new Error('规则已有新版本，请同步后重新编辑'), { statusCode: 409 });
          }
          const next = sanitizePolicyPatch(store.state.policy, body.policy);
          store.resignPolicy(body.auditTitle || '更新守护规则', body.auditDetail || '', 'sign', next);
        });
        sendJson(req, res, 200, { ok: true, snapshot: store.getClientSnapshot() });
        return;
    },
  },
  {
    method: 'POST',
    path: '/api/chat',
    access: ACCESS.DEVICE,
    handler: async (req, res, urlObj, params, device) => {
        const body = await readJsonBody(req);
        const text = String(body.text || '').trim();
        if (!text) {
          sendJson(req, res, 400, { ok: false, error: '消息不能为空' });
          return;
        }
        if (text.length > MAX_CHAT_TEXT_LENGTH) {
          sendJson(req, res, 400, {
            ok: false,
            code: 'MESSAGE_TOO_LONG',
            error: `消息长度不能超过 ${MAX_CHAT_TEXT_LENGTH} 字`,
            maxLength: MAX_CHAT_TEXT_LENGTH,
          });
          return;
        }
        const now = Date.now();
        const effectiveMode = store.getEffectiveAgentMode();
        const relayAgentOnline = relayHub.isPeerOnline('agent');

        // Check PA connectivity BEFORE recording any chat message
        if (!['relay', 'mcp_inbox'].includes(effectiveMode) && !relayAgentOnline) {
          sendJson(req, res, 409, {
            ok: false,
            code: 'NO_AGENT_CONNECTED',
            error: '当前服务端尚未接入外部助手，请先连接 Relay Bridge 或 MCP。',
          });
          return;
        }

        const retryMsgId = typeof body.retryMessageId === 'string' ? body.retryMessageId.trim().slice(0, 80) : '';
        const rawId =
          typeof body.messageId === 'string' && body.messageId.trim()
            ? body.messageId.trim().slice(0, 80)
            : typeof body.id === 'string' && body.id.trim()
              ? body.id.trim().slice(0, 80)
              : '';
        const isRetry = Boolean(retryMsgId || body.retry === true);
        const lookupId = retryMsgId || rawId;

        let userMsg = null;
        if (lookupId) {
          const existing = store.state.messages.find((m) => m.id === lookupId && m.role === 'user');
          if (existing) {
            if (!isRetry) {
              sendJson(req, res, 200, {
                ok: true,
                duplicate: true,
                messageId: existing.id,
                delivery: existing.receipt || 'delivered',
                delivered: existing.receipt === 'delivered' || existing.receipt === 'seen',
                queued: existing.receipt === 'queued',
                snapshot: store.getClientSnapshot(),
              });
              return;
            }
            // Retry reuses the existing stalled user message without creating a duplicate
            userMsg = existing;
          }
        }

        const created = !userMsg;
        if (!userMsg) {
          userMsg = {
            id: lookupId || createUniqueId('u', now),
            role: 'user',
            text,
            timestamp: now,
            receipt: 'sent',
          };
          store.state.messages.push(userMsg);
        }

        // Priority 1: Live external assistant over /ws/relay or explicit relay mode.
        if (effectiveMode === 'relay' || relayAgentOnline) {
          relayHub.clearAgentTransientState();
          const outboundFrameId = isRetry
            ? `${userMsg.id}-r-${crypto.randomBytes(3).toString('hex')}`
            : userMsg.id;
          const delivery = relayHub.deliverToAgent({
            type: 'chat',
            id: outboundFrameId,
            userMessageId: userMsg.id,
            ...(isRetry ? { retry: true, retryOf: userMsg.id, retryMessageId: userMsg.id } : {}),
            text: userMsg.text,
            app: device.activeProcess || '',
            deviceId: device.id,
            deviceName: device.name,
            ts: now,
            ...buildInlineChatContext(userMsg.id),
          });
          if (delivery.error) {
            if (created) store.state.messages.pop();
            sendJson(req, res, 503, { ok: false, ...delivery });
            return;
          }
          relayHub.markSeen('agent', userMsg.id);
          if (outboundFrameId !== userMsg.id) relayHub.markSeen('agent', outboundFrameId);
          userMsg.receipt = delivery.delivered ? 'delivered' : 'queued';
          userMsg.relayChat = true;
          userMsg.relayFrameId = outboundFrameId;
          store.state.pendingChat = {
            id: `chat-${userMsg.id}`,
            userMessageId: userMsg.id,
            text: userMsg.text,
            createdAt: now,
            frameId: outboundFrameId,
            status: 'waiting',
            delivery: delivery.delivered ? 'delivered' : 'queued',
          };
          store.save();
          sendJson(req, res, 200, {
            ok: true,
            pending: true,
            messageId: userMsg.id,
            delivery: delivery.delivered ? 'delivered' : 'queued',
            delivered: delivery.delivered,
            queued: delivery.queued,
            snapshot: store.getClientSnapshot(),
          });
          return;
        }

        // Priority 2: MCP Inbox polling mode for an external assistant.
        if (effectiveMode === 'mcp_inbox') {
          userMsg.receipt = 'queued';
          userMsg.relayChat = true;
          store.state.pendingChat = {
            id: createUniqueId('chat', now),
            userMessageId: userMsg.id,
            text: userMsg.text,
            createdAt: now,
            status: 'waiting',
            delivery: 'queued',
          };
          store.save();
          sendJson(req, res, 200, { ok: true, pending: true, messageId: userMsg.id, snapshot: store.getClientSnapshot() });
          return;
        }

        store.state.messages = store.state.messages.filter((m) => m.id !== userMsg.id);
        sendJson(req, res, 409, {
          ok: false,
          code: 'NO_AGENT_CONNECTED',
          error: '当前服务端尚未接入外部助手，请先连接 Relay Bridge 或 MCP。',
        });
        return;
    },
  },
  {
    method: 'POST',
    path: '/api/proposals/:id/apply',
    access: ACCESS.DEVICE,
    handler: async (req, res, urlObj, params, device) => {
        const proposalId = safeDecodeParam(params[0]);
        const now = Date.now();
        store.expireStaleProposals(now);
        const msg = store.state.messages.find((m) => m.proposal?.id === proposalId);
        if (!msg?.proposal) {
          sendJson(req, res, 404, { ok: false, error: '提案不存在或已处理' });
          return;
        }
        const expiresAt = Number(msg.proposal.expiresAt || (Number(msg.timestamp || 0) + PROPOSAL_TTL_MS));
        if (msg.proposal.status === 'expired' || (msg.proposal.status === 'pending' && expiresAt > 0 && now > expiresAt)) {
          msg.proposal.expiresAt = expiresAt;
          msg.proposal.status = 'expired';
          store.save();
          sendJson(req, res, 410, {
            ok: false,
            code: 'PROPOSAL_EXPIRED',
            error: '提案已超过 15 分钟有效期，请重新发起对话',
            snapshot: store.getClientSnapshot(),
          });
          return;
        }
        if (msg.proposal.status !== 'pending') {
          sendJson(req, res, 404, { ok: false, error: '提案不存在或已处理', snapshot: store.getClientSnapshot() });
          return;
        }
        const auth = store.getActiveAuthority();
        if (msg.proposal.signedEnvelope) {
          const r = store.applySignedPolicyEnvelope(
            msg.proposal.signedEnvelope,
            msg.proposal.title || '应用 PA 预签名策略提案',
            msg.proposal.summary || '',
          );
          if (!r.ok) {
            sendJson(req, res, 400, { ...r, snapshot: store.getClientSnapshot() });
            return;
          }
          msg.proposal.status = 'applied';
          store.save();
          sendJson(req, res, 200, { ok: true, snapshot: store.getClientSnapshot() });
          return;
        }
        if (msg.proposal.signedToken) {
          const r = applyPreSignedVerdictToken(msg.proposal.signedToken);
          if (!r.ok) {
            sendJson(req, res, 400, { ...r, snapshot: store.getClientSnapshot() });
            return;
          }
          msg.proposal.status = 'applied';
          store.save();
          sendJson(req, res, 200, { ok: true, snapshot: store.getClientSnapshot() });
          return;
        }
        sendJson(req, res, 400, { ok: false, error: '提案缺少外部模型签名' });
        return;
    },
  },
  {
    method: 'POST',
    path: '/api/proposals/:id/dismiss',
    access: ACCESS.DEVICE,
    handler: async (req, res, urlObj, params, device) => {
        const proposalId = safeDecodeParam(params[0]);
        const msg = store.state.messages.find((m) => m.proposal?.id === proposalId);
        if (msg?.proposal && msg.proposal.status === 'pending') {
          msg.proposal.status = 'dismissed';
          store.save();
        }
        sendJson(req, res, 200, { ok: true, snapshot: store.getClientSnapshot() });
        return;
    },
  },
  {
    method: 'POST',
    path: '/api/emergency/start',
    access: ACCESS.DEVICE,
    guardianAllowed: true,
    handler: async (req, res, urlObj, params, device) => {
        const body = await readJsonBody(req);
        const now = Date.now();
        const target = emergencyTarget(body.target);
        if (!target) return sendJson(req,res,400,{ok:false,error:'请指定单个应用或网站'});
        const requestId = typeof body.requestId === 'string' && /^[A-Za-z0-9_-]{4,48}$/.test(body.requestId)
          ? body.requestId : 'EMG-' + crypto.randomUUID();
        const prior = store.state.emergency;
        if (['waiting','approved','auto_released'].includes(prior.phase)) {
          if (prior.requestId === requestId && prior.target === target)
            return sendJson(req,res,200,{ok:true,snapshot:store.getClientSnapshot()});
          return sendJson(req,res,409,{ok:false,error:'已有应急申请，请先取消'});
        }
        const startedAt = Math.max(now, lastEmergencyStartedAt + 1);
        lastEmergencyStartedAt = startedAt;
        const waitEndsAt = 0;

        store.state.emergency = {
          phase: 'waiting',
          requestId, target,
          startedAt,
          waitEndsAt,
          releaseEndsAt: 0,
          reason: String(body.reason || '遇到紧急事务需要临时解除限制').slice(0, 500),
        };
        store.state.emergencyDecisionToken = '';
        store.appendAudit('emergency', `发起紧急放行申请 · ${requestId}`, store.state.emergency.reason);
        store.save();
        try { guardian?.companions?.notifyEmergency?.(); } catch { /* event streams are best-effort */ }

        // Always alert PA via outbound relay (queued if PA offline)
        relayHub.deliverToAgent({
          type: 'alert',
          kind: 'emergency_request',
          id: `emg-${requestId}`,
          requestId, target,
          reason: store.state.emergency.reason,
          waitEndsAt,
          deviceId: device.id,
          deviceName: device.name,
          text: 'VIGIL ' + requestId + ' · ' + emergencyTargetLabel(target) + ' · ' + store.state.emergency.reason + ' | target=' + target + ' · vigil_decide_emergency: receive, then approve/deny',

          ts: now,
        });

        sendJson(req, res, 200, { ok: true, snapshot: store.getClientSnapshot() });
        return;
    },
  },
  {
    method: 'POST',
    path: '/api/emergency/cancel',
    access: ACCESS.DEVICE,
    guardianAllowed: true,
    handler: async (req, res, urlObj, params, device) => {
        const wasActive =
          store.state.emergency.phase === 'approved' ||
          store.state.emergency.phase === 'auto_released';
        const prevId = store.state.emergency.requestId;
        store.state.emergency = {
          phase: 'idle',
          requestId: '',
          startedAt: 0,
          waitEndsAt: 0,
          releaseEndsAt: 0,
          reason: '',
        };
        store.state.emergencyDecisionToken = '';
        store.appendAudit(
          'emergency',
          wasActive ? '提前结束应急放行' : '取消应急申请',
          '常规守护已恢复',
        );
        store.save();
        try { guardian?.companions?.notifyEmergency?.(); } catch { /* event streams are best-effort */ }
        if (prevId) {
          relayHub.deliverToAgent({
            type: 'alert',
            kind: 'emergency_ended',
            id: createUniqueId('emg-end'),
            requestId: prevId,
            text: `VIGIL emergency ${prevId} ${wasActive ? 'ended' : 'cancelled'} by user`,
            ts: Date.now(),
          });
        }
        sendJson(req, res, 200, { ok: true, snapshot: store.getClientSnapshot() });
        return;
    },
  },
  {
    method: 'POST',
    path: '/api/usage/grace',
    access: ACCESS.DEVICE,
    handler: async (req, res, urlObj, params, device) => {
        store.ensureTodayRollover();
        const p = store.state.policy;
        if (store.state.usage.graceUsedToday >= p.gracePerDay) {
          sendJson(req, res, 200, { ok: true, granted: false, snapshot: store.getClientSnapshot() });
          return;
        }
        store.state.usage.graceUsedToday += 1;
        store.syncUsageIntoPolicy();
        store.appendAudit(
          'grant',
          '启用 1 分钟收尾宽限',
          `今日已用 ${store.state.usage.graceUsedToday} / ${p.gracePerDay} 次`,
        );
        store.save();
        sendJson(req, res, 200, {
          ok: true,
          granted: true,
          graceMinutes: p.graceMinutes,
          graceEndsAt: Date.now() + p.graceMinutes * 60_000,
          snapshot: store.getClientSnapshot(),
        });
        return;
    },
  },
  {
    method: 'POST',
    path: '/api/focus/complete',
    access: ACCESS.DEVICE,
    guardianAllowed: true,
    handler: async (req, res, urlObj, params, device) => {
        const body = await readJsonBody(req);
        const mins = Math.max(1, Math.min(240, Number(body.minutes || 25)));
        const taskName = String(body.taskName || '深度专注').trim().slice(0, MAX_TASK_NAME_LENGTH) || '深度专注';
        let goalIds;
        if (body.goalIds !== undefined) {
          if (!Array.isArray(body.goalIds) || body.goalIds.length > 32) {
            sendJson(req, res, 400, { ok: false, error: 'goalIds 格式无效或超过上限' });
            return;
          }
          const clean = new Set();
          for (const item of body.goalIds) {
            if (typeof item !== 'string' || !item.length || item.length > GOAL_ID_MAX_LENGTH || !/^[A-Za-z0-9:_-]+$/.test(item)) {
              sendJson(req, res, 400, { ok: false, error: 'goalIds 包含非法编号' });
              return;
            }
            clean.add(item);
          }
          if (clean.size > 0) goalIds = [...clean];
        }
        const now = Date.now();
        store.state.usage.sessions.push({
          id: createUniqueId('sess', now),
          date: store.state.usage?.date || todayIsoDate(now),
          minutes: mins,
          taskName,
          completedAt: now,
          ...(goalIds ? { goalIds } : {}),
        });
        store.appendAudit('focus', `完成 ${mins} 分钟专注`, `目标：${taskName}`);
        store.save();
        sendJson(req, res, 200, { ok: true, snapshot: store.getClientSnapshot() });
        return;
    },
  },
  {
    method: 'POST',
    path: '/api/recovery/challenge',
    access: ACCESS.DEVICE,
    handler: async (req, res, urlObj, params, device) => {
        store.startRecoveryChallenge();
        sendJson(req, res, 200, { ok: true, snapshot: store.getClientSnapshot() });
        return;
    },
  },
  {
    method: 'POST',
    path: '/api/recovery/inspect',
    access: ACCESS.DEVICE,
    handler: async (req, res, urlObj, params, device) => {
        const body = await readJsonBody(req);
        const updated = store.inspectRecoveryPackage(body.packageText);
        if (!updated) {
          sendJson(req, res, 400, {
            ok: false,
            error: '接续包格式或自签名验证无效，请使用新 PA 生成的 handover1 包',
          });
          return;
        }
        sendJson(req, res, 200, { ok: true, snapshot: store.getClientSnapshot() });
        return;
    },
  },
  {
    method: 'POST',
    path: '/api/recovery/confirm',
    access: ACCESS.DEVICE,
    handler: async (req, res, urlObj, params, device) => {
        const body = await readJsonBody(req);
        const result = store.confirmRecovery72h(body.tail);
        if (!result.ok) {
          sendJson(req, res, 400, { ok: false, error: result.error });
          return;
        }
        sendJson(req, res, 200, { ok: true, snapshot: store.getClientSnapshot() });
        return;
    },
  },
  {
    method: 'POST',
    path: '/api/recovery/veto',
    access: ACCESS.DEVICE,
    handler: async (req, res, urlObj, params, device) => {
        const body = await readJsonBody(req);
        const r = store.vetoOrCancelRecovery(true, body.token || '', { allowServerSign: false });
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
    path: '/api/recovery/cancel',
    access: ACCESS.DEVICE,
    handler: async (req, res, urlObj, params, device) => {
        store.vetoOrCancelRecovery(false);
        sendJson(req, res, 200, { ok: true, snapshot: store.getClientSnapshot() });
        return;
    },
  },
  ];
}
