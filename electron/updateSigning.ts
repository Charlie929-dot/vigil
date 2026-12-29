import crypto from 'node:crypto';
import { notesPayload } from './notesPayload.cjs';
import path from 'node:path';
import { execFile } from 'node:child_process';

/**
 * Pinned release manifest signing key (ECDSA P-256). The private key lives only
 * in the VIGIL_UPDATE_SIGNING_KEY GitHub secret and never ships with the app.
 */
export const UPDATE_SIGNING_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEdwFrsu1i4B89cwARMmaKBMVbTPkz
Wkr/CraozTQHUbQkFfBNPK9fxJ0CHfSp7CV+GZPl9rqhMLCIjtQ6LOAabw==
-----END PUBLIC KEY-----`;

/**
 * SHA-1 thumbprints of the expected Windows code-signing certificate(s).
 * Empty until a code-signing certificate is provisioned; when non-empty the
 * installer must carry a Valid Authenticode signature from one of these certs.
 */
export const EXPECTED_AUTHENTICODE_THUMBPRINTS: string[] = [];

const CANONICAL_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const P256_ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const P256_HALF_ORDER = P256_ORDER >> 1n;

export function buildUpdateManifestPayload(version: string, sha256: Record<string, string>): string {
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

export function verifyUpdateManifestSignature(
  publicKeyPem: string,
  version: string,
  sha256: Record<string, string>,
  signatureBase64: string,
): boolean {
  return verifySignature(publicKeyPem, () => buildUpdateManifestPayload(version, sha256), signatureBase64);
}

export function verifyReleaseNotes(
  publicKeyPem: string, version: string, sha256: Record<string, string>, notes: string, signature: string,
): boolean {
  return verifySignature(publicKeyPem, () => notesPayload(buildUpdateManifestPayload(version, sha256), notes), signature);
}

export function verifySignedPayload(
  publicKeyPem: string,
  payload: string,
  signatureBase64: string,
): boolean {
  return verifySignature(publicKeyPem, () => payload, signatureBase64);
}

function verifySignature(publicKeyPem: string, payload: () => string, signatureBase64: string): boolean {
  try {
    if (!publicKeyPem || typeof signatureBase64 !== 'string') return false;
    const sig = normalizeSignatureLowS(signatureBase64);
    if (!sig) return false;
    const key = crypto.createPublicKey(publicKeyPem);
    if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') return false;
    return crypto.verify(
      'sha256',
      Buffer.from(payload(), 'utf8'),
      { key, dsaEncoding: 'ieee-p1363' },
      sig,
    );
  } catch {
    return false;
  }
}

export function verifyInstallerAuthenticode(
  filePath: string,
  expectedThumbprints: string[] = EXPECTED_AUTHENTICODE_THUMBPRINTS,
): Promise<void> {
  const allowed = expectedThumbprints
    .map((t) => String(t || '').replace(/\s+/g, '').toUpperCase())
    .filter((t) => /^[0-9A-F]{40}$/.test(t));
  if (allowed.length === 0) return Promise.resolve();
  if (process.platform !== 'win32') {
    return Promise.reject(new Error('当前平台无法校验 Windows 安装包 Authenticode 签名'));
  }
  const escaped = filePath.replace(/'/g, "''");
  const script = [
    "$ErrorActionPreference='Stop'",
    `$sig=Get-AuthenticodeSignature -LiteralPath '${escaped}'`,
    "Write-Output ('STATUS:' + $sig.Status.ToString())",
    "if ($sig.SignerCertificate) { Write-Output ('THUMBPRINT:' + $sig.SignerCertificate.Thumbprint) }",
  ].join('; ');
  const powershell = path.join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  return new Promise((resolve, reject) => {
    execFile(
      powershell,
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script],
      { timeout: 20000, windowsHide: true, maxBuffer: 64 * 1024 },
      (error, stdout) => {
        if (error) {
          reject(new Error(`安装包 Authenticode 签名校验失败：${error.message}`));
          return;
        }
        const lines = String(stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        const status = lines.find((l) => l.startsWith('STATUS:'))?.slice(7) || '';
        const thumbprint = lines.find((l) => l.startsWith('THUMBPRINT:'))?.slice(11).replace(/\s+/g, '').toUpperCase() || '';
        if (status !== 'Valid') {
          reject(new Error(`安装包 Authenticode 签名无效（${status || 'unknown'}），已拒绝安装`));
          return;
        }
        if (!allowed.includes(thumbprint)) {
          reject(new Error('安装包签名证书与已固定的发布者指纹不匹配，已拒绝安装'));
          return;
        }
        resolve();
      },
    );
  });
}
