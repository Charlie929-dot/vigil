import { decodeBonusGrant, decodeGroupGrant, decodeRevokeToken, decodeTempGrant } from './policyEval';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { BonusGrant, GroupGrant, PolicyConfig, TempGrant } from './policyEval';
import type { PublicLlmConfig, SaveLlmConfigInput, StoredLlmConfig } from './sharedTypes';

export interface LocalEmergencyRecord {
  phase: 'idle' | 'waiting' | 'approved' | 'auto_released' | 'denied';
  requestId: string;
  startedAt: number;
  waitEndsAt: number;
  releaseEndsAt: number;
  reason: string;
  decidedBy?: 'guardian' | 'timeout' | 'user';
}

export interface LocalRecoveryRecord {
  step: 'idle' | 'challenge' | 'review' | 'pending_72h' | 'vetoed' | 'completed';
  challenge: string;
  candidateFingerprint: string;
  candidatePublicKeyPem: string;
  packageText: string;
  policyDigest: string;
  unlocksAt: number;
  history: string[];
}

export interface PendingNotice {
  id: string;
  kind: 'emergency' | 'recovery';
  text: string;
  requestId?: string;
  createdAt: number;
}

export interface TrustVaultData {
  version: number;
  activePublicKeyPem: string;
  activeFingerprint: string;
  authorityMode: 'server' | 'external_pa';
  retiredFingerprints: string[];
  lastVerifiedRevision: number;
  lastVerifiedSnapshot: any | null;
  retainedRulesSnapshot: any | null;
  emergency: LocalEmergencyRecord;
  recovery: LocalRecoveryRecord;
  pendingNotices: PendingNotice[];
  grantSeconds: Record<string, number>;
  tempGrants: TempGrant[];
  bonusGrant: BonusGrant | null;
  lastRevokeEpoch: number;
  dailyUsage: {
    date: string;
    graceUsedToday: number;
    groupSeconds: Record<string, number>;
    legacySeconds: number;
  };
  bridgeToken: string;
  llmConfig: StoredLlmConfig;
}

export interface SafeStorageLike {
  isEncryptionAvailable: () => boolean;
  encryptString: (plainText: string) => Buffer;
  decryptString: (encrypted: Buffer) => string;
}

const EMERGENCY_WAIT_MS = 60_000;
const EMERGENCY_DURATION_MS = 30 * 60_000;
const RECOVERY_DELAY_MS = 72 * 3600 * 1000;

function todayDate(): string {
  return new Date().toLocaleDateString('sv-SE');
}

function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export function computePublicKeyFingerprint(publicKeyPem: string): string {
  const keyObj = crypto.createPublicKey(publicKeyPem);
  const spki = keyObj.export({ type: 'spki', format: 'der' });
  return crypto.createHash('sha256').update(spki).digest('hex');
}

export function verifyEcdsaText(publicKeyPem: string, text: string, signatureBase64: string): boolean {
  if (!publicKeyPem || !text || !signatureBase64) return false;
  try {
    const sigBuf = Buffer.from(signatureBase64.trim(), 'base64');
    if (sigBuf.length === 0) return false;
    return crypto.verify(
      'sha256',
      Buffer.from(text, 'utf8'),
      { key: publicKeyPem, dsaEncoding: 'ieee-p1363' },
      sigBuf,
    );
  } catch {
    return false;
  }
}

export function verifySignedPolicyLocally(
  publicKeyPem: string,
  signedPolicy: { payload: string; digest?: string; signature: string; revision?: number } | undefined,
): { ok: true; revision: number; policy: PolicyConfig; digest: string } | { ok: false } {
  if (!publicKeyPem || !signedPolicy?.payload || !signedPolicy?.signature) {
    return { ok: false };
  }
  const digest = sha256Hex(signedPolicy.payload);
  if (signedPolicy.digest && signedPolicy.digest !== digest) {
    return { ok: false };
  }
  if (!verifyEcdsaText(publicKeyPem, signedPolicy.payload, signedPolicy.signature)) {
    return { ok: false };
  }
  try {
    const decoded = JSON.parse(signedPolicy.payload) as { revision: number; policy: PolicyConfig };
    if (!decoded || typeof decoded.revision !== 'number' || !decoded.policy) {
      return { ok: false };
    }
    return { ok: true, revision: decoded.revision, policy: decoded.policy, digest };
  } catch {
    return { ok: false };
  }
}

export function verifyGroupGrantLocally(
  publicKeyPem: string,
  grant: (GroupGrant & { token?: string }) | null | undefined,
  expectedPolicyDigest: string,
  nowMs = Date.now(),
): GroupGrant | null {
  if (!publicKeyPem || !grant?.token) return null;
  return decodeGroupGrant(grant.token, expectedPolicyDigest,
    (payload, sig) => verifyEcdsaText(publicKeyPem, payload, sig), nowMs);
}

export function verifyTempGrantLocally(
  publicKeyPem: string,
  token: string | undefined,
  nowMs = Date.now(),
): TempGrant | null {
  if (!publicKeyPem || !token) return null;
  return decodeTempGrant(token, (payload, sig) => verifyEcdsaText(publicKeyPem, payload, sig), nowMs);
}

export function verifyBonusGrantLocally(
  publicKeyPem: string,
  token: string | undefined,
): BonusGrant | null {
  if (!publicKeyPem || !token) return null;
  return decodeBonusGrant(token, (payload, sig) => verifyEcdsaText(publicKeyPem, payload, sig));
}

export function verifyRevokeTokenLocally(
  publicKeyPem: string,
  token: string | undefined,
): { scope: string; issuedSec: number; token: string } | null {
  if (!publicKeyPem || !token) return null;
  return decodeRevokeToken(token, (payload, sig) => verifyEcdsaText(publicKeyPem, payload, sig));
}

export function verifyTimedTokenLocally(
  publicKeyPem: string,
  prefix: 'curfew1' | 'unlock1',
  token: string | undefined,
  nowMs = Date.now(),
): number {
  if (!publicKeyPem || !token || token.length > 1024) return 0;
  const parts = token.trim().split(':');
  if (parts.length !== 3 || parts[0] !== prefix) return 0;
  const endSec = Number(parts[1]);
  if (!Number.isInteger(endSec) || endSec * 1000 <= nowMs) return 0;
  if (!verifyEcdsaText(publicKeyPem, `${parts[0]}:${parts[1]}`, parts[2])) return 0;
  return endSec * 1000;
}

export function verifyEmergencyTokenLocally(
  publicKeyPem: string,
  token: string,
  expectedRequestId: string,
  nowMs = Date.now(),
): { ok: true; decision: 'approve' | 'deny'; releaseEndsAt: number } | { ok: false } {
  if (!publicKeyPem || !token || token.length > 2048) return { ok: false };
  const parts = token.trim().split(':');
  if (parts.length !== 5 || parts[0] !== 'emergency1') return { ok: false };
  const [, reqId, decision, endStr, sigB64] = parts;
  if (expectedRequestId && reqId !== expectedRequestId) return { ok: false };
  if (decision !== 'approve' && decision !== 'deny') return { ok: false };
  const endSec = Number(endStr);
  const nowSec = Math.floor(nowMs / 1000);
  if (!Number.isInteger(endSec) || endSec <= 0) return { ok: false };
  if (decision === 'approve' && (endSec <= nowSec || endSec > nowSec + 3600)) return { ok: false };
  const canonical = parts.slice(0, 4).join(':');
  if (!verifyEcdsaText(publicKeyPem, canonical, sigB64)) return { ok: false };
  return {
    ok: true,
    decision,
    releaseEndsAt: decision === 'approve' ? endSec * 1000 : nowMs,
  };
}

export function verifyHandoverPackageLocally(
  pkgText: string,
  expectedChallenge: string,
  currentFingerprint: string,
  retiredFingerprints: string[],
): { fingerprint: string; publicKeyPem: string } | null {
  const trimmed = String(pkgText || '').trim();
  if (!trimmed || trimmed.length > 2048) return null;
  const parts = trimmed.split(':');
  if (parts.length !== 5 || parts[0] !== 'handover1') return null;
  const [, chalId, chalFp, spkiB64, sigB64] = parts;
  if (`${chalId}:${chalFp}` !== expectedChallenge) return null;
  try {
    const der = Buffer.from(spkiB64, 'base64');
    const keyObj = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
    if (keyObj.asymmetricKeyType !== 'ec') return null;
    const pem = keyObj.export({ type: 'spki', format: 'pem' }).toString().trim();
    const fp = computePublicKeyFingerprint(pem);
    if (fp === currentFingerprint.toLowerCase() || retiredFingerprints.includes(fp)) return null;
    const body = parts.slice(0, 4).join(':');
    if (!verifyEcdsaText(pem, body, sigB64)) return null;
    return { fingerprint: fp, publicKeyPem: pem };
  } catch {
    return null;
  }
}

export function verifyRecoveryVetoLocally(
  activePublicKeyPem: string,
  vetoToken: string,
  challenge: string,
  candidateFingerprint: string,
): boolean {
  if (!activePublicKeyPem || !vetoToken || vetoToken.length > 2048) return false;
  const expectedBody = `veto1:${challenge}:${candidateFingerprint.toLowerCase()}`;
  if (!vetoToken.startsWith(`${expectedBody}:`)) return false;
  return verifyEcdsaText(activePublicKeyPem, expectedBody, vetoToken.slice(expectedBody.length + 1));
}

function defaultLlmConfig(): StoredLlmConfig {
  return {
    mode: 'llm',
    provider: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: '',
    model: 'gpt-4o-mini',
    guardianName: 'Vigil 助手',
    persona: 'clear',
  };
}

export function maskApiKey(apiKey: string): string {
  const clean = String(apiKey || '').trim();
  if (!clean) return '';
  if (clean.length <= 8) return '••••••••';
  return `${clean.slice(0, 3)}••••${clean.slice(-4)}`;
}

function defaultVault(): TrustVaultData {
  return {
    version: 1,
    activePublicKeyPem: '',
    activeFingerprint: '',
    authorityMode: 'server',
    retiredFingerprints: [],
    lastVerifiedRevision: 0,
    lastVerifiedSnapshot: null,
    retainedRulesSnapshot: null,
    emergency: {
      phase: 'idle',
      requestId: '',
      startedAt: 0,
      waitEndsAt: 0,
      releaseEndsAt: 0,
      reason: '',
    },
    recovery: {
      step: 'idle',
      challenge: '',
      candidateFingerprint: '',
      candidatePublicKeyPem: '',
      packageText: '',
      policyDigest: '',
      unlocksAt: 0,
      history: [],
    },
    pendingNotices: [],
    grantSeconds: {},
    tempGrants: [],
    bonusGrant: null,
    lastRevokeEpoch: 0,
    dailyUsage: {
      date: todayDate(),
      graceUsedToday: 0,
      groupSeconds: {},
      legacySeconds: 0,
    },
    bridgeToken: '',
    llmConfig: defaultLlmConfig(),
  };
}

/**
 * DPAPI-backed local trust vault (absorbed from AgentLock Recovery.cs & AgentLock.cs).
 *
 * Uses Electron `safeStorage` (Windows DPAPI CurrentUser) when available so local
 * authority key, retained verified rules, 60s emergency escrow, and 72h key recovery
 * state survive restarts & offline outages without being trivially edited in plaintext.
 */
export class TrustStore {
  private filePath: string;
  private safeStorage: SafeStorageLike | null;
  private dirtyUsageTicks = 0;
  private lastSavedSecurityKey = '';
  private lastVaultFlushAt = 0;
  public dpapiProtected = false;
  public data: TrustVaultData;

  constructor(filePath: string, safeStorage?: SafeStorageLike | null) {
    this.filePath = filePath;
    this.safeStorage = safeStorage || null;
    this.data = this.load();
  }

  private load(): TrustVaultData {
    try {
      if (!fs.existsSync(this.filePath)) return defaultVault();
      const raw = fs.readFileSync(this.filePath);
      if (raw.length < 4) return defaultVault();

      let jsonText = '';
      if (raw.subarray(0, 4).toString('ascii') === 'DPV1') {
        if (this.safeStorage?.isEncryptionAvailable()) {
          jsonText = this.safeStorage.decryptString(raw.subarray(4));
          this.dpapiProtected = true;
        } else {
          return defaultVault();
        }
      } else {
        jsonText = raw.toString('utf8');
        this.dpapiProtected = false;
      }

      const parsed = JSON.parse(jsonText);
      const base = defaultVault();
      return {
        ...base,
        ...parsed,
        emergency: { ...base.emergency, ...(parsed.emergency || {}) },
        recovery: { ...base.recovery, ...(parsed.recovery || {}) },
        dailyUsage: {
          ...base.dailyUsage,
          ...(parsed.dailyUsage || {}),
          graceUsedToday: Number(parsed.dailyUsage?.graceUsedToday || 0),
        },
        pendingNotices: Array.isArray(parsed.pendingNotices) ? parsed.pendingNotices : [],
        retiredFingerprints: Array.isArray(parsed.retiredFingerprints) ? parsed.retiredFingerprints : [],
        tempGrants: Array.isArray(parsed.tempGrants) ? parsed.tempGrants : [],
        bonusGrant: parsed.bonusGrant || null,
        lastRevokeEpoch: Number(parsed.lastRevokeEpoch || 0),
        bridgeToken: typeof parsed.bridgeToken === 'string' ? parsed.bridgeToken : '',
        llmConfig: { ...defaultLlmConfig(), ...(parsed.llmConfig || {}) },
      };
    } catch {
      return defaultVault();
    }
  }

  public save(): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const json = JSON.stringify(this.data);
    let outBuf: Buffer;
    if (this.safeStorage?.isEncryptionAvailable()) {
      const enc = this.safeStorage.encryptString(json);
      outBuf = Buffer.concat([Buffer.from('DPV1', 'ascii'), enc]);
      this.dpapiProtected = true;
    } else {
      outBuf = Buffer.from(json, 'utf8');
      this.dpapiProtected = false;
    }
    const tmp = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
    try {
      fs.writeFileSync(tmp, outBuf, { mode: 0o600 });
      fs.renameSync(tmp, this.filePath);
    } catch {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {
        // ignore
      }
      fs.writeFileSync(this.filePath, outBuf, { mode: 0o600 });
    }
    this.lastVaultFlushAt = Date.now();
  }

  // ---- Bridge handshake token (32 random bytes, persisted via DPAPI / restricted vault) ----
  public getOrCreateBridgeToken(): string {
    const existing = String(this.data.bridgeToken || '').trim();
    if (/^[a-f0-9]{64}$/i.test(existing)) {
      return existing;
    }
    const token = crypto.randomBytes(32).toString('hex');
    this.data.bridgeToken = token;
    this.save();
    return token;
  }

  // ---- DPAPI-backed LLM credentials (never stored in plaintext state.json) ----
  public getLlmConfigInternal(): StoredLlmConfig {
    return {
      ...defaultLlmConfig(),
      ...(this.data.llmConfig || {}),
    };
  }

  public getPublicLlmConfig(): PublicLlmConfig {
    const cfg = this.getLlmConfigInternal();
    return {
      mode: cfg.mode,
      provider: cfg.provider,
      baseUrl: cfg.baseUrl,
      hasApiKey: Boolean(cfg.apiKey && cfg.apiKey.trim()),
      apiKeyMasked: maskApiKey(cfg.apiKey),
      model: cfg.model,
      guardianName: cfg.guardianName,
      persona: cfg.persona,
      dpapiProtected: this.dpapiProtected,
    };
  }

  public saveLlmConfig(input: SaveLlmConfigInput): PublicLlmConfig {
    const cur = this.getLlmConfigInternal();
    const nextMode = input.mode === 'external_pa' ? 'external_pa' : input.mode === 'llm' ? 'llm' : cur.mode;
    const nextPersona =
      input.persona === 'gentle' || input.persona === 'clear' || input.persona === 'minimal'
        ? input.persona
        : cur.persona;

    let nextApiKey = cur.apiKey;
    if (input.clearApiKey) {
      nextApiKey = '';
    } else if (typeof input.apiKey === 'string' && input.apiKey.trim() !== '') {
      nextApiKey = input.apiKey.trim();
    }

    this.data.llmConfig = {
      mode: nextMode,
      provider: typeof input.provider === 'string' ? input.provider.trim() || cur.provider : cur.provider,
      baseUrl: typeof input.baseUrl === 'string' ? input.baseUrl.trim() : cur.baseUrl,
      apiKey: nextApiKey,
      model: typeof input.model === 'string' ? input.model.trim() : cur.model,
      guardianName:
        typeof input.guardianName === 'string' && input.guardianName.trim()
          ? input.guardianName.trim().slice(0, 40)
          : cur.guardianName,
      persona: nextPersona,
    };
    this.save();
    return this.getPublicLlmConfig();
  }

  public pinAuthority(publicKeyPem: string, authorityMode: 'server' | 'external_pa' = 'server'): void {
    const fp = computePublicKeyFingerprint(publicKeyPem);
    const prevFp = this.data.activeFingerprint;
    if (prevFp && prevFp !== fp && !this.data.retiredFingerprints.includes(prevFp)) {
      this.data.retiredFingerprints.push(prevFp);
    }
    this.data.activePublicKeyPem = publicKeyPem.trim();
    this.data.activeFingerprint = fp;
    this.data.authorityMode = authorityMode;
    this.data.lastVerifiedRevision = 0;
    this.save();
  }

  public recordVerifiedSnapshot(snapshot: any, revision: number): void {
    const hadRetained = Boolean(this.data.retainedRulesSnapshot);
    this.data.lastVerifiedSnapshot = snapshot;
    this.data.lastVerifiedRevision = revision;
    if (hadRetained) {
      this.data.retainedRulesSnapshot = null;
    }
    const securityKey = [
      revision,
      snapshot.signedPolicy?.digest || '',
      snapshot.authorityMode || '',
      snapshot.onboardingDone ? 1 : 0,
      snapshot.emergency?.phase || '',
      snapshot.recovery?.step || '',
      snapshot.curfewPassUntil || 0,
      snapshot.legacyUnlockUntil || 0,
      snapshot.activeGrant?.id || '',
    ].join('|');
    if (
      hadRetained ||
      securityKey !== this.lastSavedSecurityKey ||
      Date.now() - this.lastVaultFlushAt > 30_000
    ) {
      this.lastSavedSecurityKey = securityKey;
      this.save();
    }
  }

  public getOfflineSnapshot(): any | null {
    return this.data.retainedRulesSnapshot || this.data.lastVerifiedSnapshot || null;
  }

  // ---- Local offline-resilient 60s emergency escrow ----
  public startLocalEmergency(reason: string, nowMs = Date.now()): LocalEmergencyRecord {
    const em = this.data.emergency;
    if (em.phase === 'waiting' || em.phase === 'approved' || em.phase === 'auto_released') {
      return em;
    }
    const requestId = `EMG-${Math.floor(nowMs / 1000).toString(36).toUpperCase()}`;
    this.data.emergency = {
      phase: 'waiting',
      requestId,
      startedAt: nowMs,
      waitEndsAt: nowMs + EMERGENCY_WAIT_MS,
      releaseEndsAt: 0,
      reason: String(reason || '遇到紧急事务需要临时解除限制'),
    };
    this.queuePendingNotice({
      id: `emg-${requestId}`,
      kind: 'emergency',
      requestId,
      text: `VIGIL emergency ${requestId} waiting (deadline ${Math.floor((nowMs + EMERGENCY_WAIT_MS) / 1000)}) — ${this.data.emergency.reason}`,
      createdAt: nowMs,
    });
    this.save();
    return this.data.emergency;
  }

  public stopLocalEmergency(nowMs = Date.now()): LocalEmergencyRecord {
    const prevId = this.data.emergency.requestId;
    const wasActive =
      this.data.emergency.phase === 'approved' || this.data.emergency.phase === 'auto_released';
    this.data.emergency = {
      phase: 'idle',
      requestId: '',
      startedAt: 0,
      waitEndsAt: 0,
      releaseEndsAt: 0,
      reason: '',
      decidedBy: 'user',
    };
    if (prevId) {
      this.queuePendingNotice({
        id: `emg-stop-${prevId}-${nowMs}`,
        kind: 'emergency',
        requestId: prevId,
        text: `VIGIL emergency ${prevId} ${wasActive ? 'ended' : 'cancelled'} locally`,
        createdAt: nowMs,
      });
    }
    this.save();
    return this.data.emergency;
  }

  public advanceLocalEmergency(nowMs = Date.now()): boolean {
    const em = this.data.emergency;
    if (em.phase === 'idle' || em.phase === 'denied') return false;
    let changed = false;
    if (em.phase === 'waiting' && nowMs >= em.waitEndsAt) {
      em.phase = 'auto_released';
      em.releaseEndsAt = em.waitEndsAt + EMERGENCY_DURATION_MS;
      em.decidedBy = 'timeout';
      changed = true;
    }
    if ((em.phase === 'approved' || em.phase === 'auto_released') && nowMs >= em.releaseEndsAt) {
      this.data.emergency = {
        phase: 'idle',
        requestId: '',
        startedAt: 0,
        waitEndsAt: 0,
        releaseEndsAt: 0,
        reason: '',
      };
      changed = true;
    }
    if (changed) this.save();
    return changed;
  }

  public applySignedEmergencyVerdict(token: string, nowMs = Date.now()): boolean {
    const em = this.data.emergency;
    if (em.phase !== 'waiting' && em.phase !== 'auto_released') return false;
    const verified = verifyEmergencyTokenLocally(this.data.activePublicKeyPem, token, em.requestId, nowMs);
    if (!verified.ok) return false;
    if (verified.decision === 'deny') {
      em.phase = 'denied';
      em.decidedBy = 'guardian';
      em.releaseEndsAt = nowMs;
    } else {
      em.phase = 'approved';
      em.decidedBy = 'guardian';
      em.releaseEndsAt = verified.releaseEndsAt;
    }
    this.save();
    return true;
  }

  // ---- Local offline-resilient 72h key recovery ----
  public beginLocalRecoveryChallenge(): LocalRecoveryRecord {
    const id = crypto.randomBytes(12).toString('hex');
    const challenge = `${id}:${this.data.activeFingerprint}`;
    this.data.recovery = {
      ...this.data.recovery,
      step: 'challenge',
      challenge,
      candidateFingerprint: '',
      candidatePublicKeyPem: '',
      packageText: '',
      policyDigest: this.data.lastVerifiedSnapshot?.signedPolicy?.digest || '',
      unlocksAt: 0,
    };
    this.save();
    return this.data.recovery;
  }

  public inspectLocalHandover(pkgText: string): LocalRecoveryRecord | null {
    const verified = verifyHandoverPackageLocally(
      pkgText,
      this.data.recovery.challenge,
      this.data.activeFingerprint,
      this.data.retiredFingerprints,
    );
    if (!verified) return null;
    this.data.recovery = {
      ...this.data.recovery,
      step: 'review',
      candidateFingerprint: verified.fingerprint,
      candidatePublicKeyPem: verified.publicKeyPem,
      packageText: pkgText.trim(),
    };
    this.save();
    return this.data.recovery;
  }

  public confirmLocalRecovery72h(tailInput: string, nowMs = Date.now()): { ok: boolean; error?: string } {
    const rec = this.data.recovery;
    if (rec.step !== 'review' || !rec.candidateFingerprint) {
      return { ok: false, error: '当前没有待确认的候选密钥' };
    }
    const expectedTail = rec.candidateFingerprint.slice(-8).toLowerCase();
    if (String(tailInput || '').trim().toLowerCase() !== expectedTail) {
      return { ok: false, error: `末 8 位指纹核对不匹配（预期 ${expectedTail}）` };
    }
    rec.step = 'pending_72h';
    rec.unlocksAt = nowMs + RECOVERY_DELAY_MS;
    rec.history = [`[${new Date(nowMs).toLocaleTimeString()}] 本地开启 72h 接续冷静期 → …${expectedTail}`, ...rec.history];
    this.queuePendingNotice({
      id: `rec-pending-${nowMs}`,
      kind: 'recovery',
      text: `VIGIL recovery pending | challenge=${rec.challenge} candidate=${rec.candidateFingerprint}`,
      createdAt: nowMs,
    });
    this.save();
    return { ok: true };
  }

  public advanceLocalRecovery(nowMs = Date.now(), vetoToken = ''): boolean {
    const rec = this.data.recovery;
    if (rec.step !== 'pending_72h') return false;
    // Always check queued objections BEFORE promoting (even right after sleep!)
    if (
      vetoToken &&
      verifyRecoveryVetoLocally(
        this.data.activePublicKeyPem,
        vetoToken,
        rec.challenge,
        rec.candidateFingerprint,
      )
    ) {
      rec.step = 'vetoed';
      rec.unlocksAt = 0;
      rec.history = [`[${new Date(nowMs).toLocaleTimeString()}] 原密钥已通过签名一票否决`, ...rec.history];
      this.save();
      return true;
    }

    if (nowMs < rec.unlocksAt) return false;

    // Promote candidate key and retain last verified rules until new signer publishes a valid policy
    if (this.data.lastVerifiedSnapshot) {
      this.data.retainedRulesSnapshot = this.data.lastVerifiedSnapshot;
    }
    if (this.data.activeFingerprint && !this.data.retiredFingerprints.includes(this.data.activeFingerprint)) {
      this.data.retiredFingerprints.push(this.data.activeFingerprint);
    }
    this.data.activePublicKeyPem = rec.candidatePublicKeyPem;
    this.data.activeFingerprint = rec.candidateFingerprint;
    this.data.authorityMode = 'external_pa';
    this.data.lastVerifiedRevision = 0;
    rec.step = 'completed';
    rec.history = [
      `[${new Date(nowMs).toLocaleTimeString()}] 72h 到期已切换权威密钥 → …${rec.candidateFingerprint.slice(-8)}`,
      ...rec.history,
    ];
    this.save();
    return true;
  }

  public cancelLocalRecovery(): void {
    this.data.recovery = {
      ...this.data.recovery,
      step: 'idle',
      unlocksAt: 0,
      candidateFingerprint: '',
      candidatePublicKeyPem: '',
    };
    this.save();
  }

  // ---- Reliable pending alerts queue (deleted only after relay ack) ----
  public queuePendingNotice(notice: PendingNotice): void {
    if (this.data.pendingNotices.some((n) => n.id === notice.id)) return;
    this.data.pendingNotices = [...this.data.pendingNotices, notice].slice(-40);
    this.save();
  }

  public ackNotice(id: string): void {
    const before = this.data.pendingNotices.length;
    this.data.pendingNotices = this.data.pendingNotices.filter((n) => n.id !== id);
    if (this.data.pendingNotices.length !== before) {
      this.save();
    }
  }

  // ---- Local monotonic daily usage & grace persistence ----
  public ensureUsageDate(today = todayDate()): void {
    if (this.data.dailyUsage.date !== today) {
      this.data.dailyUsage = {
        date: today,
        graceUsedToday: 0,
        groupSeconds: {},
        legacySeconds: 0,
      };
      this.dirtyUsageTicks = 0;
    }
  }

  public recordLocalGrace(maxPerDay: number): { granted: boolean; graceUsedToday: number } {
    this.ensureUsageDate();
    if (this.data.dailyUsage.graceUsedToday >= maxPerDay) {
      return { granted: false, graceUsedToday: this.data.dailyUsage.graceUsedToday };
    }
    this.data.dailyUsage.graceUsedToday += 1;
    this.save();
    return { granted: true, graceUsedToday: this.data.dailyUsage.graceUsedToday };
  }

  public setLocalGraceExhausted(maxPerDay: number): void {
    this.ensureUsageDate();
    if (this.data.dailyUsage.graceUsedToday < maxPerDay) {
      this.data.dailyUsage.graceUsedToday = maxPerDay;
      this.save();
    }
  }

  public syncServerDailyUsage(usage?: {
    date?: string;
    graceUsedToday?: number;
    legacyUsedMinutes?: number;
    groupUsed?: Record<string, number>;
  }): void {
    const today = todayDate();
    this.ensureUsageDate(today);
    if (!usage) return;
    if (usage.date && usage.date !== today) return;

    let changed = false;
    const srvGrace = Number(usage.graceUsedToday || 0);
    if (Number.isFinite(srvGrace) && srvGrace > this.data.dailyUsage.graceUsedToday) {
      this.data.dailyUsage.graceUsedToday = srvGrace;
      changed = true;
    }

    const srvLegacySec = Math.max(0, Number(usage.legacyUsedMinutes || 0) * 60);
    if (Number.isFinite(srvLegacySec) && srvLegacySec > this.data.dailyUsage.legacySeconds) {
      this.data.dailyUsage.legacySeconds = srvLegacySec;
      changed = true;
    }

    if (usage.groupUsed && typeof usage.groupUsed === 'object') {
      for (const [gid, mins] of Object.entries(usage.groupUsed)) {
        const srvGroupSec = Math.max(0, Number(mins || 0) * 60);
        const cur = this.data.dailyUsage.groupSeconds[gid] || 0;
        if (Number.isFinite(srvGroupSec) && srvGroupSec > cur) {
          this.data.dailyUsage.groupSeconds[gid] = srvGroupSec;
          changed = true;
        }
      }
    }

    if (changed) {
      this.save();
    }
  }

  public spendGrant(id: string, seconds: number): void {
    this.data.grantSeconds[id] = (this.data.grantSeconds[id] || 0) + seconds;
    this.save();
  }

  public addVerifiedTempGrant(grant: TempGrant, nowMs = Date.now()): void {
    const active = (this.data.tempGrants || []).filter((g) => g && g.expiresAt > nowMs && g.id !== grant.id);
    active.push(grant);
    if (active.length > 64) {
      active.sort((a, b) => a.expiresAt - b.expiresAt);
      active.splice(0, active.length - 64);
    }
    this.data.tempGrants = active;
    this.save();
  }

  public setVerifiedTempGrants(grants: TempGrant[], nowMs = Date.now()): void {
    this.data.tempGrants = (grants || []).filter((g) => g && g.expiresAt > nowMs).slice(-64);
    this.save();
  }

  public setVerifiedBonusGrant(grant: BonusGrant | null): void {
    this.data.bonusGrant = grant;
    this.save();
  }

  public applyLocalRevoke(scope: string, issuedSec: number): boolean {
    if (issuedSec < (this.data.lastRevokeEpoch || 0)) return false;
    this.data.lastRevokeEpoch = issuedSec;
    if (scope === 'all' || scope === 'temp') {
      this.data.tempGrants = [];
    } else if (scope.startsWith('id:')) {
      const targetId = scope.slice(3);
      this.data.tempGrants = (this.data.tempGrants || []).filter((g) => g.id !== targetId);
    }
    if (scope === 'all' || scope === 'bonus') {
      this.data.bonusGrant = null;
    }
    if (scope === 'all') {
      this.stopLocalEmergency();
    } else {
      this.save();
    }
    return true;
  }

  public addLocalUsageSeconds(groupId: string | undefined, seconds: number): void {
    this.ensureUsageDate();
    if (groupId) {
      this.data.dailyUsage.groupSeconds[groupId] =
        (this.data.dailyUsage.groupSeconds[groupId] || 0) + seconds;
    } else {
      this.data.dailyUsage.legacySeconds += seconds;
    }
    this.dirtyUsageTicks += 1;
    if (this.dirtyUsageTicks >= 15) {
      this.dirtyUsageTicks = 0;
      this.save();
    }
  }
}
