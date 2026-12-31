import { DEFAULT_SERVER_URL, DEFAULT_BROWSER_BRIDGE_PORT } from '../../server/limits.js';
import { computeFocusStats, guardianStatus } from '../../server/status';
import { stripUrlsInText } from './privacy';
import { createDesktopClient } from './desktopClient';
import { verifyAndHydrateRemoteSnapshot } from './remoteSnapshot';
import type {
  AppChangeEvent,
  DesktopRuntimeStatus,
  DetectedAppInfo,
  ExternalLocalPreset,
  FocusExpectationRequest,
  FocusPresenceEvent,
  FocusPresenceSnapshot,
  FocusSessionRecord,
  LocalGuardianConfig,
  PolicyConfig,
  RuntimeHealthStatus,
  SendChatOptions,
  VerifiedServerSnapshot,
  VisibleWindowInfo,
} from '../types';
import { isProposalExpired } from './chatHelpers';
import { isLoopbackServerUrl } from './setupGuides';
import {
  createRecoveryChallenge,
  generateGuardianIdentity,
  type GuardianIdentity,
  sha256Hex,
  signPayload,
  verifyHandoverPackage,
} from './crypto';

const WEB_SESSION_KEY = 'vigil-web-session-v2';

export function assertAllowedRemoteServerUrl(raw: string): string {
  const clean = String(raw || '').trim().replace(/\/$/, '');
  let parsed: URL;
  try {
    parsed = new URL(clean);
  } catch {
    throw new Error('服务器地址格式无效');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('服务器地址需以 http:// 或 https:// 开头');
  }
  if (parsed.protocol === 'http:' && !isLoopbackServerUrl(clean)) {
    throw new Error('远程服务器连接必须使用 HTTPS（仅本机回环地址允许 HTTP）');
  }
  return clean;
}

interface WebSessionStore {
  mode: 'unconfigured' | 'local' | 'remote';
  serverUrl: string;
  deviceToken: string;
  serverPublicKeyPem: string;
  lastVerifiedRevision?: number;
  goalSetRevision?: number;
  privacyMode?: boolean;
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
    if (raw) {
      return JSON.parse(raw) as WebSessionStore;
    }
  } catch {
    // ignore
  }
  return {
    mode: 'unconfigured',
    serverUrl: DEFAULT_SERVER_URL,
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
  return computeFocusStats(sessions, todayIsoDate(), emergencyPhase);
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
  updatePolicy(policy: PolicyConfig, auditTitle?: string, auditDetail?: string, baseDigest?: string): Promise<VerifiedServerSnapshot>;
  manageCompanions?: (input: unknown) => Promise<import('../types').CompanionStatus>;
  listPairedDevices?: () => Promise<VerifiedServerSnapshot['devices']>;
  revokePairedDevice?: (deviceId: string) => Promise<{ ok: boolean; devices: VerifiedServerSnapshot['devices'] }>;
  rotatePairedDeviceToken?: (deviceId: string) => Promise<{
    ok: boolean;
    deviceId: string;
    deviceToken: string;
    devices: VerifiedServerSnapshot['devices'];
  }>;
  guardianRequest?: (input: unknown) => Promise<import('../types').GuardianOverview>;
  sendChat(text: string, opts?: SendChatOptions): Promise<VerifiedServerSnapshot>;
  applyProposal(id: string): Promise<VerifiedServerSnapshot>;
  dismissProposal(id: string): Promise<VerifiedServerSnapshot>;
  confirmDiscipline?(target: string): Promise<VerifiedServerSnapshot>;
  simulateEmergency?(decision: "receive" | "deny" | "approve" | "timeout"): Promise<void>;
  startEmergency(reason: string, target: string): Promise<VerifiedServerSnapshot>;
  cancelEmergency(): Promise<VerifiedServerSnapshot>;
  completeFocusRound(minutes: number, taskName: string, goalIds?: string[]): Promise<VerifiedServerSnapshot>;
  recoveryAction(action: 'challenge' | 'inspect' | 'confirm' | 'veto' | 'cancel', payload?: unknown): Promise<VerifiedServerSnapshot>;
  listVisibleWindows(): Promise<VisibleWindowInfo[]>;
  listInstalledApps?(forceRefresh?: boolean): Promise<DetectedAppInfo[]>;
  resetLocalState(): Promise<void>;
  setLaunchOnBoot(enabled: boolean): Promise<DesktopRuntimeStatus>;
  getPrivacyMode(): Promise<boolean>;
  setPrivacyMode(enabled: boolean): Promise<DesktopRuntimeStatus>;
  setFocusExpectation?(input: FocusExpectationRequest | null): Promise<FocusPresenceSnapshot>;
  getFocusState?(): Promise<FocusPresenceSnapshot>;
  onFocusEvent?(cb: (event: FocusPresenceEvent) => void): () => void;
  getAppChanges?(): Promise<AppChangeEvent[]>;
  dismissAppChanges?(ids?: string[]): Promise<AppChangeEvent[]>;
  scanAppChanges?(): Promise<AppChangeEvent[]>;
  setAutoDetectAppChanges?(enabled: boolean): Promise<DesktopRuntimeStatus>;
  onAppChanges?(cb: (events: AppChangeEvent[]) => void): () => void;
  getLocalGuardianConfig?(): Promise<LocalGuardianConfig | null>;
  saveLocalGuardianConfig?(config: LocalGuardianConfig): Promise<LocalGuardianConfig>;
  getBridgeToken(): Promise<string>;
  copyBridgeToken(): Promise<{ ok: boolean; tokenPreview: string }>;
  getExternalPreset(): Promise<ExternalLocalPreset>;
  getHealthStatus(): Promise<RuntimeHealthStatus>;
  restartWatcher(): Promise<RuntimeHealthStatus>;
  openExtensionFolder(): Promise<void>;
  copyText(text: string): Promise<void>;
  subscribe(handlers: {
    onSnapshot: (snap: VerifiedServerSnapshot) => void;
    onStatus: (status: DesktopRuntimeStatus) => void;
  }): () => void;
  onVisitedHost?(cb: (host: string) => void): () => void;
  onVisitedApp?(cb: (processName: string) => void): () => void;
  /** Development preview only: replace the isolated local snapshot for scenario injection. */
  devReplaceSnapshot?(snapshot: VerifiedServerSnapshot): VerifiedServerSnapshot;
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
  private requestSeq = 0;
  private committedSeq = 0;
  private pendingWrites = 0;
  private connectionSeq = 0;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private localEmergencyTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    this.store = loadWebSession();
    this.revision = this.store.snapshot?.signedPolicy?.revision || 1;
    this.serverOnline = Boolean(this.store.snapshot);
    this.guardianRequest = this.guardianRequest.bind(this);
    this.copyText = this.copyText.bind(this);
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
    if (em.phase === 'waiting' && em.target && em.receivedAt && em.waitEndsAt > 0 && now >= em.waitEndsAt) {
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
        await this.remoteFetch('/api/state');
      } catch {
        // Successful requests schedule their own next poll.
        this.scheduleRemotePoll();
      }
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

  private async ensureIdentity(): Promise<GuardianIdentity> {
    if (!this.localIdentity) {
      this.localIdentity = await generateGuardianIdentity();
    }
    return this.localIdentity;
  }

  private async signLocalPolicy(snap: VerifiedServerSnapshot): Promise<VerifiedServerSnapshot> {
    const session = this.store;
    const id = await this.ensureIdentity();
    const revision = ++this.revision;
    const payload = JSON.stringify({ revision, policy: snap.policy });
    const env = await signPayload(id, payload);
    if (!env.verified) throw new Error('本地规则验签失败');
    if (session !== this.store || revision !== this.revision) throw new Error('本地状态已更新');
    const updated: VerifiedServerSnapshot = {
      ...snap,
      serverFingerprint: id.fingerprint,
      serverPublicKeyPem: id.publicKeyPem,
      signedPolicy: {
        ...env,
        revision,
      },
      stats: computeStatsFromSessions(snap.sessions, snap.emergency?.phase),
    };
    this.store.lastVerifiedRevision = revision;
    this.serverOnline = true;
    this.signatureValid = true;
    this.lastError = '';
    return this.publish(updated);
  }

  private publish(snap: VerifiedServerSnapshot): VerifiedServerSnapshot {
    this.store.snapshot = snap;
    saveWebSession(this.store);
    this.emitSnapshot(snap);
    void this.emitStatus();
    return snap;
  }

  private async remoteFetch(apiPath: string, method = 'GET', body?: unknown,
    onVerified?: (response: Record<string, unknown>) => void): Promise<VerifiedServerSnapshot> {
    // A read started before a completed write must never restore old messages or usage.
    const reading = method === 'GET';
    if (reading && this.pendingWrites && this.store.snapshot) {
      this.scheduleRemotePoll();
      return this.store.snapshot;
    }
    if (!reading) this.pendingWrites++;
    const seq = ++this.requestSeq;
    const session = this.store;
    const stale = () => session !== this.store || seq < this.committedSeq;
    let verifying = false;
    let received = false;
    try {
      const base = assertAllowedRemoteServerUrl(session.serverUrl);
      const res = await fetch(base + apiPath, {
        method,
        redirect: 'error',
        headers: { 'Content-Type': 'application/json', 'X-Device-Token': session.deviceToken },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      received = true;
      const data = await parseJsonResponse(res);
      const failed = !res.ok || !data.ok;
      const error = typeof data.error === 'string' ? data.error : '服务端请求失败 (HTTP ' + res.status + ')';
      if (stale()) throw new Error(failed ? error : '请求已被更新的状态取代');
      if (failed && !data.snapshot) {
        if (res.status >= 500) this.serverOnline = false;
        throw new Error(error);
      }
      // Even a rejected action (e.g. expired proposal) can carry a newer signed snapshot.
      verifying = true;
      const raw = data.snapshot as VerifiedServerSnapshot;
      const snap = await verifyAndHydrateRemoteSnapshot(
        raw, session.serverPublicKeyPem || raw?.serverPublicKeyPem, session.lastVerifiedRevision,
      )
        .catch((err) => { throw failed ? new Error(error) : err; });
      if (stale()) throw new Error(failed ? error : '请求已被更新的状态取代');
      if (snap.signedPolicy.revision < (session.lastVerifiedRevision ?? 0)) {
        throw new Error('检测到策略版本回滚，已拒绝覆盖');
      }
      verifying = false;
      this.committedSeq = seq;
      this.signatureValid = this.serverOnline = true;
      this.lastError = failed ? error : '';
      if ((snap.goalSet?.revision ?? 0) < (session.goalSetRevision ?? 0)) {
        snap.goalExpectationCredentials = [];
        delete snap.goalSet;
      } else session.goalSetRevision = snap.goalSet?.revision;
      session.lastVerifiedRevision = snap.signedPolicy.revision;
      this.publish(snap);
      if (failed) throw new Error(error);
      onVerified?.(data);
      this.scheduleRemotePoll();
      return snap;
    } catch (err) {
      if (!stale() && this.committedSeq !== seq) {
        if (verifying) this.signatureValid = false;
        else if (!received) this.serverOnline = false;
        this.lastError = err instanceof Error ? err.message : '无法连接守护服务端';
        await this.emitStatus();
      }
      throw err;
    } finally {
      if (!reading) this.pendingWrites--;
    }
  }

  async getRuntimeStatus(): Promise<DesktopRuntimeStatus> {
    const snap = this.store.snapshot;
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
      activeProcess: '',
      activeWindowTitle: '',
      extensionPath: import.meta.env.VIGIL_EXTENSION_DIR || 'extension/',
      firefoxZip: import.meta.env.VIGIL_FIREFOX_ZIP || undefined,
      firefoxVersion: import.meta.env.VIGIL_EXTENSION_VERSION,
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
    const snap = this.store.snapshot;
    if (snap && this.store.mode === 'local') {
      snap.stats = computeStatsFromSessions(snap.sessions, snap.emergency.phase);
    }
    return snap;
  }

  async connectLocalTrial(): Promise<VerifiedServerSnapshot> {
    const connection = ++this.connectionSeq;
    const [id, { createPreviewSnapshot }] = await Promise.all([this.ensureIdentity(), import('./preview')]);
    if (connection !== this.connectionSeq) throw new Error('预览已取消');
    const snap = createPreviewSnapshot(id);
    this.committedSeq = ++this.requestSeq;
    this.store = {
      mode: 'local', serverUrl: DEFAULT_SERVER_URL, deviceToken: '', serverPublicKeyPem: '',
      privacyMode: this.store.privacyMode, snapshot: null,
    };
    return this.signLocalPolicy(snap);
  }

  async pairRemoteServer(serverUrl: string, pairingCode: string): Promise<VerifiedServerSnapshot> {
    const connection = ++this.connectionSeq;
    const cleanUrl = assertAllowedRemoteServerUrl(serverUrl);
    let res: Response;
    try {
      res = await fetch(`${cleanUrl}/api/pair`, {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: pairingCode.trim(), deviceName: 'Web Browser', platform: 'web' }),
      });
    } catch (err) {
      throw err instanceof Error ? err : new Error('无法连接目标服务器');
    }
    const data = await parseJsonResponse(res);
    if (!res.ok || !data?.ok) {
      throw new Error(typeof data?.error === 'string' ? data.error : `配对失败 (HTTP ${res.status})`);
    }
    const rawSnap = data.snapshot as VerifiedServerSnapshot;
    const verifiedSnap = await verifyAndHydrateRemoteSnapshot(
      rawSnap,
      rawSnap.serverPublicKeyPem,
    );
    if (connection !== this.connectionSeq) throw new Error('配对已取消');
    this.signatureValid = this.serverOnline = true;
    this.lastError = '';
    this.clearLocalEmergencyTimer();
    this.committedSeq = ++this.requestSeq;
    this.store = {
      mode: 'remote',
      serverUrl: cleanUrl,
      deviceToken: String(data.deviceToken || ''),
      serverPublicKeyPem: verifiedSnap.serverPublicKeyPem,
      lastVerifiedRevision: verifiedSnap.signedPolicy.revision,
      goalSetRevision: verifiedSnap.goalSet?.revision,
      privacyMode: this.store.privacyMode,
      snapshot: verifiedSnap,
    };
    this.publish(verifiedSnap);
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
      return this.publish({ ...current });
    }

    const { setupPreviewPolicy } = await import('./preview');
    if (current !== this.store.snapshot) throw new Error('本地状态已更新');
    setupPreviewPolicy(current, payload);
    return this.signLocalPolicy(current);
  }

  private outboundText(text: string): string {
    return this.store.privacyMode ? stripUrlsInText(text) : text;
  }

  async updatePolicy(policy: PolicyConfig, auditTitle?: string, auditDetail?: string, baseDigest?: string): Promise<VerifiedServerSnapshot> {
    if (this.store.mode === 'remote') {
      return this.remoteFetch('/api/policy/update', 'POST', {
        policy, baseDigest, auditTitle, auditDetail: auditDetail && this.outboundText(auditDetail),
      });
    }
    const current = structuredClone(this.store.snapshot!);
    if (baseDigest !== undefined && current.signedPolicy?.digest !== baseDigest) {
      throw new Error('规则已有新版本，请重新编辑');
    }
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

  // Device administration requires the local server's admin token and local
  // device session (/api/admin/devices* or /api/guardian/devices*). A remote
  // browser session only holds its own device token, so never pretend it can
  // revoke or rotate other paired devices.
  async listPairedDevices(): Promise<VerifiedServerSnapshot['devices']> {
    throw new Error('远程连接模式无法在浏览器中管理已配对设备，请在已连接本机服务的桌面端设置中操作');
  }

  async revokePairedDevice(_deviceId: string): Promise<{ ok: boolean; devices: VerifiedServerSnapshot['devices'] }> {
    throw new Error('远程连接模式无法在浏览器中管理已配对设备，请在已连接本机服务的桌面端设置中操作');
  }

  async rotatePairedDeviceToken(_deviceId: string): Promise<{
    ok: boolean;
    deviceId: string;
    deviceToken: string;
    devices: VerifiedServerSnapshot['devices'];
  }> {
    throw new Error('远程连接模式无法在浏览器中管理已配对设备，请在已连接本机服务的桌面端设置中操作');
  }

  async guardianRequest(input: unknown): Promise<import('../types').GuardianOverview> {
    if (this.store.mode !== 'remote' || !this.store.snapshot?.agentBrain?.localGuardian) {
      throw new Error('请先配对已启用助手审批的设备');
    }
    let overview: import('../types').GuardianOverview | undefined;
    await this.remoteFetch('/api/guardian', 'POST', input, data => {
      if (typeof data.daily === 'number' && typeof data.remaining === 'number' && Array.isArray(data.history)) {
        overview = {
          daily: data.daily,
          remaining: data.remaining,
          ...(typeof data.unlimited === 'boolean' ? { unlimited: data.unlimited } : {}),
          ...(typeof data.maxMinutes === 'number' ? { maxMinutes: data.maxMinutes } : {}),
          history: data.history,
          ...(Array.isArray(data.rulePartners) ? { rulePartners: data.rulePartners } : {}),
          ...(Array.isArray(data.ruleProposals) ? { ruleProposals: data.ruleProposals } : {}),
          ...(typeof data.background === 'boolean' ? { background: data.background } : {}),
          ...(typeof data.fresh === 'boolean' ? { fresh: data.fresh } : {}),
        };
      }
    });
    if (!overview) throw new Error('未收到申请记录');
    return overview;
  }

  async sendChat(text: string, opts?: SendChatOptions): Promise<VerifiedServerSnapshot> {
    if (this.store.mode === 'remote') {
      const payload: Record<string, unknown> = { text: this.outboundText(text) };
      if (opts?.messageId) payload.messageId = opts.messageId;
      if (opts?.retryMessageId) payload.retryMessageId = opts.retryMessageId;
      return this.remoteFetch('/api/chat', 'POST', payload);
    }
    throw new Error('当前处于浏览器本地预览模式，无法直接联系外部助手，请在桌面端使用或配对远程服务器');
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
    const { applyPreviewProposal } = await import('./preview');
    if (current !== this.store.snapshot) throw new Error('本地状态已更新');
    applyPreviewProposal(current, msg.proposal);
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
    return this.publish({ ...current });
  }

  async simulateEmergency(decision: 'receive' | 'deny' | 'approve' | 'timeout') {
    if (!import.meta.env.DEV || this.store.mode !== 'local' || !this.store.snapshot) return;
    const snap = this.store.snapshot;
    const em = snap.emergency;
    if (em.phase !== 'waiting' || !em.target) return;
    const now = Date.now();
    if (decision === 'receive') {
      if (em.receivedAt) return;
      em.receivedAt = now;
      em.waitEndsAt = now + 60000;
    } else if (em.receivedAt) {
      em.phase = decision === 'deny' ? 'denied' : decision === 'approve' ? 'approved' : 'auto_released';
      em.releaseEndsAt = decision === 'deny' ? 0 : now + 1800000;
    }
    this.scheduleLocalEmergencyTransition();
    this.publish({...snap});
  }

  async startEmergency(reason: string, target: string): Promise<VerifiedServerSnapshot> {
    if (this.store.mode === 'remote') {
      return this.remoteFetch('/api/emergency/start', 'POST', { reason: this.outboundText(reason), target });
    }
    const current = this.store.snapshot!;
    const now = Date.now();
    current.emergency = {
      phase: 'waiting',
      requestId: `EMG-${Math.floor(now / 1000).toString(36).toUpperCase()}`,
      startedAt: now,
      target, waitEndsAt: 0,
      releaseEndsAt: 0,
      reason,
    };
    current.auditLog.unshift({
      id: `aud-${now}`,
      timestamp: now,
      kind: 'emergency',
      title: '发起紧急放行申请',
      detail: '等待助手收件',
    });
    this.scheduleLocalEmergencyTransition();
    return this.publish({ ...current });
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
    return this.publish({ ...current });
  }

  async completeFocusRound(minutes: number, taskName: string, goalIds?: string[]): Promise<VerifiedServerSnapshot> {
    const cleanGoalIds = Array.isArray(goalIds)
      ? [...new Set(goalIds.filter((id) => typeof id === 'string' && /^[A-Za-z0-9:_-]{1,128}$/.test(id)))].slice(0, 32)
      : undefined;
    if (this.store.mode === 'remote') {
      return this.remoteFetch('/api/focus/complete', 'POST', {
        minutes,
        taskName: this.outboundText(taskName),
        ...(cleanGoalIds?.length ? { goalIds: cleanGoalIds } : {}),
      });
    }
    const current = this.store.snapshot!;
    const now = Date.now();
    current.sessions = [
      ...current.sessions,
      {
        id: `sess-${now}`,
        date: todayIsoDate(),
        minutes,
        taskName,
        completedAt: now,
        ...(cleanGoalIds?.length ? { goalIds: cleanGoalIds } : {}),
      },
    ];
    current.auditLog.unshift({
      id: `aud-${now}`,
      timestamp: now,
      kind: 'focus',
      title: `完成 ${minutes} 分钟专注`,
      detail: `目标：${taskName}`,
    });
    current.stats = computeStatsFromSessions(current.sessions, current.emergency.phase);
    return this.publish({ ...current });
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
    return this.publish({ ...current });
  }

  async listVisibleWindows(): Promise<VisibleWindowInfo[]> {
    return [];
  }

  async listInstalledApps(): Promise<DetectedAppInfo[]> {
    return [];
  }

  devReplaceSnapshot(snapshot: VerifiedServerSnapshot): VerifiedServerSnapshot {
    if (!import.meta.env.DEV) throw new Error('仅开发预览可注入本地演示状态');
    if (this.store.mode !== 'local' || !this.store.snapshot) throw new Error('仅开发预览的本地模式可注入演示状态');
    const next = structuredClone(snapshot);
    next.stats = computeStatsFromSessions(next.sessions, next.emergency?.phase);
    this.store.snapshot = next;
    saveWebSession(this.store);
    const emitted = structuredClone(next);
    this.emitSnapshot(emitted);
    return structuredClone(next);
  }

  async resetLocalState(): Promise<void> {
    this.connectionSeq++;
    this.committedSeq = ++this.requestSeq;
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
      serverUrl: DEFAULT_SERVER_URL,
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

  async getLocalGuardianConfig(): Promise<LocalGuardianConfig | null> {
    return null;
  }

  async saveLocalGuardianConfig(): Promise<LocalGuardianConfig> {
    throw new Error('仅桌面端支持配置助手');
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
        const base = assertAllowedRemoteServerUrl(this.store.serverUrl);
        const res = await fetch(`${base}/api/presets/external`, {
          redirect: 'error',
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
    const online = isRemote ? this.serverOnline : Boolean(snap);
    const status = guardianStatus(snap?.agentBrain, await this.getRuntimeStatus());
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
        status: status.online ? 'ok' : 'warn',
        label: isRemote ? status.label : '仅桌面端 / 远程可用',
        detail: !isRemote
          ? '浏览器本地预览无法直接联系外部助手'
          : snap?.agentName || '未配置远程守护助手',
        online: status.online,
        mode: status.mode,
        relayOnline: status.relayOnline,
      },
      extension: {
        status: 'warn',
        label: '仅桌面端桥接',
        detail: '浏览器预览模式无本地桥接',
        connected: false,
        lastSeenAt: 0,
        bridgePort: DEFAULT_BROWSER_BRIDGE_PORT,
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

  async getAppChanges(): Promise<AppChangeEvent[]> {
    return [];
  }

  async dismissAppChanges(): Promise<AppChangeEvent[]> {
    return [];
  }

  async scanAppChanges(): Promise<AppChangeEvent[]> {
    return [];
  }

  async setAutoDetectAppChanges(_enabled: boolean): Promise<DesktopRuntimeStatus> {
    return this.getRuntimeStatus();
  }

  onAppChanges(): () => void {
    return () => {};
  }
}

export function createVigilClient(): VigilClient {
  const desktop = typeof window !== 'undefined' ? window.vigilDesktop || window.vigil : undefined;
  if (desktop) {
    return createDesktopClient(desktop, WEB_SESSION_KEY);
  }
  return new WebVigilClient();
}

export { sha256Hex };
