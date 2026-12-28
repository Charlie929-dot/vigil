import {
  decodeBonusGrant,
  decodeGoalExpectationCredential,
  decodeGroupGrant,
  decodeRevokeToken,
  decodeTempGrant,
  extractHostname,
  isLocalAddressHost,
  isValidDomainHost,
  isValidGrantApp,
  normalizeProcessName,
  normalizeReason,
} from './policy.mjs';
import { cleanExpectedApps, cleanExpectedDomains } from './goal-expectation.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  GOAL_ALLOWANCE_TOKEN_MAX_LENGTH,
  GOAL_ID_MAX_LENGTH,
  GUARDIAN_TEMP_MAX_MINUTES,
} from './limits.js';

export function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export function computePublicKeyFingerprint(publicKey) {
  const keyObj = typeof publicKey === 'string' ? crypto.createPublicKey(publicKey) : publicKey;
  const spki = keyObj.export({ type: 'spki', format: 'der' });
  return crypto.createHash('sha256').update(spki).digest('hex');
}

export function publicKeyPemToSpkiBase64(publicKeyPem) {
  const keyObj = crypto.createPublicKey(publicKeyPem);
  const spki = keyObj.export({ type: 'spki', format: 'der' });
  return Buffer.from(spki).toString('base64');
}

export function assertEcdsaP256PublicKey(publicKey) {
  const keyObj = typeof publicKey === 'string' ? crypto.createPublicKey(publicKey) : publicKey;
  if (keyObj.asymmetricKeyType !== 'ec' || keyObj.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new Error('Expected ECDSA P-256 public key');
  }
  return keyObj;
}

export function spkiBase64ToPublicKeyPem(spkiBase64) {
  const der = Buffer.from(String(spkiBase64 || '').trim(), 'base64');
  if (der.length < 64 || der.length > 512) {
    throw new Error('Invalid SPKI DER length');
  }
  const keyObj = assertEcdsaP256PublicKey(crypto.createPublicKey({ key: der, format: 'der', type: 'spki' }));
  return keyObj.export({ type: 'spki', format: 'pem' }).toString().trim();
}

export function formatFingerprint(hex) {
  return String(hex || '')
    .slice(0, 32)
    .toUpperCase()
    .replace(/(.{4})/g, '$1 ')
    .trim();
}

export function ensureKeyPairIdentity(keysDir) {
  const privPath = path.join(keysDir, 'private.pem');
  const pubPath = path.join(keysDir, 'public.pem');

  fs.mkdirSync(keysDir, { recursive: true });

  let privatePem;
  let publicPem;

  if (fs.existsSync(privPath) && fs.existsSync(pubPath)) {
    privatePem = fs.readFileSync(privPath, 'utf8');
    publicPem = fs.readFileSync(pubPath, 'utf8');
  } else {
    const pair = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    privatePem = pair.privateKey;
    publicPem = pair.publicKey;
    fs.writeFileSync(privPath, privatePem, { encoding: 'utf8', mode: 0o600 });
    fs.writeFileSync(pubPath, publicPem, { encoding: 'utf8' });
  }

  const privateKey = crypto.createPrivateKey(privatePem);
  const publicKey = crypto.createPublicKey(publicPem);
  const fingerprint = computePublicKeyFingerprint(publicKey);

  return {
    privateKey,
    publicKey,
    publicKeyPem: publicPem.trim(),
    fingerprint,
  };
}

export function ensureServerIdentity(dataDir) {
  return ensureKeyPairIdentity(path.join(dataDir, 'keys'));
}

/**
 * Sign text using ECDSA P-256 + SHA-256 in IEEE P1363 format (64-byte raw r||s),
 * matching Web Crypto `crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, ...)` across browsers & Electron.
 */
const P256_ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const P256_HALF_ORDER = P256_ORDER >> 1n;
const CANONICAL_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/**
 * Accept only canonical 64-byte IEEE P1363 P-256 signatures in strict Base64 and
 * normalize to low-S so equivalent encodings (high-S, padding/whitespace variants)
 * collapse to one canonical token.
 */
export function normalizeEcdsaSignatureBase64(signatureBase64) {
  if (typeof signatureBase64 !== 'string' || signatureBase64.length !== 88 ||
      !CANONICAL_BASE64_RE.test(signatureBase64)) return null;
  const raw = Buffer.from(signatureBase64, 'base64');
  if (raw.length !== 64 || raw.toString('base64') !== signatureBase64) return null;
  const r = BigInt(`0x${raw.subarray(0, 32).toString('hex')}`);
  let s = BigInt(`0x${raw.subarray(32).toString('hex')}`);
  if (r <= 0n || r >= P256_ORDER || s <= 0n || s >= P256_ORDER) return null;
  if (s > P256_HALF_ORDER) s = P256_ORDER - s;
  const normalized = Buffer.from(
    r.toString(16).padStart(64, '0') + s.toString(16).padStart(64, '0'),
    'hex',
  );
  return { buffer: normalized, base64: normalized.toString('base64') };
}

export function signText(privateKey, text) {
  const keyObj = typeof privateKey === 'string' ? crypto.createPrivateKey(privateKey) : privateKey;
  const sig = crypto.sign('sha256', Buffer.from(text, 'utf8'), {
    key: keyObj,
    dsaEncoding: 'ieee-p1363',
  });
  const normalized = normalizeEcdsaSignatureBase64(sig.toString('base64'));
  if (!normalized) throw new Error('Invalid generated ECDSA signature');
  return normalized.base64;
}

export function verifyText(publicKey, text, signatureBase64) {
  try {
    const keyObj = typeof publicKey === 'string' ? crypto.createPublicKey(publicKey) : publicKey;
    const normalized = normalizeEcdsaSignatureBase64(signatureBase64);
    if (!normalized) return false;
    return crypto.verify(
      'sha256',
      Buffer.from(text, 'utf8'),
      { key: keyObj, dsaEncoding: 'ieee-p1363' },
      normalized.buffer,
    );
  } catch {
    return false;
  }
}

export function signPolicyEnvelope(identity, policy, revision) {
  const payload = JSON.stringify({
    revision,
    policy,
  });
  const digest = sha256Hex(payload);
  const signature = signText(identity.privateKey, payload);
  return {
    payload,
    digest,
    signature,
    fingerprint: identity.fingerprint,
    signedAt: Date.now(),
    revision,
    verified: true,
  };
}

export function verifyPolicyEnvelope(publicKeyPem, envelope) {
  if (!publicKeyPem || !envelope?.payload || !envelope?.signature) {
    return { ok: false, error: 'Missing policy envelope or public key' };
  }
  const computedDigest = sha256Hex(envelope.payload);
  if (envelope.digest && envelope.digest !== computedDigest) {
    return { ok: false, error: 'Policy envelope digest mismatch' };
  }
  if (!verifyText(publicKeyPem, envelope.payload, envelope.signature)) {
    return { ok: false, error: 'Policy envelope signature invalid' };
  }
  try {
    const decoded = JSON.parse(envelope.payload);
    if (!decoded || typeof decoded.revision !== 'number' || !decoded.policy) {
      return { ok: false, error: 'Malformed policy envelope payload' };
    }
    return {
      ok: true,
      revision: decoded.revision,
      policy: decoded.policy,
      digest: computedDigest,
    };
  } catch {
    return { ok: false, error: 'Invalid policy envelope JSON' };
  }
}

// group1 keeps its original signed expiry. Newly issued group2 tokens bind a spend ID instead.
export function signGroupGrant(identity, { configDigest, groupId, extraMinutes, allowOutsideHours }) {
  const nonce = crypto.randomBytes(16).toString('hex');
  const canonical = `group2:${configDigest}:${groupId}:${extraMinutes}:${Date.now()}:${allowOutsideHours ? 1 : 0}:${nonce}`;
  const token = `${canonical}:${signText(identity.privateKey, canonical)}`;
  const result = verifyGroupGrantToken(identity.publicKeyPem, token, configDigest);
  if (!result.ok) throw new Error(result.error);
  return result.grant;
}

export function verifyGroupGrantToken(publicKeyPem, token, expectedPolicyDigest, nowMs = Date.now()) {
  const grant = decodeGroupGrant(token, expectedPolicyDigest,
    (payload, sig) => verifyText(publicKeyPem, payload, sig), nowMs);
  return grant ? { ok: true, grant } : { ok: false, error: 'Invalid, expired or mismatched group grant' };
}

/**
 * Signed scoped temporary grant (absorbed from AgentLock TempGrants):
 * temp1:<id>:<domain|app>:<targets_csv>:<expirySec>:<sig>
 * temp1:<id>:<domain|app>:<targets_csv>:<expirySec>:curfew:<sig> (when bypassCurfew=true)
 * @param {any} identity
 * @param {{ kind: 'domain' | 'app'; targets: string[]; minutes?: number; bypassCurfew?: boolean }} opts
 * @returns {import('../src/types').TempGrant}
 */
export function signTempGrant(identity, { kind, targets, minutes = 30, bypassCurfew = false }) {
  const bad = (msg) => Object.assign(new Error(msg), { statusCode: 400 });
  if (kind !== 'domain' && kind !== 'app') {
    throw bad('Temp grant kind must be "domain" or "app"');
  }
  const rawMins = Number(minutes ?? 30);
  if (!Number.isFinite(rawMins)) {
    throw bad('Invalid temp grant minutes');
  }
  const mins = Math.max(1, Math.min(GUARDIAN_TEMP_MAX_MINUTES, Math.round(rawMins)));
  const cleanTargets = [];
  for (const raw of Array.isArray(targets) ? targets : []) {
    const rawStr = String(raw || '');
    if (kind === 'app' && !isValidGrantApp(rawStr)) {
      throw bad(`Invalid app target: ${raw}`);
    }
    const val = kind === 'domain'
      ? (extractHostname(rawStr) || rawStr.trim().replace(/^\.+|\.+$/g, '').toLowerCase())
      : normalizeProcessName(rawStr);
    const ok = kind === 'domain' ? isValidDomainHost(val) : isValidGrantApp(val);
    if (!ok) throw bad(`Invalid ${kind} target: ${raw}`);
    if (!cleanTargets.includes(val)) cleanTargets.push(val);
  }
  if (!cleanTargets.length || cleanTargets.length > 32) {
    throw bad('Provide 1-32 valid targets');
  }
  const id = crypto.randomBytes(6).toString('hex');
  const expSec = Math.floor((Date.now() + mins * 60_000) / 1000);
  const allowCurfew = Boolean(bypassCurfew);
  const canonical = allowCurfew
    ? `temp1:${id}:${kind}:${cleanTargets.join(',')}:${expSec}:curfew`
    : `temp1:${id}:${kind}:${cleanTargets.join(',')}:${expSec}`;
  const token = `${canonical}:${signText(identity.privateKey, canonical)}`;
  const verified = verifyTempGrantToken(identity.publicKeyPem, token);
  if (!verified.ok || !verified.grant) throw new Error(verified.error || 'Failed to verify temp grant');
  return verified.grant;
}

export function verifyTempGrantToken(publicKeyPem, token, nowMs = Date.now()) {
  const grant = decodeTempGrant(token, (payload, sig) => verifyText(publicKeyPem, payload, sig), nowMs);
  return grant ? { ok: true, grant } : { ok: false, error: 'Invalid or expired temp grant token' };
}

/**
 * Signed goal expectation credential shared by server snapshot verification and desktop enforcement:
 * goal1:<base64url(JSON [id, goalId, apps, domains])>:<sig>
 * Reuses the guardian temp-grant signing identity; no expiry.
 * @param {any} identity
 * @param {{ goalId: string; apps?: string[] | null; domains?: string[] | null }} opts
 * @returns {import('../src/types').GoalExpectationCredential}
 */
export function signGoalExpectationCredential(identity, { goalId, apps, domains } = {}) {
  const bad = (msg) => Object.assign(new Error(msg), { statusCode: 400 });
  const cleanGoalId = typeof goalId === 'string' ? goalId : '';
  if (!cleanGoalId || cleanGoalId.length > GOAL_ID_MAX_LENGTH || !/^[A-Za-z0-9:_-]+$/.test(cleanGoalId)) {
    throw bad('无效的目标编号');
  }
  const cleanApps = cleanExpectedApps(apps ?? []) ?? [];
  const cleanDomains = cleanExpectedDomains(domains ?? []) ?? [];
  if (!cleanApps.length && !cleanDomains.length) {
    throw bad('预期凭据至少需要一个预期应用或网站');
  }
  if (cleanDomains.some(isLocalAddressHost)) {
    throw bad('预期凭据包含不可放行的本机地址');
  }
  const id = crypto.randomBytes(6).toString('hex');
  const encoded = Buffer.from(JSON.stringify([id, cleanGoalId, cleanApps, cleanDomains]), 'utf8').toString('base64url');
  const canonical = `goal1:${encoded}`;
  const signature = signText(identity.privateKey, canonical);
  const token = `${canonical}:${signature}`;
  if (token.length > GOAL_ALLOWANCE_TOKEN_MAX_LENGTH) {
    throw bad('预期凭据令牌超出长度上限');
  }
  const verified = verifyGoalExpectationCredentialToken(identity.publicKeyPem, token);
  if (!verified.ok) throw new Error(verified.error || 'Failed to verify goal expectation credential');
  return verified.credential;
}

export function verifyGoalExpectationCredentialToken(publicKeyPem, token) {
  const credential = decodeGoalExpectationCredential(token, (payload, sig) => verifyText(publicKeyPem, payload, sig));
  return credential
    ? { ok: true, credential }
    : { ok: false, error: 'Invalid goal expectation credential token' };
}

/**
 * Signed metered shared-pool bonus grant with earned reason (absorbed from AgentLock grant2):
 * bonus1:<id>:<extraMinutes>:<issuedMs>:<reason_b64>:<sig>
 */
export function signBonusGrant(identity, { extraMinutes, reason = '' }) {
  const rawMins = Number(extraMinutes ?? 30);
  if (!Number.isFinite(rawMins) || rawMins <= 0) {
    throw Object.assign(new Error('Invalid bonus grant minutes'), { statusCode: 400 });
  }
  const mins = Math.max(1, Math.min(1440, Math.round(rawMins)));
  const cleanReason = normalizeReason(reason);
  const reasonB64 = cleanReason ? Buffer.from(cleanReason, 'utf8').toString('base64') : '';
  const id = crypto.randomBytes(6).toString('hex');
  const canonical = `bonus1:${id}:${mins}:${Date.now()}:${reasonB64}`;
  const token = `${canonical}:${signText(identity.privateKey, canonical)}`;
  const verified = verifyBonusGrantToken(identity.publicKeyPem, token);
  if (!verified.ok) throw new Error(verified.error);
  return verified.grant;
}

export function verifyBonusGrantToken(publicKeyPem, token) {
  const grant = decodeBonusGrant(token, (payload, sig) => verifyText(publicKeyPem, payload, sig));
  return grant ? { ok: true, grant } : { ok: false, error: 'Invalid bonus grant token' };
}

/**
 * Signed scoped revocation token (absorbed from AgentLock revoke1):
 * revoke1:<all|temp|groups|bonus>:<issuedSec>:<sig>
 * revoke1:id:<grantId>:<issuedSec>:<sig>
 */
export function signRevokeToken(identity, scope = 'all') {
  const clean = String(scope || 'all').trim();
  const valid = ['all', 'temp', 'groups', 'bonus'].includes(clean)
    || /^id:[A-Za-z0-9_-]{4,48}$/.test(clean);
  if (!valid) throw Object.assign(new Error(`Invalid revoke scope: ${clean}`), { statusCode: 400 });
  const issuedSec = Math.floor(Date.now() / 1000);
  const canonical = `revoke1:${clean}:${issuedSec}`;
  return `${canonical}:${signText(identity.privateKey, canonical)}`;
}

export function verifyRevokeToken(publicKeyPem, token) {
  const decoded = decodeRevokeToken(token, (payload, sig) => verifyText(publicKeyPem, payload, sig));
  return decoded ? { ok: true, ...decoded } : { ok: false, error: 'Invalid revoke token' };
}

import { decodeEmergency, emergencyTarget, specificEmergencyTarget } from './policy.js';

export function signEmergencyVerdict(identity, { requestId, target, decision, releaseEndsAtSec, at = Date.now() }) {
  if (!/^[A-Za-z0-9_-]{4,48}$/.test(requestId) || !target || target !== emergencyTarget(target) ||
      !['receive', 'approve', 'deny'].includes(decision)) throw Error('无效的应急申请编号、目标或决定');
  const end = decision === 'approve' ? releaseEndsAtSec * 1000 : 0;
  const canonical = ['emergency2',requestId,target,decision,at,end].join(':');
  return canonical + ':' + signText(identity.privateKey, canonical);
}

export function verifyEmergencyVerdictToken(publicKeyPem, token, expectedRequestId, nowMs = Date.now()) {
  const verified = decodeEmergency(token, expectedRequestId, (body,sig) => verifyText(publicKeyPem,body,sig), nowMs);
  return verified ? {ok:true,...verified} : {ok:false,error:'应急签名、时间或编号无效'};
}

/**
 * Signed timed pass tokens:
 * curfew1:<expiresAtSec>:<sigB64>
 * quit1:<expiresAtSec>:<sigB64>
 */
export function signTimedToken(identity, prefix, expiresAtSec) {
  const endSec = Math.floor(Number(expiresAtSec));
  const canonical = `${prefix}:${endSec}`;
  return `${canonical}:${signText(identity.privateKey, canonical)}`;
}

export function verifyTimedToken(publicKeyPem, prefix, token, nowMs = Date.now()) {
  if (!publicKeyPem || typeof token !== 'string' || token.length > 1024) {
    return { ok: false, error: 'Invalid timed token' };
  }
  const parts = token.trim().split(':');
  if (parts.length !== 3 || parts[0] !== prefix || !/^[1-9]\d{0,11}$/.test(parts[1])) {
    return { ok: false, error: 'Invalid timed token format' };
  }
  const endSec = Number(parts[1]);
  if (!Number.isSafeInteger(endSec) || endSec * 1000 <= nowMs) {
    return { ok: false, error: 'Token expired' };
  }
  const canonical = `${parts[0]}:${parts[1]}`;
  const normalized = normalizeEcdsaSignatureBase64(parts[2]);
  if (!normalized || !verifyText(publicKeyPem, canonical, normalized.base64)) {
    return { ok: false, error: 'Token signature invalid' };
  }
  return { ok: true, expiresAt: endSec * 1000, token: `${canonical}:${normalized.base64}` };
}

export const MAX_QUIT_PASS_MINUTES = 30;

export function signQuitPass(identity, minutes = 10) {
  const raw = Number(minutes ?? 10);
  const mins = Number.isFinite(raw) ? Math.max(1, Math.min(MAX_QUIT_PASS_MINUTES, Math.round(raw))) : 10;
  return signTimedToken(identity, 'quit1', Math.floor((Date.now() + mins * 60_000) / 1000));
}

export function verifyQuitPassToken(publicKeyPem, token, nowMs = Date.now()) {
  const res = verifyTimedToken(publicKeyPem, 'quit1', token, nowMs);
  if (!res.ok) return res;
  if (res.expiresAt > nowMs + (MAX_QUIT_PASS_MINUTES + 1) * 60_000) {
    return { ok: false, error: 'Quit pass validity window out of bounds' };
  }
  return res;
}

export function createPairingCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(6);
  let out = '';
  for (let i = 0; i < 6; i++) {
    if (i === 3) out += '-';
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

export function randomToken(byteLen = 24) {
  return crypto.randomBytes(byteLen).toString('hex');
}

/**
 * 72h Key Recovery Challenge bound to active authority fingerprint (absorbed from Recovery.cs):
 * <challengeId>:<currentFingerprint>
 */
export function createRecoveryChallenge(currentFingerprint = '') {
  const id = crypto.randomBytes(12).toString('hex');
  return currentFingerprint ? `${id}:${currentFingerprint}` : `vigil-chal1:${Math.floor(Date.now() / 1000)}:${id}`;
}

/**
 * Create a real ECDSA P-256 self-signed handover package proving possession of candidateKey.
 * Format: handover1:<challengeId>:<currentFingerprint>:<candidateSpkiBase64>:<sigByCandidateB64>
 */
export function createSignedHandoverPackage(challenge, candidateIdentity) {
  const parts = String(challenge || '').trim().split(':');
  if (parts.length !== 2 || !parts[0] || !/^[a-f0-9]{64}$/i.test(parts[1])) {
    throw new Error('Challenge must be <id>:<64-hex-fingerprint>');
  }
  const spkiB64 = publicKeyPemToSpkiBase64(candidateIdentity.publicKeyPem);
  const body = `handover1:${parts[0]}:${parts[1].toLowerCase()}:${spkiB64}`;
  const sig = signText(candidateIdentity.privateKey, body);
  return {
    packageText: `${body}:${sig}`,
    fingerprint: candidateIdentity.fingerprint,
    publicKeyPem: candidateIdentity.publicKeyPem,
  };
}

/**
 * Verify a real ECDSA P-256 self-signed handover package (5 fields).
 */
export function verifyHandoverPackage(pkgText, expectedChallenge, currentFingerprint = '') {
  const trimmed = String(pkgText || '').trim();
  if (!trimmed || trimmed.length > 2048) return null;
  const parts = trimmed.split(':');
  if (parts.length !== 5 || parts[0] !== 'handover1') return null;

  const [, chalId, chalFp, spkiB64, sigB64] = parts;
  const challengeFromPkg = `${chalId}:${chalFp}`;
  if (expectedChallenge && challengeFromPkg !== expectedChallenge) return null;
  try {
    const candidatePem = spkiBase64ToPublicKeyPem(spkiB64);
    const candidateFp = computePublicKeyFingerprint(candidatePem);
    if (currentFingerprint && candidateFp === currentFingerprint.toLowerCase()) return null;
    const body = parts.slice(0, 4).join(':');
    if (!verifyText(candidatePem, body, sigB64)) return null;
    return {
      fingerprint: candidateFp,
      publicKeyPem: candidatePem,
      challenge: challengeFromPkg,
      cryptographicallyVerified: true,
    };
  } catch {
    return null;
  }
}

export function signRecoveryVeto(currentIdentity, challenge, candidateFingerprint) {
  const body = `veto1:${challenge}:${String(candidateFingerprint || '').toLowerCase()}`;
  const sig = signText(currentIdentity.privateKey, body);
  return `${body}:${sig}`;
}

export function verifyRecoveryVeto(currentPublicKeyPem, vetoToken, expectedChallenge, expectedCandidateFingerprint) {
  if (!currentPublicKeyPem || typeof vetoToken !== 'string' || vetoToken.length > 2048) return false;
  const expectedBody = `veto1:${expectedChallenge}:${String(expectedCandidateFingerprint || '').toLowerCase()}`;
  if (!vetoToken.startsWith(`${expectedBody}:`)) return false;
  const sig = vetoToken.slice(expectedBody.length + 1);
  return verifyText(currentPublicKeyPem, expectedBody, sig);
}

export function signDiscipline(identity, { digest, target = '', minutes = 15, revoke = '' }) {
  if (!digest || typeof digest !== 'string' || digest.includes(':') ||
      typeof target !== 'string' || target !== specificEmergencyTarget(target) ||
      !Number.isInteger(minutes) || minutes < 1 || minutes > 15 ||
      typeof revoke !== 'string' || (revoke && !/^SELF-[a-f0-9-]{36}$/.test(revoke)))
    throw Error('无效的自律预授权');
  const body = ['discipline1',Date.now(),digest,target,minutes,revoke].join(':');
  return body + ':' + signText(identity.privateKey,body);
}
