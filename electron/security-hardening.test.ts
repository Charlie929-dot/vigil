import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TrustStore } from './trustStore';
import { getTrayQuitPolicy } from './enforcer';
import { isAllowedAppUrl, resolveSafeDevUrl } from './securityHelpers';
import { assertOutboundUrl, isBlockedOutboundAddress } from './outboundGuard';
import {
  verifyInstallerAuthenticode,
  verifyUpdateManifestSignature,
  buildUpdateManifestPayload,
} from './updateSigning';

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir() },
  safeStorage: null,
  screen: {
    screenToDipRect: (_e: unknown, rect: Record<string, number>) => rect,
    getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 } }),
  },
}));

function makeSafeStorage(available = true) {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plain: string) => Buffer.from('ENC:' + Buffer.from(plain, 'utf8').toString('base64')),
    decryptString: (buf: Buffer) => {
      const text = buf.toString('utf8');
      if (!text.startsWith('ENC:')) throw new Error('bad ciphertext');
      return Buffer.from(text.slice(4), 'base64').toString('utf8');
    },
  };
}

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-electron-sec-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('H1 trust vault fail-closed behavior', () => {
  it('locks when a DPAPI marker exists but the vault is missing or replaced with plaintext', () => {
    const dir = tempDir();
    const vaultPath = path.join(dir, 'trust-vault.dat');
    const markerPath = `${vaultPath}.dpapi-enforced`;
    const storage = makeSafeStorage(true);
    const created = new TrustStore(vaultPath, storage);
    created.data.onboardingDone = true;
    created.save(true);
    expect(fs.readFileSync(vaultPath).subarray(0, 4).toString('ascii')).toBe('DPV1');
    expect(fs.existsSync(markerPath)).toBe(true);

    fs.unlinkSync(vaultPath);
    expect(new TrustStore(vaultPath, storage).isVaultLocked()).toBe(true);
    expect(new TrustStore(vaultPath, null).isVaultLocked()).toBe(true);

    fs.writeFileSync(vaultPath, JSON.stringify({ onboardingDone: false }));
    expect(new TrustStore(vaultPath, storage).isVaultLocked()).toBe(true);
    expect(new TrustStore(vaultPath, null).isVaultLocked()).toBe(true);

    fs.writeFileSync(vaultPath, Buffer.from('DPV1corrupted-ciphertext'));
    expect(new TrustStore(vaultPath, storage).isVaultLocked()).toBe(true);
  });

  it('refuses to pin authority or re-save plaintext once locked', () => {
    const dir = tempDir();
    const vaultPath = path.join(dir, 'trust-vault.dat');
    const markerPath = `${vaultPath}.dpapi-enforced`;
    const storage = makeSafeStorage(true);
    const seeded = new TrustStore(vaultPath, storage);
    seeded.data.onboardingDone = true;
    seeded.save(true);
    fs.writeFileSync(vaultPath, 'not-json');
    const locked = new TrustStore(vaultPath, storage);
    expect(locked.isVaultLocked()).toBe(true);
    expect(() => locked.pinAuthority(crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    }).publicKey)).toThrow(/锁定/);
    locked.save(true);
    expect(fs.readFileSync(vaultPath, 'utf8')).toBe('not-json');

    // Marker appearing after construct must not allow plaintext rewrite without DPAPI.
    const dir2 = tempDir();
    const vault2 = path.join(dir2, 'trust-vault.dat');
    const unlocked = new TrustStore(vault2, null);
    unlocked.data.onboardingDone = true;
    fs.writeFileSync(`${vault2}.dpapi-enforced`, 'DPV1\n');
    expect(() => unlocked.save(true)).toThrow(/锁定/);
  });

  it('fails closed on corrupt vaults without a marker and locks tray quit when authority exists without a snapshot', () => {
    const dir = tempDir();
    const vaultPath = path.join(dir, 'trust-vault.dat');
    fs.writeFileSync(vaultPath, 'corrupted');
    expect(new TrustStore(vaultPath, null).isVaultLocked()).toBe(true);
    fs.unlinkSync(vaultPath);
    expect(new TrustStore(vaultPath, null).isVaultLocked()).toBe(false);

    const guarded = getTrayQuitPolicy(null, Date.now(), { protectedByAuthority: true });
    expect(guarded.allowImmediateQuit).toBe(false);
    expect(guarded.requireSignature).toBe(true);
    const fresh = getTrayQuitPolicy(null, Date.now(), { protectedByAuthority: false });
    expect(fresh.allowImmediateQuit).toBe(true);
  });
});

describe('H4 Electron URL allowlist', () => {
  it('allows only the exact bundled entry file URL in packaged mode', () => {
    const appPath = tempDir();
    const entry = pathToFileURL(path.join(appPath, 'dist', 'index.html')).href;
    const opts = { isPackaged: true, appPath };
    expect(isAllowedAppUrl(entry, opts)).toBe(true);
    expect(isAllowedAppUrl(`${entry}#/shield`, opts)).toBe(true);
    expect(isAllowedAppUrl(`${entry}?tab=1`, opts)).toBe(true);
    expect(isAllowedAppUrl(`${entry}.evil`, opts)).toBe(false);
    expect(isAllowedAppUrl('file:///C:/Users/HP/evil.html', opts)).toBe(false);
    expect(isAllowedAppUrl('https://evil.example/', opts)).toBe(false);
    expect(isAllowedAppUrl('', opts)).toBe(false);
  });

  it('allows only the loopback dev origin in development mode', () => {
    const opts = { isPackaged: false, devUrl: 'http://127.0.0.1:4173', appPath: tempDir() };
    expect(resolveSafeDevUrl(false, 'http://127.0.0.1:4173')).toBe('http://127.0.0.1:4173');
    expect(isAllowedAppUrl('http://127.0.0.1:4173/#/rules', opts)).toBe(true);
    expect(isAllowedAppUrl('http://127.0.0.1:4173.evil.example/', opts)).toBe(false);
    expect(isAllowedAppUrl('file:///C:/evil.html', opts)).toBe(false);
  });
});

describe('M5 outbound URL guard', () => {
  it('blocks metadata, link-local and IPv4-mapped addresses', () => {
    for (const ip of [
      '169.254.169.254',
      '169.254.10.10',
      '100.100.100.200',
      '168.63.129.16',
      '0.0.0.0',
      '::ffff:169.254.169.254',
      '::ffff:a9fe:a9fe',
      'fe80::1',
      'febf::1',
      'fd00:ec2::254',
      '::',
    ]) {
      expect(isBlockedOutboundAddress(ip), ip).toBe(true);
    }
    for (const ip of ['127.0.0.1', '10.0.0.5', '8.8.8.8', '::1', '2001:4860:4860::8888']) {
      expect(isBlockedOutboundAddress(ip), ip).toBe(false);
    }
  });

  it('requires HTTPS for non-loopback URLs and rejects metadata hosts/IPs', async () => {
    await expect(assertOutboundUrl('http://127.0.0.1:47820', { requireHttpsUnlessLoopback: true })).resolves.toBeInstanceOf(URL);
    await expect(assertOutboundUrl('http://example.com', { requireHttpsUnlessLoopback: true })).rejects.toThrow(/HTTPS/);
    await expect(assertOutboundUrl('https://169.254.169.254/latest/meta-data')).rejects.toThrow(/元数据|受限/);
    await expect(assertOutboundUrl('http://[::ffff:169.254.169.254]/')).rejects.toThrow();
    await expect(assertOutboundUrl('http://metadata.google.internal/')).rejects.toThrow();
    await expect(assertOutboundUrl('file:///C:/secret')).rejects.toThrow();
    await expect(assertOutboundUrl('https://user:pass@example.com/')).rejects.toThrow(/凭证/);
  });
});

describe('H5 update signature helpers', () => {
  it('skips Authenticode when no publisher thumbprint is configured and verifies strict signatures', async () => {
    await expect(verifyInstallerAuthenticode('missing.exe', [])).resolves.toBeUndefined();
    const pair = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const sha256 = { 'VIGIL-Setup-1.0.0.exe': 'a'.repeat(64) };
    const payload = buildUpdateManifestPayload('1.0.0', sha256);
    const sig = crypto.sign('sha256', Buffer.from(payload, 'utf8'), {
      key: pair.privateKey,
      dsaEncoding: 'ieee-p1363',
    }).toString('base64');
    expect(verifyUpdateManifestSignature(pair.publicKey, '1.0.0', sha256, sig)).toBe(true);
    expect(verifyUpdateManifestSignature(pair.publicKey, '1.0.1', sha256, sig)).toBe(false);
    expect(verifyUpdateManifestSignature(pair.publicKey, '1.0.0', sha256, sig.replace(/=+$/, ''))).toBe(false);
  });
});
