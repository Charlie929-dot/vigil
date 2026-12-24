import { afterEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AppUpdater,
  NIGHTLY_FEED,
  newestUpdatePackage,
  pruneUpdateCache,
  readLatestRelease,
  compareSemver,
  DEFAULT_GITHUB_RELEASE_FEED,
  isAllowedDownloadUrl,
  parseSha256Sums,
  resolveUpdateFeedUrl,
  selectWindowsAsset,
} from './updater';
import { buildUpdateManifestPayload, verifyUpdateManifestSignature } from './updateSigning';

const testSigning = (() => {
  const pair = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return {
    publicKeyPem: pair.publicKey,
    sign(version: string, sha256: Record<string, string>) {
      const payload = buildUpdateManifestPayload(version, sha256);
      return crypto.sign('sha256', Buffer.from(payload, 'utf8'), {
        key: pair.privateKey,
        dsaEncoding: 'ieee-p1363',
      }).toString('base64');
    },
  };
})();

function signedManifest(version: string, sha256: Record<string, string>) {
  return { version, sha256, signature: testSigning.sign(version, sha256) };
}

describe('in-app GitHub Releases updater helpers', () => {
  it('compares semantic versions with optional v prefix and prereleases', () => {
    expect(compareSemver('v2.3.0', '2.2.0')).toBe(1);
    expect(compareSemver('2.2.0', 'v2.2.0')).toBe(0);
    expect(compareSemver('2.1.9', '2.2.0')).toBe(-1);
    expect(compareSemver('2.3.0', '2.3.0-beta.1')).toBe(1);
    expect(compareSemver('2.3.0-beta.2', '2.3.0-beta.1')).toBe(1);
  });

  it('parses SHA256SUMS.txt lines cleanly and normalizes lowercase hashes', () => {
    const hashA = 'A'.repeat(64);
    const hashB = 'b'.repeat(64);
    const map = parseSha256Sums(`
      # comment
      ${hashA}  VIGIL-Setup-2.3.0.exe
      ${hashB} *release/VIGIL-Portable-2.3.0.exe
      not-a-valid-line
    `);
    expect(map.get('VIGIL-Setup-2.3.0.exe')).toBe('a'.repeat(64));
    expect(map.get('VIGIL-Portable-2.3.0.exe')).toBe('b'.repeat(64));
    expect(map.size).toBe(2);
  });

  it('selects matching NSIS Setup vs Portable Windows asset and SHA256SUMS.txt', () => {
    const assets = [
      { name: 'VIGIL-Setup-2.3.0.exe', browser_download_url: 'https://github.com/x/VIGIL-Setup-2.3.0.exe' },
      { name: 'VIGIL-Portable-2.3.0.exe', browser_download_url: 'https://github.com/x/VIGIL-Portable-2.3.0.exe' },
      { name: 'SHA256SUMS.txt', browser_download_url: 'https://github.com/x/SHA256SUMS.txt' },
    ];
    const nsis = selectWindowsAsset(assets, false);
    expect(nsis.installer?.name).toBe('VIGIL-Setup-2.3.0.exe');
    expect(nsis.checksums?.name).toBe('SHA256SUMS.txt');

    const portable = selectWindowsAsset(assets, true);
    expect(portable.installer?.name).toBe('VIGIL-Portable-2.3.0.exe');
    expect(portable.checksums?.name).toBe('SHA256SUMS.txt');
  });

  it('enforces GitHub HTTPS download hosts, ignores VIGIL_UPDATE_URL when packaged, and allows loopback only in unpackaged override', () => {
    expect(isAllowedDownloadUrl('https://github.com/org/repo/releases/download/v2.3.0/app.exe', false)).toBe(true);
    expect(isAllowedDownloadUrl('https://objects.githubusercontent.com/github-production-release-asset/app.exe', false)).toBe(true);
    expect(isAllowedDownloadUrl('https://release-assets.githubusercontent.com/app.exe', false)).toBe(true);
    expect(isAllowedDownloadUrl('https://evil.example.com/app.exe', false)).toBe(false);
    expect(isAllowedDownloadUrl('http://example.com/app.exe', false)).toBe(false);
    expect(isAllowedDownloadUrl('http://127.0.0.1:8080/latest.json', false)).toBe(false);
    expect(isAllowedDownloadUrl('http://127.0.0.1:8080/latest.json', true)).toBe(true);

    expect(resolveUpdateFeedUrl(undefined, false)).toEqual({
      url: DEFAULT_GITHUB_RELEASE_FEED,
      allowLoopback: false,
    });
    expect(resolveUpdateFeedUrl('http://127.0.0.1:8080/release.json', false)).toEqual({
      url: 'http://127.0.0.1:8080/release.json',
      allowLoopback: true,
    });
    expect(resolveUpdateFeedUrl('http://127.0.0.1:8080/release.json', true)).toEqual({
      url: DEFAULT_GITHUB_RELEASE_FEED,
      allowLoopback: false,
    });
    expect(resolveUpdateFeedUrl('https://evil.example.com/release.json', false)).toEqual({
      url: DEFAULT_GITHUB_RELEASE_FEED,
      allowLoopback: false,
    });
  });
});

const electronMock = vi.hoisted(() => ({ tempDir: '' }));
vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    getVersion: () => '2.4.0',
    getPath: () => electronMock.tempDir,
  },
}));

describe('static release manifest', () => {
  const sha256 = {
    'VIGIL-Setup-2.4.1.exe': 'a'.repeat(64),
    'VIGIL-Portable-2.4.1.exe': 'b'.repeat(64),
  };
  const manifest = signedManifest('2.4.1', sha256);
  const updater = () => new AppUpdater({
    onStateChange: vi.fn(),
    onBeforeInstallQuit: vi.fn(),
    updatePublicKeyPem: testSigning.publicKeyPem,
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('isolates Nightly checks and clears old assets on channel errors', async () => {
    expect(compareSemver('2.4.0-nightly.10', '2.4.0-nightly.9')).toBe(1);
    const nightly = signedManifest('2.4.0-nightly.10', {
      'VIGIL-Setup-2.4.0-nightly.10.exe': 'c'.repeat(64),
      'VIGIL-Portable-2.4.0-nightly.10.exe': 'd'.repeat(64),
    });
    const request = vi.fn().mockImplementation(async () => Response.json(nightly));
    vi.stubGlobal('fetch', request);
    const client = updater();
    expect(await client.checkForUpdates('nightly')).toMatchObject({ phase: 'available', channel: 'nightly' });
    expect(request.mock.calls[0][0]).toBe(NIGHTLY_FEED);
    const rejected = await client.checkForUpdates('stable');
    expect(rejected.phase).toBe('error');
    expect(rejected.assetName).toBeUndefined();
    request.mockResolvedValue(Response.json(manifest));
    expect((await client.checkForUpdates('nightly')).phase).toBe('error');
  });

  it('derives both downloads from the official repository, ignoring supplied URLs', async () => {
    const request = vi.fn().mockResolvedValue(Response.json({ ...manifest, url: 'https://evil.example' }));
    vi.stubGlobal('fetch', request);
    const state = await updater().checkForUpdates();
    expect(state.phase).toBe('available');
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][0]).toBe('https://github.com/Charlie929-dot/vigil/releases/latest/download/latest.json');
    request.mockResolvedValue(Response.json(manifest));
    const data = await readLatestRelease(
      DEFAULT_GITHUB_RELEASE_FEED, false, '2.4.0', new AbortController().signal, testSigning.publicKeyPem,
    );
    for (const portable of [true, false]) {
      const asset = selectWindowsAsset(data.assets!, portable).installer;
      const name = portable ? 'VIGIL-Portable-2.4.1.exe' : 'VIGIL-Setup-2.4.1.exe';
      expect(asset?.browser_download_url).toBe('https://github.com/Charlie929-dot/vigil/releases/download/v2.4.1/' + name);
      expect(asset?.sha256).toBe(manifest.sha256[name]);
    }
  });

  it.each([
    Response.json({ ...manifest, version: '../2.4.1' }),
    Response.json({ ...manifest, sha256: {} }),
    new Response('x'.repeat(65537)),
    new Response(null, { status: 403 }),
    new Response(null, { status: 302, headers: { location: 'https://evil.example/file' } }),
  ])('rejects invalid data or blocked requests without falling back', async response => {
    const request = vi.fn().mockResolvedValue(response);
    vi.stubGlobal('fetch', request);
    expect((await updater().checkForUpdates()).phase).toBe('error');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('rejects missing, unsigned, tampered and wrong-key manifests before offering an update', async () => {
    const tampered = {
      ...manifest,
      sha256: { ...manifest.sha256, 'VIGIL-Setup-2.4.1.exe': 'e'.repeat(64) },
    };
    const unsigned = { version: '2.4.1', sha256 };
    const otherKey = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const wrongKeySignature = (() => {
      const payload = buildUpdateManifestPayload('2.4.1', sha256);
      return crypto.sign('sha256', Buffer.from(payload, 'utf8'), {
        key: otherKey.privateKey,
        dsaEncoding: 'ieee-p1363',
      }).toString('base64');
    })();
    for (const candidate of [tampered, unsigned, { ...manifest, signature: wrongKeySignature }]) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(candidate)));
      const state = await updater().checkForUpdates();
      expect(state.phase).toBe('error');
      expect(state.error).toContain('签名');
    }
    expect(verifyUpdateManifestSignature(
      testSigning.publicKeyPem, '2.4.1', sha256, manifest.signature,
    )).toBe(true);
    expect(verifyUpdateManifestSignature(
      testSigning.publicKeyPem, '2.4.1', sha256, manifest.signature.replace(/=+$/, ''),
    )).toBe(false);
  });

  it('backs off after failures, restores normal cadence and coalesces recovery signals', async () => {
    vi.useFakeTimers();
    const request = vi.fn().mockImplementation(async () => Response.json(manifest))
      .mockRejectedValueOnce(Error('offline')).mockRejectedValueOnce(Error('offline'))
      .mockRejectedValueOnce(Error('offline')).mockRejectedValueOnce(Error('offline'));
    vi.stubGlobal('fetch', request);
    const instance = updater();
    instance.startAutoChecks();
    for (const delay of [5000, 60000, 300000, 600000]) {
      const before = request.mock.calls.length;
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(request).toHaveBeenCalledTimes(before);
      await vi.advanceTimersByTimeAsync(1);
      expect(request).toHaveBeenCalledTimes(before + 1);
    }
    instance.checkOnRecovery();
    await vi.advanceTimersByTimeAsync(0);
    instance.checkOnRecovery();
    expect(request).toHaveBeenCalledTimes(5);
    expect(instance.getState().phase).toBe('available');
    instance.stopAutoChecks();
    instance.checkOnRecovery();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('checks every ten minutes when current and stops during an in-flight request', async () => {
    vi.useFakeTimers();
    const current = signedManifest('2.4.0', {
      'VIGIL-Setup-2.4.0.exe': 'a'.repeat(64), 'VIGIL-Portable-2.4.0.exe': 'b'.repeat(64),
    });
    const request = vi.fn().mockResolvedValueOnce(Response.json(current))
      .mockImplementationOnce((_url, { signal }) => new Promise((_, reject) =>
        signal.addEventListener('abort', () => reject(Error('cancelled')))));
    vi.stubGlobal('fetch', request);
    const instance = updater();
    instance.startAutoChecks();
    await vi.advanceTimersByTimeAsync(604999);
    expect(instance.getState().phase).toBe('up_to_date');
    expect(request).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    instance.checkOnRecovery();
    expect(request).toHaveBeenCalledTimes(2);
    instance.stopAutoChecks();
    await vi.advanceTimersByTimeAsync(600000);
    expect(vi.getTimerCount()).toBe(0);
    expect(instance.getState().phase).toBe('idle');
  });

  it('checks after 5s and retries after one minute, preserves available updates and clears timers', async () => {
    vi.useFakeTimers();
    const request = vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json(manifest));
    vi.stubGlobal('fetch', request);
    const instance = updater();
    instance.startAutoChecks();
    instance.startAutoChecks();
    await vi.advanceTimersByTimeAsync(4999);
    expect(request).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(instance.getState().phase).toBe('error');
    await vi.advanceTimersByTimeAsync(60000);
    expect(instance.getState().phase).toBe('available');
    await vi.advanceTimersByTimeAsync(600000);
    expect(request).toHaveBeenCalledTimes(2);
    instance.stopAutoChecks();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('public release manifest', () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  const check = () => readLatestRelease(
    DEFAULT_GITHUB_RELEASE_FEED, false, '2.4.0', new AbortController().signal, testSigning.publicKeyPem,
  );

  it('rejects a missing signed latest.json instead of falling back to unsigned checksums', async () => {
    const request = vi.fn().mockResolvedValue(new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', request);
    await expect(check()).rejects.toThrow(/404/);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('rejects a release checksum redirect without a signed manifest', async () => {
    const request = vi.fn().mockResolvedValue(
      new Response(null, { status: 302, headers: { location: 'https://evil.example/latest.json' } }),
    );
    vi.stubGlobal('fetch', request);
    await expect(check()).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe('update cache hygiene', () => {
  const makeUpdater = () => new AppUpdater({
    onStateChange: vi.fn(),
    onBeforeInstallQuit: vi.fn(),
    updatePublicKeyPem: testSigning.publicKeyPem,
  });

  afterEach(() => {
    electronMock.tempDir = '';
    vi.unstubAllGlobals();
  });

  it('keeps only the newest cached installer on startup and prunes stale packages', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-update-'));
    const dir = path.join(root, 'vigil-update');
    try {
      fs.mkdirSync(dir);
      const oldFile = path.join(dir, 'VIGIL-Setup-2.10.0.exe');
      const newFile = path.join(dir, 'VIGIL-Setup-2.12.0.exe');
      const partialFile = path.join(dir, 'VIGIL-Setup-2.11.0.exe');
      fs.writeFileSync(oldFile, 'old');
      fs.writeFileSync(newFile, 'new');
      fs.writeFileSync(partialFile, 'partial');
      fs.writeFileSync(path.join(dir, 'notes.txt'), 'keep');
      fs.utimesSync(oldFile, new Date(1_000), new Date(1_000));
      fs.utimesSync(partialFile, new Date(1_500), new Date(1_500));
      fs.utimesSync(newFile, new Date(2_000), new Date(2_000));

      expect(newestUpdatePackage(dir)).toBe(newFile);
      electronMock.tempDir = root;
      makeUpdater().pruneStaleDownloads();
      expect(fs.readdirSync(dir).sort()).toEqual(['VIGIL-Setup-2.12.0.exe', 'notes.txt']);
      expect(pruneUpdateCache(path.join(root, 'missing'), newFile)).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('reuses a cached installer whose SHA-256 already matches without downloading it again', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-update-'));
    const dir = path.join(root, 'vigil-update');
    const name = 'VIGIL-Setup-2.4.1.exe';
    const bytes = Buffer.from('verified cached installer');
    const hash = crypto.createHash('sha256').update(bytes).digest('hex');
    try {
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, name), bytes);
      fs.writeFileSync(path.join(dir, 'VIGIL-Setup-2.10.0.exe'), 'stale');
      electronMock.tempDir = root;
      const manifest = signedManifest('2.4.1', { [name]: hash, 'VIGIL-Portable-2.4.1.exe': 'b'.repeat(64) });
      const request = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/latest.json')) return Response.json(manifest);
        if (url.endsWith('/SHA256SUMS.txt')) return new Response(`${hash}  ${name}\n`);
        throw new Error('unexpected request: ' + url);
      });
      vi.stubGlobal('fetch', request);

      const instance = makeUpdater();
      expect((await instance.checkForUpdates()).phase).toBe('available');
      const state = await instance.downloadUpdate();
      expect(state).toMatchObject({ phase: 'ready', assetName: name, verifiedSha256: hash });
      expect(request).toHaveBeenCalledTimes(2);
      expect(fs.readdirSync(dir)).toEqual([name]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('replaces a corrupt cached installer with a freshly downloaded verified package', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-update-'));
    const dir = path.join(root, 'vigil-update');
    const name = 'VIGIL-Setup-2.4.1.exe';
    const bytes = Buffer.from('fresh verified installer');
    const hash = crypto.createHash('sha256').update(bytes).digest('hex');
    try {
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, name), 'corrupt');
      electronMock.tempDir = root;
      const manifest = signedManifest('2.4.1', { [name]: hash, 'VIGIL-Portable-2.4.1.exe': 'b'.repeat(64) });
      const request = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/latest.json')) return Response.json(manifest);
        if (url.endsWith('/SHA256SUMS.txt')) return new Response(`${hash}  ${name}\n`);
        if (url.endsWith('/' + name)) return new Response(bytes, { headers: { 'content-length': String(bytes.length) } });
        throw new Error('unexpected request: ' + url);
      });
      vi.stubGlobal('fetch', request);

      const instance = makeUpdater();
      await instance.checkForUpdates();
      const state = await instance.downloadUpdate();
      expect(state).toMatchObject({ phase: 'ready', assetName: name, verifiedSha256: hash });
      expect(request.mock.calls.some(([input]) => String(input).endsWith('/' + name))).toBe(true);
      expect(fs.readFileSync(path.join(dir, name))).toEqual(bytes);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
