import {
  EMERGENCY_DURATION_MS,
  GOAL_ALLOWANCE_MAX_GRANTS,
  GOAL_ALLOWANCE_MAX_TARGETS,
} from '../server/limits.js';
import { decodeDiscipline, acceptsEmergency, emergencyTarget, emergencyTargetLabel, decodeEmergency, decodeBonusGrant, decodeGoalExpectationCredential, decodeGroupGrant, decodeRevokeToken, decodeTempGrant } from './policyEval';
import { COMPANION_ONLINE_WINDOW_MS } from '../server/limits';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { BonusGrant, GroupGrant, PolicyConfig, TempGrant } from './policyEval';
import type { GoalExpectationCredential } from '../src/types';

export interface LocalEmergencyRecord {
  selfGranted?: boolean;
  target?: string;
  receivedAt?: number;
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
  kind:
    | 'emergency'
    | 'recovery'
    | 'desktop_quit'
    | 'desktop_quit_attempt'
    | 'desktop_killed'
    | 'extension_disconnected'
    | 'security_alert';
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
  goalSetRevision: number;
  pendingGoalRevokes: string[];
  lastVerifiedRevision: number;
  lastVerifiedSnapshot: any | null;
  retainedRulesSnapshot: any | null;
  retainedRulesPublicKeyPem: string;
  onboardingDone: boolean;
  disciplineToken?: string;
  disciplineUsed?: number;
  disciplineReports?: {id:string;target:string;at:number;until:number}[];
  emergency: LocalEmergencyRecord;
  recovery: LocalRecoveryRecord;
  pendingNotices: PendingNotice[];
  grantSeconds: Record<string, number>;
  tempGrants: TempGrant[];
  goalExpectationCredentials: GoalExpectationCredential[];
  bonusGrant: BonusGrant | null;
  lastRevokeEpoch: number;
  dailyUsage: {
    date: string;
    graceUsedToday: number;
    groupSeconds: Record<string, number>;
    legacySeconds: number;
  };
  bridgeToken: string;
}

export interface SafeStorageLike {
  isEncryptionAvailable: () => boolean;
  encryptString: (plainText: string) => Buffer;
  decryptString: (encrypted: Buffer) => string;
}

const EMERGENCY_WAIT_MS = 60_000;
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

const P256_ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const P256_HALF_ORDER = P256_ORDER >> 1n;
const CANONICAL_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function normalizeSignatureLowS(signatureBase64: string): Buffer | null {
  if (typeof signatureBase64 !== 'string' || signatureBase64.length !== 88 ||
      !CANONICAL_BASE64_RE.test(signatureBase64)) return null;
  const raw = Buffer.from(signatureBase64, 'base64');
  if (raw.length !== 64 || raw.toString('base64') !== signatureBase64) return null;
  const r = BigInt(`0x${raw.subarray(0, 32).toString('hex')}`);
  let s = BigInt(`0x${raw.subarray(32).toString('hex')}`);
  if (r <= 0n || r >= P256_ORDER || s <= 0n || s >= P256_ORDER) return null;
  if (s > P256_HALF_ORDER) s = P256_ORDER - s;
  return Buffer.from(r.toString(16).padStart(64, '0') + s.toString(16).padStart(64, '0'), 'hex');
}

export function verifyEcdsaText(publicKeyPem: string, text: string, signatureBase64: string): boolean {
  if (!publicKeyPem || !text || !signatureBase64) return false;
  try {
    const sigBuf = normalizeSignatureLowS(signatureBase64);
    if (!sigBuf) return false;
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

export function verifyGoalExpectationCredentialLocally(
  publicKeyPem: string,
  token: string | undefined,
): GoalExpectationCredential | null {
  if (!publicKeyPem || !token) return null;
  return decodeGoalExpectationCredential(token, (payload, sig) =>
    verifyEcdsaText(publicKeyPem, payload, sig),
  );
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
  prefix: 'curfew1' | 'quit1',
  token: string | undefined,
  nowMs = Date.now(),
): number {
  if (!publicKeyPem || !token || token.length > 1024) return 0;
  const parts = token.trim().split(':');
  if (parts.length !== 3 || parts[0] !== prefix || !/^[1-9]\d{0,11}$/.test(parts[1])) return 0;
  const endSec = Number(parts[1]);
  if (!Number.isSafeInteger(endSec) || endSec * 1000 <= nowMs) return 0;
  if (!verifyEcdsaText(publicKeyPem, `${parts[0]}:${parts[1]}`, parts[2])) return 0;
  return endSec * 1000;
}

export const MAX_QUIT_PASS_MINUTES = 30;

export function verifyQuitTokenLocally(
  publicKeyPem: string,
  token: string | undefined,
  nowMs = Date.now(),
): number {
  const until = verifyTimedTokenLocally(publicKeyPem, 'quit1', token, nowMs);
  if (until <= nowMs) return 0;
  if (until > nowMs + (MAX_QUIT_PASS_MINUTES + 1) * 60_000) return 0;
  return until;
}

export function verifyEmergencyTokenLocally(
  publicKeyPem: string,
  token: string,
  expectedRequestId: string,
  nowMs = Date.now(),
) {
  return decodeEmergency(token, expectedRequestId,
    (body: string, sig: string) => verifyEcdsaText(publicKeyPem, body, sig), nowMs);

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



function defaultVault(): TrustVaultData {
  return {
    version: 1,
    activePublicKeyPem: '',
    activeFingerprint: '',
    authorityMode: 'server',
    retiredFingerprints: [],
    goalSetRevision: 0, pendingGoalRevokes: [],
    lastVerifiedRevision: 0,
    lastVerifiedSnapshot: null,
    retainedRulesSnapshot: null,
    retainedRulesPublicKeyPem: '',
    onboardingDone: false,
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
    goalExpectationCredentials: [],
    bonusGrant: null,
    lastRevokeEpoch: 0,
    dailyUsage: {
      date: todayDate(),
      graceUsedToday: 0,
      groupSeconds: {},
      legacySeconds: 0,
    },
    bridgeToken: '',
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
  private lastSavedJson = '';
  private lastVaultFlushAt = 0;
  private vaultLocked = false;
  private appliedRevokeDigests = new Set<string>();
  private emergencyAnchor: { wallBase: number; monoBase: number } | null = null;
  private recoveryAnchor: { wallBase: number; monoBase: number } | null = null;
  public dpapiProtected = false;
  public data: TrustVaultData;

  constructor(filePath: string, safeStorage?: SafeStorageLike | null) {
    this.filePath = filePath;
    this.safeStorage = safeStorage || null;
    this.data = this.load();
  }

  private nowMonoMs(): number {
    return Number(process.hrtime.bigint() / 1_000_000n);
  }

  private get dpapiMarkerPath(): string {
    return `${this.filePath}.dpapi-enforced`;
  }

  private load(): TrustVaultData {
    const markerPresent = fs.existsSync(this.dpapiMarkerPath);
    try {
      if (!fs.existsSync(this.filePath)) {
        if (markerPresent) {
          // DPAPI enforcement was recorded earlier: a missing vault means tampering.
          this.vaultLocked = true;
        }
        return defaultVault();
      }
      const raw = fs.readFileSync(this.filePath);
      if (raw.length < 4) {
        this.vaultLocked = true;
        return defaultVault();
      }

      let jsonText = '';
      const canEncrypt = Boolean(this.safeStorage?.isEncryptionAvailable());
      if (raw.subarray(0, 4).toString('ascii') === 'DPV1') {
        if (canEncrypt && this.safeStorage) {
          try {
            jsonText = this.safeStorage.decryptString(raw.subarray(4));
            this.dpapiProtected = true;
          } catch {
            this.vaultLocked = true;
            return defaultVault();
          }
        } else {
          this.vaultLocked = true;
          return defaultVault();
        }
      } else {
        // Refuse silent plaintext JSON replacement once DPAPI enforcement has been recorded.
        // First-time legacy plaintext vaults (without the .dpapi-enforced marker) are still migrated cleanly.
        if (markerPresent) {
          this.vaultLocked = true;
          this.dpapiProtected = false;
          return defaultVault();
        }
        jsonText = raw.toString('utf8');
        this.dpapiProtected = false;
      }

      const parsed = JSON.parse(jsonText);
      const base = defaultVault();
      const normalized: TrustVaultData = {
        ...base,
        ...parsed,
        retainedRulesPublicKeyPem:
          typeof parsed.retainedRulesPublicKeyPem === 'string' ? parsed.retainedRulesPublicKeyPem : '',
        onboardingDone: Boolean(parsed.onboardingDone),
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
        goalExpectationCredentials: Array.isArray(parsed.goalExpectationCredentials)
          ? parsed.goalExpectationCredentials
          : [],
        bonusGrant: parsed.bonusGrant || null,
        lastRevokeEpoch: Number(parsed.lastRevokeEpoch || 0),
        bridgeToken: typeof parsed.bridgeToken === 'string' ? parsed.bridgeToken : '',
      };

      const wallNow = Date.now();
      const monoNow = this.nowMonoMs();
      if (normalized.emergency.phase !== 'idle' && normalized.emergency.phase !== 'denied') {
        this.emergencyAnchor = { wallBase: wallNow, monoBase: monoNow };
      }
      if (normalized.recovery.step === 'pending_72h') {
        this.recoveryAnchor = { wallBase: wallNow, monoBase: monoNow };
      }
      // Only mark clean if disk format already matches the desired DPAPI mode
      if (this.dpapiProtected === canEncrypt) {
        this.lastSavedJson = JSON.stringify(normalized);
      }
      return normalized;
    } catch {
      this.vaultLocked = true;
      return defaultVault();
    }
  }

  public isVaultLocked(): boolean {
    return this.vaultLocked;
  }

  public setOnboardingDone(done: boolean): void {
    const next = Boolean(done);
    if (this.data.onboardingDone === next) return;
    this.data.onboardingDone = next;
    this.save();
  }

  public save(force = false): void {
    // Never silently overwrite an existing DPAPI-encrypted vault that failed to decrypt
    // or failed tamper verification.
    if (this.vaultLocked) {
      return;
    }
    const json = JSON.stringify(this.data);
    const wantDpapi = Boolean(this.safeStorage?.isEncryptionAvailable());
    if (!wantDpapi && fs.existsSync(this.dpapiMarkerPath)) {
      this.vaultLocked = true;
      throw new Error('本地信任保险库已锁定，拒绝回写明文');
    }
    if (!force && json === this.lastSavedJson && this.dpapiProtected === wantDpapi && fs.existsSync(this.filePath)) {
      return;
    }

    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    let outBuf: Buffer;
    if (wantDpapi && this.safeStorage) {
      const enc = this.safeStorage.encryptString(json);
      outBuf = Buffer.concat([Buffer.from('DPV1', 'ascii'), enc]);
      this.dpapiProtected = true;
    } else {
      outBuf = Buffer.from(json, 'utf8');
      this.dpapiProtected = false;
    }
    const tmp = `${this.filePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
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
    if (wantDpapi) {
      try {
        if (!fs.existsSync(this.dpapiMarkerPath)) {
          fs.writeFileSync(this.dpapiMarkerPath, 'DPV1\n', { mode: 0o600 });
        }
      } catch {
        // ignore marker write errors on read-only paths
      }
    }
    this.lastSavedJson = json;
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

  public pinAuthority(publicKeyPem: string, authorityMode: 'server' | 'external_pa' = 'server'): void {
    if (this.vaultLocked) {
      throw new Error('本地信任保险库已锁定，拒绝重建信任锚');
    }
    const fp = computePublicKeyFingerprint(publicKeyPem);
    const prevFp = this.data.activeFingerprint;
    if (prevFp && prevFp !== fp && !this.data.retiredFingerprints.includes(prevFp)) {
      this.data.retiredFingerprints.push(prevFp);
    }
    if (prevFp !== fp) {
      this.data.goalSetRevision = 0;
      this.data.pendingGoalRevokes = [];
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
      this.data.retainedRulesPublicKeyPem = '';
    }
    const securityKey = [
      revision,
      snapshot.signedPolicy?.digest || '',
      snapshot.authorityMode || '',
      snapshot.onboardingDone ? 1 : 0,
      snapshot.emergency?.phase || '',
      snapshot.recovery?.step || '',
      snapshot.curfewPassUntil || 0,
      snapshot.activeGrant?.id || '',
      snapshot.goalSet?.revision || 0,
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

  private pulseAnchor?: {at:number; mono:number};
  private invalidPulse = false;

  private readPulse(token: string, digest: string, now: number) {
    return decodeDiscipline(token, digest, (text: string,sig: string) =>
      verifyEcdsaText(this.data.activePublicKeyPem,text,sig), now);
  }

  public receivePulse(token: string, digest: string, revocations: string[] = [], now = Date.now()) {
    const pulse = this.readPulse(token,digest,now);
    if (!pulse) { this.invalidPulse = true; return; }
    const prior = this.readPulse(this.data.disciplineToken ?? '',digest,now);
    if (prior && prior.at > pulse.at) return;
    this.invalidPulse = false;
    const em = this.data.emergency;
    if (em.selfGranted && em.phase === 'approved' && em.releaseEndsAt > now &&
        [token,...(Array.isArray(revocations) ? revocations.slice(0,32) : [])].some(t =>
          this.readPulse(t,digest,now)?.revoke === em.requestId)) {
      em.phase = 'denied';
      em.decidedBy = 'guardian';
      em.releaseEndsAt = 0;
      this.save();
    }
    if (prior && prior.at === pulse.at) return;
    if (now - pulse.at > COMPANION_ONLINE_WINDOW_MS) return;
    this.data.disciplineToken = token;
    this.pulseAnchor = {at:pulse.at,mono:this.nowMonoMs() - (now-pulse.at)};
    this.save();
  }

  public disciplineStatus(digest: string, now = Date.now(), mono = this.nowMonoMs()) {
    if (this.invalidPulse || this.vaultLocked || !this.safeStorage?.isEncryptionAvailable()) return;
    const pulse = this.readPulse(this.data.disciplineToken ?? '',digest,now);
    if (!pulse) return;
    if (this.pulseAnchor?.at !== pulse.at) this.pulseAnchor = {at:pulse.at,mono};
    const elapsed = mono - this.pulseAnchor.mono;
    if (elapsed >= 86400000) return;
    return {at:pulse.at, offline:now-pulse.at >= COMPANION_ONLINE_WINDOW_MS && elapsed >= COMPANION_ONLINE_WINDOW_MS,
      target:this.data.disciplineUsed === pulse.at ? '' : pulse.target,
      minutes:pulse.minutes, pending:this.data.disciplineReports?.length ?? 0};
  }

  public confirmDiscipline(target: string, digest: string, now = Date.now(), mono = this.nowMonoMs()) {
    const status = this.disciplineStatus(digest,now,mono);
    if (!status?.offline || !target || target !== status.target ||
        !['idle','denied'].includes(this.data.emergency.phase)) throw Error('预授权无效、已使用或助手已恢复');
    const reports = (this.data.disciplineReports ?? []).filter(r => now-r.at < 30*86400000);
    if (reports.length >= 32) throw Error('待补报记录已满，请先恢复连接');
    const id = 'SELF-' + crypto.randomUUID();
    const until = Math.min(now+status.minutes*60000,status.at+86400000);
    const previous = this.data;
    this.data = {...previous,disciplineUsed:status.at,disciplineReports:[...reports,{id,target,at:now,until}],
      emergency:{phase:'approved',selfGranted:true,requestId:id,target,startedAt:now,
        waitEndsAt:0,releaseEndsAt:until,reason:'离线自律确认',decidedBy:'user'}};
    try { this.save(true); } catch (error) { this.data = previous; throw error; }
    this.emergencyAnchor = {wallBase:now,monoBase:mono};
  }

  // Only a signed receipt starts the external approval clock.
  public startLocalEmergency(reason: string, nowMs: number | undefined, target: string): LocalEmergencyRecord {
    if (!emergencyTarget(target) || emergencyTarget(target) !== target) throw Error('无效的应急放行范围');
    const effectiveNow = nowMs ?? Date.now();
    const em = this.data.emergency;
    if (em.phase === 'waiting' || em.phase === 'approved' || em.phase === 'auto_released') {
      return em;
    }
    const requestId = 'EMG-' + crypto.randomUUID();
    this.data.emergency = {
      phase: 'waiting',
      requestId,
      startedAt: effectiveNow,
      waitEndsAt: 0, target,
      releaseEndsAt: 0,
      reason: String(reason || '遇到紧急事务需要临时解除限制').slice(0,500),
    };
    this.emergencyAnchor = { wallBase: effectiveNow, monoBase: this.nowMonoMs() };
    this.queuePendingNotice({
      id: `emg-${requestId}`,
      kind: 'emergency',
      requestId,
      text: `VIGIL emergency ${requestId} waiting for signed receipt: ${emergencyTargetLabel(target)} (target=${target}) — ${this.data.emergency.reason}`,
      createdAt: effectiveNow,
    });
    this.save();
    return this.data.emergency;
  }

  public stopLocalEmergency(nowMs = Date.now()): LocalEmergencyRecord {
    const prevId = this.data.emergency.requestId;
    const previous = this.data.emergency;
    if (previous.selfGranted && previous.target && previous.phase === 'approved') {
      const reports = (this.data.disciplineReports ?? []).filter(r => r.id !== prevId && nowMs-r.at < 30*86400000);
      reports.push({id:prevId,target:previous.target,at:previous.startedAt,
        until:Math.max(previous.startedAt+1,Math.min(previous.releaseEndsAt,nowMs))});
      this.data.disciplineReports = reports.slice(-32);
    }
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
    this.emergencyAnchor = null;
    if (prevId && !previous.selfGranted) {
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

  public advanceLocalEmergency(nowMs?: number): boolean {
    const em = this.data.emergency;
    if (em.phase === 'idle' || em.phase === 'denied') return false;

    let unlockNow: number;
    let expireNow: number;
    if (nowMs !== undefined) {
      // Deterministic simulated clock path (used by unit tests passing explicit nowMs)
      unlockNow = nowMs;
      expireNow = nowMs;
    } else {
      const wallNow = Date.now();
      const monoNow = this.nowMonoMs();
      if (!this.emergencyAnchor) {
        this.emergencyAnchor = { wallBase: wallNow, monoBase: monoNow };
      }
      const monoWall = this.emergencyAnchor.wallBase + Math.max(0, monoNow - this.emergencyAnchor.monoBase);
      // Forward wall-clock jump cannot shorten the 60s wait; backward jump cannot extend the 30m release.
      unlockNow = Math.min(wallNow, monoWall);
      expireNow = Math.max(wallNow, monoWall);
    }

    let changed = false;
    if (em.phase === 'waiting' && em.target && em.receivedAt && em.waitEndsAt === em.receivedAt + EMERGENCY_WAIT_MS && unlockNow >= em.waitEndsAt) {
      em.phase = 'auto_released';
      em.releaseEndsAt = em.waitEndsAt + EMERGENCY_DURATION_MS;
      em.decidedBy = 'timeout';
      this.emergencyAnchor = { wallBase: unlockNow, monoBase: this.nowMonoMs() };
      changed = true;
    }
    if ((em.phase === 'approved' || em.phase === 'auto_released') && expireNow >= em.releaseEndsAt) {
      this.data.emergency = {
        phase: 'idle',
        requestId: '',
        startedAt: 0,
        waitEndsAt: 0,
        releaseEndsAt: 0,
        reason: '',
      };
      this.emergencyAnchor = null;
      changed = true;
    }
    if (changed) this.save();
    return changed;
  }

  public applySignedEmergencyVerdict(token: string, nowMs = Date.now()): boolean {
    const em = this.data.emergency;
    if (em.phase !== 'waiting' && em.phase !== 'auto_released') return false;
    const verified = verifyEmergencyTokenLocally(this.data.activePublicKeyPem, token, em.requestId, nowMs);
    if (!verified || !acceptsEmergency(em, verified, nowMs)) return false;
    if (verified.decision === 'receive') {
      em.receivedAt = verified.at;
      em.waitEndsAt = verified.at + EMERGENCY_WAIT_MS;
      this.emergencyAnchor = { wallBase: nowMs, monoBase: this.nowMonoMs() };
    } else if (verified.decision === 'deny') {
      em.phase = 'denied';
      em.decidedBy = 'guardian';
      em.releaseEndsAt = nowMs;
      this.emergencyAnchor = null;
    } else {
      em.phase = 'approved';
      em.decidedBy = 'guardian';
      em.releaseEndsAt = verified.releaseEndsAt;
      this.emergencyAnchor = { wallBase: nowMs, monoBase: this.nowMonoMs() };
    }
    this.save();
    return true;
  }

  // ---- Local offline-resilient 72h key recovery ----
  public setLocalRecoveryChallenge(challenge: string, policyDigest?: string): LocalRecoveryRecord {
    const clean = String(challenge || '').trim();
    if (!clean) return this.beginLocalRecoveryChallenge();
    this.data.recovery = {
      ...this.data.recovery,
      step: 'challenge',
      challenge: clean,
      candidateFingerprint: '',
      candidatePublicKeyPem: '',
      packageText: '',
      policyDigest: policyDigest || this.data.lastVerifiedSnapshot?.signedPolicy?.digest || '',
      unlocksAt: 0,
    };
    this.save();
    return this.data.recovery;
  }

  public beginLocalRecoveryChallenge(): LocalRecoveryRecord {
    const id = crypto.randomBytes(12).toString('hex');
    const challenge = `${id}:${this.data.activeFingerprint}`;
    return this.setLocalRecoveryChallenge(challenge);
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

  public confirmLocalRecovery72h(tailInput: string, nowMs?: number): { ok: boolean; error?: string } {
    const effectiveNow = nowMs ?? Date.now();
    const rec = this.data.recovery;
    if (
      rec.step !== 'review' ||
      !/^[a-f0-9]{64}$/i.test(rec.candidateFingerprint || '') ||
      !rec.candidatePublicKeyPem
    ) {
      return { ok: false, error: '当前没有待确认的候选密钥' };
    }
    const expectedTail = rec.candidateFingerprint.slice(-8).toLowerCase();
    if (String(tailInput || '').trim().toLowerCase() !== expectedTail) {
      return { ok: false, error: '末 8 位指纹核对不匹配，请核对新 PA 公钥指纹后重试' };
    }
    rec.step = 'pending_72h';
    rec.unlocksAt = effectiveNow + RECOVERY_DELAY_MS;
    rec.history = [`[${new Date(effectiveNow).toLocaleTimeString()}] 本地开启 72h 接续冷静期 → …${expectedTail}`, ...rec.history];
    this.recoveryAnchor = { wallBase: effectiveNow, monoBase: this.nowMonoMs() };
    this.queuePendingNotice({
      id: `rec-pending-${effectiveNow}`,
      kind: 'recovery',
      text: `VIGIL recovery pending | challenge=${rec.challenge} candidate=${rec.candidateFingerprint}`,
      createdAt: effectiveNow,
    });
    this.save();
    return { ok: true };
  }

  public vetoLocalRecovery(vetoToken: string, nowMs = Date.now()): boolean {
    const rec = this.data.recovery;
    if (rec.step !== 'pending_72h' || !vetoToken) return false;
    if (
      !verifyRecoveryVetoLocally(
        this.data.activePublicKeyPem,
        vetoToken,
        rec.challenge,
        rec.candidateFingerprint,
      )
    ) {
      return false;
    }
    rec.step = 'vetoed';
    rec.unlocksAt = 0;
    this.recoveryAnchor = null;
    rec.history = [`[${new Date(nowMs).toLocaleTimeString()}] 原密钥已通过签名一票否决`, ...rec.history];
    this.save();
    return true;
  }

  public advanceLocalRecovery(nowMs?: number, vetoToken = ''): boolean {
    const rec = this.data.recovery;
    if (rec.step !== 'pending_72h') return false;
    // Always check queued objections BEFORE promoting (even right after sleep!)
    const vetoNow = nowMs ?? Date.now();
    if (vetoToken && this.vetoLocalRecovery(vetoToken, vetoNow)) {
      return true;
    }

    let effectiveNow: number;
    if (nowMs !== undefined) {
      effectiveNow = nowMs;
    } else {
      const wallNow = Date.now();
      const monoNow = this.nowMonoMs();
      if (!this.recoveryAnchor) {
        this.recoveryAnchor = { wallBase: wallNow, monoBase: monoNow };
      }
      const monoWall = this.recoveryAnchor.wallBase + Math.max(0, monoNow - this.recoveryAnchor.monoBase);
      // Forward wall-clock jumps cannot prematurely complete the 72h recovery delay.
      effectiveNow = Math.min(wallNow, monoWall);
    }

    if (effectiveNow < rec.unlocksAt) return false;

    // Promote candidate key and retain last verified rules until new signer publishes a valid policy
    if (this.data.lastVerifiedSnapshot) {
      this.data.retainedRulesSnapshot = this.data.lastVerifiedSnapshot;
      this.data.retainedRulesPublicKeyPem = this.data.activePublicKeyPem;
    }
    if (this.data.activeFingerprint && !this.data.retiredFingerprints.includes(this.data.activeFingerprint)) {
      this.data.retiredFingerprints.push(this.data.activeFingerprint);
    }
    this.data.activePublicKeyPem = rec.candidatePublicKeyPem;
    this.data.activeFingerprint = rec.candidateFingerprint;
    this.data.authorityMode = 'external_pa';
    this.data.lastVerifiedRevision = 0;
    this.data.tempGrants = [];
    this.data.goalExpectationCredentials = [];
    this.data.bonusGrant = null;
    this.data.grantSeconds = {};
    this.recoveryAnchor = null;
    rec.step = 'completed';
    rec.history = [
      `[${new Date(effectiveNow).toLocaleTimeString()}] 72h 到期已切换权威密钥 → …${rec.candidateFingerprint.slice(-8)}`,
      ...rec.history,
    ];
    this.save();
    return true;
  }

  public cancelLocalRecovery(): void {
    this.recoveryAnchor = null;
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
    if (!/^\d{4}-\d{2}-\d{2}$/.test(today)) return;
    const prev = this.data.dailyUsage.date || '';
    // Monotonic ISO date guard: rolling the Windows clock backward must NEVER reset daily usage or grace.
    if (!prev || today > prev) {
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
    if (usage.date && usage.date !== this.data.dailyUsage.date) return;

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

  public spendGrant(id: string, seconds: number, flush = false): void {
    this.data.grantSeconds[id] = (this.data.grantSeconds[id] || 0) + seconds;
    const keys = Object.keys(this.data.grantSeconds);
    if (keys.length > 64) {
      for (const oldKey of keys.slice(0, keys.length - 64)) {
        if (oldKey !== id) delete this.data.grantSeconds[oldKey];
      }
    }
    this.dirtyUsageTicks += 1;
    if (flush || (this.dirtyUsageTicks >= 5 && Date.now() - this.lastVaultFlushAt >= 5000)) {
      this.dirtyUsageTicks = 0;
      this.save();
    }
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

  public setVerifiedGoalExpectationCredentials(credentials: GoalExpectationCredential[]): void {
    const bounded: GoalExpectationCredential[] = [];
    let targetCount = 0;
    for (const cred of Array.isArray(credentials) ? credentials : []) {
      if (!cred || typeof cred.id !== 'string' || typeof cred.goalId !== 'string' || typeof cred.token !== 'string') {
        continue;
      }
      if (bounded.length >= GOAL_ALLOWANCE_MAX_GRANTS) break;
      if (bounded.some((existing) => existing.id === cred.id)) continue;
      const apps = Array.isArray(cred.apps) ? cred.apps.filter((app) => typeof app === 'string') : [];
      const domains = Array.isArray(cred.domains) ? cred.domains.filter((domain) => typeof domain === 'string') : [];
      const targets = apps.length + domains.length;
      if (targetCount + targets > GOAL_ALLOWANCE_MAX_TARGETS) continue;
      targetCount += targets;
      bounded.push({
        id: cred.id,
        goalId: cred.goalId,
        apps,
        domains,
        token: cred.token,
        signature: typeof cred.signature === 'string' ? cred.signature : '',
      });
    }
    this.data.goalExpectationCredentials = bounded;
    this.save();
  }

  public clearGoalExpectationCredentials(): void {
    this.data.goalExpectationCredentials = [];
    this.save();
  }

  public setVerifiedBonusGrant(grant: BonusGrant | null): void {
    this.data.bonusGrant = grant;
    this.save();
  }

  public applyLocalRevoke(scope: string, issuedSec: number, token = ''): boolean {
    if (issuedSec < (this.data.lastRevokeEpoch || 0)) return false;
    const digest = token ? sha256Hex(token) : `${scope}:${issuedSec}`;
    if (this.appliedRevokeDigests.has(digest)) return false;
    if (issuedSec === (this.data.lastRevokeEpoch || 0) && !token) return false;
    this.appliedRevokeDigests.add(digest);
    if (this.appliedRevokeDigests.size > 128) {
      const oldest = this.appliedRevokeDigests.values().next().value;
      if (oldest) this.appliedRevokeDigests.delete(oldest);
    }
    this.data.lastRevokeEpoch = issuedSec;
    if (scope === 'all' || scope === 'temp') {
      this.data.tempGrants = [];
    } else if (scope.startsWith('id:')) {
      const targetId = scope.slice(3);
      this.data.tempGrants = (this.data.tempGrants || []).filter((g) => g.id !== targetId);
    }
    if (token && (scope === 'all' || scope.startsWith('id:'))) {
      this.data.pendingGoalRevokes = [...new Set([...this.data.pendingGoalRevokes, digest])].slice(-256);
    }
    if (scope === 'all') {
      this.data.goalExpectationCredentials = [];
    } else if (scope.startsWith('id:')) {
      const targetId = scope.slice(3);
      this.data.goalExpectationCredentials = (this.data.goalExpectationCredentials || []).filter(
        (cred) => cred.id !== targetId,
      );
    }
    if (scope === 'all' || scope === 'bonus') {
      this.data.bonusGrant = null;
    }
    if (scope === 'all') {
      this.data.emergency = {
        phase: 'idle',
        requestId: '',
        startedAt: 0,
        waitEndsAt: 0,
        releaseEndsAt: 0,
        reason: '',
        decidedBy: 'guardian',
      };
    }
    this.save();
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
    if (this.dirtyUsageTicks >= 15 && Date.now() - this.lastVaultFlushAt >= 5000) {
      this.dirtyUsageTicks = 0;
      this.save();
    }
  }
}
