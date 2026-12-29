import { goalSetPayload } from './goal-expectation.js';
import { deviceSample, forbiddenUsageKey, heartbeatUsage } from './heartbeat.mjs';
import { recentReports, mergeReports } from './discipline-reports.mjs';
import { snapshotDevice, telemetryFreshness } from './telemetry.mjs';
import { todayIsoDate, formatAuditClock } from './calendar.mjs';
export { todayIsoDate, formatAuditClock };
import { acceptsEmergency, decodeDiscipline, guardianRequestableApp, guardianRequestableDomain } from './policy.js';
import { writeJsonAtomic } from './atomic-file.mjs';
import {
  EMERGENCY_DEFAULT_MINUTES, EMERGENCY_DURATION_MS,
  COMPANION_EMERGENCY_MAX_ACKS,
  PROPOSAL_TTL_MS, GOAL_RECEIPT_LIMIT,
} from './limits.js';
import { localGuardian } from './local-guardian.mjs';
import { goalCredentialUsageError, planGoalCredentialUpdates } from './goal-credentials.mjs';
import { computeFocusStats, guardianStatus } from './status.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  VIGIL_CAPABILITIES,
  VIGIL_PROTOCOL_VERSION,
  VIGIL_VERSION,
} from './version.mjs';
import {
  assertEcdsaP256PublicKey,
  computePublicKeyFingerprint,
  createPairingCode,
  createRecoveryChallenge,
  ensureServerIdentity,
  normalizeEcdsaSignatureBase64,
  randomToken,
  sha256Hex,
  signBonusGrant,
  signEmergencyVerdict, signDiscipline, verifyText, signText,
  signGoalExpectationCredential,
  signGroupGrant,
  signPolicyEnvelope,
  signQuitPass,
  signRecoveryVeto,
  signRevokeToken,
  signTempGrant,
  signTimedToken,
  verifyBonusGrantToken,
  verifyEmergencyVerdictToken,
  verifyGroupGrantToken,
  verifyHandoverPackage,
  verifyPolicyEnvelope,
  verifyQuitPassToken,
  verifyRecoveryVeto,
  verifyRevokeToken,
  verifyTempGrantToken,
  verifyTimedToken,
} from './crypto.mjs';
import {
  createEmptyPolicy,
  normalizeDomainList,
  normalizeProcessName,
  normalizeTasks,
  parseClockMinutes,
  RECOGNIZED_BROWSERS,
} from './policy.mjs';

export const STALE_PENDING_CHAT_MS = 90_000;
const TELEMETRY_SAVE_MS = 15000;
const MAX_TRACKED_GRANT_IDS = 500;
const MAX_SESSIONS = 500;
const MAX_RECOVERY_HISTORY = 50;

export function createUniqueId(prefix, now = Date.now()) {
  return `${prefix}-${now}-${crypto.randomBytes(4).toString('hex')}`;
}

function parseIsoDateUtcMs(dateStr) {
  if (typeof dateStr !== 'string') return null;
  const m = dateStr.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const utcMs = Date.UTC(year, month - 1, day);
  const check = new Date(utcMs);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return utcMs;
}

function isWithinOneCalendarDayOfServerUtc(dateStr, nowMs = Date.now()) {
  const clientDayMs = parseIsoDateUtcMs(dateStr);
  if (clientDayMs === null) return false;
  const nowDate = new Date(nowMs);
  const serverUtcDayMs = Date.UTC(
    nowDate.getUTCFullYear(),
    nowDate.getUTCMonth(),
    nowDate.getUTCDate(),
  );
  return Math.abs(clientDayMs - serverUtcDayMs) <= 86_400_000;
}

function loadExternalAuthorityPemFromEnv() {
  const inline = String(process.env.VIGIL_AUTHORITY_PUBLIC_KEY_PEM || '').trim();
  if (inline) {
    return { pem: inline.replace(/\\n/g, '\n'), source: 'VIGIL_AUTHORITY_PUBLIC_KEY_PEM' };
  }
  const filePath = String(process.env.VIGIL_AUTHORITY_PUBLIC_KEY_FILE || '').trim();
  if (filePath) {
    if (!fs.existsSync(filePath)) {
      throw new Error(`VIGIL_AUTHORITY_PUBLIC_KEY_FILE does not exist: ${filePath}`);
    }
    const pem = fs.readFileSync(filePath, 'utf8').trim();
    if (!pem) {
      throw new Error(`VIGIL_AUTHORITY_PUBLIC_KEY_FILE is empty: ${filePath}`);
    }
    return { pem, source: `VIGIL_AUTHORITY_PUBLIC_KEY_FILE (${filePath})` };
  }
  return null;
}

export class VigilStore {
  constructor(dataDir, localTrial = false) {
    this.localTrial = localTrial;
    this.dataDir = dataDir;
    this.statePath = path.join(dataDir, 'state.json');
    this.lockPath = path.join(dataDir, '.state-write.lock');
    this.identity = ensureServerIdentity(dataDir);
    this.agentBrainConfig = { mode: 'unconfigured', explicitMode: '', publicUrl: '' };
    this.relayHub = null;
    this._saveTimer = null;
    this._saveDirty = false;
    this._saveDue = 0;
    this._saveFailures = 0;
    this._lockDepth = 0;
    this._lockWaitArr = new Int32Array(new SharedArrayBuffer(4));
    this.state = this.loadOrInit();
    this.applyEnvAuthorityOverride();
    this.ensureTodayRollover();
  }

  verifyCurrentPolicySignature() {
    const auth = this.getActiveAuthority();
    const verified = verifyPolicyEnvelope(auth.publicKeyPem, this.state.signedPolicy);
    return {
      valid: Boolean(verified.ok),
      revision: verified.ok ? verified.revision : Number(this.state.revision || 0),
      digest: verified.ok ? verified.digest : String(this.state.signedPolicy?.digest || ''),
      authorityMode: auth.mode,
      fingerprint: auth.fingerprint,
      ...(verified.ok ? {} : { error: verified.error }),
    };
  }

  setAgentBrainConfig(cfg) {
    if (cfg) this.agentBrainConfig = cfg;
  }

  setRelayHub(hub) {
    this.relayHub = hub;
  }

  applyEnvAuthorityOverride() {
    const envAuthority = loadExternalAuthorityPemFromEnv();
    if (!envAuthority) return;
    let fp;
    try {
      fp = computePublicKeyFingerprint(envAuthority.pem);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Invalid ${envAuthority.source}: refusing to fall back to server signing mode (${detail})`,
      );
    }
    if (this.state.authorityMode !== 'external_pa' || this.state.authorityFingerprint !== fp) {
      this.state.authorityMode = 'external_pa';
      this.state.authorityPublicKeyPem = envAuthority.pem;
      this.state.authorityFingerprint = fp;
      this.save();
    }
  }

  getActiveAuthority() {
    if (this.state.authorityMode === 'external_pa' && this.state.authorityPublicKeyPem) {
      return {
        mode: 'external_pa',
        publicKeyPem: this.state.authorityPublicKeyPem,
        fingerprint: this.state.authorityFingerprint || computePublicKeyFingerprint(this.state.authorityPublicKeyPem),
        canServerSign: false,
      };
    }
    return {
      mode: 'server',
      publicKeyPem: this.identity.publicKeyPem,
      fingerprint: this.identity.fingerprint,
      canServerSign: true,
    };
  }

  withWriteLock(fn) {
    if (this._lockDepth > 0) {
      this._lockDepth += 1;
      try {
        return fn();
      } finally {
        this._lockDepth -= 1;
      }
    }
    fs.mkdirSync(this.dataDir, { recursive: true });
    let fd = null;
    const lockToken = `${process.pid}:${Date.now()}:${crypto.randomBytes(6).toString('hex')}`;
    const deadline = Date.now() + 2500;
    while (fd === null) {
      try {
        fd = fs.openSync(this.lockPath, 'wx');
        fs.writeFileSync(fd, lockToken, 'utf8');
      } catch (err) {
        if (err?.code !== 'EEXIST') throw err;
        try {
          const st = fs.statSync(this.lockPath);
          if (Date.now() - st.mtimeMs > 15_000) {
            fs.unlinkSync(this.lockPath);
            continue;
          }
        } catch {
          continue;
        }
        if (Date.now() > deadline) {
          throw Object.assign(new Error('规则写入锁繁忙，请稍后重试'), { statusCode: 503 });
        }
        try {
          Atomics.wait(this._lockWaitArr, 0, 0, 10);
        } catch {
          // fallback if Atomics.wait unavailable
        }
      }
    }
    this._lockDepth = 1;
    try {
      return fn();
    } finally {
      this._lockDepth = 0;
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
      try {
        // Only unlink if we still own the lock (prevents TOCTOU lock stealing)
        if (fs.existsSync(this.lockPath) && fs.readFileSync(this.lockPath, 'utf8') === lockToken) {
          fs.unlinkSync(this.lockPath);
        }
      } catch {
        // ignore
      }
    }
  }

  loadOrInit() {
    if (fs.existsSync(this.statePath)) {
      let parsed = null;
      let loadErr = null;
      try {
        parsed = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
      } catch (err) {
        loadErr = err;
      }
      if (parsed && parsed.policy && parsed.signedPolicy) {
        if (process.env.VIGIL_ADMIN_TOKEN) {
          parsed.adminToken = process.env.VIGIL_ADMIN_TOKEN;
        }
        if (process.env.VIGIL_AGENT_NAME) {
          parsed.agentName = process.env.VIGIL_AGENT_NAME;
          parsed.policy.agentName = process.env.VIGIL_AGENT_NAME;
        }
        if (!('pendingChat' in parsed)) parsed.pendingChat = null;
        if (!parsed.authorityMode) parsed.authorityMode = 'server';
        if (!('authorityPublicKeyPem' in parsed)) parsed.authorityPublicKeyPem = '';
        if (!('authorityFingerprint' in parsed)) parsed.authorityFingerprint = '';
        if (!Array.isArray(parsed.retiredFingerprints)) parsed.retiredFingerprints = [];
        if (!('curfewPassToken' in parsed)) parsed.curfewPassToken = '';
        if (!('curfewPassUntil' in parsed)) parsed.curfewPassUntil = 0;
        if (!('quitPassToken' in parsed)) parsed.quitPassToken = '';
        if (!('quitPassUntil' in parsed)) parsed.quitPassUntil = 0;
        if (!('emergencyDecisionToken' in parsed)) parsed.emergencyDecisionToken = '';
        if (!Array.isArray(parsed.tempGrants)) parsed.tempGrants = [];
        if (!Array.isArray(parsed.goalExpectationCredentials)) parsed.goalExpectationCredentials = [];
        if (!Array.isArray(parsed.goalCredentialRequestIds)) parsed.goalCredentialRequestIds = [];
        parsed.goalCredentialRequestIds = parsed.goalCredentialRequestIds.filter((item) => typeof item === 'string').slice(-GOAL_RECEIPT_LIMIT);
        if (!Array.isArray(parsed.tempDomainBlocks)) parsed.tempDomainBlocks = [];
        if (!('bonusGrant' in parsed)) parsed.bonusGrant = null;
        if (!Number.isFinite(parsed.lastRevokeEpoch)) parsed.lastRevokeEpoch = 0;
        if (!Array.isArray(parsed.revokeConsumedKeys)) parsed.revokeConsumedKeys = [];
        if (!('disciplinePreauthPeer' in parsed)) parsed.disciplinePreauthPeer = '';
        if (!Array.isArray(parsed.revokedGrantIds)) parsed.revokedGrantIds = [];
        if (!Array.isArray(parsed.exhaustedGrantIds)) parsed.exhaustedGrantIds = [];
        if (!parsed.grantSpentSeconds || typeof parsed.grantSpentSeconds !== 'object' || Array.isArray(parsed.grantSpentSeconds)) {
          parsed.grantSpentSeconds = {};
        }
        if (!parsed.revokeEpochs || typeof parsed.revokeEpochs !== 'object' || Array.isArray(parsed.revokeEpochs)) {
          parsed.revokeEpochs = { all: parsed.lastRevokeEpoch || 0, groups: 0, bonus: 0, temp: 0 };
        }
        if (!Array.isArray(parsed.policy.tasks)) parsed.policy.tasks = [];
        if (!Array.isArray(parsed.policy.assistantDomains)) parsed.policy.assistantDomains = [];
        if (!Array.isArray(parsed.policy.blockedApps)) parsed.policy.blockedApps = [];
        if (!('relayEverConnected' in parsed)) parsed.relayEverConnected = false;
        if (!parsed.recovery) {
          parsed.recovery = {
            step: 'idle',
            challenge: '',
            candidateFingerprint: '',
            candidatePublicKeyPem: '',
            packageText: '',
            policyDigest: '',
            unlocksAt: 0,
            vetoToken: '',
            history: [],
          };
        }
        return parsed;
      }
      // Fail closed & back up corrupt state.json instead of silently wiping paired devices & authority key
      const backupPath = `${this.statePath}.corrupt-${Date.now()}`;
      try {
        fs.copyFileSync(this.statePath, backupPath);
        try {
          fs.chmodSync(backupPath, 0o600);
        } catch {
          // ignore chmod error on non-POSIX filesystems
        }
      } catch {
        // ignore backup error
      }
      throw new Error(
        `Refusing to overwrite unreadable/corrupt state.json (backed up to ${path.basename(backupPath)}): ${
          loadErr instanceof Error ? loadErr.message : 'missing policy/signedPolicy'
        }`,
      );
    }

    const agentName = process.env.VIGIL_AGENT_NAME || 'Personal Agent';
    const basePolicy = createEmptyPolicy(agentName);
    if (!Array.isArray(basePolicy.blockedApps)) {
      basePolicy.blockedApps = [];
    }
    const envAssistantDomains = normalizeDomainList(process.env.VIGIL_ASSISTANT_DOMAINS || '');
    if (envAssistantDomains.length) {
      basePolicy.assistantDomains = envAssistantDomains;
    }

    const pairingCode = process.env.VIGIL_PAIRING_CODE || createPairingCode();
    const now = Date.now();
    const initial = {
      agentName,
      relayEverConnected: false,
      adminToken: process.env.VIGIL_ADMIN_TOKEN || randomToken(20),
      authorityMode: 'server',
      authorityPublicKeyPem: '',
      authorityFingerprint: '',
      retiredFingerprints: [],
      pairing: {
        code: pairingCode,
        createdAt: now,
        expiresAt: now + 7 * 24 * 3600 * 1000,
      },
      devices: {},
      onboardingDone: false,
      policy: basePolicy,
      revision: 1,
      signedPolicy: null,
      activeGrant: null,
      bonusGrant: null,
      tempGrants: [],
      goalExpectationCredentials: [],
      goalCredentialRequestIds: [],
      tempDomainBlocks: [],
      lastRevokeEpoch: 0,
      revokeConsumedKeys: [],
      revokedGrantIds: [],
      exhaustedGrantIds: [],
      grantSpentSeconds: {},
      revokeEpochs: { all: 0, groups: 0, bonus: 0, temp: 0 },
      curfewPassUntil: 0,
      curfewPassToken: '',
      quitPassUntil: 0,
      quitPassToken: '',
      emergencyDecisionToken: '',
      pendingChat: null,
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
          id: createUniqueId('aud', now),
          timestamp: now,
          kind: 'sign',
          title: '守护服务端已初始化',
          detail: '已生成守护密钥',
        },
      ],
      recovery: {
        step: 'idle',
        challenge: '',
        candidateFingerprint: '',
        candidatePublicKeyPem: '',
        packageText: '',
        policyDigest: '',
        unlocksAt: 0,
        vetoToken: '',
        history: [],
      },
      usage: {
        date: todayIsoDate(now),
        legacyUsedMinutes: 0,
        graceUsedToday: 0,
        blockedAttemptsToday: 0,
        groupUsed: {},
        sessions: [],
      },
    };

    initial.signedPolicy = signPolicyEnvelope(this.identity, initial.policy, initial.revision);
    writeJsonAtomic(this.statePath, initial);
    return initial;
  }

  trimMessages(limit = 500) {
    if (Array.isArray(this.state.messages) && this.state.messages.length > limit) {
      this.state.messages = this.state.messages.slice(-limit);
    }
    if (Array.isArray(this.state.usage?.sessions) && this.state.usage.sessions.length > MAX_SESSIONS) {
      this.state.usage.sessions = this.state.usage.sessions.slice(-MAX_SESSIONS);
    }
    if (Array.isArray(this.state.recovery?.history) && this.state.recovery.history.length > MAX_RECOVERY_HISTORY) {
      this.state.recovery.history = this.state.recovery.history.slice(0, MAX_RECOVERY_HISTORY);
    }
    if (Array.isArray(this.state.revokedGrantIds) && this.state.revokedGrantIds.length > MAX_TRACKED_GRANT_IDS) {
      this.state.revokedGrantIds = this.state.revokedGrantIds.slice(-MAX_TRACKED_GRANT_IDS);
    }
    if (Array.isArray(this.state.revokeConsumedKeys) && this.state.revokeConsumedKeys.length > 256) {
      this.state.revokeConsumedKeys = this.state.revokeConsumedKeys.slice(-256);
    }
    if (Array.isArray(this.state.exhaustedGrantIds) && this.state.exhaustedGrantIds.length > MAX_TRACKED_GRANT_IDS) {
      this.state.exhaustedGrantIds = this.state.exhaustedGrantIds.slice(-MAX_TRACKED_GRANT_IDS);
    }
    if (this.state.grantSpentSeconds && typeof this.state.grantSpentSeconds === 'object') {
      const keys = Object.keys(this.state.grantSpentSeconds);
      if (keys.length > MAX_TRACKED_GRANT_IDS) {
        const dropCount = keys.length - MAX_TRACKED_GRANT_IDS;
        for (let i = 0; i < dropCount; i++) {
          delete this.state.grantSpentSeconds[keys[i]];
        }
      }
    }
  }

  _recordRevokedId(id) {
    const clean = String(id || '').trim();
    if (!clean) return;
    if (!Array.isArray(this.state.revokedGrantIds)) this.state.revokedGrantIds = [];
    if (!this.state.revokedGrantIds.includes(clean)) {
      this.state.revokedGrantIds.push(clean);
    }
  }

  _recordExhaustedId(id) {
    const clean = String(id || '').trim();
    if (!clean) return;
    if (!Array.isArray(this.state.exhaustedGrantIds)) this.state.exhaustedGrantIds = [];
    if (!this.state.exhaustedGrantIds.includes(clean)) {
      this.state.exhaustedGrantIds.push(clean);
    }
  }

  _recordGrantSpent(id, seconds) {
    const clean = String(id || '').trim();
    if (!clean || forbiddenUsageKey(clean)) return;
    if (!this.state.grantSpentSeconds || typeof this.state.grantSpentSeconds !== 'object') {
      this.state.grantSpentSeconds = {};
    }
    const prev = Object.hasOwn(this.state.grantSpentSeconds, clean)
      ? Number(this.state.grantSpentSeconds[clean]) || 0
      : 0;
    this.state.grantSpentSeconds[clean] = Math.max(prev, Math.max(0, Math.floor(Number(seconds) || 0)));
  }

  _getGrantSpent(id) {
    const clean = String(id || '').trim();
    if (!clean || forbiddenUsageKey(clean) || !this.state.grantSpentSeconds) return 0;
    return Object.hasOwn(this.state.grantSpentSeconds, clean)
      ? Math.max(0, Number(this.state.grantSpentSeconds[clean]) || 0)
      : 0;
  }

  _tokenRevokeKey(token) {
    return `tok:${sha256Hex(String(token || '').trim()).slice(0, 24)}`;
  }

  _timedPassRevokeKey(token) {
    const parts = String(token || '').trim().split(':');
    if (parts.length !== 3 || !['curfew1', 'quit1'].includes(parts[0]) || !/^[1-9]\d{0,11}$/.test(parts[1])) {
      return '';
    }
    return `pass:${parts[0]}:${parts[1]}`;
  }

  _revokeTimedPasses() {
    for (const [tokenField, untilField, prefix] of [
      ['curfewPassToken', 'curfewPassUntil', 'curfew1'],
      ['quitPassToken', 'quitPassUntil', 'quit1'],
    ]) {
      const token = this.state[tokenField];
      if (token) {
        this._recordRevokedId(this._tokenRevokeKey(token));
        const passKey = this._timedPassRevokeKey(token) || `pass:${prefix}:${Math.floor((this.state[untilField] || 0) / 1000)}`;
        this._recordRevokedId(passKey);
      }
      this.state[tokenField] = '';
      this.state[untilField] = 0;
    }
  }

  clearDisciplinePreauth() {
    if (!this.state.disciplineToken && !this.state.disciplinePeer && !this.state.disciplinePreauthPeer) return;
    this.state.disciplineToken = '';
    this.state.disciplinePreauthPeer = '';
    delete this.state.disciplinePeer;
  }

  save() {
    // Advance the independent grant revision on every issuance, removal or revoke.
    const credentials = this.state.goalExpectationCredentials ?? [];
    const revokes = this.state.revokeConsumedKeys ?? [];
    const key = sha256Hex(JSON.stringify([credentials.map(c => c.token), revokes]));
    if (key !== this.state.goalSetKey) {
      this.state.goalSetRevision = (this.state.goalSetRevision || 0) + 1;
      this.state.goalSetKey = key;
      this.state.pendingGoalDeliveries = [];
    }
    this.trimMessages();
    clearTimeout(this._saveTimer);
    this._saveTimer = null;
    writeJsonAtomic(this.statePath, this.state);
    this._saveDirty = false;
    this._saveFailures = 0;
  }

  saveDeferred(delayMs = 250) {
    this.trimMessages();
    this._saveDirty = true;
    // A new telemetry sample may never postpone an earlier write.
    const due = performance.now() + delayMs;
    if (this._saveTimer && this._saveDue <= due) return;
    clearTimeout(this._saveTimer);
    this._saveDue = due;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      try {
        this.flushSave();
      } catch (error) {
        this._saveFailures++;
        if (this._saveFailures === 1) console.error('[store] deferred save failed', error.code ?? 'write error');
        if (this._saveFailures <= 3) this.saveDeferred(1000 * 2 ** (this._saveFailures - 1));
      }
    }, delayMs);
    this._saveTimer.unref?.();
  }

  flushSave() {
    if (this._saveDirty) this.save();
  }

  _rolloverUsageDate(nextDate, sourceLabel = '') {
    const previousUsage = { ...this.state.usage };
    const previousAudit = this.state.auditLog;
    this.state.usage.date = nextDate;
    this.state.usage.legacyUsedMinutes = 0;
    this.state.usage.graceUsedToday = 0;
    this.state.usage.blockedAttemptsToday = 0;
    this.state.usage.groupUsed = {};
    this.syncUsageIntoPolicy();
    const detail = sourceLabel ? `日期切换至 ${nextDate}（${sourceLabel}）` : `日期切换至 ${nextDate}`;
    this.appendAudit('sign', '新的一天开始 · 自动重置今日使用额度', detail);
    try {
      this.save();
    } catch (error) {
      Object.assign(this.state.usage, previousUsage);
      this.state.auditLog = previousAudit;
      this.syncUsageIntoPolicy();
      throw error;
    }
  }

  ensureTodayRollover(nowMs = Date.now()) {
    const today = todayIsoDate(nowMs);
    if (!this.state.usage.date || today > this.state.usage.date) {
      this._rolloverUsageDate(today);
    }
  }

  markRelayAgentConnected() {
    if (!this.state.relayEverConnected) {
      this.state.relayEverConnected = true;
      this.saveDeferred();
    }
  }

  setAgentName(rawName) {
    const clean = String(rawName || '').trim().slice(0, 48);
    if (!clean || clean === 'Personal Agent' || clean === this.state.agentName) {
      return false;
    }
    this.state.agentName = clean;
    this.state.policy.agentName = clean;
    this.appendAudit('sign', `Personal Agent 已标识为 · ${clean}`, '由 PA 连接时自动声明');
    this.save();
    return true;
  }

  markQueuedMessagesDelivered(msgIds = []) {
    if (!Array.isArray(msgIds) || msgIds.length === 0) return false;
    const idSet = new Set(msgIds.map((x) => String(x || '')).filter(Boolean));
    let changed = false;
    for (const msg of this.state.messages) {
      if (msg.role === 'user' && idSet.has(msg.id) && (msg.receipt === 'queued' || msg.receipt === 'sent')) {
        msg.receipt = 'delivered';
        changed = true;
      }
    }
    if (
      this.state.pendingChat &&
      idSet.has(this.state.pendingChat.userMessageId) &&
      this.state.pendingChat.delivery === 'queued'
    ) {
      this.state.pendingChat.delivery = 'delivered';
      this.state.pendingChat.deliveredAt = Date.now();
      changed = true;
    }
    if (changed) {
      this.save();
    }
    return changed;
  }

  syncUsageIntoPolicy(policy = this.state.policy) {
    const u = this.state.usage;
    policy.legacyUsedMinutes = u.legacyUsedMinutes;
    policy.graceUsedToday = u.graceUsedToday;
    let updated;
    for (const [index, group] of policy.appGroups.entries()) {
      const usedMinutes = u.groupUsed[group.id] || 0;
      if (group.usedMinutes === usedMinutes) continue;
      updated ??= policy.appGroups.slice();
      updated[index] = { ...group, usedMinutes };
    }
    if (updated) policy.appGroups = updated;
  }

  get clientPolicyEditable() {
    return !this.state.guardianEnabled && (this.localTrial || process.env.VIGIL_ALLOW_CLIENT_POLICY_EDIT !== '0')
      && this.getActiveAuthority().canServerSign;
  }

  assertServerCanSign() {
    if (!this.getActiveAuthority().canServerSign) {
      const err = new Error(
        '当前处于 PA 独立权威模式（中继无私钥），请由 Personal Agent 本机签名后通过 signed-envelope / signed-grant 提交',
      );
      err.statusCode = 409;
      throw err;
    }
  }

  resignPolicy(auditTitle, auditDetail, kind = 'sign', replacement) {
    this.assertServerCanSign();
    const policy = replacement ?? this.state.policy;
    this.syncUsageIntoPolicy(policy);
    const revision = this.state.revision + 1;
    const signedPolicy = signPolicyEnvelope(this.identity, policy, revision);
    // Keep the previous signed state until the atomic write succeeds.
    const { policy: previous, revision: oldRevision, signedPolicy: oldEnvelope, activeGrant, auditLog } = this.state;
    if (replacement) {
      this.state.policy = policy;
      this.state.activeGrant = null;
    }
    this.state.revision = revision;
    this.state.signedPolicy = signedPolicy;
    if (auditTitle) {
      this.appendAudit(kind, auditTitle, auditDetail || '', this.state.signedPolicy.signature.slice(0, 28));
    }
    try {
      this.save();
    } catch (error) {
      Object.assign(this.state, { policy: previous, revision: oldRevision, signedPolicy: oldEnvelope, activeGrant, auditLog });
      throw error;
    }
    this.relayHub?.broadcastToHumans({
      type: 'policy_updated',
      revision: this.state.revision,
      digest: this.state.signedPolicy.digest,
      ts: Date.now(),
    });
  }

  /**
   * Register an external Personal Agent public key so the relay server holds ZERO signing authority.
   */
  configureExternalAuthority({ publicKeyPem, agentName, initialSignedEnvelope }) {
    const cleanPem = String(publicKeyPem || '').trim();
    if (!cleanPem) return { ok: false, error: 'Missing publicKeyPem' };
    let fp;
    try {
      const keyObj = assertEcdsaP256PublicKey(cleanPem);
      fp = computePublicKeyFingerprint(keyObj);
    } catch {
      return { ok: false, error: 'Invalid ECDSA P-256 public key PEM' };
    }

    return this.withWriteLock(() => {
      if (initialSignedEnvelope) {
        const verified = verifyPolicyEnvelope(cleanPem, initialSignedEnvelope);
        if (!verified.ok) {
          return { ok: false, error: `初始策略验签失败：${verified.error}` };
        }
        if (verified.revision <= this.state.revision) {
          return {
            ok: false,
            error: `初始策略版本号必须严格递增（当前 #${this.state.revision}，收到 #${verified.revision}）`,
          };
        }
        this.state.policy = verified.policy;
        this.state.revision = verified.revision;
        this.state.signedPolicy = {
          ...initialSignedEnvelope,
          digest: verified.digest,
          fingerprint: fp,
          revision: verified.revision,
          verified: true,
        };
      }
      this.state.authorityMode = 'external_pa';
      this.state.authorityPublicKeyPem = cleanPem;
      this.state.authorityFingerprint = fp;
      if (agentName && String(agentName).trim()) {
        this.state.agentName = String(agentName).trim().slice(0, 48);
        this.state.policy.agentName = this.state.agentName;
      }
      this.state.activeGrant = null;
      this.appendAudit(
        'sign',
        '已启用 PA 独立签名权威（中继零私钥）',
        `PA 公钥指纹 ${fp.slice(0, 16)}…`,
      );
      this.save();
      this.relayHub?.broadcastToHumans({
        type: 'policy_updated',
        revision: this.state.revision,
        digest: this.state.signedPolicy?.digest || '',
        authorityMode: 'external_pa',
        ts: Date.now(),
      });
      return { ok: true, fingerprint: fp };
    });
  }

  /**
   * Verify and store a policy envelope signed directly by the Personal Agent's private key.
   */
  applySignedPolicyEnvelope(envelope, auditTitle = 'Personal Agent 签发新守护策略', auditDetail = '') {
    this.#requireGuardianDisabled();
    const auth = this.getActiveAuthority();
    const verified = verifyPolicyEnvelope(auth.publicKeyPem, envelope);
    if (!verified.ok) {
      return { ok: false, error: verified.error };
    }
    if (verified.revision <= this.state.revision) {
      return {
        ok: false,
        error: `策略版本号必须严格递增（当前 #${this.state.revision}，收到 #${verified.revision}）`,
      };
    }

    return this.withWriteLock(() => {
      this.state.policy = verified.policy;
      this.state.revision = verified.revision;
      this.state.signedPolicy = {
        payload: envelope.payload,
        digest: verified.digest,
        signature: envelope.signature,
        fingerprint: auth.fingerprint,
        signedAt: envelope.signedAt || Date.now(),
        revision: verified.revision,
        verified: true,
      };
      // Any grant bound to old policy digest is invalidated immediately
      if (this.state.activeGrant && this.state.activeGrant.configDigest !== verified.digest) {
        this.state.activeGrant = null;
      }
      this.syncUsageIntoPolicy();
      this.appendAudit(
        'sign',
        auditTitle,
        auditDetail || `版本 #${verified.revision}（PA 独立验签）`,
        envelope.signature.slice(0, 28),
      );
      this.save();
      this.relayHub?.broadcastToHumans({
        type: 'policy_updated',
        revision: verified.revision,
        digest: verified.digest,
        ts: Date.now(),
      });
      return { ok: true, revision: verified.revision, digest: verified.digest };
    });
  }

  applySignedGrantToken(token) {
    this.#requireGuardianDisabled();
    const auth = this.getActiveAuthority();
    const expectedDigest = this.state.signedPolicy?.digest || '';
    const verified = verifyGroupGrantToken(auth.publicKeyPem, token, expectedDigest);
    if (!verified.ok) return verified;

    const grant = verified.grant;
    if ((this.state.revokedGrantIds || []).includes(grant.id)) {
      return { ok: false, error: '该加时令牌已被吊销，无法重放' };
    }
    if ((this.state.exhaustedGrantIds || []).includes(grant.id)) {
      return { ok: false, error: '该加时令牌额度已耗尽，无法重放' };
    }
    const epochs = this.state.revokeEpochs || {};
    const groupRevokeEpoch = Math.max(Number(epochs.all || 0), Number(epochs.groups || 0));
    if (grant.expiresAt === undefined && Math.floor(grant.issuedAt / 1000) < groupRevokeEpoch) {
      return { ok: false, error: '该加时令牌早于最近一次吊销时间，无法重放' };
    }

    if (grant.expiresAt === undefined) {
      const priorSpent = Math.max(
        this._getGrantSpent(grant.id),
        this.state.activeGrant?.id === grant.id ? Number(this.state.activeGrant.usedSeconds || 0) : 0,
      );
      if (priorSpent >= grant.extraMinutes * 60) {
        this._recordExhaustedId(grant.id);
        this.saveDeferred();
        return { ok: false, error: '该加时令牌额度已耗尽，无法重放' };
      }
      if (this.state.activeGrant?.id === grant.id) {
        this.state.activeGrant.usedSeconds = priorSpent;
        return { ok: true, grant: this.state.activeGrant };
      }
      grant.usedSeconds = priorSpent;
    }

    this.state.activeGrant = grant;
    this.appendAudit(
      'grant',
      `已生效签名加时 · ${grant.groupId}`,
      `+${grant.extraMinutes} 分钟（绑定策略 ${expectedDigest.slice(0, 10)}…）`,
      grant.signature.slice(0, 28),
    );
    this.save();
    this.relayHub?.broadcastToHumans({
      type: 'verdict',
      kind: 'group_grant',
      token: grant.token,
      ts: Date.now(),
    });
    return { ok: true, grant };
  }

  applySignedEmergencyVerdict(token) {
    const auth = this.getActiveAuthority();
    const expectedReqId = this.state.emergency?.requestId || '';
    if (!expectedReqId) {
      return { ok: false, error: '当前没有待审批的应急放行请求' };
    }
    const verified = verifyEmergencyVerdictToken(auth.publicKeyPem, token, expectedReqId);
    if (!verified.ok) return verified;

    const now = Date.now();
    const em = this.state.emergency;
    if (!acceptsEmergency(em, verified, now)) return {ok:false,error:'应急目标、时间或状态不匹配'};
    this.state.emergencyDecisionToken = verified.token;
    if (verified.decision === 'receive') {
      em.receivedAt = verified.at;
      em.waitEndsAt = verified.at + 60000;
      this.appendAudit('emergency', '外部助手已收件', em.requestId);
    } else if (verified.decision === 'deny') {
      em.releaseEndsAt = 0;
      this.state.emergency.phase = 'denied';
      this.state.emergency.decidedBy = 'guardian';
      this.appendAudit('emergency', '数字家长否决了应急申请', `申请 ${verified.requestId}`);
      this.state.messages.push({
        id: createUniqueId('g-emg-deny', now),
        role: 'guardian',
        text: '这次应急放行我先不批了，稳住当前节奏；如果有特殊情况在对话里详细和我说说。',
        timestamp: now,
        receipt: 'signed',
        systemNotice: true,
      });
    } else {
      const mins = Math.max(1, Math.round((verified.releaseEndsAt - now) / 60_000));
      this.state.emergency.phase = 'approved';
      this.state.emergency.releaseEndsAt = verified.releaseEndsAt;
      this.state.emergency.decidedBy = 'guardian';
      this.appendAudit('emergency', `数字家长批准应急放行 ${mins} 分钟`, `申请 ${verified.requestId}`);
      this.state.messages.push({
        id: createUniqueId('g-emg-ok', now),
        role: 'guardian',
        text: `应急请求已批准（${mins} 分钟）。先处理急事，时间到会自动恢复守护。`,
        timestamp: now,
        receipt: 'signed',
        systemNotice: true,
      });
    }
    this.save();
    try { this.onEmergencyChange?.(); } catch { /* event streams are best-effort */ }
    this.relayHub?.broadcastToHumans({
      type: 'verdict',
      kind: 'emergency',
      token: verified.token,
      ts: now,
    });
    return { ok: true, verdict: verified };
  }

  applySignedCurfewPass(token) {
    this.#requireGuardianDisabled();
    const auth = this.getActiveAuthority();
    const verified = verifyTimedToken(auth.publicKeyPem, 'curfew1', token);
    if (!verified.ok) return verified;
    const revoked = this.state.revokedGrantIds || [];
    if (revoked.includes(this._timedPassRevokeKey(verified.token)) ||
        revoked.includes(this._tokenRevokeKey(verified.token)) ||
        revoked.includes(this._tokenRevokeKey(String(token || '').trim()))) {
      return { ok: false, error: '该宵禁通行证已被吊销，无法重放' };
    }
    this.state.curfewPassToken = verified.token;
    this.state.curfewPassUntil = verified.expiresAt;
    this.appendAudit('grant', '已签发夜间宵禁临时通行证', `有效期至 ${formatAuditClock(verified.expiresAt)}`);
    this.save();
    this.relayHub?.broadcastToHumans({ type: 'verdict', kind: 'curfew_pass', token: verified.token, ts: Date.now() });
    return { ok: true, expiresAt: verified.expiresAt };
  }

  applySignedQuitPass(token) {
    this.#requireGuardianDisabled();
    const auth = this.getActiveAuthority();
    const verified = verifyQuitPassToken(auth.publicKeyPem, token);
    if (!verified.ok) return verified;
    const revoked = this.state.revokedGrantIds || [];
    if (revoked.includes(this._timedPassRevokeKey(verified.token)) ||
        revoked.includes(this._tokenRevokeKey(verified.token)) ||
        revoked.includes(this._tokenRevokeKey(String(token || '').trim()))) {
      return { ok: false, error: '该退出令已被吊销，无法重放' };
    }
    this.state.quitPassToken = verified.token;
    this.state.quitPassUntil = verified.expiresAt;
    this.appendAudit('grant', '已签发托盘退出授权令', `有效期至 ${formatAuditClock(verified.expiresAt)}`);
    this.save();
    this.relayHub?.broadcastToHumans({ type: 'verdict', kind: 'quit_pass', token: verified.token, ts: Date.now() });
    return { ok: true, expiresAt: verified.expiresAt, token: verified.token };
  }
  applySignedTempGrant(token) {
    this.#requireGuardianDisabled();
    return this.#applyTemp(token);
  }

  #applyTemp(token) {
    const auth = this.getActiveAuthority();
    const now = Date.now();
    const verified = verifyTempGrantToken(auth.publicKeyPem, token, now);
    if (!verified.ok) return verified;
    if ((this.state.revokedGrantIds || []).includes(verified.grant.id)) {
      return { ok: false, error: '该临时放行令牌已被吊销，无法重放' };
    }
    const list = Array.isArray(this.state.tempGrants)
      ? this.state.tempGrants.filter((g) => g && g.expiresAt > now && g.id !== verified.grant.id)
      : [];
    list.push(verified.grant);
    if (list.length > 64) {
      list.sort((a, b) => a.expiresAt - b.expiresAt);
      list.splice(0, list.length - 64);
    }
    this.state.tempGrants = list;
    const kindLabel = verified.grant.kind === 'domain' ? '网站' : '应用';
    const curfewNote = verified.grant.bypassCurfew ? '（含宵禁放行）' : '';
    this.appendAudit(
      'grant',
      `已签发精准临时放行（${kindLabel}）`,
      `${verified.grant.targets.join(', ')} · 有效期至 ${formatAuditClock(verified.grant.expiresAt)}${curfewNote}`,
      verified.grant.signature.slice(0, 28),
    );
    this.save();
    this.relayHub?.broadcastToHumans({ type: 'verdict', kind: 'temp_grant', token: verified.grant.token, ts: now });
    return { ok: true, grant: verified.grant };
  }

  applySignedBonusGrant(token) {
    this.#requireGuardianDisabled();
    const auth = this.getActiveAuthority();
    const verified = verifyBonusGrantToken(auth.publicKeyPem, token);
    if (!verified.ok) return verified;
    const grant = verified.grant;
    if ((this.state.revokedGrantIds || []).includes(grant.id)) {
      return { ok: false, error: '该奖励令牌已被吊销，无法重放' };
    }
    if ((this.state.exhaustedGrantIds || []).includes(grant.id)) {
      return { ok: false, error: '该奖励令牌额度已耗尽，无法重放' };
    }
    const epochs = this.state.revokeEpochs || {};
    const bonusRevokeEpoch = Math.max(Number(epochs.all || 0), Number(epochs.bonus || 0));
    if (Math.floor(grant.issuedAt / 1000) < bonusRevokeEpoch) {
      return { ok: false, error: '该奖励令牌早于最近一次吊销时间，无法重放' };
    }
    const priorSpent = Math.max(
      this._getGrantSpent(grant.id),
      this.state.bonusGrant?.id === grant.id ? Number(this.state.bonusGrant.usedSeconds || 0) : 0,
    );
    if (priorSpent >= grant.extraMinutes * 60) {
      this._recordExhaustedId(grant.id);
      this.saveDeferred();
      return { ok: false, error: '该奖励令牌额度已耗尽，无法重放' };
    }
    if (this.state.bonusGrant?.id === grant.id) {
      this.state.bonusGrant.usedSeconds = priorSpent;
      return { ok: true, grant: this.state.bonusGrant };
    }
    grant.usedSeconds = priorSpent;
    this.state.bonusGrant = grant;
    const note = grant.reason ? ` · 来源：${grant.reason}` : '';
    this.appendAudit(
      'grant',
      `已签发共享额度奖励 +${grant.extraMinutes} 分钟`,
      `按前台实际使用扣减，余额可跨午夜${note}`,
      grant.signature.slice(0, 28),
    );
    this.save();
    this.relayHub?.broadcastToHumans({ type: 'verdict', kind: 'bonus_grant', token: grant.token, ts: Date.now() });
    return { ok: true, grant };
  }

  applySignedRevoke(token) {
    const auth = this.getActiveAuthority();
    const verified = verifyRevokeToken(auth.publicKeyPem, token);
    if (!verified.ok) return verified;
    const sigPart = verified.token.split(':').pop() || '';
    const canonicalSig = normalizeEcdsaSignatureBase64(sigPart)?.base64 || sigPart;
    const consumedKey = `revoke1:${verified.scope}:${verified.issuedSec}:${canonicalSig}`;
    const consumed = Array.isArray(this.state.revokeConsumedKeys) ? this.state.revokeConsumedKeys : [];
    if (verified.issuedSec < (this.state.lastRevokeEpoch || 0) || consumed.includes(consumedKey)) {
      return { ok: false, error: 'Stale revoke token' };
    }
    this.state.lastRevokeEpoch = verified.issuedSec;
    consumed.push(consumedKey);
    this.state.revokeConsumedKeys = consumed.slice(-256);
    if (!this.state.revokeEpochs || typeof this.state.revokeEpochs !== 'object') {
      this.state.revokeEpochs = { all: 0, groups: 0, bonus: 0, temp: 0 };
    }
    const { scope } = verified;
    if (['all', 'temp', 'groups', 'bonus'].includes(scope)) {
      this.state.revokeEpochs[scope] = Math.max(Number(this.state.revokeEpochs[scope] || 0), verified.issuedSec);
    }
    if (scope === 'all' || scope === 'groups') {
      if (this.state.activeGrant?.id) this._recordRevokedId(this.state.activeGrant.id);
      this.state.activeGrant = null;
    }
    if (scope === 'all' || scope === 'bonus') {
      if (this.state.bonusGrant?.id) this._recordRevokedId(this.state.bonusGrant.id);
      this.state.bonusGrant = null;
    }
    if (scope === 'all' || scope === 'temp') {
      for (const g of this.state.tempGrants || []) {
        if (g?.id) this._recordRevokedId(g.id);
      }
      this.state.tempGrants = [];
    } else if (scope.startsWith('id:')) {
      const targetId = scope.slice(3);
      this._recordRevokedId(targetId);
      this.state.tempGrants = (this.state.tempGrants || []).filter((g) => g.id !== targetId);
      if (this.state.activeGrant?.id === targetId) this.state.activeGrant = null;
      if (this.state.bonusGrant?.id === targetId) this.state.bonusGrant = null;
    }
    if (scope === 'all') {
      for (const credential of this.state.goalExpectationCredentials || []) {
        if (credential?.id) this._recordRevokedId(credential.id);
      }
      this.state.goalExpectationCredentials = [];
    } else if (scope.startsWith('id:')) {
      const targetId = scope.slice(3);
      this.state.goalExpectationCredentials = (this.state.goalExpectationCredentials || [])
        .filter((credential) => credential?.id !== targetId);
    }
    let emergencyReset = false;
    if (scope === 'all') {
      this._revokeTimedPasses();
      this.clearDisciplinePreauth();
      if (this.state.emergency.phase !== 'idle') {
        this.state.emergency = {
          phase: 'idle',
          requestId: '',
          startedAt: 0,
          waitEndsAt: 0,
          releaseEndsAt: 0,
          reason: '',
        };
        this.state.emergencyDecisionToken = '';
        emergencyReset = true;
      }
    }
    this.appendAudit('grant', `已按范围收回临时放行 · ${scope}`, '立即生效');
    this.save();
    if (emergencyReset) {
      try { this.onEmergencyChange?.(); } catch { /* event streams are best-effort */ }
    }
    this.relayHub?.broadcastToHumans({ type: 'verdict', kind: 'revoke', token: verified.token, ts: Date.now() });
    return { ok: true, scope };
  }

  startLocalGuardian(host) {
    return localGuardian(
      this,
      this.dataDir,
      host,
      todayIsoDate,
      (target, minutes, recordIssue, kind = 'app') =>
        this.#issueTemp({ kind, targets: [target], minutes }, recordIssue),
      (minutes) => this.#issueQuit(minutes),
    );
  }

  #issueQuit(minutes = 10) {
    this.assertServerCanSign();
    const token = signQuitPass(this.identity, minutes);
    const verified = verifyQuitPassToken(this.identity.publicKeyPem, token);
    if (!verified.ok) return verified;
    this.state.quitPassToken = verified.token;
    this.state.quitPassUntil = verified.expiresAt;
    this.appendAudit('grant', '守护服务已签发托盘退出授权令', `有效期至 ${formatAuditClock(verified.expiresAt)}`);
    this.save();
    this.relayHub?.broadcastToHumans({ type: 'verdict', kind: 'quit_pass', token: verified.token, ts: Date.now() });
    return { ok: true, expiresAt: verified.expiresAt, token: verified.token };
  }

  #requireGuardianDisabled() {
    if (this.state.guardianEnabled) throw new Error('Guardian 模式禁止直接授权');
  }

  issueServerTempGrant(options) {
    this.#requireGuardianDisabled();
    return this.#issueTemp(options);
  }

  #issueTemp({ kind, targets, minutes = 30, bypassCurfew = false }, recordIssue) {
    this.assertServerCanSign();
    const grant = signTempGrant(this.identity, {
      kind,
      targets,
      minutes,
      bypassCurfew: Boolean(bypassCurfew),
    });
    // Persist the request / grant link in the same write as the verified grant.
    recordIssue?.(grant.id, grant.expiresAt);
    return this.#applyTemp(grant.token);
  }

  issueServerBonusGrant({ extraMinutes, reason = '' }) {
    this.#requireGuardianDisabled();
    this.assertServerCanSign();
    const grant = signBonusGrant(this.identity, { extraMinutes, reason });
    return this.applySignedBonusGrant(grant.token);
  }

  issueServerRevoke(scope = 'all') {
    this.assertServerCanSign();
    const token = signRevokeToken(this.identity, scope);
    return this.applySignedRevoke(token);
  }

  issueServerGrant({ groupId, extraMinutes, allowOutsideHours }) {
    this.#requireGuardianDisabled();
    this.assertServerCanSign();
    const digest = this.state.signedPolicy?.digest || '';
    const grant = signGroupGrant(this.identity, {
      configDigest: digest,
      groupId,
      extraMinutes,
      allowOutsideHours,
    });
    this.state.activeGrant = grant;
    return grant;
  }

  _goalExpectationCredentialMap() {
    const map = new Map();
    for (const record of Array.isArray(this.state.goalExpectationCredentials)
      ? this.state.goalExpectationCredentials : []) {
      if (!record || typeof record.goalId !== 'string' || !record.goalId || map.has(record.goalId)) continue;
      map.set(record.goalId, {
        apps: Array.isArray(record.apps) ? [...record.apps] : [],
        domains: Array.isArray(record.domains) ? [...record.domains] : [],
      });
    }
    return map;
  }

  planGoalExpectationCredentialUpdates(request, goalIds = null) {
    return planGoalCredentialUpdates(request, goalIds, this._goalExpectationCredentialMap());
  }

  precheckGoalExpectationCredentialRequest(request) {
    let updates;
    try {
      updates = this.planGoalExpectationCredentialUpdates(request, null);
    } catch (err) {
      if (err && typeof err === 'object' && !err.statusCode) err.statusCode = 400;
      throw err;
    }
    if (!updates.length) return;
    for (const update of updates) {
      for (const app of update.apps) {
        if (!guardianRequestableApp(app)) {
          throw Object.assign(new Error(`预期应用不可用于放行：${app}`), { statusCode: 400 });
        }
      }
      for (const domain of update.domains) {
        if (!guardianRequestableDomain(this.state.policy, domain)) {
          throw Object.assign(new Error(`预期网站不可用于放行：${domain}`), { statusCode: 400 });
        }
      }
    }
    const needsSign = updates.some((update) => update.apps.length > 0 || update.domains.length > 0);
    if (needsSign && !this.getActiveAuthority()?.canServerSign) {
      throw Object.assign(
        new Error('当前无法签发目标预期放行凭据，请先恢复守护签名能力'),
        { statusCode: 503 },
      );
    }
    const usageError = goalCredentialUsageError(this.state.goalExpectationCredentials, updates);
    if (usageError) throw Object.assign(new Error(usageError), { statusCode: 429 });
    return true;
  }

  goalDeliveryKey(request, lease) {
    return sha256Hex(JSON.stringify([request.peerId, request.accessRevision, request.id,
      request.fingerprint, lease, this.state.goalSetRevision || 0]));
  }

  rememberGoalDelivery(request) {
    // Only an outstanding delivery in the same permission and grant generation can be recovered.
    this.withWriteLock(() => {
      if (!this.state.goalSetRevision) this.save();
      const pending = this.state.pendingGoalDeliveries ?? [];
      this.state.pendingGoalDeliveries = [...pending,this.goalDeliveryKey(request,request.lease)].slice(-GOAL_RECEIPT_LIMIT);
      this.save();
    });
  }

  applyGoalExpectationCredentialUpdates(request, result) {
    if (request?.dryRun || !['vigil_create_goal', 'vigil_update_goal'].includes(request?.action)) return;
    const key = request.peerId && request.id
      ? JSON.stringify([request.peerId, request.id, request.fingerprint || '']) : '';
    const legacyKey = [request.peerId, request.id, request.fingerprint || ''].join('|');
    return this.withWriteLock(() => {
      const applied = this.state.goalCredentialRequestIds ?? [];
      if (key && (applied.includes(key) || applied.includes(legacyKey))) return;
      const ids = request.action === 'vigil_create_goal' ? result?.createdIds ?? result?.goalIds : result?.goalIds;
      if (!Array.isArray(ids)) return false;
      const planned = this.planGoalExpectationCredentialUpdates(request, ids);
      if (!planned.length) return;
      const pending = this.state.pendingGoalDeliveries ?? [];
      const delivery = this.goalDeliveryKey(request, result.replayed ? result.originalLease : request.lease);
      if (result.replayed && (!result.originalLease || !pending.includes(delivery))) return false;
      this.state.pendingGoalDeliveries = pending.filter(item => item !== delivery);
      const final = new Map(planned.map(update => [update.goalId, update]));
      const updates = [...final.values()];
      const current = this.state.goalExpectationCredentials ?? [];
      const kept = current.filter(record => !final.has(record.goalId));
      const issued = [];
      const expectedDigest = sha256Hex(JSON.stringify(updates.map(u => [u.goalId, u.apps, u.domains])));
      let complete = !goalCredentialUsageError(current, updates) &&
        (result.expectationDigest === undefined || result.expectationDigest === expectedDigest);
      try {
        if (complete) for (const update of updates) {
          if (!update.apps.length && !update.domains.length) continue;
          if (!this.getActiveAuthority()?.canServerSign ||
              !update.apps.every(guardianRequestableApp) ||
              !update.domains.every(domain => guardianRequestableDomain(this.state.policy, domain))) {
            complete = false;
            break;
          }
          issued.push({ ...signGoalExpectationCredential(this.identity, update),
            peerId: request.peerId || '', issuedAt: Date.now() });
        }
      } catch {
        complete = false;
      }
      // A desktop write has already committed. Never retain superseded permissions on failure.
      for (const record of current) {
        if (final.has(record.goalId)) this._recordRevokedId(record.id);
      }
      this.state.goalExpectationCredentials = complete ? kept.concat(issued) : kept;
      if (key) this.state.goalCredentialRequestIds = [...applied, key].slice(-GOAL_RECEIPT_LIMIT);
      this.appendAudit('grant', complete ? '已更新目标预期放行凭据' : '目标预期授权失败，已收回旧凭据',
        `目标 ${updates.map(update => update.goalId).join(', ')}`);
      this.save();
      return complete;
    });
  }

  revokeGoalExpectationCredentialsForPeer(peerId, disabledPeer) {
    const id = String(peerId || '').trim();
    if (!id) return;
    this.withWriteLock(() => {
      const list = Array.isArray(this.state.goalExpectationCredentials)
        ? this.state.goalExpectationCredentials : [];
      const matching = list.filter((record) => record && record.peerId === id);
      if (!matching.length && !disabledPeer) return;
      const peers = this.state.companionPeers;
      const index = disabledPeer ? peers.findIndex(peer => peer.id === id) : -1;
      if (disabledPeer && (index < 0 || disabledPeer.id !== id || disabledPeer.goalScope !== 'off')) {
        throw new Error('无效的助手目标权限变更');
      }
      // save() also advances the signed set revision and clears pending deliveries.
      const { revokedGrantIds, auditLog, goalSetKey, goalSetRevision, pendingGoalDeliveries } = this.state;
      const previous = disabledPeer && peers[index];
      try {
        if (disabledPeer) peers[index] = disabledPeer;
        if (matching.length) {
          this.state.revokedGrantIds = [...(revokedGrantIds ?? [])];
          for (const record of matching) this._recordRevokedId(record.id);
          this.state.goalExpectationCredentials = list.filter(record => record?.peerId !== id);
          this.appendAudit('grant', '已按助手收回目标预期放行凭据', `助手 ${id}`);
        }
        this.save();
      } catch (error) {
        if (disabledPeer) peers[index] = previous;
        Object.assign(this.state, { goalExpectationCredentials: list, revokedGrantIds, auditLog,
          goalSetKey, goalSetRevision, pendingGoalDeliveries });
        throw error;
      }
    });
  }

  clearGoalExpectationCredentials() {
    this.withWriteLock(() => {
      const list = Array.isArray(this.state.goalExpectationCredentials)
        ? this.state.goalExpectationCredentials : [];
      if (!list.length) return;
      for (const record of list) {
        if (record?.id) this._recordRevokedId(record.id);
      }
      this.state.goalExpectationCredentials = [];
      this.appendAudit('grant', '已撤销全部目标预期放行凭据', '立即生效');
      this.save();
    });
  }

  issueServerEmergencyVerdict({ requestId, decision, minutes }) {
    this.#requireGuardianDisabled();
    return this.#signEmergency({requestId,decision,minutes});
  }

  // Any authenticated request from a paired assistant proves the external assistant
  // is reachable. It refreshes a signed short-lived contact pulse (no preauthorization).
  contactPulse(peer) {
    if (this.state.guardianEnabled &&
        !this.state.companionPeers?.includes(peer) && peer?.legacy !== true) {
      throw Object.assign(Error('外部助手凭证无效'),{statusCode:401});
    }
    this.assertServerCanSign();
    const digest = this.state.signedPolicy.digest;
    const auth = this.getActiveAuthority();
    const previous = this.state.disciplineToken
      ? decodeDiscipline(this.state.disciplineToken, digest, (body,sig)=>verifyText(auth.publicKeyPem,body,sig))
      : null;
    // Contact pulses never inherit another peer's offline preauthorization; even
    // the same peer's carried target only survives when it originated from them.
    const samePeer = Boolean(previous?.target) &&
      (this.state.disciplinePreauthPeer || '') === (peer?.id || '');
    const token = signDiscipline(this.identity, {
      digest,
      ...(samePeer ? { target: previous.target, minutes: previous.minutes } : {}),
    });
    this.state.disciplinePeer = peer?.id;
    if (!samePeer) this.state.disciplinePreauthPeer = '';
    this.state.disciplineToken = token;
    this.saveDeferred();
    return { at: Date.now() };
  }

  // Explicit discipline heartbeat remains available for offline preauthorization and
  // revocation. Plain heartbeats from any paired assistant are accepted; carrying a
  // target or revocation still requires the emergency permission.
  disciplinePulse(input, peer) {
    const digest = this.state.signedPolicy.digest;
    const auth = this.getActiveAuthority();
    const privileged = Boolean(input?.target || input?.revoke);
    const hasPeer = peer !== undefined && peer !== null;
    const known = !hasPeer || this.state.companionPeers?.includes(peer) || peer?.legacy === true;
    if (this.state.guardianEnabled && (!known || (hasPeer && privileged && peer?.emergency !== true)))
      throw Object.assign(Error('未授权应急审批'),{statusCode:403});
    let token = input.token;
    const sourcePeer = peer?.id || '';
    if (!token) {
      this.assertServerCanSign();
      const previous = this.state.disciplineToken && !input?.target && !input?.revoke &&
          (this.state.disciplinePreauthPeer || '') === sourcePeer
        ? decodeDiscipline(this.state.disciplineToken, digest, (body,sig)=>verifyText(auth.publicKeyPem,body,sig))
        : null;
      token = signDiscipline(this.identity, {
        ...input,
        digest,
        ...(previous?.target ? { target: previous.target, minutes: previous.minutes } : {}),
      });
    }
    const pulse = decodeDiscipline(token,digest,(body,sig)=>verifyText(auth.publicKeyPem,body,sig));
    const previous = this.state.disciplineToken;
    if (!pulse || Date.now()-pulse.at > 30000 || (previous && pulse.at <= Number(previous.split(':')[1])))
      throw Object.assign(Error('无效或重复的外部心跳'),{statusCode:409});
    const revocations = (this.state.disciplineRevocations || []).filter(t => Date.now()-Number(t.split(':')[1]) < 900000);
    if (pulse.revoke && !revocations.some(t => t.split(':')[5] === pulse.revoke)) {
      if (revocations.length >= 32) throw Object.assign(Error('撤回记录已满'),{statusCode:429});
      revocations.push(token);
    }
    this.state.disciplineRevocations = revocations;
    this.state.disciplinePeer = peer?.id;
    this.state.disciplinePreauthPeer = pulse.target ? sourcePeer : '';
    this.state.disciplineToken = token;
    if (pulse.revoke) this.save();
    else this.saveDeferred();
    return { at:pulse.at, reports:this.disciplineReports() };
  }

  clearDisciplinePeer(id) {
    if (this.state.disciplinePeer !== id && this.state.disciplinePreauthPeer !== id) return;
    this.state.disciplineToken = '';
    this.state.disciplinePreauthPeer = '';
    delete this.state.disciplinePeer;
  }

  disciplineReports() {
    return recentReports(this.state.disciplineReports, Date.now());
  }

  recordCompanionEmergencyAck(peer, input) {
    const em = this.state.emergency;
    if (
      !this.state.guardianEnabled ||
      !this.state.companionPeers?.includes(peer) ||
      peer.emergency !== true
    ) {
      return { ok: false, error: '未授权应急审批' };
    }
    if (
      em?.phase !== 'waiting' ||
      !em.target ||
      typeof em.requestId !== 'string' ||
      !em.requestId ||
      typeof input?.requestId !== 'string' ||
      em.requestId !== input.requestId ||
      typeof input?.target !== 'string' ||
      em.target !== input.target
    ) {
      return { ok: false, error: '应急请求不匹配或已结束' };
    }
    const startedAt = Number(em.startedAt) || 0;
    if (input.startedAt !== undefined && (!Number.isSafeInteger(input.startedAt) || input.startedAt !== startedAt)) {
      return { ok: false, error: '应急请求时间不匹配' };
    }
    const existingList = Array.isArray(em.machineAcks)
      ? em.machineAcks.filter(
          (item) => item && item.requestId === em.requestId && (Number(item.startedAt) || 0) === startedAt,
        )
      : [];
    const existing = existingList.find((item) => item.peerId === peer.id);
    if (existing) {
      return { ok: true, ackedAt: existing.ackedAt, alreadyAcked: true };
    }
    const ackedAt = Date.now();
    const entry = {
      peerId: peer.id,
      ...(peer.name ? { peerName: String(peer.name).slice(0, 64) } : {}),
      ackedAt,
      requestId: em.requestId,
      startedAt,
    };
    const next = [...existingList, entry];
    if (next.length > COMPANION_EMERGENCY_MAX_ACKS) {
      next.splice(0, next.length - COMPANION_EMERGENCY_MAX_ACKS);
    }
    const hadAcks = Object.hasOwn(em, 'machineAcks');
    const prevAcks = em.machineAcks;
    em.machineAcks = next;
    try {
      this.save();
    } catch (err) {
      if (hadAcks) em.machineAcks = prevAcks; else delete em.machineAcks;
      throw err;
    }
    return { ok: true, ackedAt, alreadyAcked: false };
  }

  decideCompanionEmergency(peer, input) {
    const em = this.state.emergency;
    if (!this.state.guardianEnabled || !this.state.companionPeers?.includes(peer) || peer.emergency !== true ||
        em.requestId !== input.requestId || em.target !== input.target || em.phase !== 'waiting' ||
        !['receive','approve','deny'].includes(input.decision)) return {ok:false,error:'无效的应急请求或权限'};
    return this.#signEmergency(input);
  }

  #signEmergency({requestId,decision,minutes}) {
    this.assertServerCanSign();
    const nowSec = Math.floor(Date.now() / 1000);
    const endSec = decision === 'deny' ? nowSec : nowSec + Math.max(5, Math.min(60, Number(minutes || EMERGENCY_DEFAULT_MINUTES))) * 60;
    const token = signEmergencyVerdict(this.identity, {
      target: this.state.emergency.target,
      requestId,
      decision,
      releaseEndsAtSec: endSec,
    });
    return this.applySignedEmergencyVerdict(token);
  }

  issueServerCurfewPass(minutes = 30) {
    this.#requireGuardianDisabled();
    this.assertServerCanSign();
    const mins = Math.max(5, Math.min(240, Number(minutes || 30)));
    const token = signTimedToken(this.identity, 'curfew1', Math.floor((Date.now() + mins * 60_000) / 1000));
    return this.applySignedCurfewPass(token);
  }

  issueServerQuitPass(minutes = 10) {
    this.#requireGuardianDisabled();
    this.assertServerCanSign();
    const token = signQuitPass(this.identity, minutes);
    return this.applySignedQuitPass(token);
  }

  /**
   * Two-step preview-ticket group edit (absorbed from AgentLock agentlock_edit_group):
   * ticket = sha256(currentPolicyDigest | canonicalNextGroups)
   */
  previewGroupEdit(groupId, patch = {}) {
    const group = this.state.policy.appGroups.find((g) => g.id === groupId);
    if (!group) return { ok: false, error: `未找到应用组 ${groupId}` };

    const before = {
      id: group.id,
      label: group.label,
      start: group.start,
      end: group.end,
      minutes: group.minutes,
      apps: [...group.apps],
    };

    const after = { ...before };
    if (patch.minutes !== undefined) {
      const m = Number(patch.minutes);
      if (!Number.isFinite(m) || m < 0 || m > 1440) return { ok: false, error: '无效分钟数（0-1440）' };
      after.minutes = Math.round(m);
    }
    if (patch.start !== undefined) {
      if (parseClockMinutes(patch.start) < 0) return { ok: false, error: '无效开始时间（需 HH:mm）' };
      after.start = String(patch.start).trim();
    }
    if (patch.end !== undefined) {
      if (parseClockMinutes(patch.end) < 0) return { ok: false, error: '无效结束时间（需 HH:mm）' };
      after.end = String(patch.end).trim();
    }
    if (typeof patch.label === 'string' && patch.label.trim()) {
      after.label = patch.label.trim().slice(0, 40);
    }
    if (Array.isArray(patch.apps)) {
      after.apps = Array.from(new Set(patch.apps.map((a) => normalizeProcessName(a)).filter(Boolean)));
    }

    const claimedApps = Array.isArray(patch.apps) ? new Set(after.apps) : null;
    const nextGroups = this.state.policy.appGroups.map((g) => {
      if (g.id === groupId) return { ...g, ...after };
      if (claimedApps && claimedApps.size > 0) {
        return {
          ...g,
          apps: (g.apps || []).filter((a) => !claimedApps.has(normalizeProcessName(a))),
        };
      }
      return g;
    });
    const baseDigest = this.state.signedPolicy?.digest || '';
    const ticket = sha256Hex(`${baseDigest}|${JSON.stringify(nextGroups)}`);

    return {
      ok: true,
      groupId,
      basePolicyDigest: baseDigest,
      before,
      after,
      ticket,
    };
  }

  commitGroupEdit(groupId, patch = {}, ticket = '') {
    return this.withWriteLock(() => {
      const preview = this.previewGroupEdit(groupId, patch);
      if (!preview.ok) return preview;
      if (!ticket || String(ticket).trim() !== preview.ticket) {
        return {
          ok: false,
          code: 409,
          error: '预览确认票据不匹配或规则已被其他操作修改，请重新预览后再提交',
          expectedTicket: preview.ticket,
        };
      }

      const prevPolicy = structuredClone(this.state.policy);
      const prevGrant = this.state.activeGrant ? structuredClone(this.state.activeGrant) : null;
      try {
        const r = this.updateGroupRule(groupId, patch);
        if (!r.ok) {
          this.state.policy = prevPolicy;
          this.state.activeGrant = prevGrant;
          return r;
        }
        return { ok: true, ticket: preview.ticket, before: preview.before, after: preview.after };
      } catch (err) {
        this.state.policy = prevPolicy;
        this.state.activeGrant = prevGrant;
        this.save();
        throw err;
      }
    });
  }

  appendAudit(kind, title, detail, signaturePreview) {
    this.state.auditLog = [
      {
        id: `aud-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        timestamp: Date.now(),
        kind,
        title,
        detail,
        signaturePreview,
      },
      ...this.state.auditLog,
    ].slice(0, 80);
  }

  ensureValidPairingCode(forceNew = false) {
    const now = Date.now();
    if (!forceNew && this.state.pairing?.invalidated) {
      return this.state.pairing;
    }
    if (forceNew || !this.state.pairing?.code || this.state.pairing.expiresAt < now) {
      this.state.pairing = {
        code: forceNew ? createPairingCode() : process.env.VIGIL_PAIRING_CODE || createPairingCode(),
        createdAt: now,
        expiresAt: now + 7 * 24 * 3600 * 1000,
        invalidated: false,
      };
      this.save();
    }
    return this.state.pairing;
  }

  invalidatePairingCode(reason = '连续配对失败达到阈值，当前配对码已自动作废') {
    const now = Date.now();
    this.state.pairing = {
      code: '',
      createdAt: this.state.pairing?.createdAt || now,
      expiresAt: 0,
      invalidated: true,
      invalidatedAt: now,
      invalidatedReason: reason,
    };
    this.appendAudit('tamper', '配对码已因多次失败自动作废', reason);
    this.save();
    return this.state.pairing;
  }

  pairDevice(codeInput, deviceName = 'Windows Desktop', platform = 'win32') {
    const normalized = String(codeInput || '').trim().toUpperCase();
    const pairing = this.ensureValidPairingCode(false);
    if (pairing.invalidated || !pairing.code || pairing.expiresAt < Date.now()) {
      return null;
    }
    const cleanInput = normalized.replace(/[^A-Z0-9]/g, '');
    const cleanExpected = pairing.code.replace(/[^A-Z0-9]/g, '');
    if (!cleanInput || cleanInput !== cleanExpected) {
      return null;
    }

    const deviceId = `dev-${randomToken(6)}`;
    const deviceToken = randomToken(24);
    const cleanName = String(deviceName).slice(0, 60);
    const cleanPlatform = String(platform || 'win32').slice(0, 40);
    const now = Date.now();
    const STALE_DEVICE_MS = 10 * 60 * 1000;
    const currentDigest = this.state.signedPolicy?.digest || '';

    for (const [oldId, oldDev] of Object.entries(this.state.devices)) {
      if (!oldDev) continue;
      if (String(oldDev.name || '') !== cleanName || String(oldDev.platform || 'win32') !== cleanPlatform) {
        continue;
      }
      const unseenMs = now - Number(oldDev.lastSeenAt || oldDev.pairedAt || 0);
      const staleDigest =
        !oldDev.enforcedPolicyDigest ||
        (currentDigest && oldDev.enforcedPolicyDigest !== currentDigest);
      if (unseenMs > STALE_DEVICE_MS || staleDigest) {
        delete this.state.devices[oldId];
      }
    }

    this.state.devices[deviceId] = {
      id: deviceId,
      token: deviceToken,
      name: cleanName,
      platform: cleanPlatform,
      pairedAt: now,
      lastSeenAt: now,
      sampleEpoch: Math.floor(now / 1000),
      enforcedPolicyDigest: currentDigest,
      activeProcess: '',
      activeUrl: '',
      extensionConnected: false,
      desktopWatcherReady: false,
    };
    this.appendAudit('sign', `已配对新设备 · ${cleanName}`, `设备 ID ${deviceId}`);
    this.save();
    return { deviceId, deviceToken };
  }

  authenticateDevice(token) {
    if (!token) return null;
    const tokBuf = Buffer.from(String(token), 'utf8');
    for (const dev of Object.values(this.state.devices)) {
      const devBuf = Buffer.from(String(dev.token || ''), 'utf8');
      if (devBuf.length === tokBuf.length && crypto.timingSafeEqual(devBuf, tokBuf)) {
        return dev;
      }
    }
    return null;
  }

  listDevices() {
    return Object.values(this.state.devices).map((d) => ({
      id: d.id,
      name: d.name,
      platform: d.platform || 'win32',
      pairedAt: Number(d.pairedAt || 0),
      lastSeenAt: Number(d.lastSeenAt || 0),
      activeProcess: d.activeProcess || '',
      extensionConnected: Boolean(d.extensionConnected),
      desktopWatcherReady: Boolean(d.desktopWatcherReady),
    }));
  }

  revokeDevice(deviceId) {
    const id = String(deviceId || '').trim();
    if (!id || !Object.hasOwn(this.state.devices, id)) {
      return { ok: false, error: '设备不存在' };
    }
    const name = this.state.devices[id]?.name || id;
    const peerIds = (Array.isArray(this.state.companionPeers) ? this.state.companionPeers : [])
      .filter((peer) => peer && peer.goalDevice === id)
      .map((peer) => peer.id);
    if (peerIds.length) {
      const list = Array.isArray(this.state.goalExpectationCredentials) ? this.state.goalExpectationCredentials : [];
      const matching = list.filter((record) => record && peerIds.includes(record.peerId));
      if (matching.length) {
        for (const record of matching) {
          if (record?.id) this._recordRevokedId(record.id);
        }
        this.state.goalExpectationCredentials = list.filter((record) => !matching.includes(record));
        this.appendAudit('grant', '已按设备撤销目标预期放行凭据', `设备 ${id}`);
      }
    }
    delete this.state.devices[id];
    this.appendAudit('security', `已撤销设备令牌 · ${name}`, `设备 ID ${id}`);
    this.save();
    return { ok: true, deviceId: id };
  }

  rotateDeviceToken(deviceId) {
    const id = String(deviceId || '').trim();
    const device = id && Object.hasOwn(this.state.devices, id) ? this.state.devices[id] : null;
    if (!device) return { ok: false, error: '设备不存在' };
    const deviceToken = randomToken(24);
    device.token = deviceToken;
    this.appendAudit('security', `已轮换设备令牌 · ${device.name || id}`, `设备 ID ${id}`);
    this.save();
    return { ok: true, deviceId: id, deviceToken };
  }

  getTelemetryFreshness(nowMs = Date.now()) {
    return telemetryFreshness(Object.values(this.state.devices), this.state.signedPolicy?.digest || '', nowMs);
  }

  computeStats() {
    const { usage, emergency } = this.state;
    return computeFocusStats(usage.sessions || [], usage.date || todayIsoDate(), emergency.phase, usage.blockedAttemptsToday || 0);
  }

  getEffectiveAgentMode(presence) {
    if (this.state.guardianEnabled) return 'mcp_inbox';
    if (this.agentBrainConfig.explicitMode) return this.agentBrainConfig.explicitMode;
    if ((presence ?? this.relayHub?.getPresenceSnapshot())?.agentOnline) return 'relay';
    if (this.state.relayEverConnected) return 'relay';
    return 'unconfigured';
  }


  clearPendingChatForReply(replyToId = '') {
    const pending = this.state.pendingChat;
    if (!pending) return false;
    const targetId = String(replyToId || '').trim();
    if (targetId && pending.userMessageId && targetId !== pending.userMessageId) {
      return false;
    }
    this.state.pendingChat = null;
    return true;
  }

  pruneStalePendingChat(now = Date.now()) {
    const pending = this.state.pendingChat;
    if (!pending) return false;

    if (pending.userMessageId) {
      const hasExplicitReply = this.state.messages.some(
        (m) => m.role === 'guardian' && !m.systemNotice && !m.proactive && m.replyTo === pending.userMessageId,
      );
      if (hasExplicitReply) {
        this.state.pendingChat = null;
        return true;
      }
    }

    if (pending.status !== 'waiting') return false;

    const createdAt = Number(pending.deliveredAt || pending.createdAt || 0);
    const stalledDelivered =
      pending.delivery !== 'queued' && createdAt > 0 && now - createdAt >= STALE_PENDING_CHAT_MS;

    if (stalledDelivered) {
      pending.status = 'stalled';
      pending.stalledAt = now;
      return true;
    }
    return false;
  }

  expireStaleProposals(now = Date.now()) {
    if (!Array.isArray(this.state.messages)) return false;
    let changed = false;
    for (const msg of this.state.messages) {
      const prop = msg?.proposal;
      if (!prop || prop.status !== 'pending') continue;
      const expiresAt = Number(prop.expiresAt || (Number(msg.timestamp || 0) + PROPOSAL_TTL_MS));
      if (expiresAt > 0 && now > expiresAt) {
        prop.expiresAt = expiresAt;
        prop.status = 'expired';
        changed = true;
      }
    }
    return changed;
  }

  getClientSnapshot(goalChallenge) {
    this.ensureTodayRollover();
    this.syncUsageIntoPolicy();
    const now = Date.now();
    const pendingChanged = this.pruneStalePendingChat(now);
    const proposalsChanged = this.expireStaleProposals(now);
    if (pendingChanged || proposalsChanged) {
      this.saveDeferred();
    }
    const currentDigest = this.state.signedPolicy?.digest || '';

    let expiredPass = false;
    if (
      this.state.activeGrant &&
      ((this.state.activeGrant.expiresAt !== undefined && this.state.activeGrant.expiresAt <= now) ||
        (this.state.activeGrant.configDigest &&
          currentDigest &&
          this.state.activeGrant.configDigest !== currentDigest))
    ) {
      this.state.activeGrant = null;
      expiredPass = true;
    }
    if (this.state.curfewPassUntil && this.state.curfewPassUntil <= now) {
      this.state.curfewPassUntil = 0;
      this.state.curfewPassToken = '';
      expiredPass = true;
    }
    if (this.state.quitPassUntil && this.state.quitPassUntil <= now) {
      this.state.quitPassUntil = 0;
      this.state.quitPassToken = '';
      expiredPass = true;
    }
    const tempGrants = Array.isArray(this.state.tempGrants)
      ? this.state.tempGrants.filter(g => g && g.expiresAt > now) : [];
    if (Array.isArray(this.state.tempGrants) && tempGrants.length !== this.state.tempGrants.length) {
      this.state.tempGrants = tempGrants.slice();
      this.saveDeferred();
    }
    if (expiredPass) this.save();
    this.expireTempDomainBlocks(now);

    const authority = this.getActiveAuthority();
    const relayPresence = this.relayHub?.getPresenceSnapshot() || {
      agentOnline: false,
      agentCount: 0,
      agents: [],
      humanOnline: false,
      humanCount: 0,
      queuedForAgent: 0,
      queuedForHuman: 0,
      agentTyping: false,
      agentActivity: '',
      lastAgentSeenAt: 0,
    };

    const deviceList = Object.values(this.state.devices).map(snapshotDevice);
    const credentials = this.state.goalExpectationCredentials ?? [];
    const revocations = (this.state.revokeConsumedKeys ?? []).map(token => sha256Hex(token));
    const revision = this.state.goalSetRevision || 0;
    let goalSet;
    if (authority.canServerSign && revision) {
      const challenge = typeof goalChallenge === 'string' && /^[a-f0-9]{32}$/.test(goalChallenge) ? goalChallenge : undefined;
      const payload = goalSetPayload(revision, revocations, credentials, challenge);
      if (payload) goalSet = { revision, revocations, challenge, signature: signText(this.identity.privateKey, payload) };
    }

    return {
      serverVersion: VIGIL_VERSION,
      serverProtocolVersion: VIGIL_PROTOCOL_VERSION,
      serverCapabilities: this.clientPolicyEditable
        ? [...VIGIL_CAPABILITIES, 'client-policy-edit']
        : [...VIGIL_CAPABILITIES, 'client-policy-readonly'],
      serverFingerprint: authority.fingerprint,
      serverPublicKeyPem: authority.publicKeyPem,
      authorityMode: authority.mode,
      canServerSign: authority.canServerSign,
      agentName: this.state.agentName,
      onboardingDone: Boolean(this.state.onboardingDone),
      policy: this.state.policy,
      signedPolicy: this.state.signedPolicy,
      activeGrant: this.state.activeGrant,
      bonusGrant: this.state.bonusGrant || null,
      tempGrants,
      goalSet,
      goalExpectationCredentials: (Array.isArray(this.state.goalExpectationCredentials)
        ? this.state.goalExpectationCredentials : [])
        .filter((record) => record && typeof record.id === 'string' && typeof record.goalId === 'string')
        .map(({ id, goalId, apps, domains, token, signature }) => ({
          id,
          goalId,
          apps: Array.isArray(apps) ? [...apps] : [],
          domains: Array.isArray(domains) ? [...domains] : [],
          token,
          signature,
        })),
      tempDomainBlocks: Array.isArray(this.state.tempDomainBlocks)
        ? this.state.tempDomainBlocks.filter((b) => b && b.expiresAt > now)
        : [],
      curfewPassActive: Boolean(this.state.curfewPassUntil && this.state.curfewPassUntil > now),
      curfewPassUntil: this.state.curfewPassUntil || 0,
      curfewPassToken: this.state.curfewPassToken || '',
      quitPassActive: Boolean(this.state.quitPassUntil && this.state.quitPassUntil > now),
      quitPassUntil: this.state.quitPassUntil || 0,
      quitPassToken: this.state.quitPassToken || '',
      emergency: this.state.emergency,
      disciplineToken: this.state.disciplineToken || '',
      disciplineRevocations: this.state.disciplineRevocations || [],
      emergencyDecisionToken: this.state.emergencyDecisionToken || '',
      messages: this.state.messages.slice(-80).map((m) => {
        if (!m?.proposal) return m;
        const prop = m.proposal;
        const expiresAt = Number(prop.expiresAt || (Number(m.timestamp || 0) + PROPOSAL_TTL_MS));
        const applicable =
          typeof prop.applicable === 'boolean'
            ? prop.applicable
            : Boolean(authority.canServerSign || prop.signedToken || prop.signedEnvelope);
        const inapplicableReason = !applicable
          ? prop.inapplicableReason || 'PA 独立签名模式下需由 Personal Agent 直接签发执行'
          : prop.inapplicableReason;
        return {
          ...m,
          proposal: {
            ...prop,
            expiresAt,
            applicable,
            ...(inapplicableReason ? { inapplicableReason } : {}),
          },
        };
      }),
      auditLog: this.state.auditLog.slice(0, 40),
      recovery: this.state.recovery,
      sessions: this.state.usage.sessions || [],
      stats: this.computeStats(),
      devices: deviceList,
      telemetryFreshness: telemetryFreshness(deviceList, this.state.signedPolicy?.digest || '', now),
      pairingCode: this.state.pairing?.invalidated ? '' : this.ensureValidPairingCode().code,
      usage: {
        date: this.state.usage.date,
        graceUsedToday: this.state.usage.graceUsedToday || 0,
        legacyUsedMinutes: this.state.usage.legacyUsedMinutes || 0,
        groupUsed: { ...(this.state.usage.groupUsed || {}) },
        blockedAttemptsToday: this.state.usage.blockedAttemptsToday || 0,
      },
      pendingChat: this.state.pendingChat || null,
      relayPresence,
      agentBrain: {
        mode: this.getEffectiveAgentMode(relayPresence),
        localGuardian: Boolean(this.state.guardianEnabled),
        online: Boolean(this.state.guardianEnabled || relayPresence.agentOnline),
        authorityMode: authority.mode,
        canServerSign: authority.canServerSign,
        relayOnline: relayPresence.agentOnline,
        relayAgentCount: relayPresence.agentCount,
        queuedForAgent: relayPresence.queuedForAgent,
        agentTyping: relayPresence.agentTyping,
        agentActivity: relayPresence.agentActivity,
        lastAgentSeenAt: relayPresence.lastAgentSeenAt,
      },
    };
  }

  manageAppRule({ action, processName, groupId }) {
    this.assertServerCanSign();
    const proc = normalizeProcessName(processName);
    if (!proc) return { ok: false, error: '无效进程名' };
    const p = this.state.policy;
    if (!Array.isArray(p.blockedApps)) p.blockedApps = [];

    if (action === 'allow') {
      p.patterns = p.patterns.filter((pat) => normalizeProcessName(pat) !== proc);
      p.blockedApps = p.blockedApps.filter((a) => normalizeProcessName(a) !== proc);
      p.appGroups = p.appGroups.map((g) => ({
        ...g,
        apps: g.apps.filter((a) => normalizeProcessName(a) !== proc),
      }));
      if (!p.allowed.some((a) => normalizeProcessName(a) === proc)) {
        p.allowed.push(proc);
      }
      this.resignPolicy(`允许应用 · ${proc}`, '已由数字家长加入工作白名单');
      return { ok: true };
    }

    if (action === 'block_app') {
      p.allowed = p.allowed.filter((a) => normalizeProcessName(a) !== proc);
      if (!p.blockedApps.some((a) => normalizeProcessName(a) === proc)) {
        p.blockedApps.push(proc);
      }
      this.resignPolicy(`禁用应用 · ${proc}`, '已加入独立禁用列表（blockedApps）');
      return { ok: true };
    }

    if (action === 'unblock_app') {
      p.blockedApps = p.blockedApps.filter((a) => normalizeProcessName(a) !== proc);
      this.resignPolicy(`解除禁用应用 · ${proc}`, '已从独立禁用列表移除');
      return { ok: true };
    }

    if (action === 'block') {
      p.allowed = p.allowed.filter((a) => normalizeProcessName(a) !== proc);
      if (RECOGNIZED_BROWSERS.has(proc)) {
        if (!p.blockedApps.some((a) => normalizeProcessName(a) === proc)) {
          p.blockedApps.push(proc);
        }
        this.resignPolicy(`禁用浏览器 · ${proc}`, '已加入独立禁用列表（blockedApps）');
        return { ok: true };
      }
      const targetGroup = groupId
        ? p.appGroups.find((g) => g.id === groupId)
        : p.appGroups[0];
      if (targetGroup) {
        // Remove proc from all other appGroups so it cannot be silently shadowed across two groups
        for (const g of p.appGroups) {
          if (g.id === targetGroup.id) continue;
          g.apps = (g.apps || []).filter((a) => normalizeProcessName(a) !== proc);
        }
        if (!targetGroup.apps.some((a) => normalizeProcessName(a) === proc)) {
          targetGroup.apps.push(proc);
        }
      } else if (!p.patterns.some((pat) => normalizeProcessName(pat) === proc)) {
        p.patterns.push(proc);
      }
      this.resignPolicy(
        `限制应用 · ${proc}`,
        targetGroup ? `已归入「${targetGroup.label}」受控分组` : '已加入限制列表',
      );
      return { ok: true };
    }

    if (action === 'remove') {
      p.allowed = p.allowed.filter((a) => normalizeProcessName(a) !== proc);
      p.patterns = p.patterns.filter((pat) => normalizeProcessName(pat) !== proc);
      p.blockedApps = p.blockedApps.filter((a) => normalizeProcessName(a) !== proc);
      p.appGroups = p.appGroups.map((g) => ({
        ...g,
        apps: g.apps.filter((a) => normalizeProcessName(a) !== proc),
      }));
      this.resignPolicy(`移除应用规则 · ${proc}`, '已从列表移除');
      return { ok: true };
    }

    return { ok: false, error: '未知操作类型' };
  }

  /**
   * Atomically move one or more non-browser apps into an existing group or back to shared/legacy pool.
   */
  moveAppsToGroup({ apps, groupId }) {
    this.assertServerCanSign();
    const rawList = Array.isArray(apps) ? apps : [];
    const moving = new Set(rawList.map(normalizeProcessName).filter(Boolean));
    const cleanApps = [...moving];
    if (!cleanApps.length) return { ok: false, error: '请至少指定一个有效进程名' };
    const badBrowser = cleanApps.find((a) => RECOGNIZED_BROWSERS.has(a));
    if (badBrowser) return { ok: false, error: `浏览器 ${badBrowser} 由域名规则守护，不能移入应用组` };

    const target = String(groupId || '').trim();
    const toShared = target === 'legacy' || target === 'shared' || target === '';
    const p = this.state.policy;
    const destGroup = toShared ? null : p.appGroups.find((g) => g.id === target);
    if (!toShared && !destGroup) {
      return { ok: false, error: `未找到应用组 ${target}` };
    }

    const fromGroups = {};
    let changed = false;
    for (const g of p.appGroups) {
      if (destGroup && g.id === destGroup.id) continue;
      const removed = [];
      const remaining = [];
      for (const app of g.apps) {
        if (moving.has(normalizeProcessName(app))) removed.push(app);
        else remaining.push(app);
      }
      if (removed.length) {
        fromGroups[g.id] = removed;
        g.apps = remaining;
        changed = true;
      }
    }
    if (destGroup) {
      const beforeAllowed = p.allowed.length;
      p.allowed = p.allowed.filter((a) => !moving.has(normalizeProcessName(a)));
      if (p.allowed.length !== beforeAllowed) changed = true;
      const existing = new Set(destGroup.apps.map(normalizeProcessName));
      for (const app of cleanApps) {
        if (!existing.has(app)) {
          destGroup.apps.push(app);
          // Match subsequent lookups even when stripping a second .exe suffix.
          existing.add(normalizeProcessName(app));
          changed = true;
        }
      }
    }
    if (!changed) {
      return { ok: false, error: `应用已在 ${toShared ? '共享池' : destGroup.label} 中，无需移动` };
    }
    this.state.activeGrant = null;
    this.resignPolicy(
      `移动应用分组 · ${cleanApps.join(', ')}`,
      `目标：${toShared ? '共享额度池' : destGroup.label}`,
      'group_edit',
    );
    return { ok: true, moved: cleanApps, fromGroups, toGroup: toShared ? 'shared' : destGroup.id };
  }

  setPolicyTasks(tasks) {
    this.assertServerCanSign();
    const clean = normalizeTasks(tasks);
    this.state.policy.tasks = clean;
    this.resignPolicy('更新今日学习计划清单', clean.length ? clean.join(' · ') : '已清空学习清单');
    return { ok: true, tasks: clean };
  }

  updateGroupRule(groupId, patch = {}) {
    this.assertServerCanSign();
    const group = this.state.policy.appGroups.find((g) => g.id === groupId);
    if (!group) return { ok: false, error: `未找到应用组 ${groupId}` };

    if (patch.minutes !== undefined) {
      const m = Number(patch.minutes);
      if (Number.isFinite(m)) group.minutes = Math.max(0, Math.min(1440, Math.round(m)));
    }
    if (typeof patch.start === 'string' && parseClockMinutes(patch.start) >= 0) {
      group.start = patch.start.trim();
    }
    if (typeof patch.end === 'string' && parseClockMinutes(patch.end) >= 0) {
      group.end = patch.end.trim();
    }
    if (typeof patch.label === 'string' && patch.label.trim()) {
      group.label = patch.label.trim().slice(0, 40);
    }
    if (Array.isArray(patch.apps)) {
      const cleanApps = Array.from(
        new Set(patch.apps.map((a) => normalizeProcessName(a)).filter(Boolean)),
      );
      group.apps = cleanApps;
      if (cleanApps.length > 0) {
        const claimed = new Set(cleanApps);
        for (const other of this.state.policy.appGroups) {
          if (other.id === groupId) continue;
          other.apps = (other.apps || []).filter((a) => !claimed.has(normalizeProcessName(a)));
        }
      }
    }
    if (this.state.activeGrant?.groupId === groupId) {
      this.state.activeGrant = null;
    }
    this.resignPolicy(
      `更新应用组 · ${group.label}`,
      `${group.start}–${group.end} · 每日 ${group.minutes} 分钟`,
      'group_edit',
    );
    return { ok: true };
  }

  recordHeartbeat(device, body) {
    this.ensureTodayRollover();
    const now = Date.now();
    const totals = body.usageSeconds;
    const usage = this.state.usage;
    if (
      typeof totals?.date === 'string' &&
      isWithinOneCalendarDayOfServerUtc(totals.date, now) &&
      (!usage.date || totals.date > usage.date)
    ) {
      this._rolloverUsageDate(totals.date, '跟随桌面本地日期');
    }
    const state = this.state;
    const sample = device && deviceSample(device, body, now);
    const nextUsage = heartbeatUsage(usage, state.policy, body);
    const batch = device && Array.isArray(body.disciplineReports) && body.disciplineReports.length
      ? mergeReports(state.disciplineReports, device.id, body.disciplineReports, now) : null;
    const grants = [];
    for (const [key, report] of [['activeGrant', body.grantUsage], ['bonusGrant', body.bonusUsage]]) {
      const grant = state[key];
      if (!grant || !report || grant.id !== report.id || (key === 'activeGrant' && grant.expiresAt !== undefined)) continue;
      const spent = report.seconds;
      if (!Number.isSafeInteger(spent) || spent < 0 || spent > grant.extraMinutes * 60) continue;
      grants.push([key, { ...grant, usedSeconds: Math.max(grant.usedSeconds || 0, spent) }]);
    }

    if (sample && !sample.changed && nextUsage === usage && !batch && !grants.length) {
      Object.assign(device, sample.fields);
      this.saveDeferred(TELEMETRY_SAVE_MS);
      return [];
    }

    // Keep mutations local to this commit so a failed delta can safely be retried.
    const previous = { usage, disciplineReports: state.disciplineReports };
    const previousDevice = device && { ...device };
    if (grants.length) {
      previous.grantSpentSeconds = state.grantSpentSeconds;
      previous.exhaustedGrantIds = state.exhaustedGrantIds;
      state.grantSpentSeconds = { ...state.grantSpentSeconds };
      state.exhaustedGrantIds = [...(state.exhaustedGrantIds || [])];
    }
    try {
      if (sample) Object.assign(device, sample.fields);
      if (batch) state.disciplineReports = batch.saved;
      if (nextUsage !== usage) {
        state.usage = nextUsage;
        this.syncUsageIntoPolicy();
      }
      for (const [key, grant] of grants) {
        previous[key] = state[key];
        state[key] = grant;
        this._recordGrantSpent(grant.id, grant.usedSeconds);
        if (grant.usedSeconds >= grant.extraMinutes * 60) this._recordExhaustedId(grant.id);
      }
      this.save();
    } catch (error) {
      Object.assign(state, previous);
      if (sample) {
        for (const key of Object.keys(sample.fields)) {
          if (Object.hasOwn(previousDevice, key)) device[key] = previousDevice[key];
          else delete device[key];
        }
      }
      if (nextUsage !== usage) this.syncUsageIntoPolicy();
      throw error;
    }
    return batch?.ack ?? [];
  }

  applyDomainAction({
    domain,
    action,
    minutes,
    durationMinutes,
    durationSeconds,
    reason = '',
    notifyOnExpire = true,
  }) {
    const cleanDomain = String(domain || '').trim().toLowerCase().replace(/\.+$/, '');
    if (!cleanDomain) {
      throw new Error('无效域名');
    }
    const cleanAction = String(action || '').trim();
    if (!['allow', 'block', 'unallow', 'unblock'].includes(cleanAction)) {
      throw new Error(`无效域名操作：${cleanAction || '(empty)'}`);
    }

    let resolvedSec = 0;
    const rawSec = durationSeconds !== undefined && durationSeconds !== null ? Number(durationSeconds) : NaN;
    const rawMin =
      minutes !== undefined && minutes !== null
        ? Number(minutes)
        : durationMinutes !== undefined && durationMinutes !== null
          ? Number(durationMinutes)
          : NaN;
    if (cleanAction === 'block') {
      if (Number.isFinite(rawSec) && rawSec > 0) {
        resolvedSec = Math.max(1, Math.min(86400, Math.round(rawSec)));
      } else if (Number.isFinite(rawMin) && rawMin > 0) {
        resolvedSec = Math.max(1, Math.min(86400, Math.round(rawMin * 60)));
      }
    }

    let createdTempBlock = null;
    this.withWriteLock(() => {
      if (!Array.isArray(this.state.tempDomainBlocks)) {
        this.state.tempDomainBlocks = [];
      }
      const p = this.state.policy;
      const existingIdx = this.state.tempDomainBlocks.findIndex((b) => b && b.domain === cleanDomain);
      const existing = existingIdx >= 0 ? this.state.tempDomainBlocks[existingIdx] : null;

      if (cleanAction === 'allow') {
        if (existingIdx >= 0) this.state.tempDomainBlocks.splice(existingIdx, 1);
        p.blockedDomains = p.blockedDomains.filter((d) => d !== cleanDomain);
        if (!p.allowedDomains.includes(cleanDomain)) p.allowedDomains.push(cleanDomain);
        this.resignPolicy(`允许访问网站 · ${cleanDomain}`, '由 Personal Agent 签发白名单');
      } else if (cleanAction === 'block') {
        if (resolvedSec > 0) {
          const now = Date.now();
          const wasAllowed = existing ? Boolean(existing.wasAllowed) : p.allowedDomains.includes(cleanDomain);
          const wasBlocked = existing ? Boolean(existing.wasBlocked) : p.blockedDomains.includes(cleanDomain);
          p.allowedDomains = p.allowedDomains.filter((d) => d !== cleanDomain);
          if (!p.blockedDomains.includes(cleanDomain)) p.blockedDomains.push(cleanDomain);
          const cleanReason = String(reason || '').trim().slice(0, 160);
          const entry = {
            id: existing?.id || createUniqueId('tdb', now),
            domain: cleanDomain,
            startedAt: now,
            expiresAt: now + resolvedSec * 1000,
            durationSeconds: resolvedSec,
            wasAllowed,
            wasBlocked,
            reason: cleanReason,
            notifyOnExpire: notifyOnExpire !== false,
          };
          if (existingIdx >= 0) {
            this.state.tempDomainBlocks[existingIdx] = entry;
          } else {
            this.state.tempDomainBlocks.push(entry);
          }
          createdTempBlock = entry;
          const durationLabel =
            resolvedSec < 60
              ? `${resolvedSec} 秒`
              : resolvedSec % 60 === 0
                ? `${resolvedSec / 60} 分钟`
                : `${Math.floor(resolvedSec / 60)} 分 ${resolvedSec % 60} 秒`;
          const detail = `${durationLabel}后自动恢复，由 Personal Agent 签发${cleanReason ? `（${cleanReason}）` : ''}`;
          this.resignPolicy(`临时拦截网站 · ${cleanDomain}`, detail);
        } else {
          if (existingIdx >= 0) this.state.tempDomainBlocks.splice(existingIdx, 1);
          p.allowedDomains = p.allowedDomains.filter((d) => d !== cleanDomain);
          if (!p.blockedDomains.includes(cleanDomain)) p.blockedDomains.push(cleanDomain);
          this.resignPolicy(`已拦截网站 · ${cleanDomain}`, '由 Personal Agent 设为禁止访问');
        }
      } else if (cleanAction === 'unallow') {
        if (existingIdx >= 0) this.state.tempDomainBlocks.splice(existingIdx, 1);
        p.allowedDomains = p.allowedDomains.filter((d) => d !== cleanDomain);
        this.resignPolicy(`移除允许网站 · ${cleanDomain}`, '');
      } else if (cleanAction === 'unblock') {
        if (existingIdx >= 0) this.state.tempDomainBlocks.splice(existingIdx, 1);
        p.blockedDomains = p.blockedDomains.filter((d) => d !== cleanDomain);
        this.resignPolicy(`解除网站拦截 · ${cleanDomain}`, '');
      }
    });
    return { tempDomainBlock: createdTempBlock };
  }

  expireTempDomainBlocks(now = Date.now()) {
    if (!Array.isArray(this.state.tempDomainBlocks) || this.state.tempDomainBlocks.length === 0) {
      return [];
    }
    const expired = this.state.tempDomainBlocks.filter((b) => b && Number(b.expiresAt) <= now);
    if (expired.length === 0) return [];

    const remaining = this.state.tempDomainBlocks.filter((b) => b && Number(b.expiresAt) > now);
    if (!this.getActiveAuthority().canServerSign) {
      this.state.tempDomainBlocks = remaining;
      this.saveDeferred();
      return expired;
    }

    this.withWriteLock(() => {
      this.state.tempDomainBlocks = remaining;
      const p = this.state.policy;
      for (const entry of expired) {
        const dom = entry.domain;
        if (entry.wasAllowed) {
          p.blockedDomains = p.blockedDomains.filter((d) => d !== dom);
          if (!p.allowedDomains.includes(dom)) p.allowedDomains.push(dom);
        } else if (!entry.wasBlocked) {
          p.blockedDomains = p.blockedDomains.filter((d) => d !== dom);
        }
        this.resignPolicy(`临时拦截已到期 · ${dom}`, '已自动恢复原网站规则');
        if (entry.notifyOnExpire !== false) {
          const notice = {
            id: createUniqueId('g-tdb-end', now),
            role: 'guardian',
            text: `「${dom}」的临时拦截已到期，已自动恢复原规则。`,
            timestamp: now,
            systemNotice: true,
          };
          this.state.messages.push(notice);
          this.save();
          this.relayHub?.broadcastToHumans({
            type: 'reply',
            id: notice.id,
            text: notice.text,
            ts: now,
            clearPending: false,
            systemNotice: true,
            message: notice,
          });
        }
      }
    });
    return expired;
  }

  tickTimers() {
    const now = Date.now();
    this.expireTempDomainBlocks(now);
    const pendingChanged = this.pruneStalePendingChat(now);
    const proposalsChanged = this.expireStaleProposals(now);
    if (pendingChanged || proposalsChanged) {
      this.saveDeferred();
    }
    const em = this.state.emergency;
    if (em.phase === 'waiting' && em.target && em.receivedAt && em.waitEndsAt === em.receivedAt + 60000 && now >= em.waitEndsAt && now < em.waitEndsAt + EMERGENCY_DURATION_MS) {
      em.phase = 'auto_released';
      em.releaseEndsAt = em.waitEndsAt + EMERGENCY_DURATION_MS;
      em.decidedBy = 'timeout';
      this.appendAudit(
        'emergency',
        '60 秒超时自动应急放行（30 分钟）',
        `申请 ${em.requestId} 未收到否决，已临时解除限制`,
      );
      this.state.messages.push({
        id: createUniqueId('g-emg', now),
        role: 'guardian',
        text: '你的应急放行申请已满 60 秒自动生效（30 分钟）。先处理好手头急事，到期后会自动恢复守护。',
        timestamp: now,
        systemNotice: true,
      });
      this.save();
      try { this.onEmergencyChange?.(); } catch { /* event streams are best-effort */ }
    } else if ((em.phase === 'waiting' && em.receivedAt && now >= em.waitEndsAt + EMERGENCY_DURATION_MS) || ((em.phase === 'approved' || em.phase === 'auto_released') && now >= em.releaseEndsAt)) {
      this.state.emergency = {
        phase: 'idle',
        requestId: '',
        startedAt: 0,
        waitEndsAt: 0,
        releaseEndsAt: 0,
        reason: '',
      };
      this.state.emergencyDecisionToken = '';
      this.appendAudit('emergency', '应急放行已到期，恢复签名守护', '常规规则已自动恢复');
      this.state.messages.push({
        id: createUniqueId('g-emg-end', now),
        role: 'guardian',
        text: '应急临时放行已结束，我们恢复到正常守护节奏。',
        timestamp: now,
        systemNotice: true,
      });
      this.save();
      try { this.onEmergencyChange?.(); } catch { /* event streams are best-effort */ }
    }

    // 72h recovery auto-promotion check if not vetoed
    const rec = this.state.recovery;
    if (rec?.step === 'pending_72h' && rec.unlocksAt > 0 && now >= rec.unlocksAt) {
      if (rec.candidatePublicKeyPem) {
        const prevAuth = this.getActiveAuthority();
        if (!Array.isArray(this.state.retiredFingerprints)) this.state.retiredFingerprints = [];
        if (prevAuth.fingerprint && !this.state.retiredFingerprints.includes(prevAuth.fingerprint)) {
          this.state.retiredFingerprints.push(prevAuth.fingerprint);
        }
        this.state.authorityMode = 'external_pa';
        this.state.authorityPublicKeyPem = rec.candidatePublicKeyPem;
        this.state.authorityFingerprint = rec.candidateFingerprint;
        // Invalidate all grants/passes signed by the retired key
        this.state.activeGrant = null;
        this.state.bonusGrant = null;
        this.state.tempGrants = [];
        for (const credential of this.state.goalExpectationCredentials || []) {
          if (credential?.id) this._recordRevokedId(credential.id);
        }
        this.state.goalExpectationCredentials = [];
        this.state.curfewPassUntil = 0;
        this.state.curfewPassToken = '';
        this.state.quitPassUntil = 0;
        this.state.quitPassToken = '';
        this.state.emergencyDecisionToken = '';
      }
      rec.step = 'completed';
      rec.history = [
        `[${formatAuditClock(now)}] 72 小时冷静期届满，新密钥已激活 → …${rec.candidateFingerprint.slice(-8)}`,
        ...(rec.history || []),
      ].slice(0, MAX_RECOVERY_HISTORY);
      if (this.getActiveAuthority().canServerSign) {
        this.resignPolicy('72 小时密钥接续已生效', `新指纹 ${rec.candidateFingerprint.slice(0, 16)}…`, 'recovery');
      } else {
        this.appendAudit('recovery', '72 小时密钥接续已生效', `新指纹 ${rec.candidateFingerprint.slice(0, 16)}…`);
        this.save();
        this.relayHub?.broadcastToHumans({
          type: 'policy_updated',
          authorityMode: this.state.authorityMode,
          ts: now,
        });
      }
    }
  }

  startRecoveryChallenge() {
    const auth = this.getActiveAuthority();
    const challenge = createRecoveryChallenge(auth.fingerprint);
    this.state.recovery = {
      ...this.state.recovery,
      step: 'challenge',
      challenge,
      candidateFingerprint: '',
      candidatePublicKeyPem: '',
      packageText: '',
      vetoToken: '',
      policyDigest: this.state.signedPolicy?.digest || '',
    };
    this.appendAudit('recovery', '发起密钥接续挑战码', challenge.slice(0, 28));
    this.save();
    return this.state.recovery;
  }

  inspectRecoveryPackage(pkgText) {
    if (this.state.recovery?.step !== 'challenge' && this.state.recovery?.step !== 'review') {
      return null;
    }
    if (!this.state.recovery.challenge) return null;
    const auth = this.getActiveAuthority();
    const parsed = verifyHandoverPackage(pkgText, this.state.recovery.challenge, auth.fingerprint);
    if (!parsed || !parsed.cryptographicallyVerified || !parsed.publicKeyPem) return null;
    if ((this.state.retiredFingerprints || []).includes(parsed.fingerprint)) return null;
    this.state.recovery = {
      ...this.state.recovery,
      step: 'review',
      candidateFingerprint: parsed.fingerprint,
      candidatePublicKeyPem: parsed.publicKeyPem,
      packageText: String(pkgText || '').trim(),
    };
    this.save();
    return this.state.recovery;
  }

  confirmRecovery72h(tailInput) {
    const rec = this.state.recovery;
    if (
      rec?.step !== 'review' ||
      !/^[a-f0-9]{64}$/i.test(String(rec.candidateFingerprint || '')) ||
      !rec.candidatePublicKeyPem
    ) {
      return { ok: false, error: '当前没有已验签的候选接续包，请先提交有效的 handover1 接续包' };
    }
    try {
      assertEcdsaP256PublicKey(rec.candidatePublicKeyPem);
    } catch {
      return { ok: false, error: '候选接续包公钥无效（仅支持 ECDSA P-256）' };
    }
    const expectedTail = rec.candidateFingerprint.slice(-8).toLowerCase();
    if (String(tailInput || '').trim().toLowerCase() !== expectedTail) {
      return { ok: false, error: '末 8 位指纹核对不匹配，请重新核对新 PA 公钥指纹' };
    }
    const unlocksAt = Date.now() + 72 * 3600 * 1000;
    this.state.recovery = {
      ...this.state.recovery,
      step: 'pending_72h',
      unlocksAt,
      history: [
        `[${formatAuditClock()}] 已开启 72 小时接续冷静期 → …${expectedTail}`,
        ...(this.state.recovery.history || []),
      ].slice(0, MAX_RECOVERY_HISTORY),
    };
    this.appendAudit('recovery', '开启 72 小时密钥接续冷静期', `候选指纹末 8 位 ${expectedTail}`);
    this.save();

    // Notify live PA over relay so old authority key can veto if unauthorized
    this.relayHub?.deliverToAgent({
      type: 'alert',
      kind: 'recovery_pending',
      id: createUniqueId('rec'),
      challenge: this.state.recovery.challenge,
      candidateFingerprint: this.state.recovery.candidateFingerprint,
      unlocksAt,
      text: `VIGIL recovery pending | challenge=${this.state.recovery.challenge} candidate=${this.state.recovery.candidateFingerprint}`,
      ts: Date.now(),
    });

    return { ok: true, recovery: this.state.recovery };
  }

  vetoOrCancelRecovery(vetoed = false, vetoToken = '', { allowServerSign = false } = {}) {
    const auth = this.getActiveAuthority();
    if (vetoed) {
      const cleanToken = String(vetoToken || '').trim();
      if (cleanToken) {
        const ok = verifyRecoveryVeto(
          auth.publicKeyPem,
          cleanToken,
          this.state.recovery.challenge,
          this.state.recovery.candidateFingerprint,
        );
        if (!ok) {
          return { ok: false, error: '原密钥否决签名无效' };
        }
        this.state.recovery.vetoToken = cleanToken;
      } else if (
        allowServerSign &&
        auth.canServerSign &&
        this.state.recovery.challenge &&
        this.state.recovery.candidateFingerprint
      ) {
        this.state.recovery.vetoToken = signRecoveryVeto(
          this.identity,
          this.state.recovery.challenge,
          this.state.recovery.candidateFingerprint,
        );
      } else {
        return { ok: false, error: '需要原权威密钥签发的有效否决令牌 (veto1:...)' };
      }
    }

    this.state.recovery = {
      ...this.state.recovery,
      step: vetoed ? 'vetoed' : 'idle',
      history: [
        `[${formatAuditClock()}] ${vetoed ? '原密钥已签发否决' : '已撤回密钥接续'}`,
        ...(this.state.recovery.history || []),
      ].slice(0, MAX_RECOVERY_HISTORY),
    };
    this.appendAudit('recovery', vetoed ? '原密钥一票否决接续' : '撤回密钥接续', '');
    this.save();
    if (vetoed && this.state.recovery.vetoToken) {
      this.relayHub?.broadcastToHumans({
        type: 'verdict',
        kind: 'recovery_veto',
        token: this.state.recovery.vetoToken,
        ts: Date.now(),
      });
    }
    return { ok: true, recovery: this.state.recovery };
  }
}
