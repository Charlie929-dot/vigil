import type {
  DesktopRuntimeStatus,
  ExternalLocalPreset,
  FocusSessionRecord,
  LlmTestResult,
  PolicyConfig,
  PublicLlmConfig,
  RuntimeHealthStatus,
  SaveLlmConfigInput,
  VerifiedServerSnapshot,
  VisibleWindowInfo,
} from '../types';
import {
  createRecoveryChallenge,
  generateGuardianIdentity,
  type GuardianIdentity,
  sha256Hex,
  signPayload,
  verifyHandoverPackage,
  verifyServerEnvelope,
} from './crypto';
import { createEmptyPolicy, createPolicyFromPreset, extractHostname, normalizeProcessName } from './policy';

const WEB_SESSION_KEY = 'vigil-web-session-v2';

interface WebSessionStore {
  mode: 'unconfigured' | 'local' | 'remote';
  serverUrl: string;
  deviceToken: string;
  serverPublicKeyPem: string;
  privacyMode?: boolean;
  llmConfig?: PublicLlmConfig;
  snapshot: VerifiedServerSnapshot | null;
}

function loadWebSession(): WebSessionStore {
  try {
    const raw = localStorage.getItem(WEB_SESSION_KEY);
    if (raw) return JSON.parse(raw) as WebSessionStore;
  } catch {
    // ignore
  }
  return {
    mode: 'unconfigured',
    serverUrl: 'http://127.0.0.1:47820',
    deviceToken: '',
    serverPublicKeyPem: '',
    snapshot: null,
  };
}

function saveWebSession(data: WebSessionStore): void {
  try {
    localStorage.setItem(WEB_SESSION_KEY, JSON.stringify(data));
  } catch {
    // ignore
  }
}

function todayIsoDate(): string {
  return new Date().toLocaleDateString('sv-SE');
}

function computeStatsFromSessions(sessions: FocusSessionRecord[], emergencyPhase?: string) {
  const today = todayIsoDate();
  const todaySessions = sessions.filter((s) => s.date === today);
  const todayFocusMinutes = todaySessions.reduce((acc, s) => acc + s.minutes, 0);
  const todayRounds = todaySessions.length;

  let streakDays = 0;
  for (let i = 0; i < 30; i++) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const iso = d.toLocaleDateString('sv-SE');
    if (sessions.some((s) => s.date === iso)) streakDays++;
    else break;
  }

  const focusBonus = Math.min(22, Math.round(todayFocusMinutes * 0.3));
  const streakBonus = Math.min(8, streakDays);
  const penalty = emergencyPhase === 'auto_released' ? 8 : 0;
  return {
    todayFocusMinutes,
    todayRounds,
    streakDays,
    trustScore: Math.max(25, Math.min(100, 70 + focusBonus + streakBonus - penalty)),
    blockedAttemptsToday: 0,
  };
}

export interface InitialPolicyPayload {
  presetKey?: string;
  keepExisting?: boolean;
  curfew?: Partial<PolicyConfig['curfew']>;
  allowedApps?: string[];
  replaceAllowed?: boolean;
  blockedApps?: string[];
  agentApps?: string[];
  includeAgentGroup?: boolean;
  dailyLimitMinutes?: number;
  blockedDomains?: string[];
  allowedDomains?: string[];
  assistantDomains?: string[];
}

export interface VigilClient {
  isDesktop: boolean;
  getRuntimeStatus(): Promise<DesktopRuntimeStatus>;
  getSnapshot(): Promise<VerifiedServerSnapshot | null>;
  connectLocalTrial(): Promise<VerifiedServerSnapshot>;
  pairRemoteServer(serverUrl: string, pairingCode: string): Promise<VerifiedServerSnapshot>;
  setupInitialPolicy(payload: InitialPolicyPayload): Promise<VerifiedServerSnapshot>;
  updatePolicy(policy: PolicyConfig, auditTitle?: string, auditDetail?: string): Promise<VerifiedServerSnapshot>;
  sendChat(text: string): Promise<VerifiedServerSnapshot>;
  applyProposal(id: string): Promise<VerifiedServerSnapshot>;
  dismissProposal(id: string): Promise<VerifiedServerSnapshot>;
  startEmergency(reason: string): Promise<VerifiedServerSnapshot>;
  cancelEmergency(): Promise<VerifiedServerSnapshot>;
  completeFocusRound(minutes: number, taskName: string): Promise<VerifiedServerSnapshot>;
  recoveryAction(action: 'challenge' | 'inspect' | 'confirm' | 'veto' | 'cancel', payload?: unknown): Promise<VerifiedServerSnapshot>;
  listVisibleWindows(): Promise<VisibleWindowInfo[]>;
  resetLocalState(): Promise<void>;
  setLaunchOnBoot(enabled: boolean): Promise<DesktopRuntimeStatus>;
  getPrivacyMode(): Promise<boolean>;
  setPrivacyMode(enabled: boolean): Promise<DesktopRuntimeStatus>;
  getLlmConfig(): Promise<PublicLlmConfig | null>;
  saveLlmConfig(input: SaveLlmConfigInput): Promise<PublicLlmConfig>;
  testLlmConnection(draft?: { baseUrl?: string; apiKey?: string; model?: string }): Promise<LlmTestResult>;
  getBridgeToken(): Promise<string>;
  copyBridgeToken(): Promise<{ ok: boolean; tokenPreview: string }>;
  getExternalPreset(): Promise<ExternalLocalPreset>;
  getHealthStatus(): Promise<RuntimeHealthStatus>;
  restartWatcher(): Promise<RuntimeHealthStatus>;
  openExtensionFolder(): Promise<void>;
  copyText(text: string): Promise<void>;
}

class WebVigilClient implements VigilClient {
  public isDesktop = false;
  private store: WebSessionStore;
  private localIdentity: GuardianIdentity | null = null;
  private revision = 1;

  constructor() {
    this.store = loadWebSession();
  }

  private async ensureIdentity(): Promise<GuardianIdentity> {
    if (!this.localIdentity) {
      this.localIdentity = await generateGuardianIdentity();
    }
    return this.localIdentity;
  }

  private async signLocalPolicy(snap: VerifiedServerSnapshot): Promise<VerifiedServerSnapshot> {
    const id = await this.ensureIdentity();
    this.revision += 1;
    const payload = JSON.stringify({ revision: this.revision, policy: snap.policy });
    const env = await signPayload(id, payload);
    const updated: VerifiedServerSnapshot = {
      ...snap,
      serverFingerprint: id.fingerprint,
      serverPublicKeyPem: id.publicKeyPem,
      signedPolicy: {
        ...env,
        revision: this.revision,
      },
      stats: computeStatsFromSessions(snap.sessions, snap.emergency?.phase),
    };
    this.store.snapshot = updated;
    saveWebSession(this.store);
    return updated;
  }

  private async remoteFetch(apiPath: string, method = 'GET', body?: unknown): Promise<VerifiedServerSnapshot> {
    const base = this.store.serverUrl.replace(/\/$/, '');
    const res = await fetch(`${base}${apiPath}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'X-Device-Token': this.store.deviceToken,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await res.json();
    if (!res.ok || !data?.ok) {
      throw new Error(data?.error || '服务端请求失败');
    }
    const snap = data.snapshot as VerifiedServerSnapshot;
    const serverRuntimePolicy = snap.policy;
    const serverUsage = snap.usage;
    const ok = await verifyServerEnvelope(
      this.store.serverPublicKeyPem || snap.serverPublicKeyPem,
      snap.signedPolicy.payload,
      snap.signedPolicy.signature,
    );
    if (!ok) throw new Error('服务端签名校验失败');
    try {
      const decoded = JSON.parse(snap.signedPolicy.payload) as { revision: number; policy: PolicyConfig };
      if (decoded?.policy) {
        const verifiedPolicy = structuredClone(decoded.policy);
        if (snap.agentName && snap.agentName.trim()) {
          verifiedPolicy.agentName = snap.agentName.trim();
        }
        const today = todayIsoDate();
        if (serverUsage && serverUsage.date === today) {
          verifiedPolicy.graceUsedToday = serverUsage.graceUsedToday;
          verifiedPolicy.legacyUsedMinutes = serverUsage.legacyUsedMinutes;
          verifiedPolicy.appGroups = verifiedPolicy.appGroups.map((g) => ({
            ...g,
            usedMinutes: Number(serverUsage.groupUsed?.[g.id] ?? g.usedMinutes ?? 0),
          }));
        } else if (serverRuntimePolicy) {
          verifiedPolicy.graceUsedToday = serverRuntimePolicy.graceUsedToday;
          verifiedPolicy.legacyUsedMinutes = serverRuntimePolicy.legacyUsedMinutes;
          verifiedPolicy.appGroups = verifiedPolicy.appGroups.map((g, idx) => ({
            ...g,
            usedMinutes: Number(
              serverRuntimePolicy.appGroups?.find((sg) => sg.id === g.id)?.usedMinutes ??
                serverRuntimePolicy.appGroups?.[idx]?.usedMinutes ??
                g.usedMinutes ??
                0,
            ),
          }));
        }
        snap.policy = verifiedPolicy;
      }
    } catch {
      // keep snapshot policy if payload was not JSON
    }
    snap.signedPolicy.verified = true;
    this.store.snapshot = snap;
    saveWebSession(this.store);
    return snap;
  }

  async getRuntimeStatus(): Promise<DesktopRuntimeStatus> {
    const snap = this.store.snapshot;
    return {
      isDesktop: false,
      connectionMode: this.store.mode,
      serverUrl: this.store.serverUrl,
      paired: Boolean(snap),
      serverOnline: Boolean(snap),
      relayConnected: Boolean(snap?.relayPresence?.agentOnline),
      agentOnline: Boolean(snap?.agentBrain?.relayOnline || snap?.relayPresence?.agentOnline),
      agentTyping: Boolean(snap?.agentBrain?.agentTyping || snap?.relayPresence?.agentTyping),
      agentActivity: snap?.agentBrain?.agentActivity || snap?.relayPresence?.agentActivity || '',
      authorityMode: snap?.authorityMode || snap?.agentBrain?.authorityMode || 'server',
      dpapiProtected: false,
      signatureValid: true,
      watcherReady: false,
      extensionConnected: false,
      launchOnBoot: false,
      privacyMode: Boolean(this.store.privacyMode),
      hasBridgeToken: false,
      llmConfigured: Boolean(this.store.llmConfig?.baseUrl && this.store.llmConfig?.model),
      guardianTrack: this.store.llmConfig?.mode || 'llm',
      activeProcess: '',
      activeWindowTitle: '',
      extensionPath: 'extension/',
    };
  }

  async getSnapshot(): Promise<VerifiedServerSnapshot | null> {
    if (this.store.mode === 'remote' && this.store.deviceToken) {
      try {
        return await this.remoteFetch('/api/state', 'GET');
      } catch {
        return this.store.snapshot;
      }
    }
    return this.store.snapshot;
  }

  async connectLocalTrial(): Promise<VerifiedServerSnapshot> {
    const id = await this.ensureIdentity();
    const policy = createEmptyPolicy();
    const now = Date.now();
    const snap: VerifiedServerSnapshot = {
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
      stats: computeStatsFromSessions([]),
      devices: [],
      pendingChat: null,
      agentBrain: {
        mode: 'unconfigured',
        webhookConfigured: false,
        webhookUrlMasked: '',
        llmConfigured: false,
      },
    };
    this.store.mode = 'local';
    this.store.serverUrl = 'http://127.0.0.1:47820';
    return this.signLocalPolicy(snap);
  }

  async pairRemoteServer(serverUrl: string, pairingCode: string): Promise<VerifiedServerSnapshot> {
    const cleanUrl = serverUrl.trim().replace(/\/$/, '');
    const res = await fetch(`${cleanUrl}/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: pairingCode.trim(), deviceName: 'Web Browser', platform: 'web' }),
    });
    const data = await res.json();
    if (!res.ok || !data?.ok) {
      throw new Error(data?.error || '配对失败');
    }
    const snap = data.snapshot as VerifiedServerSnapshot;
    const valid = await verifyServerEnvelope(
      snap.serverPublicKeyPem,
      snap.signedPolicy.payload,
      snap.signedPolicy.signature,
    );
    if (!valid) throw new Error('服务器公钥签名校验失败');
    this.store = {
      mode: 'remote',
      serverUrl: cleanUrl,
      deviceToken: data.deviceToken,
      serverPublicKeyPem: snap.serverPublicKeyPem,
      snapshot: snap,
    };
    saveWebSession(this.store);
    return snap;
  }

  async setupInitialPolicy(payload: InitialPolicyPayload): Promise<VerifiedServerSnapshot> {
    if (this.store.mode === 'remote') {
      return this.remoteFetch('/api/setup/initial-policy', 'POST', payload);
    }
    const current = this.store.snapshot ?? (await this.connectLocalTrial());
    if (payload.keepExisting) return current;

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
    current.policy = base;
    current.onboardingDone = true;
    current.auditLog.unshift({
      id: `aud-${Date.now()}`,
      timestamp: Date.now(),
      kind: 'sign',
      title: '完成初始规则设定',
      detail: `已应用「${base.presetName}」预设`,
    });
    return this.signLocalPolicy(current);
  }

  async updatePolicy(policy: PolicyConfig, auditTitle?: string, auditDetail?: string): Promise<VerifiedServerSnapshot> {
    if (this.store.mode === 'remote') {
      return this.remoteFetch('/api/policy/update', 'POST', { policy, auditTitle, auditDetail });
    }
    const current = this.store.snapshot!;
    current.policy = policy;
    current.activeGrant = null;
    current.auditLog.unshift({
      id: `aud-${Date.now()}`,
      timestamp: Date.now(),
      kind: 'sign',
      title: auditTitle || '更新守护规则',
      detail: auditDetail || '',
    });
    return this.signLocalPolicy(current);
  }

  async sendChat(text: string): Promise<VerifiedServerSnapshot> {
    if (this.store.mode === 'remote') {
      return this.remoteFetch('/api/chat', 'POST', { text });
    }
    throw new Error('当前处于浏览器本地预览且未连接 Personal Agent，请先接入服务器与 PA');
  }

  async applyProposal(id: string): Promise<VerifiedServerSnapshot> {
    if (this.store.mode === 'remote') {
      return this.remoteFetch(`/api/proposals/${encodeURIComponent(id)}/apply`, 'POST', {});
    }
    const current = this.store.snapshot!;
    const msg = current.messages.find((m) => m.proposal?.id === id);
    if (!msg?.proposal || msg.proposal.status !== 'pending') return current;
    const { action, signature } = msg.proposal;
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
        g.id === action.groupId ? { ...g, minutes: action.after.minutes } : g,
      );
      current.activeGrant = null;
    } else if (action.type === 'allow_domain') {
      const host = extractHostname(action.domain) || action.domain;
      current.policy.blockedDomains = current.policy.blockedDomains.filter((d) => d !== host);
      if (!current.policy.allowedDomains.includes(host)) current.policy.allowedDomains.push(host);
    } else if (action.type === 'allow_app') {
      const proc = action.processName.toLowerCase();
      current.policy.patterns = current.policy.patterns.filter((p) => p.toLowerCase() !== proc);
      current.policy.appGroups = current.policy.appGroups.map((g) => ({
        ...g,
        apps: g.apps.filter((a) => a.toLowerCase() !== proc),
      }));
      if (!current.policy.allowed.includes(proc)) current.policy.allowed.push(proc);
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
    }
    msg.proposal.status = 'applied';
    current.auditLog.unshift({
      id: `aud-${now}`,
      timestamp: now,
      kind: 'grant',
      title: `已应用 · ${msg.proposal.title}`,
      detail: msg.proposal.summary,
      signaturePreview: signature.slice(0, 28),
    });
    return this.signLocalPolicy(current);
  }

  async dismissProposal(id: string): Promise<VerifiedServerSnapshot> {
    if (this.store.mode === 'remote') {
      return this.remoteFetch(`/api/proposals/${encodeURIComponent(id)}/dismiss`, 'POST', {});
    }
    const current = this.store.snapshot!;
    current.messages = current.messages.map((m) =>
      m.proposal?.id === id ? { ...m, proposal: { ...m.proposal, status: 'dismissed' } } : m,
    );
    saveWebSession(this.store);
    return { ...current };
  }

  async startEmergency(reason: string): Promise<VerifiedServerSnapshot> {
    if (this.store.mode === 'remote') {
      return this.remoteFetch('/api/emergency/start', 'POST', { reason });
    }
    const current = this.store.snapshot!;
    const now = Date.now();
    current.emergency = {
      phase: 'waiting',
      requestId: `EMG-${Math.floor(now / 1000).toString(36).toUpperCase()}`,
      startedAt: now,
      waitEndsAt: now + 60_000,
      releaseEndsAt: 0,
      reason,
    };
    current.auditLog.unshift({
      id: `aud-${now}`,
      timestamp: now,
      kind: 'emergency',
      title: '发起紧急放行申请',
      detail: '60 秒后若未收到数字家长否决将自动放行 30 分钟',
    });
    saveWebSession(this.store);
    return { ...current };
  }

  async cancelEmergency(): Promise<VerifiedServerSnapshot> {
    if (this.store.mode === 'remote') {
      return this.remoteFetch('/api/emergency/cancel', 'POST', {});
    }
    const current = this.store.snapshot!;
    current.emergency = {
      phase: 'idle',
      requestId: '',
      startedAt: 0,
      waitEndsAt: 0,
      releaseEndsAt: 0,
      reason: '',
    };
    saveWebSession(this.store);
    return { ...current };
  }

  async completeFocusRound(minutes: number, taskName: string): Promise<VerifiedServerSnapshot> {
    if (this.store.mode === 'remote') {
      return this.remoteFetch('/api/focus/complete', 'POST', { minutes, taskName });
    }
    const current = this.store.snapshot!;
    const now = Date.now();
    current.sessions = [
      ...current.sessions,
      { id: `sess-${now}`, date: todayIsoDate(), minutes, taskName, completedAt: now },
    ];
    current.auditLog.unshift({
      id: `aud-${now}`,
      timestamp: now,
      kind: 'focus',
      title: `完成 ${minutes} 分钟专注`,
      detail: `目标：${taskName}`,
    });
    current.stats = computeStatsFromSessions(current.sessions, current.emergency.phase);
    saveWebSession(this.store);
    return { ...current };
  }

  async recoveryAction(action: 'challenge' | 'inspect' | 'confirm' | 'veto' | 'cancel', payload?: unknown): Promise<VerifiedServerSnapshot> {
    if (this.store.mode === 'remote') {
      return this.remoteFetch(`/api/recovery/${action}`, 'POST', payload);
    }
    const current = this.store.snapshot!;
    if (action === 'challenge') {
      current.recovery = {
        ...current.recovery,
        step: 'challenge',
        challenge: createRecoveryChallenge(current.serverFingerprint),
        candidateFingerprint: '',
        packageText: '',
        policyDigest: current.signedPolicy.digest,
      };
    } else if (action === 'inspect') {
      const parsed = await verifyHandoverPackage(
        (payload as { packageText?: string })?.packageText ?? '',
        current.recovery.challenge,
        current.serverFingerprint,
      );
      if (!parsed) throw new Error('接续包签名或格式无效，应为有效的 handover1 接续包');
      current.recovery = {
        ...current.recovery,
        step: 'review',
        candidateFingerprint: parsed.fingerprint,
        packageText: (payload as { packageText: string }).packageText.trim(),
      };
    } else if (action === 'confirm') {
      const tail = current.recovery.candidateFingerprint.slice(-8).toLowerCase();
      if (((payload as { tail?: string })?.tail ?? '').trim().toLowerCase() !== tail) {
        throw new Error(`末 8 位核对不匹配（预期 ${tail}）`);
      }
      current.recovery = {
        ...current.recovery,
        step: 'pending_72h',
        unlocksAt: Date.now() + 72 * 3600 * 1000,
        history: [`[${new Date().toLocaleTimeString()}] 已启动 72h 接续冷静期`, ...current.recovery.history],
      };
    } else {
      current.recovery = { ...current.recovery, step: action === 'veto' ? 'vetoed' : 'idle' };
    }
    saveWebSession(this.store);
    return { ...current };
  }

  async listVisibleWindows(): Promise<VisibleWindowInfo[]> {
    return [];
  }

  async resetLocalState(): Promise<void> {
    this.store = {
      mode: 'unconfigured',
      serverUrl: 'http://127.0.0.1:47820',
      deviceToken: '',
      serverPublicKeyPem: '',
      snapshot: null,
    };
    try {
      localStorage.removeItem(WEB_SESSION_KEY);
      localStorage.removeItem('vigil-ui-prefs-v2');
    } catch {
      // ignore
    }
  }

  async setLaunchOnBoot(): Promise<DesktopRuntimeStatus> {
    return this.getRuntimeStatus();
  }

  async getPrivacyMode(): Promise<boolean> {
    return Boolean(this.store.privacyMode);
  }

  async setPrivacyMode(enabled: boolean): Promise<DesktopRuntimeStatus> {
    this.store.privacyMode = Boolean(enabled);
    saveWebSession(this.store);
    return this.getRuntimeStatus();
  }

  async getLlmConfig(): Promise<PublicLlmConfig | null> {
    return this.store.llmConfig ?? null;
  }

  async saveLlmConfig(input: SaveLlmConfigInput): Promise<PublicLlmConfig> {
    const prev = this.store.llmConfig;
    const hasNewKey = Boolean(input.apiKey && input.apiKey.trim());
    const masked = input.clearApiKey
      ? ''
      : hasNewKey
        ? `••••${input.apiKey!.trim().slice(-4)}`
        : prev?.apiKeyMasked || '';
    const next: PublicLlmConfig = {
      mode: input.mode || prev?.mode || 'llm',
      provider: input.provider || prev?.provider || 'openai',
      baseUrl: input.baseUrl ?? prev?.baseUrl ?? 'https://api.openai.com/v1',
      hasApiKey: input.clearApiKey ? false : hasNewKey || Boolean(prev?.hasApiKey),
      apiKeyMasked: masked,
      model: input.model ?? prev?.model ?? 'gpt-4o-mini',
      guardianName: input.guardianName || prev?.guardianName || 'Vigil 助手',
      persona: input.persona || prev?.persona || 'clear',
      dpapiProtected: false,
    };
    this.store.llmConfig = next;
    if (this.store.snapshot) {
      this.store.snapshot.agentName = next.guardianName;
      this.store.snapshot.policy.agentName = next.guardianName;
      this.store.snapshot.agentBrain = {
        ...(this.store.snapshot.agentBrain || {
          mode: 'llm',
          webhookConfigured: false,
          webhookUrlMasked: '',
          llmConfigured: true,
        }),
        mode: next.mode === 'llm' ? 'llm' : this.store.snapshot.agentBrain?.mode || 'unconfigured',
        llmConfigured: next.mode === 'llm' && Boolean(next.baseUrl && next.model),
        llmModel: next.model,
        llmBaseUrl: next.baseUrl,
        llmPersona: next.persona,
        llmGuardianName: next.guardianName,
      };
    }
    saveWebSession(this.store);
    return next;
  }

  async testLlmConnection(draft?: { baseUrl?: string; apiKey?: string; model?: string }): Promise<LlmTestResult> {
    if (!draft?.baseUrl || !draft?.model) {
      return { ok: false, latencyMs: 0, error: '请先填写 Base URL 与 Model' };
    }
    return {
      ok: false,
      latencyMs: 0,
      error: '浏览器预览模式无法直接代理外部 LLM 请求，请在桌面端运行连接测试',
    };
  }

  async getBridgeToken(): Promise<string> {
    return '';
  }

  async copyBridgeToken(): Promise<{ ok: boolean; tokenPreview: string }> {
    return { ok: false, tokenPreview: '' };
  }

  async getExternalPreset(): Promise<ExternalLocalPreset> {
    if (this.store.mode === 'remote' && this.store.deviceToken) {
      try {
        const base = this.store.serverUrl.replace(/\/$/, '');
        const res = await fetch(`${base}/api/presets/external`, {
          headers: { 'X-Device-Token': this.store.deviceToken },
        });
        const data = await res.json();
        if (res.ok && data?.ok) {
          return {
            available: Boolean(data.available),
            source: data.source || '',
            name: data.name || data.presetName || '本地自定义预设',
            assistantDomains: Array.isArray(data.assistantDomains) ? data.assistantDomains : [],
            allowedDomains: Array.isArray(data.allowedDomains) ? data.allowedDomains : [],
            blockedDomains: Array.isArray(data.blockedDomains) ? data.blockedDomains : [],
            allowedApps: Array.isArray(data.allowedApps) ? data.allowedApps : [],
            blockedApps: Array.isArray(data.blockedApps) ? data.blockedApps : [],
            agentApps: Array.isArray(data.agentApps) ? data.agentApps : [],
            dailyLimitMinutes: data.dailyLimitMinutes,
            curfew: data.curfew,
          };
        }
      } catch {
        // ignore
      }
    }
    return {
      available: false,
      source: '',
      name: '',
      assistantDomains: [],
      allowedDomains: [],
      blockedDomains: [],
      allowedApps: [],
      blockedApps: [],
      agentApps: [],
    };
  }

  async getHealthStatus(): Promise<RuntimeHealthStatus> {
    const snap = this.store.snapshot;
    const llmReady = Boolean(snap?.agentBrain?.llmConfigured || this.store.llmConfig?.baseUrl);
    const relayReady = Boolean(snap?.agentBrain?.relayOnline || snap?.relayPresence?.agentOnline);
    const brainOnline = llmReady || relayReady || snap?.agentBrain?.mode === 'webhook';
    return {
      checkedAt: Date.now(),
      watcher: {
        status: 'warn',
        label: '仅桌面端可用',
        detail: '当前为浏览器预览模式',
        alive: false,
        canRestart: false,
        binaryExists: false,
      },
      server: {
        status: snap ? 'ok' : 'error',
        label: snap ? '在线 · 验签正常' : '未连接',
        detail: this.store.serverUrl,
        online: Boolean(snap),
        signatureValid: true,
        connectionMode: this.store.mode,
        serverUrl: this.store.serverUrl,
      },
      guardian: {
        status: brainOnline ? 'ok' : 'warn',
        label: relayReady ? 'PA 在线' : llmReady ? '内置 LLM 就绪' : '待配置',
        detail: snap?.agentName || '未配置数字家长',
        online: brainOnline,
        mode: snap?.agentBrain?.mode || (llmReady ? 'llm' : 'unconfigured'),
        llmConfigured: llmReady,
        relayOnline: relayReady,
      },
      extension: {
        status: 'warn',
        label: '仅桌面端桥接',
        detail: '浏览器预览模式无本地桥接',
        connected: false,
        lastSeenAt: 0,
        bridgePort: 47821,
      },
    };
  }

  async restartWatcher(): Promise<RuntimeHealthStatus> {
    return this.getHealthStatus();
  }

  async openExtensionFolder(): Promise<void> {}

  async copyText(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // ignore
    }
  }
}

export function createVigilClient(): VigilClient {
  const desktop = typeof window !== 'undefined' ? window.vigilDesktop || window.vigil : undefined;
  if (desktop) {
    return {
      isDesktop: true,
      getRuntimeStatus: () => desktop.getRuntimeStatus(),
      getSnapshot: () => desktop.getSnapshot(),
      connectLocalTrial: () => desktop.connectLocalTrial(),
      pairRemoteServer: (url, code) => desktop.pairRemoteServer(url, code),
      setupInitialPolicy: (payload) => desktop.setupInitialPolicy(payload),
      updatePolicy: (p, t, d) => desktop.updatePolicy(p, t, d),
      sendChat: (text) => desktop.sendChat(text),
      applyProposal: (id) => desktop.applyProposal(id),
      dismissProposal: (id) => desktop.dismissProposal(id),
      startEmergency: (reason) => desktop.startEmergency(reason),
      cancelEmergency: () => desktop.cancelEmergency(),
      completeFocusRound: (m, task) => desktop.completeFocusRound(m, task),
      recoveryAction: (action, payload) => desktop.recoveryAction(action, payload),
      listVisibleWindows: () => desktop.listVisibleWindows(),
      resetLocalState: async () => {
        await desktop.resetLocalState();
        try {
          localStorage.removeItem(WEB_SESSION_KEY);
          localStorage.removeItem('vigil-ui-prefs-v2');
        } catch {
          // ignore
        }
      },
      setLaunchOnBoot: (enabled) => desktop.setLaunchOnBoot(enabled),
      getPrivacyMode: async () => (desktop.getPrivacyMode ? desktop.getPrivacyMode() : false),
      setPrivacyMode: async (enabled) =>
        desktop.setPrivacyMode ? desktop.setPrivacyMode(enabled) : desktop.getRuntimeStatus(),
      getLlmConfig: async () => (desktop.getLlmConfig ? desktop.getLlmConfig() : null),
      saveLlmConfig: async (input) => {
        if (!desktop.saveLlmConfig) throw new Error('桌面端暂不支持保存 LLM 配置');
        return desktop.saveLlmConfig(input);
      },
      testLlmConnection: async (draft) => {
        if (!desktop.testLlmConnection) {
          return { ok: false, latencyMs: 0, error: '桌面端暂不支持测试 LLM 连接' };
        }
        return desktop.testLlmConnection(draft);
      },
      getBridgeToken: async () => (desktop.getBridgeToken ? desktop.getBridgeToken() : ''),
      copyBridgeToken: async () => {
        if (desktop.copyBridgeToken) return desktop.copyBridgeToken();
        const tok = desktop.getBridgeToken ? await desktop.getBridgeToken() : '';
        if (!tok) return { ok: false, tokenPreview: '' };
        await desktop.copyText(tok);
        return { ok: true, tokenPreview: `${tok.slice(0, 6)}…${tok.slice(-4)}` };
      },
      getExternalPreset: async () => {
        if (desktop.getExternalPreset) return desktop.getExternalPreset();
        return {
          available: false,
          source: '',
          name: '',
          assistantDomains: [],
          allowedDomains: [],
          blockedDomains: [],
          allowedApps: [],
          blockedApps: [],
          agentApps: [],
        };
      },
      getHealthStatus: async () => {
        if (desktop.getHealthStatus) return desktop.getHealthStatus();
        const rt = await desktop.getRuntimeStatus();
        return {
          checkedAt: Date.now(),
          watcher: {
            status: rt.watcherReady ? 'ok' : 'warn',
            label: rt.watcherReady ? '运行中' : '未就绪',
            detail: '',
            alive: rt.watcherReady,
            canRestart: Boolean(desktop.restartWatcher),
            binaryExists: rt.watcherReady,
          },
          server: {
            status: rt.serverOnline && rt.signatureValid ? 'ok' : 'error',
            label: !rt.signatureValid ? '验签异常' : rt.serverOnline ? '在线 · 验签正常' : '离线',
            detail: rt.serverUrl,
            online: rt.serverOnline,
            signatureValid: rt.signatureValid,
            connectionMode: rt.connectionMode,
            serverUrl: rt.serverUrl,
          },
          guardian: {
            status: rt.agentOnline || rt.llmConfigured ? 'ok' : 'warn',
            label: rt.agentOnline ? 'PA 在线' : rt.llmConfigured ? '内置 LLM 就绪' : '未配置',
            detail: '',
            online: Boolean(rt.agentOnline || rt.llmConfigured),
            mode: rt.agentOnline ? 'relay' : rt.llmConfigured ? 'llm' : 'unconfigured',
            llmConfigured: Boolean(rt.llmConfigured),
            relayOnline: Boolean(rt.agentOnline),
          },
          extension: {
            status: rt.extensionConnected ? 'ok' : 'warn',
            label: rt.extensionConnected ? '已连接' : '未连接',
            detail: '',
            connected: rt.extensionConnected,
            lastSeenAt: 0,
            bridgePort: 47821,
          },
        };
      },
      restartWatcher: async () => {
        if (desktop.restartWatcher) return desktop.restartWatcher();
        return {
          checkedAt: Date.now(),
          watcher: { status: 'warn', label: '不支持重启', detail: '', alive: false, canRestart: false, binaryExists: false },
          server: { status: 'ok', label: '在线', detail: '', online: true, signatureValid: true, connectionMode: 'local', serverUrl: '' },
          guardian: { status: 'warn', label: '未配置', detail: '', online: false, mode: 'unconfigured', llmConfigured: false, relayOnline: false },
          extension: { status: 'warn', label: '未连接', detail: '', connected: false, lastSeenAt: 0, bridgePort: 47821 },
        };
      },
      openExtensionFolder: () => desktop.openExtensionFolder(),
      copyText: (text) => desktop.copyText(text),
    };
  }
  return new WebVigilClient();
}

export { sha256Hex };
