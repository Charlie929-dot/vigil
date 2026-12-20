import type { GuardianIdentity } from './crypto';
import { computeFocusStats } from '../../server/status';
import type { InitialPolicyPayload } from './client';
import type { GuardianProposal, TempGrant, VerifiedServerSnapshot } from '../types';
import { createEmptyPolicy, createPolicyFromPreset, normalizeDomainList, extractHostname, normalizeProcessName, normalizeTasks } from './policy';

// Local preview only. Remote proposals are always applied by the server.
export function applyPreviewProposal(current: VerifiedServerSnapshot, proposal: GuardianProposal) {
  const { action, signature } = proposal;
  const now = Date.now();
  if (action.type === 'group_grant') {
    current.activeGrant = {
      id: `gr-${now}`,
      groupId: action.groupId,
      extraMinutes: action.extraMinutes,
      allowOutsideHours: action.allowOutsideHours,
      issuedAt: now,
      usedSeconds: 0,
      configDigest: current.signedPolicy.digest,
      signature,
    };
  } else if (action.type === 'edit_group') {
    current.policy.appGroups = current.policy.appGroups.map((g) =>
      g.id === action.groupId
        ? {
            ...g,
            minutes: action.after.minutes,
            start: action.after.start || g.start,
            end: action.after.end || g.end,
          }
        : g,
    );
    current.activeGrant = null;
  } else if (action.type === 'allow_domain') {
    const host = extractHostname(action.domain) || action.domain;
    current.policy.blockedDomains = current.policy.blockedDomains.filter((d) => d !== host);
    if (!current.policy.allowedDomains.includes(host)) current.policy.allowedDomains.push(host);
  } else if (action.type === 'allow_app') {
    const proc = normalizeProcessName(action.processName);
    current.policy.patterns = current.policy.patterns.filter((p) => normalizeProcessName(p) !== proc);
    current.policy.appGroups = current.policy.appGroups.map((g) => ({
      ...g,
      apps: g.apps.filter((a) => normalizeProcessName(a) !== proc),
    }));
    if (proc && !current.policy.allowed.includes(proc)) current.policy.allowed.push(proc);
  } else if (action.type === 'set_curfew') {
    current.policy.curfew = {
      enabled: action.enabled,
      weekdayStart: action.weekdayStart,
      weekendStart: action.weekendStart,
      end: action.end,
    };
  } else if (action.type === 'legacy_unlock') {
    current.legacyUnlocked = true;
    current.legacyUnlockUntil = now + action.minutes * 60_000;
  } else if (action.type === 'temp_grant') {
    const cleanTargets = Array.from(
      new Set(
        (action.targets || [])
          .map((t) =>
            action.kind === 'domain'
              ? extractHostname(t) || t.trim().toLowerCase()
              : normalizeProcessName(t),
          )
          .filter(Boolean),
      ),
    );
    if (cleanTargets.length > 0) {
      const mins = Math.max(1, Math.min(1440, Math.round(Number(action.minutes || 15))));
      const nextGrant: TempGrant = {
        id: `tg-${now.toString(36)}`,
        kind: action.kind,
        targets: cleanTargets,
        expiresAt: now + mins * 60_000,
        token: '',
        signature,
      };
      const live = (current.tempGrants || []).filter((g) => g.expiresAt > now);
      current.tempGrants = [...live, nextGrant];
    }
  } else if (action.type === 'bonus_grant') {
    const mins = Math.max(1, Math.min(1440, Math.round(Number(action.extraMinutes || 15))));
    current.bonusGrant = {
      id: `bg-${now.toString(36)}`,
      extraMinutes: mins,
      reason: (action.reason || '').trim().slice(0, 80),
      issuedAt: now,
      usedSeconds: 0,
      token: '',
      signature,
    };
  } else if (action.type === 'set_tasks') {
    current.policy.tasks = normalizeTasks(action.tasks);
  } else if (action.type === 'revoke_grant') {
    const scope = action.grantId ? `id:${action.grantId}` : action.scope || 'temp';
    if (scope === 'all' || scope === 'groups') current.activeGrant = null;
    if (scope === 'all' || scope === 'bonus') current.bonusGrant = null;
    if (scope === 'all' || scope === 'legacy') {
      current.legacyUnlocked = false;
      current.legacyUnlockUntil = 0;
    }
    if (scope === 'all' || scope === 'temp') {
      current.tempGrants = [];
    } else if (scope.startsWith('id:')) {
      const targetId = scope.slice(3);
      current.tempGrants = (current.tempGrants || []).filter((g) => g.id !== targetId);
      if (current.activeGrant?.id === targetId) current.activeGrant = null;
      if (current.bonusGrant?.id === targetId) current.bonusGrant = null;
    }
    if (scope === 'all') {
      current.curfewPassActive = false;
      current.curfewPassUntil = 0;
    }
  }
  proposal.status = 'applied';
  current.auditLog.unshift({
    id: `aud-${now}`,
    timestamp: now,
    kind: 'grant',
    title: `已应用 · ${proposal.title}`,
    detail: proposal.summary,
    signaturePreview: (signature || '').slice(0, 28),
  });
}

export function setupPreviewPolicy(current: VerifiedServerSnapshot, payload: InitialPolicyPayload) {
  const presetKey = payload.presetKey || 'focus_study';
  const base = createPolicyFromPreset(presetKey, current.agentName, {
    assistantDomains: payload.assistantDomains,
    allowedDomains: payload.allowedDomains,
    blockedDomains: payload.blockedDomains,
    blockedApps: payload.blockedApps,
    agentApps: payload.agentApps,
    includeAgentGroup: payload.includeAgentGroup,
    dailyLimitMinutes: payload.dailyLimitMinutes,
  });
  if (presetKey === 'local_custom') {
    base.presetName = '本地自定义预设';
    base.mode = 'whitelist';
  }
  if (payload.dailyLimitMinutes !== undefined && Number.isFinite(Number(payload.dailyLimitMinutes))) {
    base.dailyLimitMinutes = Math.max(0, Math.min(1440, Math.round(Number(payload.dailyLimitMinutes))));
  }
  if (payload.curfew) base.curfew = { ...base.curfew, ...payload.curfew };
  if (payload.replaceAllowed === true && Array.isArray(payload.allowedApps)) {
    base.allowed = Array.from(
      new Set(payload.allowedApps.map((a) => normalizeProcessName(a)).filter(Boolean)),
    );
  } else if (payload.allowedApps?.length) {
    base.allowed = Array.from(
      new Set([...base.allowed, ...payload.allowedApps.map((a) => normalizeProcessName(a)).filter(Boolean)]),
    );
  }
  if (Array.isArray(payload.blockedDomains)) {
    base.blockedDomains = normalizeDomainList(payload.blockedDomains);
  }
  if (Array.isArray(payload.allowedDomains)) {
    base.allowedDomains = normalizeDomainList(payload.allowedDomains);
  }
  if (Array.isArray(payload.assistantDomains)) {
    base.assistantDomains = normalizeDomainList(payload.assistantDomains);
  }
  // Preserve user-selected controlled apps for focus_study and local_custom presets
  const extraControlled = Array.from(
    new Set(
      (presetKey === 'local_custom'
        ? (payload.agentApps ?? payload.blockedApps ?? [])
        : presetKey === 'focus_study'
          ? (payload.blockedApps ?? [])
          : []
      )
        .map((a) => normalizeProcessName(a))
        .filter(Boolean),
    ),
  );
  if (extraControlled.length > 0 && base.appGroups.length === 0) {
    const controlledSet = new Set(extraControlled);
    base.allowed = base.allowed.filter((a) => !controlledSet.has(normalizeProcessName(a)));
    base.patterns = extraControlled;
    base.appGroups.push({
      id: presetKey === 'local_custom' ? 'ai-agents' : 'guarded-apps',
      label: presetKey === 'local_custom' ? '自定义管控应用' : '受控应用',
      apps: extraControlled,
      start: '00:00',
      end: '00:00',
      minutes: presetKey === 'local_custom' ? 0 : 30,
      usedMinutes: 0,
      color: '#C85A32',
    });
  }
  current.policy = base;
  current.onboardingDone = true;
  current.auditLog.unshift({
    id: `aud-${Date.now()}`,
    timestamp: Date.now(),
    kind: 'sign',
    title: '完成初始规则设定',
    detail: `已应用「${base.presetName}」预设`,
  });
}

export function createPreviewSnapshot(id: Pick<GuardianIdentity, 'fingerprint' | 'publicKeyPem'>): VerifiedServerSnapshot {
  const policy = createEmptyPolicy();
  const now = Date.now();
  return {
    serverVersion: '2.2.0',
    serverFingerprint: id.fingerprint,
    serverPublicKeyPem: id.publicKeyPem,
    authorityMode: 'server',
    agentName: policy.agentName,
    onboardingDone: false,
    policy,
    signedPolicy: {
      payload: '',
      digest: '',
      signature: '',
      fingerprint: id.fingerprint,
      signedAt: now,
      revision: 1,
      verified: true,
    },
    activeGrant: null,
    legacyUnlocked: false,
    legacyUnlockUntil: 0,
    emergency: {
      phase: 'idle',
      requestId: '',
      startedAt: 0,
      waitEndsAt: 0,
      releaseEndsAt: 0,
      reason: '',
    },
    messages: [],
    auditLog: [
      {
        id: `aud-${now}`,
        timestamp: now,
        kind: 'sign',
        title: '本地环境已初始化',
        detail: '已生成守护密钥，规则与对话为空白初始状态',
      },
    ],
    recovery: {
      step: 'idle',
      challenge: '',
      candidateFingerprint: '',
      packageText: '',
      policyDigest: '',
      unlocksAt: 0,
      history: [],
    },
    sessions: [],
    stats: computeFocusStats([], new Date(now).toLocaleDateString('sv-SE')),
    devices: [],
    pendingChat: null,
    agentBrain: {
      mode: 'unconfigured',
      webhookConfigured: false,
      webhookUrlMasked: '',
      llmConfigured: false,
    },
  };
}
