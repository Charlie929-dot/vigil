import crypto from 'node:crypto';
import { notesPayload } from '../electron/notesPayload.cjs';

const CANONICAL_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const P256_ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const P256_HALF_ORDER = P256_ORDER >> 1n;

export function buildUpdateManifestPayload(version, sha256) {
  if (typeof version !== 'string' || !/^\d{1,9}\.\d{1,9}\.\d{1,9}(?:-nightly\.\d{1,12})?$/.test(version)) {
    throw new Error('Invalid update manifest version');
  }
  if (!sha256 || typeof sha256 !== 'object' || Array.isArray(sha256)) {
    throw new Error('Invalid update manifest sha256 map');
  }
  const names = Object.keys(sha256).sort();
  if (names.length === 0) throw new Error('Empty update manifest sha256 map');
  const entries = names.map((name) => {
    const hash = String(sha256[name] || '').toLowerCase();
    if (!/^[A-Za-z0-9._-]+$/.test(name) || !/^[a-f0-9]{64}$/.test(hash)) {
      throw new Error(`Invalid update manifest entry: ${name}`);
    }
    return `${name}=${hash}`;
  });
  return ['vigil-update-v1', version, ...entries].join('\n');
}

export function normalizeSignatureLowS(p1363) {
  if (!Buffer.isBuffer(p1363) || p1363.length !== 64) throw new Error('Invalid P1363 signature');
  const r = BigInt(`0x${p1363.subarray(0, 32).toString('hex')}`);
  let s = BigInt(`0x${p1363.subarray(32).toString('hex')}`);
  if (r <= 0n || r >= P256_ORDER || s <= 0n || s >= P256_ORDER) throw new Error('Invalid ECDSA signature values');
  if (s > P256_HALF_ORDER) s = P256_ORDER - s;
  return Buffer.from(r.toString(16).padStart(64, '0') + s.toString(16).padStart(64, '0'), 'hex');
}

export function signUpdateManifest(privateKeyPem, version, sha256) {
  return signPayload(privateKeyPem, buildUpdateManifestPayload(version, sha256));
}

export function signReleaseNotes(privateKeyPem, version, sha256, notes) {
  return signPayload(privateKeyPem, notesPayload(buildUpdateManifestPayload(version, sha256), notes));
}

export function signPayload(privateKeyPem, payload) {
  const key = crypto.createPrivateKey(privateKeyPem);
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new Error('Update signing key must be an ECDSA P-256 private key');
  }
  const sig = crypto.sign('sha256', Buffer.from(payload, 'utf8'), { key, dsaEncoding: 'ieee-p1363' });
  const normalized = normalizeSignatureLowS(sig);
  if (!CANONICAL_BASE64_RE.test(normalized.toString('base64'))) throw new Error('Invalid signature encoding');
  return normalized.toString('base64');
}
