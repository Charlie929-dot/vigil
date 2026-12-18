import type {
  DesktopRuntimeStatus,
  ExternalLocalPreset,
  FocusSessionRecord,
  LlmTestResult,
  PolicyConfig,
  PublicLlmConfig,
  RuntimeHealthStatus,
  SaveLlmConfigInput,
  SendChatOptions,
  TempGrant,
  VerifiedServerSnapshot,
  VisibleWindowInfo,
} from '../types';
import { isProposalExpired } from './chatHelpers';
import {
  createRecoveryChallenge,
  generateGuardianIdentity,
  type GuardianIdentity,
  sha256Hex,
  signPayload,
  verifyBonusGrantWeb,
  verifyEmergencyVerdictWeb,
  verifyGroupGrantWeb,
  verifyHandoverPackage,
  verifyServerEnvelope,
  verifyTempGrantWeb,
  verifyTimedTokenWeb,
} from './crypto';
import {
  createEmptyPolicy,
  createPolicyFromPreset,
  extractHostname,
  normalizeDomainList,
  normalizeProcessName,
  normalizeTasks,
} from './policy';

const WEB_SESSION_KEY = 'vigil-web-session-v2';

interface WebSessionStore {
  mode: 'unconfigured' | 'local' | 'remote';
  serverUrl: string;
  deviceToken: string;
  serverPublicKeyPem: string;
  lastVerifiedRevision?: number;
  privacyMode?: boolean;
  llmConfig?: PublicLlmConfig;
  snapshot: VerifiedServerSnapshot | null;
}

async function parseJsonResponse(res: Response): Promise<Record<string, unknown>> {
  const raw = await res.text();
  if (!raw.trim()) {
    if (!res.ok) {
      throw new Error(`服务端返回空响应 (HTTP ${res.status})`);
    }
    return {};
  }
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new Error(`服务端返回非 JSON 响应 (HTTP ${res.status})`);
  }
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
  sendChat(text: string, opts?: SendChatOptions): Promise<VerifiedServerSnapshot>;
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
  subscribe?(handlers: {
    onSnapshot: (snap: VerifiedServerSnapshot) => void;
    onStatus: (status: DesktopRuntimeStatus) => void;
  }): () => void;
}

class WebVigilClient implements VigilClient {
  public isDesktop = false;
  private store: WebSessionStore;
  private localIdentity: GuardianIdentity | null = null;
  private revision = 1;
  private serverOnline = false;
  private signatureValid = true;
  private lastError = '';
  private snapshotListeners = new Set<(snap: VerifiedServerSnapshot) => void>();
  private statusListeners = new Set<(status: DesktopRuntimeStatus) => void>();
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private localEmergencyTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    this.store = loadWebSession();
    this.revision = this.store.snapshot?.signedPolicy?.revision || 1;
    this.serverOnline = Boolean(this.store.snapshot);
    if (this.store.mode === 'local') {
      this.advanceLocalEmergencyIfDue();
    }
  }

  private emitSnapshot(snap: VerifiedServerSnapshot): void {
    for (const cb of this.snapshotListeners) cb(snap);
  }

  private async emitStatus(): Promise<void> {
    if (this.statusListeners.size === 0) return;
    const rt = await this.getRuntimeStatus();
    for (const cb of this.statusListeners) cb(rt);
  }

  private clearLocalEmergencyTimer(): void {
    if (this.localEmergencyTimer !== null) {
      clearTimeout(this.localEmergencyTimer);
      this.localEmergencyTimer = null;
    }
  }

  private advanceLocalEmergencyIfDue(): boolean {
    if (this.store.mode !== 'local' || !this.store.snapshot) return false;
    const em = this.store.snapshot.emergency;
    const now = Date.now();
    if (em.phase === 'waiting' && em.waitEndsAt > 0 && now >= em.waitEndsAt) {
      this.store.snapshot.emergency = {
        ...em,
        phase: 'auto_released',
        releaseEndsAt: em.waitEndsAt + 30 * 60_000,
        decidedBy: 'timeout',
      };
      this.store.snapshot.auditLog.unshift({
        id: `aud-${now}`,
        timestamp: now,
        kind: 'emergency',
        title: '紧急通道 60 秒到期，已自动临时放行',
        detail: '放行 30 分钟，急事办完后可随时恢复守护',
      });
      this.store.snapshot.stats = computeStatsFromSessions(
        this.store.snapshot.sessions,
        this.store.snapshot.emergency.phase,
      );
      saveWebSession(this.store);
      return true;
    }
    if (
      (em.phase === 'approved' || em.phase === 'auto_released') &&
      em.releaseEndsAt > 0 &&
      now >= em.releaseEndsAt
    ) {
      this.store.snapshot.emergency = {
        phase: 'idle',
        requestId: '',
        startedAt: 0,
        waitEndsAt: 0,
        releaseEndsAt: 0,
        reason: '',
      };
      this.store.snapshot.stats = computeStatsFromSessions(this.store.snapshot.sessions, 'idle');
      saveWebSession(this.store);
      return true;
    }
    return false;
  }

  private scheduleLocalEmergencyTransition(): void {
    this.clearLocalEmergencyTimer();
    if (this.store.mode !== 'local' || !this.store.snapshot) return;
    const em = this.store.snapshot.emergency;
    const now = Date.now();
    let delay = -1;
    if (em.phase === 'waiting' && em.waitEndsAt > 0) {
      delay = Math.max(0, em.waitEndsAt - now + 50);
    } else if ((em.phase === 'approved' || em.phase === 'auto_released') && em.releaseEndsAt > 0) {
      delay = Math.max(0, em.releaseEndsAt - now + 50);
    }
    if (delay < 0) return;
    this.localEmergencyTimer = setTimeout(() => {
      this.localEmergencyTimer = null;
      if (this.advanceLocalEmergencyIfDue() && this.store.snapshot) {
        this.emitSnapshot({ ...this.store.snapshot });
        void this.emitStatus();
        this.scheduleLocalEmergencyTransition();
      }
    }, delay);
  }

  private scheduleRemotePoll(): void {
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (
      this.snapshotListeners.size === 0 &&
      this.statusListeners.size === 0
    ) {
      return;
    }
    if (this.store.mode !== 'remote' || !this.store.deviceToken) {
      return;
    }
    const snap = this.store.snapshot;
    const fast =
      snap?.pendingChat?.status === 'waiting' ||
      snap?.emergency?.phase === 'waiting';
    const intervalMs = fast ? 2000 : 10_000;
    this.pollTimer = setTimeout(async () => {
      this.pollTimer = null;
      if (this.store.mode !== 'remote' || !this.store.deviceToken) return;
      try {
        const nextSnap = await this.remoteFetch('/api/state', 'GET');
        this.emitSnapshot(nextSnap);
        await this.emitStatus();
      } catch {
        await this.emitStatus();
      }
      this.scheduleRemotePoll();
    }, intervalMs);
  }

  subscribe(handlers: {
    onSnapshot: (snap: VerifiedServerSnapshot) => void;
    onStatus: (status: DesktopRuntimeStatus) => void;
  }): () => void {
    this.snapshotListeners.add(handlers.onSnapshot);
    this.statusListeners.add(handlers.onStatus);
    this.scheduleRemotePoll();
    this.scheduleLocalEmergencyTransition();
    return () => {
      this.snapshotListeners.delete(handlers.onSnapshot);
      this.statusListeners.delete(handlers.onStatus);
      if (this.snapshotListeners.size === 0 && this.statusListeners.size === 0) {
        if (this.pollTimer !== null) {
          clearTimeout(this.pollTimer);
          this.pollTimer = null;
        }
        this.clearLocalEmergencyTimer();
      }
    };
  }

  private async verifyAndHydrateRemoteSnapshot(
    snap: VerifiedServerSnapshot,
    publicKeyPem: string,
    enforceMonotonic: boolean,
  ): Promise<VerifiedServerSnapshot> {
    if (!publicKeyPem || !snap?.signedPolicy?.payload || !snap?.signedPolicy?.signature) {
      this.signatureValid = false;
      this.lastError = '服务端缺少策略签名信封';
      throw new Error('服务端缺少策略签名信封');
    }

    const computedDigest = await sha256Hex(snap.signedPolicy.payload);
    if (snap.signedPolicy.digest && snap.signedPolicy.digest !== computedDigest) {
      this.signatureValid = false;
      this.lastError = '服务端策略摘要校验失败';
      throw new Error('服务端策略摘要校验失败');
    }

    const sigOk = await verifyServerEnvelope(
      publicKeyPem,
      snap.signedPolicy.payload,
      snap.signedPolicy.signature,
    );
    if (!sigOk) {
      this.signatureValid = false;
      this.lastError = '服务端签名校验失败';
      throw new Error('服务端签名校验失败');
    }

    let decoded: { revision?: number; policy?: PolicyConfig };
    try {
      decoded = JSON.parse(snap.signedPolicy.payload) as { revision?: number; policy?: PolicyConfig };
    } catch {
      this.signatureValid = false;
      this.lastError = '策略签名载荷不是合法 JSON';
      throw new Error('策略签名载荷不是合法 JSON');
    }

    if (
      !decoded ||
      typeof decoded.revision !== 'number' ||
      !Number.isFinite(decoded.revision) ||
      !decoded.policy ||
      typeof decoded.policy !== 'object'
    ) {
      this.signatureValid = false;
      this.lastError = '策略签名载荷结构无效';
      throw new Error('策略签名载荷结构无效');
    }

    if (
      enforceMonotonic &&
      this.store.serverPublicKeyPem &&
      typeof this.store.lastVerifiedRevision === 'number' &&
      decoded.revision < this.store.lastVerifiedRevision
    ) {
      this.signatureValid = false;
      this.lastError = '检测到策略版本回滚，已拒绝覆盖';
      throw new Error('检测到策略版本回滚，已拒绝覆盖');
    }

    const serverRuntimePolicy = snap.policy;
    const serverUsage = snap.usage;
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
    snap.signedPolicy.digest = computedDigest;
    snap.signedPolicy.revision = decoded.revision;
    snap.signedPolicy.verified = true;

    const nowMs = Date.now();
    // Independently verify all signed grants and timed tokens
    snap.activeGrant = await verifyGroupGrantWeb(publicKeyPem, snap.activeGrant, computedDigest, nowMs);
    snap.bonusGrant = await verifyBonusGrantWeb(publicKeyPem, snap.bonusGrant);

    const verifiedTemps: TempGrant[] = [];
    for (const item of Array.isArray(snap.tempGrants) ? snap.tempGrants : []) {
      const tg = await verifyTempGrantWeb(publicKeyPem, item?.token, nowMs);
      if (tg && !verifiedTemps.some((x) => x.id === tg.id)) {
        verifiedTemps.push(tg);
      }
    }
    snap.tempGrants = verifiedTemps;

    if (snap.curfewPassToken) {
      const until = await verifyTimedTokenWeb(publicKeyPem, 'curfew1', snap.curfewPassToken, nowMs);
      snap.curfewPassActive = until > nowMs;
      snap.curfewPassUntil = until;
    } else {
      snap.curfewPassActive = false;
      snap.curfewPassUntil = 0;
    }

    if (snap.legacyUnlockToken) {
      const until = await verifyTimedTokenWeb(publicKeyPem, 'unlock1', snap.legacyUnlockToken, nowMs);
      snap.legacyUnlocked = until > nowMs;
      snap.legacyUnlockUntil = until;
    } else {
      snap.legacyUnlocked = false;
      snap.legacyUnlockUntil = 0;
    }

    if (snap.emergencyDecisionToken) {
      const emVerdict = await verifyEmergencyVerdictWeb(
        publicKeyPem,
        snap.emergencyDecisionToken,
        snap.emergency?.requestId || '',
        nowMs,
      );
      if (emVerdict) {
        snap.emergency = {
          ...snap.emergency,
          phase: emVerdict.decision === 'deny' ? 'denied' : 'approved',
          releaseEndsAt: emVerdict.releaseEndsAt,
          decidedBy: 'guardian',
        };
      } else if (snap.emergency?.phase === 'approved') {
        snap.emergency = {
          ...snap.emergency,
          phase: 'idle',
          releaseEndsAt: 0,
        };
      }
    }

    this.signatureValid = true;
    this.serverOnline = true;
    this.lastError = '';
    return snap;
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
    this.store.lastVerifiedRevision = this.revision;
    this.serverOnline = true;
    this.signatureValid = true;
    this.lastError = '';
    saveWebSession(this.store);
    return updated;
  }

  private async remoteFetch(apiPath: string, method = 'GET', body?: unknown): Promise<VerifiedServerSnapshot> {
    const base = this.store.serverUrl.replace(/\/$/, '');
    let res: Response;
    try {
      res = await fetch(`${base}${apiPath}`, {
        method,
        headers: {
          'Content-Type': 'application/json',
          'X-Device-Token': this.store.deviceToken,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (err) {
      this.serverOnline = false;
      this.lastError = err instanceof Error ? err.message : '无法连接守护服务端';
      throw err;
    }

    const data = await parseJsonResponse(res);
    if (!res.ok || !data?.ok) {
      const msg = typeof data?.error === 'string' ? data.error : `服务端请求失败 (HTTP ${res.status})`;
      if (data?.snapshot && typeof data.snapshot === 'object') {
        try {
          const rawErrSnap = data.snapshot as VerifiedServerSnapshot;
          const pinnedPem = this.store.serverPublicKeyPem || rawErrSnap.serverPublicKeyPem;
          const verifiedErrSnap = await this.verifyAndHydrateRemoteSnapshot(rawErrSnap, pinnedPem, true);
          this.store.lastVerifiedRevision = verifiedErrSnap.signedPolicy.revision;
          this.store.snapshot = verifiedErrSnap;
          saveWebSession(this.store);
          this.emitSnapshot(verifiedErrSnap);
        } catch {
          // ignore snapshot hydration failure on error path; preserve original error
        }
      } else if (res.status >= 500) {
        this.serverOnline = false;
      }
      this.lastError = msg;
      throw new Error(msg);
    }

    const rawSnap = data.snapshot as VerifiedServerSnapshot;
    const pinnedPem = this.store.serverPublicKeyPem || rawSnap.serverPublicKeyPem;
    const verifiedSnap = await this.verifyAndHydrateRemoteSnapshot(rawSnap, pinnedPem, true);
    this.store.lastVerifiedRevision = verifiedSnap.signedPolicy.revision;
    this.store.snapshot = verifiedSnap;
    saveWebSession(this.store);
    this.scheduleRemotePoll();
    return verifiedSnap;
  }

  async getRuntimeStatus(): Promise<DesktopRuntimeStatus> {
    const snap = this.store.snapshot;
    // Web local preview has no backend server and sendChat always throws, so never report LLM ready locally.
    const llmConfigured = this.store.mode === 'remote' ? Boolean(snap?.agentBrain?.llmConfigured) : false;
    return {
      isDesktop: false,
      connectionMode: this.store.mode,
      serverUrl: this.store.serverUrl,
      paired: Boolean(snap),
      serverOnline: this.store.mode === 'remote' ? this.serverOnline : Boolean(snap),
      relayConnected: Boolean(snap?.relayPresence?.agentOnline),
      agentOnline: Boolean(snap?.agentBrain?.relayOnline || snap?.relayPresence?.agentOnline),
      agentTyping: Boolean(snap?.agentBrain?.agentTyping || snap?.relayPresence?.agentTyping),
      agentActivity: snap?.agentBrain?.agentActivity || snap?.relayPresence?.agentActivity || '',
      lastAgentSeenAt: snap?.relayPresence?.lastAgentSeenAt || snap?.agentBrain?.lastAgentSeenAt || 0,
      authorityMode: snap?.authorityMode || snap?.agentBrain?.authorityMode || 'server',
      dpapiProtected: false,
      signatureValid: this.signatureValid,
      watcherReady: false,
      extensionConnected: false,
      launchOnBoot: false,
      privacyMode: Boolean(this.store.privacyMode),
      hasBridgeToken: false,
      llmConfigured,
      guardianTrack: this.store.llmConfig?.mode || 'llm',
      activeProcess: '',
      activeWindowTitle: '',
      extensionPath: 'extension/',
      lastError: this.lastError || undefined,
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
    this.advanceLocalEmergencyIfDue();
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
    let res: Response;
    try {
      res = await fetch(`${cleanUrl}/api/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: pairingCode.trim(), deviceName: 'Web Browser', platform: 'web' }),
      });
    } catch (err) {
      this.serverOnline = false;
      this.lastError = err instanceof Error ? err.message : '无法连接目标服务器';
      throw err;
    }
    const data = await parseJsonResponse(res);
    if (!res.ok || !data?.ok) {
      throw new Error(typeof data?.error === 'string' ? data.error : `配对失败 (HTTP ${res.status})`);
    }
    const rawSnap = data.snapshot as VerifiedServerSnapshot;
    const verifiedSnap = await this.verifyAndHydrateRemoteSnapshot(
      rawSnap,
      rawSnap.serverPublicKeyPem,
      false,
    );
    this.clearLocalEmergencyTimer();
    this.store = {
      mode: 'remote',
      serverUrl: cleanUrl,
      deviceToken: String(data.deviceToken || ''),
      serverPublicKeyPem: verifiedSnap.serverPublicKeyPem,
      lastVerifiedRevision: verifiedSnap.signedPolicy.revision,
      privacyMode: this.store.privacyMode,
      llmConfig: this.store.llmConfig,
      snapshot: verifiedSnap,
    };
    saveWebSession(this.store);
    this.scheduleRemotePoll();
    return verifiedSnap;
  }

  async setupInitialPolicy(payload: InitialPolicyPayload): Promise<VerifiedServerSnapshot> {
    if (this.store.mode === 'remote') {
      return this.remoteFetch('/api/setup/initial-policy', 'POST', payload);
    }
    const current = this.store.snapshot ?? (await this.connectLocalTrial());
    if (payload.keepExisting) {
      current.onboardingDone = true;
      saveWebSession(this.store);
      return current;
    }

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

  async sendChat(text: string, opts?: SendChatOptions): Promise<VerifiedServerSnapshot> {
    if (this.store.mode === 'remote') {
      const payload: Record<string, unknown> = { text };
      if (opts?.messageId) payload.messageId = opts.messageId;
      if (opts?.retryMessageId) payload.retryMessageId = opts.retryMessageId;
      return this.remoteFetch('/api/chat', 'POST', payload);
    }
    throw new Error('当前处于浏览器本地预览模式，无法直接调用内置 LLM 或连接 PA，请在桌面端使用或配对远程服务器');
  }

  async applyProposal(id: string): Promise<VerifiedServerSnapshot> {
    if (this.store.mode === 'remote') {
      return this.remoteFetch(`/api/proposals/${encodeURIComponent(id)}/apply`, 'POST', {});
    }
    const current = this.store.snapshot!;
    const msg = current.messages.find((m) => m.proposal?.id === id);
    if (!msg?.proposal) return current;
    if (isProposalExpired(msg.proposal, msg.timestamp, Date.now())) {
      msg.proposal.status = 'expired';
      saveWebSession(this.store);
      this.emitSnapshot({ ...current });
      throw new Error('该提案已超过 15 分钟有效期，请重新发起申请');
    }
    if (msg.proposal.status !== 'pending') return current;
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
    msg.proposal.status = 'applied';
    current.auditLog.unshift({
      id: `aud-${now}`,
      timestamp: now,
      kind: 'grant',
      title: `已应用 · ${msg.proposal.title}`,
      detail: msg.proposal.summary,
      signaturePreview: (signature || '').slice(0, 28),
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
    this.scheduleLocalEmergencyTransition();
    return { ...current };
  }

  async cancelEmergency(): Promise<VerifiedServerSnapshot> {
    if (this.store.mode === 'remote') {
      return this.remoteFetch('/api/emergency/cancel', 'POST', {});
    }
    this.clearLocalEmergencyTimer();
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
        { allowLegacyPreview: false },
      );
      if (!parsed || !parsed.verified) {
        throw new Error('接续包签名或格式无效，应为已签名的 5 段式 handover1 接续包');
      }
      current.recovery = {
        ...current.recovery,
        step: 'review',
        candidateFingerprint: parsed.fingerprint,
        packageText: (payload as { packageText: string }).packageText.trim(),
      };
    } else if (action === 'confirm') {
      if (current.recovery.step !== 'review' || !/^[a-f0-9]{64}$/i.test(current.recovery.candidateFingerprint)) {
        throw new Error('请先校验有效的接续包再确认冷静期');
      }
      const tail = current.recovery.candidateFingerprint.slice(-8).toLowerCase();
      if (((payload as { tail?: string })?.tail ?? '').trim().toLowerCase() !== tail) {
        throw new Error('末 8 位核对不匹配，请重新核对候选公钥指纹');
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
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    this.clearLocalEmergencyTimer();
    this.serverOnline = false;
    this.signatureValid = true;
    this.lastError = '';
    this.revision = 1;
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
    // Do NOT falsely mark agentBrain.llmConfigured / mode='llm' in web mode:
    // Web local preview cannot proxy LLM calls (sendChat throws), and remote mode is governed by the remote server.
    if (this.store.mode === 'local' && this.store.snapshot) {
      const prevBrain = this.store.snapshot.agentBrain;
      const relayOnline = Boolean(prevBrain?.relayOnline || this.store.snapshot.relayPresence?.agentOnline);
      const nextBrainMode =
        prevBrain?.mode && prevBrain.mode !== 'llm'
          ? prevBrain.mode
          : relayOnline
            ? 'relay'
            : 'unconfigured';
      this.store.snapshot.agentName = next.guardianName;
      this.store.snapshot.policy.agentName = next.guardianName;
      this.store.snapshot.agentBrain = {
        ...(prevBrain || {
          mode: nextBrainMode,
          webhookConfigured: false,
          webhookUrlMasked: '',
          llmConfigured: false,
        }),
        mode: nextBrainMode,
        llmConfigured: false,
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
    const isRemote = this.store.mode === 'remote';
    const llmReady = isRemote ? Boolean(snap?.agentBrain?.llmConfigured) : false;
    const relayReady = isRemote ? Boolean(snap?.agentBrain?.relayOnline || snap?.relayPresence?.agentOnline) : false;
    const brainMode = isRemote ? snap?.agentBrain?.mode || (llmReady ? 'llm' : 'unconfigured') : 'unconfigured';
    const brainOnline = isRemote && (relayReady || brainMode === 'webhook' || (brainMode === 'llm' && llmReady));
    const online = isRemote ? this.serverOnline : Boolean(snap);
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
        status: online && this.signatureValid ? 'ok' : 'error',
        label: !this.signatureValid ? '验签异常' : online ? '在线 · 验签正常' : '未连接',
        detail: this.lastError || this.store.serverUrl,
        online,
        signatureValid: this.signatureValid,
        connectionMode: this.store.mode,
        serverUrl: this.store.serverUrl,
      },
      guardian: {
        status: brainOnline ? 'ok' : 'warn',
        label: !isRemote
          ? '仅桌面端 / 远程可用'
          : relayReady
            ? 'PA 在线'
            : brainMode === 'webhook'
              ? 'Webhook 已接入'
              : brainMode === 'relay' || brainMode === 'mcp_inbox'
                ? 'PA 离线 · 排队中'
                : llmReady
                  ? '内置 LLM 就绪'
                  : '待配置',
        detail: !isRemote
          ? '浏览器本地预览无法直接调用内置 LLM'
          : snap?.agentName || '未配置数字家长',
        online: brainOnline,
        mode: brainMode,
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
      sendChat: (text, opts) => desktop.sendChat(text, opts),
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
