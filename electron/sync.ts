import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app, safeStorage } from 'electron';
import { loadExternalLocalPreset } from './externalPreset';
import type { BonusGrant, GroupGrant, PolicyConfig, TempGrant } from './policyEval';
import {
  extractRegistrableHost,
  sanitizeTelemetryForPrivacy,
  stripUrlsInText,
  type HeartbeatTelemetry,
} from './privacy';
import { DesktopRelayClient } from './relayClient';
import type {
  ConnectionMode,
  DesktopSettings,
  ExternalLocalPreset,
  LlmTestResult,
  PublicLlmConfig,
  SaveLlmConfigInput,
} from './sharedTypes';
import { LocalServerManager } from './localServer';
import { isLoopbackHttpUrl } from './securityHelpers';
import {
  computePublicKeyFingerprint,
  TrustStore,
  type SafeStorageLike,
  verifyBonusGrantLocally,
  verifyGroupGrantLocally,
  verifyRevokeTokenLocally,
  verifySignedPolicyLocally,
  verifyTempGrantLocally,
  verifyTimedTokenLocally,
} from './trustStore';

export const ALLOWED_RECOVERY_ACTIONS = new Set([
  'challenge',
  'inspect',
  'confirm',
  'veto',
  'cancel',
] as const);

export interface VerifiedServerSnapshot {
  serverVersion?: string;
  serverFingerprint: string;
  serverPublicKeyPem: string;
  authorityMode?: 'server' | 'external_pa';
  agentName: string;
  onboardingDone: boolean;
  policy: PolicyConfig;
  signedPolicy: {
    payload: string;
    digest: string;
    signature: string;
    fingerprint: string;
    signedAt: number;
    revision: number;
    verified: boolean;
  };
  activeGrant: GroupGrant | null;
  bonusGrant?: BonusGrant | null;
  tempGrants?: TempGrant[];
  legacyUnlocked: boolean;
  legacyUnlockUntil: number;
  legacyUnlockToken?: string;
  curfewPassActive?: boolean;
  curfewPassUntil?: number;
  curfewPassToken?: string;
  emergency: any;
  emergencyDecisionToken?: string;
  messages: any[];
  auditLog: any[];
  recovery: any;
  sessions: any[];
  stats: {
    todayFocusMinutes: number;
    todayRounds: number;
    streakDays: number;
    trustScore: number;
    blockedAttemptsToday: number;
  };
  devices: any[];
  telemetryFreshness?: {
    hasDevice: boolean;
    isFresh: boolean;
    policyMatches: boolean;
    ageSeconds: number | null;
    warning?: string;
  };
  pairingCode?: string;
  usage?: {
    date: string;
    graceUsedToday: number;
    legacyUsedMinutes: number;
    groupUsed: Record<string, number>;
    blockedAttemptsToday: number;
  };
  pendingChat?: {
    id: string;
    userMessageId: string;
    text: string;
    createdAt: number;
    status: 'waiting' | 'error';
    delivery?: 'delivered' | 'queued';
    error?: string;
  } | null;
  streamingReply?: {
    id: string;
    text: string;
    updatedAt: number;
  } | null;
  relayPresence?: {
    agentOnline: boolean;
    agentCount: number;
    agents?: Array<{
      id?: string;
      name?: string;
      client?: string;
    }>;
    queuedForAgent: number;
    agentTyping: boolean;
    agentActivity: string;
    lastAgentSeenAt: number;
  };
  agentBrain?: {
    mode: 'relay' | 'webhook' | 'mcp_inbox' | 'llm' | 'unconfigured';
    authorityMode?: 'server' | 'external_pa';
    relayOnline?: boolean;
    relayAgentCount?: number;
    queuedForAgent?: number;
    agentTyping?: boolean;
    agentActivity?: string;
    lastAgentSeenAt?: number;
    webhookConfigured: boolean;
    webhookUrlMasked: string;
    llmConfigured: boolean;
    lastWebhookAt?: number;
    lastWebhookOk?: boolean | null;
    lastWebhookError?: string;
  };
}

export class HttpRequestError extends Error {
  public readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'HttpRequestError';
    this.status = status;
  }
}

export function shouldReuseSavedLlmApiKey(targetBaseUrl: string, savedBaseUrl: string): boolean {
  try {
    const a = new URL(String(targetBaseUrl || '').trim());
    const b = new URL(String(savedBaseUrl || '').trim());
    return a.origin === b.origin;
  } catch {
    return false;
  }
}

export function isBlockedLlmUrl(urlStr: string): boolean {
  try {
    const u = new URL(urlStr);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return true;
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (!host || host === '0.0.0.0' || host === '::') return true;
    if (/^169\.254\./.test(host)) return true;
    if (/^::ffff:169\.254\./.test(host)) return true;
    if (/^fe[89ab][0-9a-f]:/i.test(host)) return true;
    return false;
  } catch {
    return true;
  }
}

const DEFAULT_SETTINGS: DesktopSettings = {
  connectionMode: 'unconfigured',
  serverUrl: 'http://127.0.0.1:47820',
  deviceId: '',
  deviceToken: '',
  serverPublicKeyPem: '',
  serverFingerprint: '',
  launchOnBoot: false,
  onboardingDone: false,
  privacyMode: false,
};

export class SyncEngine extends EventEmitter {
  private settings: DesktopSettings;
  private settingsPath: string;
  private vaultPath: string;
  private storageImpl: SafeStorageLike | null;
  private localServer: LocalServerManager;
  public trustStore: TrustStore;
  public relayClient: DesktopRelayClient;

  private snapshot: VerifiedServerSnapshot | null = null;
  private syncTimer: NodeJS.Timeout | null = null;
  private fastPollTimer: NodeJS.Timeout | null = null;
  private localTrustTimer: NodeJS.Timeout | null = null;
  private pendingBlockedCount = 0;
  private lastBlockedUrlTimes = new Map<string, number>();
  private inflightWsMessages = new Map<
    string,
    { msg: any; sentAt: number; fallbackTimer: NodeJS.Timeout | null }
  >();
  private recentWsSent = new Map<string, { msg: any; sentAt: number }>();
  private recentWsReplies = new Map<string, { msg: any; receivedAt: number }>();
  private recentWsSeenIds = new Map<string, number>();
  private recentWsTempGrants = new Map<string, { grant: TempGrant; addedAt: number }>();
  private lastWsBonusAt = 0;
  private lastWsReplyClearedAt = 0;
  private activeGraceUntilMs = 0;
  private activeGraceUntilMonoMs = 0;
  private heartbeatInFlight = false;
  private stateSeq = 0;

  public serverOnline = false;
  public signatureValid = true;
  public lastError = '';

  constructor(
    localServer: LocalServerManager,
    opts?: { userDataDir?: string; safeStorage?: SafeStorageLike | null },
  ) {
    super();
    this.localServer = localServer;
    const userDataDir = opts?.userDataDir || app.getPath('userData');
    this.settingsPath = path.join(userDataDir, 'device-config.json');
    this.vaultPath = path.join(userDataDir, 'trust-vault.dat');
    this.storageImpl = opts && 'safeStorage' in opts ? opts.safeStorage || null : safeStorage;
    this.settings = this.loadSettings();
    this.trustStore = new TrustStore(this.vaultPath, this.storageImpl);
    this.localServer.setLlmConfigProvider(() => this.trustStore.getLlmConfigInternal());
    this.relayClient = new DesktopRelayClient();
    this.relayClient.setPrivacyMode(Boolean(this.settings.privacyMode));
    this.bindRelayEvents();

    if (this.trustStore.isVaultLocked()) {
      this.signatureValid = false;
      this.lastError = '本地信任保险库校验失败，拒绝加载未受保护数据';
      return;
    }

    // Hydrate offline verified snapshot immediately so protection works before network is ready
    const cached = this.trustStore.getOfflineSnapshot();
    if (cached && this.settings.deviceToken) {
      const snap = structuredClone(cached);
      if (this.trustStore.data.retainedRulesSnapshot) {
        if (this.verifyRetainedSnapshotOnColdStart(snap)) {
          this.snapshot = this.mergeLocalTrustState(snap);
        } else {
          this.signatureValid = false;
          this.lastError = '接续留存策略签名校验失败，等待新权威发布可信规则';
        }
      } else if (this.verifyAndSanitizeSnapshot(snap).ok) {
        this.snapshot = this.mergeLocalTrustState(snap);
      } else {
        this.signatureValid = false;
        this.lastError = '本地策略签名校验失败，等待可信规则';
      }
    }
  }

  private verifyRetainedSnapshotOnColdStart(snap: VerifiedServerSnapshot): boolean {
    let retainedPem = this.trustStore.data.retainedRulesPublicKeyPem || '';
    if (!retainedPem && snap.serverPublicKeyPem) {
      try {
        const fp = computePublicKeyFingerprint(snap.serverPublicKeyPem);
        if (this.trustStore.data.retiredFingerprints.includes(fp)) {
          retainedPem = snap.serverPublicKeyPem;
        }
      } catch {
        return false;
      }
    }
    if (!retainedPem) return false;
    const verified = verifySignedPolicyLocally(retainedPem, snap.signedPolicy);
    if (!verified.ok) return false;

    snap.policy = structuredClone(verified.policy);
    snap.signedPolicy.digest = verified.digest;
    snap.signedPolicy.revision = verified.revision;
    snap.signedPolicy.verified = true;
    // Retained pre-handover rules never carry over old temporary unlocks or grants
    snap.activeGrant = null;
    snap.bonusGrant = null;
    snap.tempGrants = [];
    snap.curfewPassActive = false;
    snap.curfewPassUntil = 0;
    snap.curfewPassToken = '';
    snap.legacyUnlocked = false;
    snap.legacyUnlockUntil = 0;
    snap.legacyUnlockToken = '';
    return true;
  }

  private bindRelayEvents(): void {
    this.relayClient.on('state-changed', () => {
      if (this.snapshot) {
        this.applyRelayPresenceToSnapshot(this.snapshot);
        this.emit('snapshot-updated', this.snapshot);
      }
      this.emit('status-changed');
    });

    this.relayClient.on('welcome', () => {
      this.flushPendingNotices();
    });

    this.relayClient.on('ack', (ack: { id?: string; delivered?: boolean; late?: boolean }) => {
      if (!ack?.id) return;
      const inflight = this.inflightWsMessages.get(ack.id);
      if (inflight) {
        if (inflight.fallbackTimer) clearTimeout(inflight.fallbackTimer);
        this.inflightWsMessages.delete(ack.id);
      }
      const nextReceipt = ack.delivered ? 'delivered' : 'queued';
      const recent = this.recentWsSent.get(ack.id);
      if (recent?.msg) {
        recent.msg.receipt = nextReceipt;
      }
      this.trustStore.ackNotice(ack.id);
      if (this.snapshot?.messages) {
        const msg = this.snapshot.messages.find((m) => m.id === ack.id);
        if (msg && msg.role === 'user') {
          msg.receipt = nextReceipt;
          if (this.snapshot.pendingChat && this.snapshot.pendingChat.userMessageId === ack.id) {
            this.snapshot.pendingChat.delivery = nextReceipt;
          }
          this.emit('snapshot-updated', this.snapshot);
        }
      }
    });

    this.relayClient.on('seen', (evt: { id?: string }) => {
      if (!this.snapshot?.messages) return;
      const target = evt?.id
        ? this.snapshot.messages.find((m) => m.id === evt.id)
        : [...this.snapshot.messages].reverse().find((m) => m.role === 'user');
      if (target && target.role === 'user' && target.receipt !== 'queued') {
        this.recentWsSeenIds.set(target.id, Date.now());
        const recent = this.recentWsSent.get(target.id);
        if (recent?.msg) {
          recent.msg.receipt = 'seen';
        }
        this.snapshot.messages = this.snapshot.messages.map((m) =>
          m.id === target.id ? { ...m, receipt: 'seen' } : m,
        );
        this.emit('snapshot-updated', this.snapshot);
      }
    });

    this.relayClient.on(
      'reply_chunk',
      (evt: { id?: string; delta?: string; text?: string; done?: boolean }) => {
        if (!this.snapshot) return;
        const streamId = String(evt?.id || this.snapshot.streamingReply?.id || 'stream');
        const prev =
          this.snapshot.streamingReply && this.snapshot.streamingReply.id === streamId
            ? this.snapshot.streamingReply.text
            : '';
        const nextText =
          typeof evt?.text === 'string' ? evt.text : `${prev}${String(evt?.delta || '')}`;
        this.snapshot.streamingReply = nextText
          ? { id: streamId, text: nextText, updatedAt: Date.now() }
          : null;
        if (this.snapshot.relayPresence) {
          this.snapshot.relayPresence.agentTyping = false;
          this.snapshot.relayPresence.agentActivity = '';
        }
        if (this.snapshot.agentBrain) {
          this.snapshot.agentBrain.agentTyping = false;
          this.snapshot.agentBrain.agentActivity = '';
        }
        this.emit('snapshot-updated', this.snapshot);
      },
    );

    this.relayClient.on('reply', (evt: { id?: string; text?: string; message?: any; ts?: number; replyTo?: string }) => {
      const replyMsg = evt.message || {
        id: evt.id || `g-rel-${Date.now()}`,
        role: 'guardian',
        text: String(evt.text || ''),
        timestamp: evt.ts || Date.now(),
      };
      const receivedAt = Date.now();
      this.lastWsReplyClearedAt = receivedAt;
      if (replyMsg.text) {
        this.recentWsReplies.set(replyMsg.id, { msg: replyMsg, receivedAt });
      }
      if (this.snapshot) {
        const explicitReplyTo = String(
          replyMsg?.replyTo || replyMsg?.reply_to || evt?.replyTo || '',
        ).trim();
        let seenTargetId = '';
        if (explicitReplyTo) {
          const matched = this.snapshot.messages.find(
            (m) => m.role === 'user' && m.id === explicitReplyTo && m.receipt !== 'queued',
          );
          if (matched) seenTargetId = matched.id;
        } else if (this.snapshot.pendingChat?.userMessageId) {
          const matched = this.snapshot.messages.find(
            (m) =>
              m.role === 'user' &&
              m.id === this.snapshot!.pendingChat!.userMessageId &&
              m.receipt !== 'queued',
          );
          if (matched) seenTargetId = matched.id;
        } else {
          let lastGuardianIdx = -1;
          for (let i = this.snapshot.messages.length - 1; i >= 0; i--) {
            if (this.snapshot.messages[i].role === 'guardian') {
              lastGuardianIdx = i;
              break;
            }
          }
          for (let i = this.snapshot.messages.length - 1; i > lastGuardianIdx; i--) {
            const m = this.snapshot.messages[i];
            if (m.role === 'user' && m.receipt !== 'queued') {
              seenTargetId = m.id;
              break;
            }
          }
        }
        if (seenTargetId) {
          this.recentWsSeenIds.set(seenTargetId, receivedAt);
          const recent = this.recentWsSent.get(seenTargetId);
          if (recent?.msg) recent.msg.receipt = 'seen';
          const inflight = this.inflightWsMessages.get(seenTargetId);
          if (inflight) {
            if (inflight.fallbackTimer) clearTimeout(inflight.fallbackTimer);
            this.inflightWsMessages.delete(seenTargetId);
          }
        }
        const nextMessages = this.snapshot.messages.map((m) =>
          seenTargetId && m.id === seenTargetId && m.receipt !== 'seen'
            ? { ...m, receipt: 'seen' }
            : m,
        );
        if (replyMsg.text && !nextMessages.some((m) => m.id === replyMsg.id)) {
          nextMessages.push(replyMsg);
        }
        this.snapshot.messages = nextMessages;
        this.snapshot.streamingReply = null;
        this.snapshot.pendingChat = null;
        if (this.snapshot.relayPresence) {
          this.snapshot.relayPresence.agentTyping = false;
          this.snapshot.relayPresence.agentActivity = '';
        }
        if (this.snapshot.agentBrain) {
          this.snapshot.agentBrain.agentTyping = false;
          this.snapshot.agentBrain.agentActivity = '';
        }
        this.syncFastPoll(false);
        this.emit('snapshot-updated', this.snapshot);
      }
      if (replyMsg?.proposal) {
        void this.refreshState();
      }
    });

    this.relayClient.on('verdict', (evt: { token?: string }) => {
      const token = String(evt?.token || '').trim();
      const pubPem = this.getActiveAuthorityPem();
      let appliedImmediately = false;
      if (token && pubPem) {
        const now = Date.now();
        if (token.startsWith('emergency1:')) {
          appliedImmediately = this.trustStore.applySignedEmergencyVerdict(token);
        } else if (token.startsWith('veto1:')) {
          appliedImmediately = this.trustStore.vetoLocalRecovery(token, now);
        } else if (token.startsWith('temp1:')) {
          const tg = verifyTempGrantLocally(pubPem, token, now);
          if (tg) {
            this.trustStore.addVerifiedTempGrant(tg, now);
            this.recentWsTempGrants.set(tg.id, { grant: tg, addedAt: now });
            if (this.snapshot) {
              const rest = (this.snapshot.tempGrants || []).filter((g) => g.expiresAt > now && g.id !== tg.id);
              this.snapshot.tempGrants = [...rest, tg];
            }
            appliedImmediately = true;
          }
        } else if (token.startsWith('bonus1:')) {
          const bg = verifyBonusGrantLocally(pubPem, token);
          const revokeMs = (this.trustStore.data.lastRevokeEpoch || 0) * 1000;
          if (bg && bg.issuedAt >= revokeMs) {
            this.lastWsBonusAt = now;
            this.trustStore.setVerifiedBonusGrant(bg);
            if (this.snapshot) this.snapshot.bonusGrant = bg;
            appliedImmediately = true;
          }
        } else if (/^group[12]:/.test(token) && this.snapshot?.signedPolicy?.digest) {
          const g = verifyGroupGrantLocally(
            pubPem,
            { token } as any,
            this.snapshot.signedPolicy.digest,
            now,
          );
          if (g) {
            this.snapshot.activeGrant = g;
            appliedImmediately = true;
          }
        } else if (token.startsWith('curfew1:') && this.snapshot) {
          const until = verifyTimedTokenLocally(pubPem, 'curfew1', token, now);
          if (until > now) {
            this.snapshot.curfewPassToken = token;
            this.snapshot.curfewPassUntil = until;
            this.snapshot.curfewPassActive = true;
            appliedImmediately = true;
          }
        } else if (token.startsWith('unlock1:') && this.snapshot) {
          const until = verifyTimedTokenLocally(pubPem, 'unlock1', token, now);
          if (until > now) {
            this.snapshot.legacyUnlockToken = token;
            this.snapshot.legacyUnlockUntil = until;
            this.snapshot.legacyUnlocked = true;
            appliedImmediately = true;
          }
        } else if (token.startsWith('revoke1:')) {
          const rev = verifyRevokeTokenLocally(pubPem, token);
          if (rev && this.trustStore.applyLocalRevoke(rev.scope, rev.issuedSec, token)) {
            const s = rev.scope;
            if (s === 'all' || s === 'temp') {
              this.recentWsTempGrants.clear();
            } else if (s.startsWith('id:')) {
              this.recentWsTempGrants.delete(s.slice(3));
            }
            if (s === 'all' || s === 'bonus') {
              this.lastWsBonusAt = 0;
            }
            if (this.snapshot) {
              if (s === 'all' || s === 'groups') this.snapshot.activeGrant = null;
              if (s === 'all' || s === 'bonus') this.snapshot.bonusGrant = null;
              if (s === 'all' || s === 'legacy') {
                this.snapshot.legacyUnlocked = false;
                this.snapshot.legacyUnlockUntil = 0;
                this.snapshot.legacyUnlockToken = '';
              }
              if (s === 'all' || s === 'temp') {
                this.snapshot.tempGrants = [];
              } else if (s.startsWith('id:')) {
                const tid = s.slice(3);
                this.snapshot.tempGrants = (this.snapshot.tempGrants || []).filter((g) => g.id !== tid);
              }
              if (s === 'all') {
                this.snapshot.curfewPassActive = false;
                this.snapshot.curfewPassUntil = 0;
                this.snapshot.curfewPassToken = '';
              }
            }
            appliedImmediately = true;
          }
        }
        if (appliedImmediately && this.snapshot) {
          this.snapshot = this.mergeLocalTrustState(this.snapshot);
          this.emit('snapshot-updated', this.snapshot);
        }
      }
      void this.refreshState();
    });

    this.relayClient.on('policy_updated', () => {
      void this.refreshState();
    });
  }

  private getActiveAuthorityPem(): string {
    return this.trustStore.data.activePublicKeyPem || this.settings.serverPublicKeyPem || '';
  }

  private flushPendingNotices(): void {
    if (!this.relayClient.connected) return;
    for (const notice of this.trustStore.data.pendingNotices) {
      this.relayClient.sendAlert(notice.id, notice.text, {
        kind: notice.kind,
        requestId: notice.requestId,
      });
    }
  }

  private applyRelayPresenceToSnapshot(snap: VerifiedServerSnapshot): void {
    const wsConnected = this.relayClient.connected;
    const liveOnline = wsConnected
      ? this.relayClient.agentOnline
      : Boolean(snap.relayPresence?.agentOnline);
    const liveTyping = wsConnected
      ? this.relayClient.agentTyping
      : Boolean(snap.relayPresence?.agentTyping);
    const liveActivity = wsConnected
      ? this.relayClient.agentActivity
      : snap.relayPresence?.agentActivity || '';
    const liveConnectedName = String(
      snap.relayPresence?.agents?.find((a) => a?.name && a.name !== 'Personal Agent')?.name || '',
    ).trim();
    const resolvedName =
      liveConnectedName ||
      (this.relayClient.agentName && this.relayClient.agentName !== 'Personal Agent'
        ? this.relayClient.agentName
        : '');
    if (resolvedName) {
      snap.agentName = resolvedName;
      if (snap.policy) {
        snap.policy.agentName = resolvedName;
      }
    }
    if (snap.agentBrain) {
      snap.agentBrain.relayOnline = liveOnline;
      snap.agentBrain.agentTyping = liveTyping;
      snap.agentBrain.agentActivity = liveActivity;
      snap.agentBrain.authorityMode = this.trustStore.data.authorityMode || snap.authorityMode || 'server';
    }
    if (snap.relayPresence) {
      snap.relayPresence.agentOnline = liveOnline;
      snap.relayPresence.agentTyping = liveTyping;
      snap.relayPresence.agentActivity = liveActivity;
    }
  }

  // Only the local foreground clock spends minutes. Heartbeats mirror this ledger,
  // never round-trip server estimates back into the desktop's enforcement inputs.
  private projectUsage(snap: VerifiedServerSnapshot): void {
    this.trustStore.ensureUsageDate();
    const u = this.trustStore.data.dailyUsage;
    const groupUsed = Object.fromEntries(Object.entries(u.groupSeconds).map(([id, sec]) => [id, sec / 60]));
    snap.policy.graceUsedToday = u.graceUsedToday;
    snap.policy.legacyUsedMinutes = u.legacySeconds / 60;
    for (const g of snap.policy.appGroups) g.usedMinutes = groupUsed[g.id] ?? 0;
    snap.usage = {
      date: u.date, graceUsedToday: u.graceUsedToday, legacyUsedMinutes: u.legacySeconds / 60,
      groupUsed, blockedAttemptsToday: snap.usage?.date === u.date ? snap.usage.blockedAttemptsToday : 0,
    };
    const grant = snap.activeGrant;
    if (grant && grant.expiresAt === undefined) {
      grant.usedSeconds = this.trustStore.data.grantSeconds[grant.id] || 0;
    }
    const bonus = snap.bonusGrant;
    if (bonus) {
      bonus.usedSeconds = this.trustStore.data.grantSeconds[bonus.id] || 0;
    }
  }

  private mergeLocalTrustState(snap: VerifiedServerSnapshot): VerifiedServerSnapshot {
    this.projectUsage(snap);
    // Always enforce local DPAPI-backed emergency state — never accept unsigned server
    // emergency.phase === 'approved' when local emergency is idle or denied.
    snap.emergency = { ...this.trustStore.data.emergency };
    // Never let an unsigned server snapshot spoof authorityMode or downgrade onboardingDone
    // to disable DesktopEnforcer / BrowserBridgeServer.
    snap.authorityMode = this.trustStore.data.authorityMode || 'server';
    if (this.settings.onboardingDone || this.trustStore.data.onboardingDone) {
      snap.onboardingDone = true;
    }
    const localRec = this.trustStore.data.recovery;
    if (localRec.step !== 'idle') {
      snap.recovery = { ...localRec };
    }
    this.applyRelayPresenceToSnapshot(snap);
    return snap;
  }

  private loadSettings(): DesktopSettings {
    try {
      if (fs.existsSync(this.settingsPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.settingsPath, 'utf8'));
        return { ...DEFAULT_SETTINGS, ...parsed };
      }
    } catch {
      // ignore corrupt settings
    }
    return { ...DEFAULT_SETTINGS };
  }

  public saveSettings(patch?: Partial<DesktopSettings>): DesktopSettings {
    if (patch) {
      this.settings = { ...this.settings, ...patch };
    }
    fs.mkdirSync(path.dirname(this.settingsPath), { recursive: true });
    fs.writeFileSync(this.settingsPath, JSON.stringify(this.settings, null, 2), 'utf8');
    return this.settings;
  }

  public getSettings(): DesktopSettings {
    return { ...this.settings };
  }

  public isPrivacyMode(): boolean {
    return Boolean(this.settings.privacyMode);
  }

  public setPrivacyMode(enabled: boolean): boolean {
    const next = Boolean(enabled);
    this.saveSettings({ privacyMode: next });
    this.relayClient.setPrivacyMode(next);
    this.emit('status-changed');
    return next;
  }

  public getBridgeToken(): string {
    return this.trustStore.getOrCreateBridgeToken();
  }

  public getLlmConfig(): PublicLlmConfig {
    return this.trustStore.getPublicLlmConfig();
  }

  public async saveLlmConfig(input: SaveLlmConfigInput): Promise<PublicLlmConfig> {
    const publicCfg = this.trustStore.saveLlmConfig(input);
    const fullCfg = this.trustStore.getLlmConfigInternal();

    // Only push to and apply snapshots from the bundled local server when in local mode.
    if (this.settings.connectionMode === 'local') {
      const pushed = await this.localServer.pushLlmConfigLive(fullCfg);
      if (pushed.ok && pushed.snapshot) {
        this.applyVerifiedSnapshot(pushed.snapshot);
      } else if (!pushed.ok && pushed.error) {
        this.lastError = pushed.error;
      }
    }

    this.emit('status-changed');
    return publicCfg;
  }

  public async testLlmConnection(draft?: {
    baseUrl?: string;
    apiKey?: string;
    model?: string;
  }): Promise<LlmTestResult> {
    const saved = this.trustStore.getLlmConfigInternal();
    const baseUrl = String(draft?.baseUrl ?? saved.baseUrl ?? '').trim().replace(/\/$/, '');
    const explicitKey = typeof draft?.apiKey === 'string' && draft.apiKey.trim() !== '' ? draft.apiKey.trim() : '';
    // Only reuse the DPAPI-stored API key when testing the exact same origin as saved.baseUrl.
    const canReuseSavedKey = !explicitKey && shouldReuseSavedLlmApiKey(baseUrl, saved.baseUrl);
    const apiKey = explicitKey || (canReuseSavedKey ? saved.apiKey.trim() : '');
    const model = String(draft?.model ?? saved.model ?? '').trim();

    if (!/^https?:\/\//i.test(baseUrl) || isBlockedLlmUrl(baseUrl)) {
      return { ok: false, latencyMs: 0, error: 'Base URL 无效或指向受限地址（需为合法 http:// 或 https:// 地址）' };
    }
    if (!model) {
      return { ok: false, latencyMs: 0, error: '请填写模型名称（例如 gpt-4o-mini / deepseek-chat / qwen2.5）' };
    }

    const isLocalOllama = isLoopbackHttpUrl(baseUrl);
    if (!apiKey && !isLocalOllama) {
      return {
        ok: false,
        latencyMs: 0,
        error:
          saved.apiKey.trim() && !canReuseSavedKey
            ? '更换 Base URL 时出于安全保护不会复用旧 API Key，请重新填写 API Key'
            : '请填写 API Key（本地 Ollama 可留空）',
      };
    }

    const startedAt = Date.now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12_000);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    try {
      const res = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model,
          max_tokens: 12,
          temperature: 0,
          messages: [{ role: 'user', content: 'Reply with OK' }],
        }),
        signal: ctrl.signal,
      });
      const latencyMs = Date.now() - startedAt;
      const text = await res.text();
      let parsed: any = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = null;
      }

      if (!res.ok) {
        const errMsg =
          parsed?.error?.message ||
          parsed?.message ||
          (text ? text.slice(0, 160) : `HTTP ${res.status}`);
        return {
          ok: false,
          latencyMs,
          model,
          error: `模型接口返回 ${res.status}：${String(errMsg).slice(0, 180)}`,
        };
      }

      const replyPreview = String(
        parsed?.choices?.[0]?.message?.content || parsed?.choices?.[0]?.text || 'OK',
      )
        .replace(/[\r\n]+/g, ' ')
        .trim()
        .slice(0, 80);

      return {
        ok: true,
        latencyMs,
        model: String(parsed?.model || model),
        replyPreview: replyPreview || 'OK',
      };
    } catch (err) {
      const latencyMs = Date.now() - startedAt;
      const rawMsg = err instanceof Error ? err.message : String(err);
      const isAbort = err instanceof Error && err.name === 'AbortError';
      return {
        ok: false,
        latencyMs,
        model,
        error: isAbort ? '连接超时（12 秒无响应），请检查 Base URL 或网络代理' : `连接失败：${rawMsg}`,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  public getExternalPreset(): ExternalLocalPreset {
    return loadExternalLocalPreset();
  }

  public async probeServerHealth(): Promise<{
    reachable: boolean;
    signatureValid: boolean;
    agentBrain?: {
      mode?: string;
      online?: boolean;
      relayOnline?: boolean;
      llmConfigured?: boolean;
      webhookConfigured?: boolean;
    };
  }> {
    if (!this.settings.serverUrl) {
      return { reachable: false, signatureValid: this.signatureValid };
    }
    const base = this.settings.serverUrl.replace(/\/$/, '');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 2000);
    try {
      const res = await fetch(`${base}/health`, { signal: ctrl.signal });
      if (!res.ok) {
        return { reachable: false, signatureValid: this.signatureValid };
      }
      const data = (await res.json()) as any;
      return {
        reachable: Boolean(data?.ok),
        signatureValid:
          typeof data?.signature?.valid === 'boolean'
            ? data.signature.valid && this.signatureValid
            : this.signatureValid,
        agentBrain: data?.agentBrain,
      };
    } catch {
      return { reachable: false, signatureValid: this.signatureValid };
    } finally {
      clearTimeout(timer);
    }
  }

  public getSnapshot(): VerifiedServerSnapshot | null {
    return this.snapshot;
  }

  private verifyAndSanitizeSnapshot(
    rawSnap: VerifiedServerSnapshot,
    expectedPem?: string,
  ): { ok: boolean; revision: number } {
    // Non-pairing flows must strictly verify against the locally pinned authority key
    // and never fall back to an untrusted rawSnap.serverPublicKeyPem.
    const pem = expectedPem || this.getActiveAuthorityPem();
    if (!pem) {
      return { ok: false, revision: 0 };
    }
    const verifiedPolicy = verifySignedPolicyLocally(pem, rawSnap.signedPolicy);
    if (!verifiedPolicy.ok) {
      return { ok: false, revision: 0 };
    }

    // Prevent revision rollback against the same pinned authority key
    if (
      !expectedPem &&
      this.trustStore.data.activePublicKeyPem &&
      verifiedPolicy.revision < this.trustStore.data.lastVerifiedRevision
    ) {
      return { ok: false, revision: 0 };
    }

    rawSnap.policy = structuredClone(verifiedPolicy.policy);
    rawSnap.signedPolicy.digest = verifiedPolicy.digest;
    rawSnap.signedPolicy.revision = verifiedPolicy.revision;
    rawSnap.signedPolicy.verified = true;

    if (rawSnap.agentName && rawSnap.agentName.trim()) {
      rawSnap.policy.agentName = rawSnap.agentName.trim();
    }

    // A delayed heartbeat may predate a grant. A newer signed policy (including lock-now)
    // replaces the digest and revokes all grants that were bound to the previous policy.
    const now = Date.now();
    const revokeMs = (this.trustStore.data.lastRevokeEpoch || 0) * 1000;
    const rawGrant = verifyGroupGrantLocally(pem, rawSnap.activeGrant, verifiedPolicy.digest, now);
    const grant = rawGrant && (rawGrant.expiresAt !== undefined || rawGrant.issuedAt >= revokeMs) ? rawGrant : null;
    const local = this.snapshot?.activeGrant;
    const retain = !expectedPem && local && local.expiresAt === undefined &&
      local.issuedAt >= revokeMs &&
      local.configDigest === verifiedPolicy.digest && (!grant || grant.issuedAt < local.issuedAt);
    rawSnap.activeGrant = retain ? local : grant;

    // Independently verify scoped temp grants and preserve freshly relay-delivered grants across delayed heartbeats
    const verifiedTemps: TempGrant[] = [];
    for (const item of Array.isArray(rawSnap.tempGrants) ? rawSnap.tempGrants : []) {
      const tg = verifyTempGrantLocally(pem, item?.token, now);
      if (tg && !verifiedTemps.some((x) => x.id === tg.id)) verifiedTemps.push(tg);
    }
    if (!expectedPem) {
      for (const [id, entry] of this.recentWsTempGrants.entries()) {
        if (entry.grant.expiresAt <= now || now - entry.addedAt > 15_000) {
          this.recentWsTempGrants.delete(id);
          continue;
        }
        if (entry.addedAt >= revokeMs && !verifiedTemps.some((x) => x.id === id)) {
          verifiedTemps.push(entry.grant);
        }
      }
      this.trustStore.setVerifiedTempGrants(verifiedTemps, now);
    }
    rawSnap.tempGrants = verifiedTemps;

    // Independently verify metered bonus grant (rejecting any bonus issued before lastRevokeEpoch)
    const rawBonus = verifyBonusGrantLocally(pem, rawSnap.bonusGrant?.token);
    const verifiedBonus = rawBonus && rawBonus.issuedAt >= revokeMs ? rawBonus : null;
    const localBonus = this.snapshot?.bonusGrant && this.snapshot.bonusGrant.issuedAt >= revokeMs
      ? this.snapshot.bonusGrant
      : null;
    const retainBonus =
      !expectedPem &&
      localBonus &&
      (verifiedBonus
        ? localBonus.issuedAt > verifiedBonus.issuedAt
        : now - this.lastWsBonusAt < 15_000 && this.lastWsBonusAt >= revokeMs);
    rawSnap.bonusGrant = retainBonus ? localBonus : verifiedBonus;
    if (!expectedPem) this.trustStore.setVerifiedBonusGrant(rawSnap.bonusGrant || null);

    // Independently verify curfew pass token (never trust unsigned flags or unauthenticated rawSnap.authorityMode)
    if (rawSnap.curfewPassToken) {
      const until = verifyTimedTokenLocally(pem, 'curfew1', rawSnap.curfewPassToken, now);
      rawSnap.curfewPassActive = until > now;
      rawSnap.curfewPassUntil = until;
    } else {
      rawSnap.curfewPassActive = false;
      rawSnap.curfewPassUntil = 0;
    }

    // Independently verify legacy unlock token (never trust unsigned flags or unauthenticated rawSnap.authorityMode)
    if (rawSnap.legacyUnlockToken) {
      const until = verifyTimedTokenLocally(pem, 'unlock1', rawSnap.legacyUnlockToken, now);
      rawSnap.legacyUnlocked = until > now;
      rawSnap.legacyUnlockUntil = until;
    } else {
      rawSnap.legacyUnlocked = false;
      rawSnap.legacyUnlockUntil = 0;
    }

    // Independently verify signed emergency decision token if present
    if (rawSnap.emergencyDecisionToken) {
      this.trustStore.applySignedEmergencyVerdict(rawSnap.emergencyDecisionToken);
    }

    return { ok: true, revision: verifiedPolicy.revision };
  }

  private applyVerifiedSnapshot(rawSnap: VerifiedServerSnapshot): boolean {
    const check = this.verifyAndSanitizeSnapshot(rawSnap);
    if (!check.ok) {
      this.signatureValid = false;
      this.serverOnline = false;
      this.lastError = '策略签名校验或版本号核对未通过，继续执行本地受保护的上一份可信规则';
      this.emit('status-changed');
      return false;
    }

    this.signatureValid = true;
    this.serverOnline = true;
    this.lastError = '';

    const nowMs = Date.now();
    for (const [id, entry] of this.recentWsSent.entries()) {
      if (nowMs - entry.sentAt > 15_000) {
        this.recentWsSent.delete(id);
      }
    }
    for (const [id, entry] of this.recentWsReplies.entries()) {
      if (nowMs - entry.receivedAt > 15_000) {
        this.recentWsReplies.delete(id);
      }
    }
    for (const [id, ts] of this.recentWsSeenIds.entries()) {
      if (nowMs - ts > 15_000) {
        this.recentWsSeenIds.delete(id);
      }
    }
    const existingIds = new Set((rawSnap.messages || []).map((m) => m.id));
    let newestMissingSent: { msg: any; sentAt: number } | null = null;
    for (const [id, entry] of this.inflightWsMessages.entries()) {
      if (!existingIds.has(id)) {
        rawSnap.messages.push(entry.msg);
        existingIds.add(id);
        if (!newestMissingSent || entry.sentAt > newestMissingSent.sentAt) {
          newestMissingSent = entry;
        }
      }
    }
    for (const [id, entry] of this.recentWsSent.entries()) {
      if (!existingIds.has(id)) {
        rawSnap.messages.push(entry.msg);
        existingIds.add(id);
        if (!newestMissingSent || entry.sentAt > newestMissingSent.sentAt) {
          newestMissingSent = entry;
        }
      }
    }
    for (const [id, entry] of this.recentWsReplies.entries()) {
      if (!existingIds.has(id)) {
        rawSnap.messages.push(entry.msg);
        existingIds.add(id);
      }
    }
    for (const m of rawSnap.messages || []) {
      if (m.role === 'user' && m.receipt !== 'queued' && this.recentWsSeenIds.has(m.id)) {
        m.receipt = 'seen';
      }
    }
    const lastGuardianMsg = [...(rawSnap.messages || [])].reverse().find((m) => m.role === 'guardian');
    if (
      rawSnap.pendingChat &&
      rawSnap.pendingChat.status === 'waiting' &&
      (this.lastWsReplyClearedAt > (rawSnap.pendingChat.createdAt || 0) ||
        (lastGuardianMsg && lastGuardianMsg.timestamp >= (rawSnap.pendingChat.createdAt || 0)))
    ) {
      rawSnap.pendingChat = null;
    }
    if (
      !rawSnap.pendingChat &&
      newestMissingSent &&
      this.lastWsReplyClearedAt <= newestMissingSent.sentAt &&
      (!lastGuardianMsg || lastGuardianMsg.timestamp < newestMissingSent.sentAt)
    ) {
      rawSnap.pendingChat = {
        id: `chat-${newestMissingSent.msg.id}`,
        userMessageId: newestMissingSent.msg.id,
        text: newestMissingSent.msg.text,
        createdAt: newestMissingSent.sentAt,
        status: 'waiting',
        delivery: newestMissingSent.msg.receipt === 'queued' ? 'queued' : 'delivered',
      };
    }

    const prevStream = this.snapshot?.streamingReply;
    if (
      prevStream &&
      nowMs - prevStream.updatedAt < 30_000 &&
      !(rawSnap.messages || []).some(
        (m) =>
          m.role === 'guardian' &&
          (m.id === prevStream.id || m.timestamp >= prevStream.updatedAt - 1000),
      )
    ) {
      rawSnap.streamingReply = prevStream;
    } else {
      rawSnap.streamingReply = null;
    }

    this.snapshot = this.mergeLocalTrustState(rawSnap);
    this.trustStore.recordVerifiedSnapshot(this.snapshot, check.revision);

    if (rawSnap.onboardingDone) {
      if (!this.settings.onboardingDone) {
        this.saveSettings({ onboardingDone: true });
      }
      if (!this.trustStore.data.onboardingDone) {
        this.trustStore.setOnboardingDone(true);
      }
    }

    const needFastPoll = rawSnap.pendingChat?.status === 'waiting' && !this.relayClient.connected;
    this.syncFastPoll(needFastPoll);
    this.emit('snapshot-updated', this.snapshot);
    this.emit('status-changed');
    return true;
  }

  private syncFastPoll(active: boolean): void {
    if (active && !this.fastPollTimer) {
      this.fastPollTimer = setInterval(() => {
        if (!this.settings.deviceToken) return;
        void this.refreshState();
      }, 1500);
    } else if (!active && this.fastPollTimer) {
      clearInterval(this.fastPollTimer);
      this.fastPollTimer = null;
    }
  }

  private async requestJson(
    apiPath: string,
    method = 'GET',
    body?: unknown,
    timeoutMs = 8000,
  ): Promise<any> {
    if (!this.settings.serverUrl) {
      throw new Error('尚未配置服务器地址');
    }
    const base = this.settings.serverUrl.replace(/\/$/, '');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (this.settings.deviceToken) {
        headers['X-Device-Token'] = this.settings.deviceToken;
      }
      const res = await fetch(`${base}${apiPath}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: ctrl.signal,
      });
      let data: any = null;
      try {
        data = await res.json();
      } catch {
        data = null;
      }
      if (!res.ok || !data?.ok) {
        throw new HttpRequestError(data?.error || `请求失败 (${res.status})`, res.status);
      }
      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  public async initialize(): Promise<void> {
    this.startLocalTrustLoop();
    if (this.settings.connectionMode === 'local') {
      try {
        await this.localServer.ensureStarted();
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
      }
    } else if (this.settings.connectionMode === 'unconfigured' && !this.settings.deviceToken) {
      // Zero-friction out-of-the-box bootstrap: automatically start & pair the bundled
      // local guardian server on first launch so new users can start immediately.
      try {
        await this.connectLocalTrial();
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
      }
    }

    if (this.settings.deviceToken && this.settings.serverUrl) {
      if (this.settings.serverPublicKeyPem && !this.trustStore.data.activePublicKeyPem) {
        this.trustStore.pinAuthority(this.settings.serverPublicKeyPem, 'server');
      }
      this.relayClient.configure(this.settings.serverUrl, this.settings.deviceToken);
      await this.refreshState();
    }
    this.startSyncLoop();
  }

  public async connectLocalTrial(): Promise<VerifiedServerSnapshot> {
    const { url, pairingCode } = await this.localServer.ensureStarted();
    const code = pairingCode || this.localServer.getPairingCodeFromDisk();
    if (!code) {
      throw new Error('本机服务未生成配对码');
    }
    return this.pairWithServer('local', url, code);
  }

  public async pairWithServer(
    mode: ConnectionMode,
    serverUrlInput: string,
    pairingCode: string,
  ): Promise<VerifiedServerSnapshot> {
    const cleanUrl = serverUrlInput.trim().replace(/\/$/, '');
    if (!/^https?:\/\//i.test(cleanUrl)) {
      throw new Error('服务器地址需以 http:// 或 https:// 开头');
    }

    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 8000);
    let data: any;
    try {
      const res = await fetch(`${cleanUrl}/api/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: pairingCode.trim(),
          deviceName: this.isPrivacyMode() ? 'VIGIL Desktop' : os.hostname() || 'Windows Desktop',
          platform: process.platform,
        }),
        signal: ctrl.signal,
      });
      data = await res.json();
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error || '配对失败');
      }
    } finally {
      clearTimeout(t);
    }

    const snap = data.snapshot as VerifiedServerSnapshot;
    const check = this.verifyAndSanitizeSnapshot(snap, snap.serverPublicKeyPem);
    if (!check.ok) {
      throw new Error('服务器公钥签名校验失败，请确认服务器版本');
    }

    this.trustStore.pinAuthority(snap.serverPublicKeyPem, snap.authorityMode || 'server');
    const persistedOnboarding =
      Boolean(snap.onboardingDone) ||
      Boolean(this.settings.onboardingDone) ||
      Boolean(this.trustStore.data.onboardingDone);
    if (persistedOnboarding) {
      this.trustStore.setOnboardingDone(true);
    }
    this.saveSettings({
      connectionMode: mode,
      serverUrl: cleanUrl,
      deviceId: data.deviceId,
      deviceToken: data.deviceToken,
      serverPublicKeyPem: snap.serverPublicKeyPem,
      serverFingerprint: snap.serverFingerprint,
      onboardingDone: persistedOnboarding,
    });

    this.relayClient.configure(cleanUrl, data.deviceToken);
    this.stateSeq += 1;
    if (!this.applyVerifiedSnapshot(snap) || !this.snapshot) {
      throw new Error(this.lastError || '服务器快照签名校验失败');
    }
    return this.snapshot;
  }

  public async refreshState(): Promise<VerifiedServerSnapshot | null> {
    if (!this.settings.deviceToken) return null;
    try {
      const data = await this.requestJson('/api/state', 'GET');
      this.applyVerifiedSnapshot(data.snapshot);
      return this.snapshot;
    } catch (err) {
      this.serverOnline = false;
      this.lastError = err instanceof Error ? err.message : '连接服务器失败（已自动维持本地可信规则）';
      this.emit('status-changed');
      return null;
    }
  }

  public recordQuotaSeconds(groupId: string | undefined, seconds: number, grantId?: string): void {
    const snap = this.snapshot;
    if (!snap || seconds <= 0) return;
    if (grantId) {
      const targetGrant =
        snap.activeGrant?.id === grantId
          ? snap.activeGrant
          : snap.bonusGrant?.id === grantId
            ? snap.bonusGrant
            : null;
      if (!targetGrant) return;
      const nextSpent = (this.trustStore.data.grantSeconds[grantId] || 0) + seconds;
      const exhausted = targetGrant.extraMinutes > 0 && nextSpent >= targetGrant.extraMinutes * 60;
      this.trustStore.spendGrant(grantId, seconds, exhausted);
    } else {
      this.trustStore.addLocalUsageSeconds(groupId, seconds);
    }
    this.projectUsage(snap);
    // The enforcer reads this object every tick. Avoid pushing a full chat transcript
    // and status report through IPC every second when counting down offline.
    const spent = grantId ? this.trustStore.data.grantSeconds[grantId] :
      groupId ? this.trustStore.data.dailyUsage.groupSeconds[groupId] : this.trustStore.data.dailyUsage.legacySeconds;
    if (spent % 60 < seconds) this.emit('snapshot-updated', snap);
  }

  public recordBlockedAttempt(key: string): void {
    const now = Date.now();
    if (this.lastBlockedUrlTimes.size > 200) {
      for (const [k, ts] of this.lastBlockedUrlTimes.entries()) {
        if (now - ts > 60_000) this.lastBlockedUrlTimes.delete(k);
      }
    }
    const prev = this.lastBlockedUrlTimes.get(key) || 0;
    if (now - prev < 20_000) return;
    this.lastBlockedUrlTimes.set(key, now);
    this.pendingBlockedCount += 1;
  }

  public async sendHeartbeat(telemetry: HeartbeatTelemetry): Promise<void> {
    if (!this.settings.deviceToken || this.heartbeatInFlight) return;
    this.heartbeatInFlight = true;
    const seqAtStart = this.stateSeq;

    const safeTelemetry = sanitizeTelemetryForPrivacy(telemetry, this.isPrivacyMode());

    this.trustStore.ensureUsageDate();
    const { date, groupSeconds, legacySeconds, graceUsedToday } = this.trustStore.data.dailyUsage;
    const grant = this.snapshot?.activeGrant;
    const bonus = this.snapshot?.bonusGrant;
    const blockedDelta = this.pendingBlockedCount;
    this.pendingBlockedCount = 0;

    try {
      const data = await this.requestJson('/api/heartbeat', 'POST', {
        ...safeTelemetry,
        sampleEpoch: Math.floor(Date.now() / 1000),
        policyDigest: this.snapshot?.signedPolicy?.digest || '',
        usageSeconds: { date, groupSeconds, legacySeconds, graceUsedToday },
        grantUsage: grant && { id: grant.id, seconds: grant.usedSeconds },
        bonusUsage: bonus && { id: bonus.id, seconds: bonus.usedSeconds },
        blockedDelta,
      });
      // Ignore stale heartbeat responses if a newer mutation completed while in flight
      if (this.stateSeq === seqAtStart) {
        this.applyVerifiedSnapshot(data.snapshot);
      }
    } catch (err) {
      this.pendingBlockedCount += blockedDelta;
      this.serverOnline = false;
      this.lastError = err instanceof Error ? err.message : '心跳同步失败（本地规则持续生效）';
      this.emit('status-changed');
    } finally {
      this.heartbeatInFlight = false;
    }
  }

  public async setupInitialPolicy(payload: unknown): Promise<VerifiedServerSnapshot> {
    this.stateSeq += 1;
    const data = await this.requestJson('/api/setup/initial-policy', 'POST', payload);
    if (!this.applyVerifiedSnapshot(data.snapshot) || !this.snapshot) {
      throw new Error(this.lastError || '初始策略签名校验失败');
    }
    if (this.snapshot.onboardingDone) {
      this.trustStore.setOnboardingDone(true);
      this.saveSettings({ onboardingDone: true });
    }
    return this.snapshot;
  }

  public async updatePolicy(
    policy: PolicyConfig,
    auditTitle?: string,
    auditDetail?: string,
  ): Promise<VerifiedServerSnapshot> {
    this.stateSeq += 1;
    const safeAuditDetail =
      this.isPrivacyMode() && typeof auditDetail === 'string'
        ? stripUrlsInText(auditDetail)
        : auditDetail;
    const data = await this.requestJson('/api/policy/update', 'POST', {
      policy,
      auditTitle,
      auditDetail: safeAuditDetail,
    });
    if (!this.applyVerifiedSnapshot(data.snapshot) || !this.snapshot) {
      throw new Error(this.lastError || '策略更新签名校验失败');
    }
    return this.snapshot;
  }

  public async sendChat(text: string): Promise<VerifiedServerSnapshot> {
    const rawClean = String(text || '').trim();
    if (!rawClean) return this.snapshot!;
    const privacyOn = this.isPrivacyMode();
    const clean = privacyOn ? stripUrlsInText(rawClean) : rawClean;
    this.relayClient.clearTransientActivity();

    const rawTelemetry = this.telemetryProvider?.();
    const safeTelemetry = rawTelemetry
      ? sanitizeTelemetryForPrivacy(rawTelemetry, privacyOn)
      : { activeProcess: '', activeUrl: '', extensionConnected: false, desktopWatcherReady: false };
    const blockedTarget = safeTelemetry.activeUrl
      ? privacyOn
        ? extractRegistrableHost(safeTelemetry.activeUrl)
        : safeTelemetry.activeUrl
      : safeTelemetry.activeProcess;

    const canUseWsFastPath =
      this.relayClient.connected &&
      this.snapshot &&
      (this.snapshot.agentBrain?.mode === 'relay' || this.relayClient.agentOnline);

    if (canUseWsFastPath && this.snapshot) {
      const now = Date.now();
      const msgId = `u-${now}-${Math.random().toString(36).slice(2, 6)}`;
      const userMsg = {
        id: msgId,
        role: 'user' as const,
        text: clean,
        timestamp: now,
        receipt: 'sending' as const,
      };
      this.snapshot.messages = [...this.snapshot.messages, userMsg];
      this.snapshot.pendingChat = {
        id: `chat-${msgId}`,
        userMessageId: msgId,
        text: clean,
        createdAt: now,
        status: 'waiting',
        delivery: this.relayClient.agentOnline ? 'delivered' : 'queued',
      };

      this.relayClient.sendChat(
        msgId,
        clean,
        safeTelemetry.activeProcess,
        safeTelemetry.activeUrl ? { host: safeTelemetry.activeUrl } : undefined,
      );

      const fallbackTimer = setTimeout(() => {
        const pending = this.inflightWsMessages.get(msgId);
        if (!pending) return;
        this.inflightWsMessages.delete(msgId);
        void this.requestJson(
          '/api/chat',
          'POST',
          { id: msgId, text: clean, ...(blockedTarget ? { blockedTarget } : {}) },
          60000,
        )
          .then((data) => {
            this.applyVerifiedSnapshot(data.snapshot);
          })
          .catch((err) => {
            if (this.snapshot?.pendingChat?.userMessageId === msgId) {
              this.snapshot.pendingChat = {
                ...this.snapshot.pendingChat,
                status: 'error',
                error: err instanceof Error ? err.message : '发送失败',
              };
              this.emit('snapshot-updated', this.snapshot);
            }
          });
      }, 5000);
      fallbackTimer.unref?.();

      this.inflightWsMessages.set(msgId, { msg: userMsg, sentAt: now, fallbackTimer });
      this.recentWsSent.set(msgId, { msg: userMsg, sentAt: now });
      this.emit('snapshot-updated', this.snapshot);
      return this.snapshot;
    }

    this.stateSeq += 1;
    const data = await this.requestJson(
      '/api/chat',
      'POST',
      { text: clean, ...(blockedTarget ? { blockedTarget } : {}) },
      60000,
    );
    if (!this.applyVerifiedSnapshot(data.snapshot) || !this.snapshot) {
      throw new Error(this.lastError || '对话响应签名校验失败');
    }
    return this.snapshot;
  }

  public async applyProposal(proposalId: string): Promise<VerifiedServerSnapshot> {
    this.stateSeq += 1;
    const data = await this.requestJson(`/api/proposals/${encodeURIComponent(proposalId)}/apply`, 'POST', {});
    if (!this.applyVerifiedSnapshot(data.snapshot) || !this.snapshot) {
      throw new Error(this.lastError || '提案应用签名校验失败');
    }
    return this.snapshot;
  }

  public async dismissProposal(proposalId: string): Promise<VerifiedServerSnapshot> {
    this.stateSeq += 1;
    const data = await this.requestJson(`/api/proposals/${encodeURIComponent(proposalId)}/dismiss`, 'POST', {});
    if (!this.applyVerifiedSnapshot(data.snapshot) || !this.snapshot) {
      throw new Error(this.lastError || '快照签名校验失败');
    }
    return this.snapshot;
  }

  public async startEmergency(reason: string): Promise<VerifiedServerSnapshot> {
    const safeReason = this.isPrivacyMode() ? stripUrlsInText(reason) : reason;
    // 1) Persist locally in DPAPI trust vault immediately (survives offline & restart!)
    const localEm = this.trustStore.startLocalEmergency(safeReason);
    this.flushPendingNotices();
    if (this.snapshot) {
      this.snapshot = this.mergeLocalTrustState(this.snapshot);
      this.emit('snapshot-updated', this.snapshot);
    }

    // 2) Best-effort sync to server using identical requestId and deadline
    try {
      const outboundReason = this.isPrivacyMode() ? stripUrlsInText(localEm.reason) : localEm.reason;
      const data = await this.requestJson('/api/emergency/start', 'POST', {
        reason: outboundReason,
        requestId: localEm.requestId,
        startedAt: localEm.startedAt,
        waitEndsAt: localEm.waitEndsAt,
      });
      this.applyVerifiedSnapshot(data.snapshot);
    } catch {
      // Offline mode: local DPAPI 60s escrow still runs cleanly
    }
    return this.snapshot!;
  }

  public async cancelEmergency(): Promise<VerifiedServerSnapshot> {
    this.trustStore.stopLocalEmergency();
    this.flushPendingNotices();
    if (this.snapshot) {
      this.snapshot = this.mergeLocalTrustState(this.snapshot);
      this.emit('snapshot-updated', this.snapshot);
    }
    try {
      const data = await this.requestJson('/api/emergency/cancel', 'POST', {});
      this.applyVerifiedSnapshot(data.snapshot);
    } catch {
      // ignore offline error
    }
    return this.snapshot!;
  }

  public async requestGrace(): Promise<{
    granted: boolean;
    graceEndsAt?: number;
    graceRemaining: number;
    snapshot: VerifiedServerSnapshot | null;
  }> {
    const snap = this.snapshot;
    if (!snap?.onboardingDone) return { granted: false, graceRemaining: 0, snapshot: snap };
    const { gracePerDay, graceMinutes } = snap.policy;
    const now = Date.now();
    const monoNow = Number(process.hrtime.bigint() / 1_000_000n);
    // Idempotent while a grace window is already active — do NOT charge graceUsedToday again.
    if (this.activeGraceUntilMonoMs > monoNow && this.activeGraceUntilMs > now) {
      this.trustStore.ensureUsageDate();
      const used = this.trustStore.data.dailyUsage.graceUsedToday;
      return {
        granted: true,
        graceEndsAt: this.activeGraceUntilMs,
        graceRemaining: Math.max(0, gracePerDay - used),
        snapshot: snap,
      };
    }

    const result = this.trustStore.recordLocalGrace(gracePerDay);
    const durationMs = Math.max(0, graceMinutes * 60_000);
    if (result.granted && durationMs > 0) {
      this.activeGraceUntilMs = now + durationMs;
      this.activeGraceUntilMonoMs = monoNow + durationMs;
    } else {
      this.activeGraceUntilMs = 0;
      this.activeGraceUntilMonoMs = 0;
    }
    this.projectUsage(snap);
    this.emit('snapshot-updated', snap);
    return {
      granted: result.granted,
      graceEndsAt: result.granted ? this.activeGraceUntilMs : undefined,
      graceRemaining: Math.max(0, gracePerDay - result.graceUsedToday),
      snapshot: snap,
    };
  }

  public async completeFocusRound(minutes: number, taskName: string): Promise<VerifiedServerSnapshot> {
    this.stateSeq += 1;
    const safeTaskName = this.isPrivacyMode() ? stripUrlsInText(String(taskName || '')) : taskName;
    const data = await this.requestJson('/api/focus/complete', 'POST', {
      minutes,
      taskName: safeTaskName,
    });
    if (!this.applyVerifiedSnapshot(data.snapshot) || !this.snapshot) {
      throw new Error(this.lastError || '快照签名校验失败');
    }
    return this.snapshot;
  }

  private isHttp4xx(err: unknown): boolean {
    return err instanceof HttpRequestError && err.status >= 400 && err.status < 500;
  }

  public async recoveryAction(
    action: 'challenge' | 'inspect' | 'confirm' | 'veto' | 'cancel' | (string & {}),
    payload?: any,
  ): Promise<VerifiedServerSnapshot> {
    const cleanAction = typeof action === 'string' ? action.trim() : '';
    if (!ALLOWED_RECOVERY_ACTIONS.has(cleanAction as any)) {
      throw new Error(`非法接续操作: ${cleanAction || '<empty>'}`);
    }
    this.stateSeq += 1;

    // 1. Challenge: obtain server challenge FIRST when online and mirror exact value into DPAPI trustStore
    // so client & server verify handover1 packages against the identical challenge.
    if (cleanAction === 'challenge') {
      try {
        const data = await this.requestJson('/api/recovery/challenge', 'POST', payload || {});
        const srvChallenge = String(data?.snapshot?.recovery?.challenge || '').trim();
        if (srvChallenge) {
          this.trustStore.setLocalRecoveryChallenge(
            srvChallenge,
            data?.snapshot?.signedPolicy?.digest || '',
          );
        } else {
          this.trustStore.beginLocalRecoveryChallenge();
        }
        this.applyVerifiedSnapshot(data.snapshot);
        return this.snapshot!;
      } catch (err) {
        if (this.isHttp4xx(err)) throw err;
        this.trustStore.beginLocalRecoveryChallenge();
        if (this.snapshot) {
          this.snapshot = this.mergeLocalTrustState(this.snapshot);
          this.emit('snapshot-updated', this.snapshot);
          return this.snapshot;
        }
        throw err;
      }
    }

    // 2. Inspect: strictly require a cryptographically verified handover1 package locally (never accept unsigned)
    if (cleanAction === 'inspect') {
      const pkgText = String(payload?.packageText || '').trim();
      const verified = this.trustStore.inspectLocalHandover(pkgText);
      if (!verified) {
        throw new Error('接续包格式或自签名验证无效，请使用新 PA 针对当前挑战码签名的 handover1 包');
      }
      try {
        const data = await this.requestJson('/api/recovery/inspect', 'POST', { packageText: pkgText });
        this.applyVerifiedSnapshot(data.snapshot);
        return this.snapshot!;
      } catch (err) {
        if (this.isHttp4xx(err)) throw err;
        if (this.snapshot) {
          this.snapshot = this.mergeLocalTrustState(this.snapshot);
          this.emit('snapshot-updated', this.snapshot);
          return this.snapshot;
        }
        throw err;
      }
    }

    // 3. Confirm 72h: validate locally first and surface mismatch errors instead of swallowing them
    if (cleanAction === 'confirm') {
      const tail = String(payload?.tail || '').trim();
      const localRes = this.trustStore.confirmLocalRecovery72h(tail);
      if (!localRes.ok) {
        throw new Error(localRes.error || '末 8 位指纹核对失败');
      }
      this.flushPendingNotices();
      try {
        const data = await this.requestJson('/api/recovery/confirm', 'POST', { tail });
        this.applyVerifiedSnapshot(data.snapshot);
        return this.snapshot!;
      } catch (err) {
        if (this.isHttp4xx(err)) throw err;
        if (this.snapshot) {
          this.snapshot = this.mergeLocalTrustState(this.snapshot);
          this.emit('snapshot-updated', this.snapshot);
          return this.snapshot;
        }
        throw err;
      }
    }

    // 4. Veto: require valid signed veto1 token locally (never fall through to key promotion)
    if (cleanAction === 'veto') {
      const token = String(payload?.token || '').trim();
      if (!token || !token.startsWith('veto1:')) {
        throw new Error('缺少原权威密钥签发的 veto1 否决令牌');
      }
      const vetoed = this.trustStore.vetoLocalRecovery(token, Date.now());
      if (!vetoed) {
        throw new Error('否决令牌签名校验失败或当前未处于 72 小时冷静期');
      }
      try {
        const data = await this.requestJson('/api/recovery/veto', 'POST', { token });
        this.applyVerifiedSnapshot(data.snapshot);
        return this.snapshot!;
      } catch (err) {
        if (this.isHttp4xx(err)) throw err;
        if (this.snapshot) {
          this.snapshot = this.mergeLocalTrustState(this.snapshot);
          this.emit('snapshot-updated', this.snapshot);
          return this.snapshot;
        }
        throw err;
      }
    }

    // 5. Cancel
    if (cleanAction === 'cancel') {
      this.trustStore.cancelLocalRecovery();
      try {
        const data = await this.requestJson('/api/recovery/cancel', 'POST', payload || {});
        this.applyVerifiedSnapshot(data.snapshot);
        return this.snapshot!;
      } catch (err) {
        if (this.isHttp4xx(err)) throw err;
        if (this.snapshot) {
          this.snapshot = this.mergeLocalTrustState(this.snapshot);
          this.emit('snapshot-updated', this.snapshot);
          return this.snapshot;
        }
        throw err;
      }
    }

    throw new Error(`非法接续操作: ${cleanAction}`);
  }

  private telemetryProvider: (() => HeartbeatTelemetry) | null = null;

  public setTelemetryProvider(provider: () => HeartbeatTelemetry): void {
    this.telemetryProvider = provider;
  }

  private startLocalTrustLoop(): void {
    if (this.localTrustTimer) clearInterval(this.localTrustTimer);
    this.localTrustTimer = setInterval(() => {
      const now = Date.now();
      // Omit explicit nowMs so TrustStore enforces monotonic wall-clock jump protection.
      const emChanged = this.trustStore.advanceLocalEmergency();
      const recChanged = this.trustStore.advanceLocalRecovery();
      const snap = this.snapshot;
      if (snap) {
        const todayStr = new Date(now).toLocaleDateString('sv-SE');
        const rollover = Boolean(snap.usage?.date && todayStr > snap.usage.date);
        const passExpired = snap.curfewPassActive && (snap.curfewPassUntil || 0) <= now;
        const unlockExpired = snap.legacyUnlocked && snap.legacyUnlockUntil <= now;
        const grantExpired = snap.activeGrant?.expiresAt !== undefined && snap.activeGrant.expiresAt <= now;
        const tempExpired = Array.isArray(snap.tempGrants) && snap.tempGrants.some((g) => g.expiresAt <= now);
        if (passExpired) snap.curfewPassActive = false;
        if (unlockExpired) snap.legacyUnlocked = false;
        if (grantExpired) snap.activeGrant = null;
        if (tempExpired) {
          snap.tempGrants = (snap.tempGrants || []).filter((g) => g.expiresAt > now);
          this.trustStore.setVerifiedTempGrants(snap.tempGrants, now);
        }
        if (rollover || passExpired || unlockExpired || grantExpired || tempExpired) {
          this.projectUsage(snap);
          this.trustStore.save();
          this.emit('snapshot-updated', snap);
        }
      }
      if ((emChanged || recChanged) && this.snapshot) {
        this.snapshot = this.mergeLocalTrustState(this.snapshot);
        this.emit('snapshot-updated', this.snapshot);
      }
      if (this.trustStore.data.pendingNotices.length > 0 && this.relayClient.connected) {
        this.flushPendingNotices();
      }
    }, 1000);
  }

  private startSyncLoop(): void {
    if (this.syncTimer) clearInterval(this.syncTimer);
    this.syncTimer = setInterval(() => {
      if (!this.settings.deviceToken || !this.telemetryProvider) return;
      void this.sendHeartbeat(this.telemetryProvider());
    }, 4000);
  }

  private clearInflightWs(): void {
    for (const entry of this.inflightWsMessages.values()) {
      if (entry.fallbackTimer) clearTimeout(entry.fallbackTimer);
    }
    this.inflightWsMessages.clear();
    this.recentWsSent.clear();
    this.recentWsReplies.clear();
    this.recentWsSeenIds.clear();
    this.recentWsTempGrants.clear();
    this.lastWsBonusAt = 0;
    this.lastWsReplyClearedAt = 0;
  }

  public stop(): void {
    this.trustStore.save();
    this.clearInflightWs();
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
    if (this.fastPollTimer) {
      clearInterval(this.fastPollTimer);
      this.fastPollTimer = null;
    }
    if (this.localTrustTimer) {
      clearInterval(this.localTrustTimer);
      this.localTrustTimer = null;
    }
    this.relayClient.stop();
  }

  public async resetToCleanInitial(): Promise<void> {
    this.stop();
    await this.localServer.wipeData();
    const markerPath = `${this.vaultPath}.dpapi-enforced`;
    for (const file of [this.settingsPath, this.vaultPath, markerPath]) {
      try {
        if (fs.existsSync(file)) fs.unlinkSync(file);
      } catch {
        // ignore
      }
    }
    this.settings = { ...DEFAULT_SETTINGS };
    this.snapshot = null;
    this.serverOnline = false;
    this.signatureValid = true;
    this.lastError = '';
    this.pendingBlockedCount = 0;
    this.activeGraceUntilMs = 0;
    this.activeGraceUntilMonoMs = 0;
    this.lastBlockedUrlTimes.clear();
    this.stateSeq += 1;
    this.trustStore = new TrustStore(this.vaultPath, this.storageImpl);
    this.relayClient.clearOutbox();
    this.relayClient.configure('', '');
    this.relayClient.setPrivacyMode(false);
    this.startSyncLoop();
    this.startLocalTrustLoop();
    this.emit('status-changed');
  }
}
