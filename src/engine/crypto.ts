import type { BonusGrant, GroupGrant, TempGrant } from '../types';
import { decodeBonusGrant, decodeGroupGrant, decodeTempGrant } from './policy';

export interface GuardianIdentity {
  keyPair: CryptoKeyPair;
  publicKeyPem: string;
  fingerprint: string; // 64-char hex SHA-256
  createdAt: number;
}

export interface SignedPactEnvelope {
  payload: string;
  digest: string;
  signature: string; // base64 ECDSA-P256-SHA256 (IEEE P1363)
  fingerprint: string;
  signedAt: number;
  verified: boolean;
}

const encoder = new TextEncoder();

function bufferToHex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function bufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function sha256Hex(text: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', encoder.encode(text));
  return bufferToHex(hash);
}

export function formatFingerprint(hex: string): string {
  return hex
    .slice(0, 32)
    .toUpperCase()
    .replace(/(.{4})/g, '$1 ')
    .trim();
}

export async function generateGuardianIdentity(): Promise<GuardianIdentity> {
  const keyPair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  );
  const spki = await crypto.subtle.exportKey('spki', keyPair.publicKey);
  const b64 = bufferToBase64(spki);
  const lines = b64.match(/.{1,64}/g) ?? [b64];
  const publicKeyPem = `-----BEGIN PUBLIC KEY-----\n${lines.join('\n')}\n-----END PUBLIC KEY-----`;
  const fpHash = await crypto.subtle.digest('SHA-256', spki);
  return {
    keyPair,
    publicKeyPem,
    fingerprint: bufferToHex(fpHash),
    createdAt: Date.now(),
  };
}

export async function importPublicKeyPem(pem: string): Promise<CryptoKey> {
  const clean = pem
    .replace(/-----BEGIN PUBLIC KEY-----/g, '')
    .replace(/-----END PUBLIC KEY-----/g, '')
    .replace(/\s+/g, '');
  const derBytes = base64ToBytes(clean);
  const derBuf = derBytes.buffer.slice(
    derBytes.byteOffset,
    derBytes.byteOffset + derBytes.byteLength,
  ) as ArrayBuffer;
  return crypto.subtle.importKey(
    'spki',
    derBuf,
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['verify'],
  );
}

export async function verifyServerEnvelope(
  publicKeyPem: string,
  payload: string,
  signatureBase64: string,
): Promise<boolean> {
  try {
    const key = await importPublicKeyPem(publicKeyPem);
    return await verifyPayload(key, payload, signatureBase64);
  } catch {
    return false;
  }
}

export async function signPayload(
  identity: GuardianIdentity,
  payload: string,
): Promise<SignedPactEnvelope> {
  const data = encoder.encode(payload);
  const sigBuf = await crypto.subtle.sign(
    { name: 'ECDSA', hash: { name: 'SHA-256' } },
    identity.keyPair.privateKey,
    data,
  );
  const digest = await sha256Hex(payload);
  const signature = bufferToBase64(sigBuf);
  const verified = await verifyPayload(identity.keyPair.publicKey, payload, signature);
  return {
    payload,
    digest,
    signature,
    fingerprint: identity.fingerprint,
    signedAt: Date.now(),
    verified,
  };
}

export async function verifyPayload(
  publicKey: CryptoKey,
  payload: string,
  signatureBase64: string,
): Promise<boolean> {
  try {
    const sigBytes = base64ToBytes(signatureBase64);
    const sigBuffer = sigBytes.buffer.slice(
      sigBytes.byteOffset,
      sigBytes.byteOffset + sigBytes.byteLength,
    ) as ArrayBuffer;
    return await crypto.subtle.verify(
      { name: 'ECDSA', hash: { name: 'SHA-256' } },
      publicKey,
      sigBuffer,
      encoder.encode(payload),
    );
  } catch {
    return false;
  }
}

export function createRecoveryChallenge(currentFingerprint = ''): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  const nonce = bufferToHex(bytes.buffer);
  return currentFingerprint
    ? `${nonce}:${currentFingerprint.toLowerCase()}`
    : `vigil-chal1:${Math.floor(Date.now() / 1000)}:${nonce}`;
}

export async function generateHandoverPackage(
  challenge: string,
): Promise<{ packageText: string; candidateFingerprint: string }> {
  const candidate = await generateGuardianIdentity();
  const chalParts = challenge.trim().split(':');
  if (chalParts.length === 2 && chalParts[0] && /^[a-f0-9]{64}$/i.test(chalParts[1])) {
    const spkiBuf = await crypto.subtle.exportKey('spki', candidate.keyPair.publicKey);
    const spkiB64 = bufferToBase64(spkiBuf);
    const body = `handover1:${chalParts[0]}:${chalParts[1].toLowerCase()}:${spkiB64}`;
    const sigBuf = await crypto.subtle.sign(
      { name: 'ECDSA', hash: { name: 'SHA-256' } },
      candidate.keyPair.privateKey,
      encoder.encode(body),
    );
    const sigB64 = bufferToBase64(sigBuf);
    return {
      packageText: `${body}:${sigB64}`,
      candidateFingerprint: candidate.fingerprint,
    };
  }

  const sigBuf = await crypto.subtle.sign(
    { name: 'ECDSA', hash: { name: 'SHA-256' } },
    candidate.keyPair.privateKey,
    encoder.encode(`handover:${challenge}`),
  );
  const sigShort = bufferToBase64(sigBuf).slice(0, 44);
  const packageText = `handover1:${candidate.fingerprint}:${sigShort}`;
  return {
    packageText,
    candidateFingerprint: candidate.fingerprint,
  };
}

export async function verifyHandoverPackage(
  packageText: string,
  expectedChallenge = '',
  currentFingerprint = '',
  options: { allowLegacyPreview?: boolean } = {},
): Promise<{ fingerprint: string; verified: boolean } | null> {
  const trimmed = packageText.trim();
  const parts = trimmed.split(':');
  if (parts.length === 5 && parts[0] === 'handover1') {
    const [, chalId, chalFp, spkiB64, sigB64] = parts;
    const challengeFromPkg = `${chalId}:${chalFp}`;
    if (expectedChallenge && challengeFromPkg !== expectedChallenge) return null;
    try {
      const derBytes = base64ToBytes(spkiB64);
      const derBuf = derBytes.buffer.slice(
        derBytes.byteOffset,
        derBytes.byteOffset + derBytes.byteLength,
      ) as ArrayBuffer;
      const fpHash = await crypto.subtle.digest('SHA-256', derBuf);
      const candidateFp = bufferToHex(fpHash);
      if (currentFingerprint && candidateFp === currentFingerprint.toLowerCase()) return null;
      const pubKey = await crypto.subtle.importKey(
        'spki',
        derBuf,
        { name: 'ECDSA', namedCurve: 'P-256' },
        true,
        ['verify'],
      );
      const body = parts.slice(0, 4).join(':');
      const ok = await verifyPayload(pubKey, body, sigB64);
      if (!ok) return null;
      return { fingerprint: candidateFp, verified: true };
    } catch {
      return null;
    }
  }
  if (options.allowLegacyPreview) {
    const legacy = parseHandoverPackage(trimmed);
    if (legacy) return { fingerprint: legacy.fingerprint, verified: false };
  }
  return null;
}

export async function verifyTimedTokenWeb(
  publicKeyPem: string,
  prefix: 'curfew1' | 'unlock1',
  token: string,
  nowMs = Date.now(),
): Promise<number> {
  if (!publicKeyPem || typeof token !== 'string' || token.length > 1024) return 0;
  const parts = token.trim().split(':');
  if (parts.length !== 3 || parts[0] !== prefix) return 0;
  const endSec = Number(parts[1]);
  if (!Number.isInteger(endSec) || endSec * 1000 <= nowMs) return 0;
  const canonical = `${parts[0]}:${parts[1]}`;
  const ok = await verifyServerEnvelope(publicKeyPem, canonical, parts[2]);
  return ok ? endSec * 1000 : 0;
}

export async function verifyGroupGrantWeb(
  publicKeyPem: string,
  grantOrToken: GroupGrant | string | null | undefined,
  expectedPolicyDigest: string,
  nowMs = Date.now(),
): Promise<GroupGrant | null> {
  const token = typeof grantOrToken === 'string' ? grantOrToken : grantOrToken?.token;
  if (!publicKeyPem || typeof token !== 'string' || !token.trim() || !expectedPolicyDigest) {
    return null;
  }
  let captured: [string, string] | null = null;
  const decoded = decodeGroupGrant(
    token,
    expectedPolicyDigest,
    (payload, sig) => {
      captured = [payload, sig];
      return true;
    },
    nowMs,
  );
  if (!decoded || !captured) return null;
  const ok = await verifyServerEnvelope(publicKeyPem, captured[0], captured[1]);
  if (!ok) return null;
  if (typeof grantOrToken === 'object' && grantOrToken && typeof grantOrToken.usedSeconds === 'number') {
    decoded.usedSeconds = Math.max(0, grantOrToken.usedSeconds);
  }
  return decoded;
}

export async function verifyTempGrantWeb(
  publicKeyPem: string,
  token: string | null | undefined,
  nowMs = Date.now(),
): Promise<TempGrant | null> {
  if (!publicKeyPem || typeof token !== 'string' || !token.trim()) return null;
  let captured: [string, string] | null = null;
  const decoded = decodeTempGrant(
    token,
    (payload, sig) => {
      captured = [payload, sig];
      return true;
    },
    nowMs,
  );
  if (!decoded || !captured) return null;
  const ok = await verifyServerEnvelope(publicKeyPem, captured[0], captured[1]);
  return ok ? decoded : null;
}

export async function verifyBonusGrantWeb(
  publicKeyPem: string,
  grantOrToken: BonusGrant | string | null | undefined,
): Promise<BonusGrant | null> {
  const token = typeof grantOrToken === 'string' ? grantOrToken : grantOrToken?.token;
  if (!publicKeyPem || typeof token !== 'string' || !token.trim()) return null;
  let captured: [string, string] | null = null;
  const decoded = decodeBonusGrant(token, (payload, sig) => {
    captured = [payload, sig];
    return true;
  });
  if (!decoded || !captured) return null;
  const ok = await verifyServerEnvelope(publicKeyPem, captured[0], captured[1]);
  if (!ok) return null;
  if (typeof grantOrToken === 'object' && grantOrToken && typeof grantOrToken.usedSeconds === 'number') {
    decoded.usedSeconds = Math.max(0, grantOrToken.usedSeconds);
  }
  return decoded;
}

export async function verifyEmergencyVerdictWeb(
  publicKeyPem: string,
  token: string,
  expectedRequestId = '',
  nowMs = Date.now(),
): Promise<{ requestId: string; decision: 'approve' | 'deny'; releaseEndsAt: number } | null> {
  if (!publicKeyPem || typeof token !== 'string' || token.length > 2048) return null;
  const parts = token.trim().split(':');
  if (parts.length !== 5 || parts[0] !== 'emergency1') return null;
  const [, reqId, decision, endStr, sigB64] = parts;
  if (expectedRequestId && reqId !== expectedRequestId) return null;
  if (decision !== 'approve' && decision !== 'deny') return null;
  const endSec = Number(endStr);
  const nowSec = Math.floor(nowMs / 1000);
  if (!Number.isInteger(endSec) || endSec <= 0) return null;
  if (decision === 'approve' && (endSec <= nowSec || endSec > nowSec + 3600)) return null;
  const canonical = parts.slice(0, 4).join(':');
  const ok = await verifyServerEnvelope(publicKeyPem, canonical, sigB64);
  if (!ok) return null;
  return {
    requestId: reqId,
    decision,
    releaseEndsAt: decision === 'approve' ? endSec * 1000 : nowMs,
  };
}

export function parseHandoverPackage(
  packageText: string,
): { fingerprint: string; proof: string } | null {
  const trimmed = packageText.trim();
  const parts = trimmed.split(':');
  if (parts.length !== 3 || parts[0] !== 'handover1') return null;
  if (!/^[a-f0-9]{64}$/i.test(parts[1]) || parts[2].length < 16) return null;
  return { fingerprint: parts[1].toLowerCase(), proof: parts[2] };
}
