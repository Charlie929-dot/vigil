import { acceptsEmergency, decodeDiscipline, specificEmergencyTarget } from './policy.js';
import { localGuardian } from './local-guardian.mjs';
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
  randomToken,
  sha256Hex,
  signBonusGrant,
  signEmergencyVerdict, signDiscipline, verifyText,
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
export const PROPOSAL_TTL_MS = 15 * 60 * 1000;
export const MAX_CHAT_TEXT_LENGTH = 4000;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty']);
const MAX_TRACKED_GRANT_IDS = 500;
const MAX_SESSIONS = 500;
const MAX_RECOVERY_HISTORY = 50;

export function createUniqueId(prefix, now = Date.now()) {
  return `${prefix}-${now}-${crypto.randomBytes(4).toString('hex')}`;
}

function isLoopbackUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    const h = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return h === '127.0.0.1' || h === 'localhost' || h === '::1';
  } catch {
    return false;
  }
}

export function maskSecretKey(rawKey) {
  const key = String(rawKey || '').trim();
  if (!key) return '';
  if (key.length <= 8) return '****';
  const prefix = key.slice(0, Math.min(4, key.length - 4));
  const suffix = key.slice(-4);
  return `${prefix}****${suffix}`;
}

function normalizeLlmPersona(raw) {
  const clean = String(raw || '').trim();
  if (!clean) return 'gentle';
  const lower = clean.toLowerCase();
  if (lower === 'firm') return 'clear';
  if (lower === 'concise') return 'minimal';
  return clean.slice(0, 120);
}

export function todayIsoDate(now = Date.now(), timeZone = process.env.VIGIL_TZ) {
  const d = new Date(now);
  const tz = typeof timeZone === 'string' ? timeZone.trim() : '';
  if (tz) {
    try {
      return new Intl.DateTimeFormat('sv-SE', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(d);
    } catch {
      // Invalid VIGIL_TZ: fall back safely to runtime local timezone
    }
  }
  return d.toLocaleDateString('sv-SE');
}

export function formatAuditClock(ts = Date.now(), timeZone = process.env.VIGIL_TZ) {
  const d = new Date(ts);
  if (!Number.isFinite(d.getTime())) return '--:--';
  const tz = typeof timeZone === 'string' ? timeZone.trim() : '';
  const baseOpts = {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    hourCycle: 'h23',
  };
  if (tz) {
    try {
      return new Intl.DateTimeFormat('zh-CN', { ...baseOpts, timeZone: tz }).format(d);
    } catch {
      // fall back to runtime local timezone
    }
  }
  return new Intl.DateTimeFormat('zh-CN', baseOpts).format(d);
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

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const json = JSON.stringify(data, null, 2);
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmpPath, json, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    fs.writeFileSync(filePath, json, { encoding: 'utf8', mode: 0o600 });
  }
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
    this.agentBrainConfig = {
      mode: 'unconfigured',
      explicitMode: '',
      webhookConfigured: false,
      webhookUrlMasked: '',
      llmConfigured: false,
      preferLlm: false,
    };
    this.relayHub = null;
    this._saveTimer = null;
    this._saveDirty = false;
    this._lockDepth = 0;
    this._lockWaitArr = new Int32Array(new SharedArrayBuffer(4));
    this.runtimeLlmConfig = this._buildInitialLlmConfig();
    this.state = this.loadOrInit();
    this.applyEnvAuthorityOverride();
    this.ensureTodayRollover();
  }

  _buildInitialLlmConfig(overrides = {}) {
    const baseUrl = String(
      overrides.baseUrl ?? process.env.VIGIL_LLM_BASE_URL ?? '',
    )
      .trim()
      .replace(/\/$/, '');
    const apiKey = String(overrides.apiKey ?? process.env.VIGIL_LLM_API_KEY ?? '').trim();
    const model = String(overrides.model ?? process.env.VIGIL_LLM_MODEL ?? 'gpt-4o-mini').trim() || 'gpt-4o-mini';
    const persona = normalizeLlmPersona(overrides.persona ?? process.env.VIGIL_LLM_PERSONA ?? 'gentle');
    const guardianName = String(
      overrides.guardianName ?? overrides.name ?? process.env.VIGIL_LLM_NAME ?? '',
    )
      .trim()
      .slice(0, 48);
    const provider = String(overrides.provider ?? '').trim().slice(0, 40) || (isLoopbackUrl(baseUrl) ? 'ollama' : baseUrl ? 'custom' : 'openai');
    const configured = Boolean(baseUrl && (apiKey || isLoopbackUrl(baseUrl)));
    const mode = overrides.mode === 'external_pa' ? 'external_pa' : 'llm';
    const enabled = overrides.enabled !== undefined ? Boolean(overrides.enabled) : mode === 'llm' && configured;
    return {
      mode,
      enabled,
      provider,
      baseUrl,
      apiKey,
      model,
      persona,
      guardianName,
    };
  }

  initLlmConfig(overrides = {}) {
    this.runtimeLlmConfig = this._buildInitialLlmConfig(overrides);
    const usable = this._isLlmUsable(this.runtimeLlmConfig);
    if (this.agentBrainConfig) {
      if (this.runtimeLlmConfig.mode === 'llm' && usable) {
        this.agentBrainConfig.preferLlm = true;
        if (this.agentBrainConfig.explicitMode) {
          this.agentBrainConfig.explicitMode = '';
        }
      } else if (this.runtimeLlmConfig.mode === 'external_pa' || !usable) {
        this.agentBrainConfig.preferLlm = false;
      }
    }
    this._syncLlmBrainFlag();
    if (this.runtimeLlmConfig.guardianName && this.runtimeLlmConfig.enabled) {
      this.setAgentName(this.runtimeLlmConfig.guardianName);
    }
    return this.getPublicLlmConfig();
  }

  _isLlmUsable(cfg = this.runtimeLlmConfig) {
    if (!cfg || !cfg.enabled || cfg.mode === 'external_pa') return false;
    return Boolean(cfg.baseUrl && (cfg.apiKey || isLoopbackUrl(cfg.baseUrl)));
  }

  _syncLlmBrainFlag() {
    if (!this.agentBrainConfig) return;
    const usable = this._isLlmUsable();
    this.agentBrainConfig.llmConfigured = usable;
    if (!usable) {
      this.agentBrainConfig.preferLlm = false;
    }
    if (!this.agentBrainConfig.explicitMode) {
      if (this.agentBrainConfig.preferLlm && usable) {
        this.agentBrainConfig.mode = 'llm';
      } else if (this.agentBrainConfig.webhookConfigured) {
        this.agentBrainConfig.mode = 'webhook';
      } else if (usable) {
        this.agentBrainConfig.mode = 'llm';
      } else if (this.agentBrainConfig.mode === 'llm') {
        this.agentBrainConfig.mode = 'unconfigured';
      }
    }
  }

  updateLlmConfig(patch = {}) {
    const cur = this.runtimeLlmConfig || this._buildInitialLlmConfig();
    const next = { ...cur };
    if (patch.mode === 'llm' || patch.mode === 'external_pa') {
      next.mode = patch.mode;
    }
    if (typeof patch.provider === 'string') {
      next.provider = patch.provider.trim().slice(0, 40) || 'custom';
    }
    if (typeof patch.baseUrl === 'string') {
      next.baseUrl = patch.baseUrl.trim().replace(/\/$/, '');
    }
    if (patch.clearApiKey === true) {
      next.apiKey = '';
    } else if (typeof patch.apiKey === 'string' && patch.apiKey.trim()) {
      next.apiKey = patch.apiKey.trim();
    }
    if (typeof patch.model === 'string' && patch.model.trim()) {
      next.model = patch.model.trim().slice(0, 120);
    }
    if (typeof patch.persona === 'string' && patch.persona.trim()) {
      next.persona = normalizeLlmPersona(patch.persona);
    }
    if (typeof patch.guardianName === 'string' || typeof patch.name === 'string') {
      next.guardianName = String(patch.guardianName ?? patch.name ?? '').trim().slice(0, 48);
    }
    const hasCredentials = Boolean(next.baseUrl && (next.apiKey || isLoopbackUrl(next.baseUrl)));
    if (typeof patch.enabled === 'boolean') {
      next.enabled = patch.enabled;
    } else if (patch.mode === 'external_pa') {
      next.enabled = false;
    } else {
      next.enabled = hasCredentials;
    }

    this.runtimeLlmConfig = next;
    const usable = this._isLlmUsable(next);
    if (this.agentBrainConfig) {
      if (next.mode === 'llm' && usable) {
        this.agentBrainConfig.preferLlm = true;
        if (this.agentBrainConfig.explicitMode) {
          this.agentBrainConfig.explicitMode = '';
        }
      } else if (next.mode === 'external_pa' || !usable) {
        this.agentBrainConfig.preferLlm = false;
      }
    }
    this._syncLlmBrainFlag();

    if (next.guardianName && usable) {
      this.setAgentName(next.guardianName);
    }
    return this.getPublicLlmConfig();
  }

  getLlmRuntimeConfig() {
    const cfg = this.runtimeLlmConfig || this._buildInitialLlmConfig();
    return {
      ...cfg,
      configured: this._isLlmUsable(cfg),
      guardianName: cfg.guardianName || this.state.agentName || 'Vigil 助手',
    };
  }

  getPublicLlmConfig() {
    const cfg = this.runtimeLlmConfig || this._buildInitialLlmConfig();
    return {
      configured: this._isLlmUsable(cfg),
      enabled: Boolean(cfg.enabled),
      mode: cfg.mode || 'llm',
      provider: cfg.provider || 'openai',
      baseUrl: cfg.baseUrl || '',
      model: cfg.model || 'gpt-4o-mini',
      guardianName: cfg.guardianName || this.state.agentName || 'Vigil 助手',
      persona: cfg.persona || 'gentle',
      hasApiKey: Boolean(cfg.apiKey),
      apiKeyMasked: maskSecretKey(cfg.apiKey),
    };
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
    if (cfg) {
      this.agentBrainConfig = cfg;
      this._syncLlmBrainFlag();
    }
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
        if (!parsed.webhookStatus) {
          parsed.webhookStatus = { lastEvent: '', lastSentAt: 0, lastOk: null, lastError: '' };
        }
        if (!parsed.authorityMode) parsed.authorityMode = 'server';
        if (!('authorityPublicKeyPem' in parsed)) parsed.authorityPublicKeyPem = '';
        if (!('authorityFingerprint' in parsed)) parsed.authorityFingerprint = '';
        if (!Array.isArray(parsed.retiredFingerprints)) parsed.retiredFingerprints = [];
        if (!('curfewPassToken' in parsed)) parsed.curfewPassToken = '';
        if (!('curfewPassUntil' in parsed)) parsed.curfewPassUntil = 0;
        if (!('quitPassToken' in parsed)) parsed.quitPassToken = '';
        if (!('quitPassUntil' in parsed)) parsed.quitPassUntil = 0;
        if (!('legacyUnlockToken' in parsed)) parsed.legacyUnlockToken = '';
        if (!('emergencyDecisionToken' in parsed)) parsed.emergencyDecisionToken = '';
        if (!Array.isArray(parsed.tempGrants)) parsed.tempGrants = [];
        if (!Array.isArray(parsed.tempDomainBlocks)) parsed.tempDomainBlocks = [];
        if (!('bonusGrant' in parsed)) parsed.bonusGrant = null;
        if (!Number.isFinite(parsed.lastRevokeEpoch)) parsed.lastRevokeEpoch = 0;
        if (!Array.isArray(parsed.revokedGrantIds)) parsed.revokedGrantIds = [];
        if (!Array.isArray(parsed.exhaustedGrantIds)) parsed.exhaustedGrantIds = [];
        if (!parsed.grantSpentSeconds || typeof parsed.grantSpentSeconds !== 'object' || Array.isArray(parsed.grantSpentSeconds)) {
          parsed.grantSpentSeconds = {};
        }
        if (!parsed.revokeEpochs || typeof parsed.revokeEpochs !== 'object' || Array.isArray(parsed.revokeEpochs)) {
          parsed.revokeEpochs = { all: parsed.lastRevokeEpoch || 0, groups: 0, bonus: 0, temp: 0, legacy: 0 };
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

    const agentName = process.env.VIGIL_AGENT_NAME || process.env.VIGIL_LLM_NAME || 'Personal Agent';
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
      tempDomainBlocks: [],
      lastRevokeEpoch: 0,
      revokedGrantIds: [],
      exhaustedGrantIds: [],
      grantSpentSeconds: {},
      revokeEpochs: { all: 0, groups: 0, bonus: 0, temp: 0, legacy: 0 },
      legacyUnlockUntil: 0,
      legacyUnlockToken: '',
      curfewPassUntil: 0,
      curfewPassToken: '',
      quitPassUntil: 0,
      quitPassToken: '',
      emergencyDecisionToken: '',
      pendingChat: null,
      webhookStatus: {
        lastEvent: '',
        lastSentAt: 0,
        lastOk: null,
        lastError: '',
      },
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
    if (!clean || FORBIDDEN_KEYS.has(clean)) return;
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
    if (!clean || FORBIDDEN_KEYS.has(clean) || !this.state.grantSpentSeconds) return 0;
    return Object.hasOwn(this.state.grantSpentSeconds, clean)
      ? Math.max(0, Number(this.state.grantSpentSeconds[clean]) || 0)
      : 0;
  }

  _tokenRevokeKey(token) {
    return `tok:${sha256Hex(String(token || '').trim()).slice(0, 24)}`;
  }

  save() {
    this.trimMessages();
    this._saveDirty = false;
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    writeJsonAtomic(this.statePath, this.state);
  }

  saveDeferred(delayMs = 250) {
    this.trimMessages();
    this._saveDirty = true;
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.flushSave();
    }, delayMs);
    this._saveTimer.unref?.();
  }

  flushSave() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    if (this._saveDirty) {
      this.trimMessages();
      this._saveDirty = false;
      writeJsonAtomic(this.statePath, this.state);
    }
  }

  _rolloverUsageDate(nextDate, sourceLabel = '') {
    this.state.usage.date = nextDate;
    this.state.usage.legacyUsedMinutes = 0;
    this.state.usage.graceUsedToday = 0;
    this.state.usage.blockedAttemptsToday = 0;
    this.state.usage.groupUsed = {};
    this.syncUsageIntoPolicy();
    const detail = sourceLabel ? `日期切换至 ${nextDate}（${sourceLabel}）` : `日期切换至 ${nextDate}`;
    this.appendAudit('sign', '新的一天开始 · 自动重置今日使用额度', detail);
    this.save();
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
    policy.appGroups = policy.appGroups.map((g) => ({
      ...g,
      usedMinutes: u.groupUsed[g.id] || 0,
    }));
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
    this.#legacyOnly();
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
    this.#legacyOnly();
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
    this.relayHub?.broadcastToHumans({
      type: 'verdict',
      kind: 'emergency',
      token: verified.token,
      ts: now,
    });
    return { ok: true, verdict: verified };
  }

  applySignedCurfewPass(token) {
    this.#legacyOnly();
    const auth = this.getActiveAuthority();
    const verified = verifyTimedToken(auth.publicKeyPem, 'curfew1', token);
    if (!verified.ok) return verified;
    if ((this.state.revokedGrantIds || []).includes(this._tokenRevokeKey(verified.token))) {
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
    this.#legacyOnly();
    const auth = this.getActiveAuthority();
    const verified = verifyQuitPassToken(auth.publicKeyPem, token);
    if (!verified.ok) return verified;
    if ((this.state.revokedGrantIds || []).includes(this._tokenRevokeKey(verified.token))) {
      return { ok: false, error: '该退出令已被吊销，无法重放' };
    }
    this.state.quitPassToken = verified.token;
    this.state.quitPassUntil = verified.expiresAt;
    this.appendAudit('grant', '已签发托盘退出授权令', `有效期至 ${formatAuditClock(verified.expiresAt)}`);
    this.save();
    this.relayHub?.broadcastToHumans({ type: 'verdict', kind: 'quit_pass', token: verified.token, ts: Date.now() });
    return { ok: true, expiresAt: verified.expiresAt, token: verified.token };
  }

  applySignedLegacyUnlock(token) {
    this.#legacyOnly();
    const auth = this.getActiveAuthority();
    const verified = verifyTimedToken(auth.publicKeyPem, 'unlock1', token);
    if (!verified.ok) return verified;
    if ((this.state.revokedGrantIds || []).includes(this._tokenRevokeKey(verified.token))) {
      return { ok: false, error: '该临时解锁令牌已被吊销，无法重放' };
    }
    this.state.legacyUnlockToken = verified.token;
    this.state.legacyUnlockUntil = verified.expiresAt;
    this.appendAudit('grant', '已签发基础池临时解锁', `有效期至 ${formatAuditClock(verified.expiresAt)}`);
    this.save();
    this.relayHub?.broadcastToHumans({ type: 'verdict', kind: 'legacy_unlock', token: verified.token, ts: Date.now() });
    return { ok: true, expiresAt: verified.expiresAt };
  }

  applySignedTempGrant(token) {
    this.#legacyOnly();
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
    this.#legacyOnly();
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
    if (verified.issuedSec < (this.state.lastRevokeEpoch || 0)) {
      return { ok: false, error: 'Stale revoke token' };
    }
    this.state.lastRevokeEpoch = verified.issuedSec;
    if (!this.state.revokeEpochs || typeof this.state.revokeEpochs !== 'object') {
      this.state.revokeEpochs = { all: 0, groups: 0, bonus: 0, temp: 0, legacy: 0 };
    }
    const { scope } = verified;
    if (['all', 'temp', 'groups', 'bonus', 'legacy'].includes(scope)) {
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
    if (scope === 'all' || scope === 'legacy') {
      if (this.state.legacyUnlockToken) this._recordRevokedId(this._tokenRevokeKey(this.state.legacyUnlockToken));
      this.state.legacyUnlockUntil = 0;
      this.state.legacyUnlockToken = '';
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
      if (this.state.curfewPassToken) this._recordRevokedId(this._tokenRevokeKey(this.state.curfewPassToken));
      this.state.curfewPassUntil = 0;
      this.state.curfewPassToken = '';
      if (this.state.quitPassToken) this._recordRevokedId(this._tokenRevokeKey(this.state.quitPassToken));
      this.state.quitPassUntil = 0;
      this.state.quitPassToken = '';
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
      }
    }
    this.appendAudit('grant', `已按范围收回临时放行 · ${scope}`, '立即生效');
    this.save();
    this.relayHub?.broadcastToHumans({ type: 'verdict', kind: 'revoke', token: verified.token, ts: Date.now() });
    return { ok: true, scope };
  }

  startLocalGuardian(host, credential) {
    return localGuardian(
      this,
      this.dataDir,
      host,
      todayIsoDate,
      (target, minutes, recordIssue, kind = 'app') =>
        this.#issueTemp({ kind, targets: [target], minutes }, recordIssue),
      credential,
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
    this.appendAudit('grant', '内部守护者已签发托盘退出授权令', `有效期至 ${formatAuditClock(verified.expiresAt)}`);
    this.save();
    this.relayHub?.broadcastToHumans({ type: 'verdict', kind: 'quit_pass', token: verified.token, ts: Date.now() });
    return { ok: true, expiresAt: verified.expiresAt, token: verified.token };
  }

  #legacyOnly() {
    if (this.state.guardianEnabled) throw new Error('Guardian 模式禁止直接授权');
  }

  issueServerTempGrant(options) {
    this.#legacyOnly();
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
    this.#legacyOnly();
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
    this.#legacyOnly();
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

  issueServerEmergencyVerdict({ requestId, decision, minutes = 15 }) {
    this.#legacyOnly();
    return this.#signEmergency({requestId,decision,minutes});
  }

  // Only an authenticated external assistant may originate a pulse. Store transport
  // heartbeats and relay presence never call this method.
  disciplinePulse(input, peer) {
    const digest = this.state.signedPolicy.digest;
    const auth = this.getActiveAuthority();
    if (this.state.guardianEnabled && (!this.state.companionPeers?.includes(peer) || peer?.emergency !== true))
      throw Object.assign(Error('未授权应急审批'),{statusCode:403});
    let token = input.token;
    if (!token) {
      this.assertServerCanSign();
      token = signDiscipline(this.identity,{...input,digest});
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
    this.state.disciplineToken = token;
    if (pulse.revoke) this.save();
    else this.saveDeferred();
    return { at:pulse.at, reports:this.disciplineReports() };
  }

  clearDisciplinePeer(id) {
    if (this.state.disciplinePeer !== id) return;
    this.state.disciplineToken = '';
    delete this.state.disciplinePeer;
  }

  disciplineReports() {
    return (this.state.disciplineReports || []).filter(r => Date.now()-r.at < 30*86400000);
  }

  recordDiscipline(device, reports) {
    if (!Array.isArray(reports)) return [];
    const saved = this.disciplineReports();
    const ack = [];
    for (const r of reports.slice(0,32)) {
      if (!r || typeof r.id !== 'string' || !/^SELF-[a-f0-9-]{36}$/.test(r.id) ||
          !r.target || specificEmergencyTarget(r.target) !== r.target || !Number.isSafeInteger(r.at) ||
          !Number.isSafeInteger(r.until) || r.at > Date.now() || Date.now()-r.at >= 30*86400000 ||
          r.until <= r.at || r.until > r.at+900000) continue;
      const previous = saved.find(x => x.id === r.id && x.deviceId === device.id);
      if (previous) {
        if (previous.target !== r.target || previous.at !== r.at) continue;
        previous.until = Math.min(previous.until,r.until);
      } else saved.push({deviceId:device.id,id:r.id,target:r.target,at:r.at,until:r.until});
      ack.push(r.id);
    }
    this.state.disciplineReports = saved.slice(-256);
    if (ack.length) this.save();
    return ack;
  }

  decideCompanionEmergency(peer, input) {
    const em = this.state.emergency;
    if (!this.state.guardianEnabled || !this.state.companionPeers?.includes(peer) || peer.emergency !== true ||
        em.requestId !== input.requestId || em.target !== input.target || em.phase !== 'waiting' ||
        !['receive','approve','deny'].includes(input.decision)) return {ok:false,error:'无效的应急请求或权限'};
    return this.#signEmergency(input);
  }

  #signEmergency({requestId,decision,minutes = 15}) {
    this.assertServerCanSign();
    const nowSec = Math.floor(Date.now() / 1000);
    const endSec = decision === 'deny' ? nowSec : nowSec + Math.max(5, Math.min(60, Number(minutes || 15))) * 60;
    const token = signEmergencyVerdict(this.identity, {
      target: this.state.emergency.target,
      requestId,
      decision,
      releaseEndsAtSec: endSec,
    });
    return this.applySignedEmergencyVerdict(token);
  }

  issueServerCurfewPass(minutes = 30) {
    this.#legacyOnly();
    this.assertServerCanSign();
    const mins = Math.max(5, Math.min(240, Number(minutes || 30)));
    const token = signTimedToken(this.identity, 'curfew1', Math.floor((Date.now() + mins * 60_000) / 1000));
    return this.applySignedCurfewPass(token);
  }

  issueServerQuitPass(minutes = 10) {
    this.#legacyOnly();
    this.assertServerCanSign();
    const token = signQuitPass(this.identity, minutes);
    return this.applySignedQuitPass(token);
  }

  issueServerLegacyUnlock(minutes = 15) {
    this.#legacyOnly();
    this.assertServerCanSign();
    const mins = Math.max(5, Math.min(180, Number(minutes || 15)));
    const token = signTimedToken(this.identity, 'unlock1', Math.floor((Date.now() + mins * 60_000) / 1000));
    return this.applySignedLegacyUnlock(token);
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
    const cleanPlatform = String(platform || 'win32');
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

  getTelemetryFreshness(nowMs = Date.now()) {
    const devices = Object.values(this.state.devices);
    const currentDigest = this.state.signedPolicy?.digest || '';
    if (!devices.length) {
      return {
        hasDevice: false,
        isFresh: false,
        policyMatches: false,
        ageSeconds: null,
        currentPolicyDigest: currentDigest,
        warning: '尚未配对任何桌面设备',
      };
    }

    devices.sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0));
    const latest = devices[0];
    const nowSec = Math.floor(nowMs / 1000);
    const sampleEpoch = latest.sampleEpoch || Math.floor((latest.lastSeenAt || 0) / 1000);
    const ageSeconds = nowSec - sampleEpoch;
    const isFresh = ageSeconds >= -5 && ageSeconds <= 30;
    const enforcedDigest = latest.enforcedPolicyDigest || '';
    const policyMatches = Boolean(enforcedDigest && currentDigest && enforcedDigest === currentDigest);

    let warning = '';
    if (!isFresh) {
      warning = `桌面端遥测已过期（距今 ${ageSeconds} 秒，新鲜阈值 -5..30 秒）`;
    } else if (enforcedDigest && !policyMatches) {
      warning = '桌面端尚未同步到最新签名策略（policy_sha256 不一致）';
    }

    return {
      hasDevice: true,
      deviceId: latest.id,
      deviceName: latest.name,
      sampleEpoch,
      ageSeconds,
      isFresh,
      policyMatches,
      enforcedPolicyDigest: enforcedDigest,
      currentPolicyDigest: currentDigest,
      warning,
    };
  }

  computeStats() {
    const { usage, emergency } = this.state;
    return computeFocusStats(usage.sessions || [], usage.date || todayIsoDate(), emergency.phase, usage.blockedAttemptsToday || 0);
  }

  getEffectiveAgentMode() {
    if (this.state.guardianEnabled) return 'llm';
    const presence = this.relayHub?.getPresenceSnapshot();
    if (this.agentBrainConfig.explicitMode) {
      return this.agentBrainConfig.explicitMode;
    }
    if (this.agentBrainConfig.preferLlm && this.agentBrainConfig.llmConfigured) {
      return 'llm';
    }
    if (presence?.agentOnline) {
      return 'relay';
    }
    if (this.agentBrainConfig.webhookConfigured) {
      return 'webhook';
    }
    if (this.agentBrainConfig.llmConfigured) {
      return 'llm';
    }
    const llmName = this.runtimeLlmConfig?.guardianName || '';
    const hasCustomPaName =
      this.state.agentName &&
      this.state.agentName !== 'Personal Agent' &&
      this.state.agentName !== 'Vigil 助手' &&
      this.state.agentName !== llmName;
    if (
      this.state.relayEverConnected ||
      hasCustomPaName ||
      (presence?.lastAgentSeenAt || 0) > 0
    ) {
      return 'relay';
    }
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

  getClientSnapshot() {
    this.ensureTodayRollover();
    this.syncUsageIntoPolicy();
    const now = Date.now();
    const pendingChanged = this.pruneStalePendingChat(now);
    const proposalsChanged = this.expireStaleProposals(now);
    if (pendingChanged || proposalsChanged) {
      this.saveDeferred();
    }
    const currentDigest = this.state.signedPolicy?.digest || '';

    if (
      this.state.activeGrant &&
      ((this.state.activeGrant.expiresAt !== undefined && this.state.activeGrant.expiresAt <= now) ||
        (this.state.activeGrant.configDigest &&
          currentDigest &&
          this.state.activeGrant.configDigest !== currentDigest))
    ) {
      this.state.activeGrant = null;
      this.save();
    }
    if (this.state.legacyUnlockUntil && this.state.legacyUnlockUntil <= now) {
      this.state.legacyUnlockUntil = 0;
      this.state.legacyUnlockToken = '';
      this.save();
    }
    if (this.state.curfewPassUntil && this.state.curfewPassUntil <= now) {
      this.state.curfewPassUntil = 0;
      this.state.curfewPassToken = '';
      this.save();
    }
    if (this.state.quitPassUntil && this.state.quitPassUntil <= now) {
      this.state.quitPassUntil = 0;
      this.state.quitPassToken = '';
      this.save();
    }
    if (Array.isArray(this.state.tempGrants)) {
      const activeTemps = this.state.tempGrants.filter((g) => g && g.expiresAt > now);
      if (activeTemps.length !== this.state.tempGrants.length) {
        this.state.tempGrants = activeTemps;
        this.saveDeferred();
      }
    }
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

    const deviceList = Object.values(this.state.devices).map((d) => ({
      id: d.id,
      name: d.name,
      platform: d.platform,
      pairedAt: d.pairedAt,
      lastSeenAt: d.lastSeenAt,
      sampleEpoch: d.sampleEpoch || Math.floor((d.lastSeenAt || 0) / 1000),
      enforcedPolicyDigest: d.enforcedPolicyDigest || '',
      activeProcess: d.activeProcess,
      activeUrl: d.activeUrl,
      extensionConnected: d.extensionConnected,
      desktopWatcherReady: d.desktopWatcherReady,
    }));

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
      tempGrants: Array.isArray(this.state.tempGrants) ? this.state.tempGrants.filter((g) => g && g.expiresAt > now) : [],
      tempDomainBlocks: Array.isArray(this.state.tempDomainBlocks)
        ? this.state.tempDomainBlocks.filter((b) => b && b.expiresAt > now)
        : [],
      legacyUnlocked: Boolean(this.state.legacyUnlockUntil && this.state.legacyUnlockUntil > now),
      legacyUnlockUntil: this.state.legacyUnlockUntil || 0,
      legacyUnlockToken: this.state.legacyUnlockToken || '',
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
      telemetryFreshness: this.getTelemetryFreshness(now),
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
      agentBrain: (() => {
        const llmPub = this.getPublicLlmConfig();
        const effectiveMode = this.getEffectiveAgentMode();
        const preferLlm = Boolean(this.agentBrainConfig?.preferLlm);
        const { online } = guardianStatus({
          mode: effectiveMode,
          preferLlm,
          relayOnline: relayPresence.agentOnline,
          llmConfigured: Boolean(this.state.guardianEnabled || llmPub.configured),
          webhookConfigured: this.agentBrainConfig.webhookConfigured,
        });
        return {
          mode: effectiveMode,
          localGuardian: Boolean(this.state.guardianEnabled),
          preferLlm,
          online,
          authorityMode: authority.mode,
          canServerSign: authority.canServerSign,
          relayOnline: relayPresence.agentOnline,
          relayAgentCount: relayPresence.agentCount,
          queuedForAgent: relayPresence.queuedForAgent,
          agentTyping: relayPresence.agentTyping,
          agentActivity: relayPresence.agentActivity,
          lastAgentSeenAt: relayPresence.lastAgentSeenAt,
          webhookConfigured: Boolean(this.agentBrainConfig.webhookConfigured),
          webhookUrlMasked: this.agentBrainConfig.webhookUrlMasked || '',
          llmConfigured: Boolean(this.state.guardianEnabled || llmPub.configured),
          llmModel: llmPub.model,
          llmPersona: llmPub.persona,
          llmGuardianName: llmPub.guardianName,
          llmProvider: llmPub.provider,
          llmBaseUrl: llmPub.baseUrl,
          llmHasApiKey: llmPub.hasApiKey,
          lastWebhookAt: this.state.webhookStatus?.lastSentAt || 0,
          lastWebhookOk: this.state.webhookStatus?.lastOk ?? null,
          lastWebhookError: this.state.webhookStatus?.lastError || '',
        };
      })(),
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
    const cleanApps = Array.from(new Set(rawList.map((a) => normalizeProcessName(a)).filter(Boolean)));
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
      const removed = g.apps.filter((a) => cleanApps.includes(normalizeProcessName(a)));
      if (removed.length) {
        fromGroups[g.id] = removed;
        g.apps = g.apps.filter((a) => !cleanApps.includes(normalizeProcessName(a)));
        changed = true;
      }
    }
    if (destGroup) {
      const beforeAllowed = p.allowed.length;
      p.allowed = p.allowed.filter((a) => !cleanApps.includes(normalizeProcessName(a)));
      if (p.allowed.length !== beforeAllowed) changed = true;
      for (const app of cleanApps) {
        if (!destGroup.apps.some((a) => normalizeProcessName(a) === app)) {
          destGroup.apps.push(app);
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
    if (device) {
      device.lastSeenAt = now;
      device.sampleEpoch = Number.isFinite(Number(body.sampleEpoch))
        ? Math.floor(Number(body.sampleEpoch))
        : Math.floor(now / 1000);
      if (typeof body.policyDigest === 'string' && body.policyDigest) {
        device.enforcedPolicyDigest = body.policyDigest;
      }
      if (typeof body.activeProcess === 'string') device.activeProcess = body.activeProcess;
      if (typeof body.activeUrl === 'string') device.activeUrl = body.activeUrl;
      if (typeof body.extensionConnected === 'boolean') device.extensionConnected = body.extensionConnected;
      if (typeof body.desktopWatcherReady === 'boolean') device.desktopWatcherReady = body.desktopWatcherReady;
    }

    const deltaGroupMinutes = body.groupDeltaMinutes;
    let changedQuota = false;
    // Cumulative samples are idempotent after retries and reconnects. Older clients send deltas.
    const totals = body.usageSeconds;
    const usage = this.state.usage;
    if (
      typeof totals?.date === 'string' &&
      isWithinOneCalendarDayOfServerUtc(totals.date, now) &&
      (!usage.date || totals.date > usage.date)
    ) {
      this._rolloverUsageDate(totals.date, '跟随桌面本地日期');
    }
    if (totals?.date === usage.date) {
      const valid = sec => Number.isSafeInteger(sec) && sec >= 0 && sec <= 86400;
      if (valid(totals.graceUsedToday) && totals.graceUsedToday <= this.state.policy.gracePerDay) {
        usage.graceUsedToday = Math.max(usage.graceUsedToday, totals.graceUsedToday);
      }
      if (valid(totals.legacySeconds)) {
        usage.legacyUsedMinutes = Math.max(usage.legacyUsedMinutes, totals.legacySeconds / 60);
      }
      for (const { id } of this.state.policy.appGroups) {
        if (FORBIDDEN_KEYS.has(id)) continue;
        const sec = totals.groupSeconds && Object.hasOwn(totals.groupSeconds, id) ? totals.groupSeconds[id] : undefined;
        if (valid(sec)) {
          const prev = Object.hasOwn(usage.groupUsed, id) ? Number(usage.groupUsed[id]) || 0 : 0;
          usage.groupUsed[id] = Math.max(prev, sec / 60);
        }
      }
      changedQuota = true;
    }
    const grant = this.state.activeGrant;
    if (grant && grant.id === body.grantUsage?.id && grant.expiresAt === undefined) {
      const spent = body.grantUsage.seconds;
      if (Number.isSafeInteger(spent) && spent >= 0 && spent <= grant.extraMinutes * 60) {
        grant.usedSeconds = Math.max(grant.usedSeconds || 0, spent);
        this._recordGrantSpent(grant.id, grant.usedSeconds);
        if (grant.usedSeconds >= grant.extraMinutes * 60) {
          this._recordExhaustedId(grant.id);
        }
      }
    }
    const bonus = this.state.bonusGrant;
    if (bonus && bonus.id === body.bonusUsage?.id) {
      const spent = body.bonusUsage.seconds;
      if (Number.isSafeInteger(spent) && spent >= 0 && spent <= bonus.extraMinutes * 60) {
        bonus.usedSeconds = Math.max(bonus.usedSeconds || 0, spent);
        this._recordGrantSpent(bonus.id, bonus.usedSeconds);
        if (bonus.usedSeconds >= bonus.extraMinutes * 60) {
          this._recordExhaustedId(bonus.id);
        }
      }
    }
    if (deltaGroupMinutes && typeof deltaGroupMinutes === 'object' && !Array.isArray(deltaGroupMinutes)) {
      const validGroupIds = new Set((this.state.policy.appGroups || []).map((g) => g.id));
      for (const [groupId, mins] of Object.entries(deltaGroupMinutes)) {
        if (FORBIDDEN_KEYS.has(groupId) || !validGroupIds.has(groupId)) continue;
        const val = Number(mins);
        if (Number.isFinite(val) && val > 0 && val <= 1440) {
          const prev = Object.hasOwn(this.state.usage.groupUsed, groupId)
            ? Number(this.state.usage.groupUsed[groupId]) || 0
            : 0;
          this.state.usage.groupUsed[groupId] = prev + val;
          changedQuota = true;
        }
      }
    }
    const legacyDelta = Number(body.legacyDeltaMinutes || 0);
    if (Number.isFinite(legacyDelta) && legacyDelta > 0) {
      this.state.usage.legacyUsedMinutes += legacyDelta;
      changedQuota = true;
    }
    const blockedDelta = Number(body.blockedDelta || 0);
    if (Number.isFinite(blockedDelta) && blockedDelta > 0) {
      this.state.usage.blockedAttemptsToday = (this.state.usage.blockedAttemptsToday || 0) + blockedDelta;
    }

    if (changedQuota) {
      this.syncUsageIntoPolicy();
    }
    this.save();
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
    if (em.phase === 'waiting' && em.target && em.receivedAt && em.waitEndsAt === em.receivedAt + 60000 && now >= em.waitEndsAt && now < em.waitEndsAt + 1800000) {
      em.phase = 'auto_released';
      em.releaseEndsAt = em.waitEndsAt + 1800000;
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
    } else if ((em.phase === 'waiting' && em.receivedAt && now >= em.waitEndsAt + 1800000) || ((em.phase === 'approved' || em.phase === 'auto_released') && now >= em.releaseEndsAt)) {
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
        this.state.legacyUnlockUntil = 0;
        this.state.legacyUnlockToken = '';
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
    const parsed = verifyHandoverPackage(pkgText, this.state.recovery.challenge, auth.fingerprint, {
      allowLegacyPreview: false,
    });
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
