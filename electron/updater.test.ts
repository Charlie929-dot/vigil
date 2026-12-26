import { afterEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as realDelay } from 'node:timers/promises';
import {
  AppUpdater,
  NIGHTLY_FEED,
  UPDATE_DOWNLOAD_RETRY,
  UPDATE_DOWNLOAD_TIMEOUTS,
  newestUpdatePackage,
  parseContentRange,
  pruneUpdateCache,
  readLatestRelease,
  compareSemver,
  consumeUpdateRestartMarker,
  DEFAULT_GITHUB_RELEASE_FEED,
  isAllowedDownloadUrl,
  parseSha256Sums,
  parseUpdateRestartMarker,
  resolveUpdateFeedUrl,
  selectWindowsAsset,
  UPDATE_RESTART_MARKER_TTL_MS,
  writeUpdateRestartMarker,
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
    privateKey: pair.privateKey,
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

const electronMock = vi.hoisted(() => ({ tempDir: '', version: '2.4.0' }));
vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    getVersion: () => electronMock.version,
    getPath: () => electronMock.tempDir,
  },
}));

describe('static release manifest', () => {
  const sha256 = {
    'VIGIL-Setup-2.4.1.exe': 'a'.repeat(64),
    'VIGIL-Portable-2.4.1.exe': 'b'.repeat(64),
  };
  const manifest = signedManifest('2.4.1', sha256);
  it('authenticates optional notes independently while retaining v1 compatibility and the byte limit', async () => {
    const { signReleaseNotes } = await import('../scripts/update-manifest.mjs');
    const notes = '修复通知';
    const notesSignature = signReleaseNotes(testSigning.privateKey, manifest.version, sha256, notes);
    const candidate = { ...manifest, notes, notesSignature };
    const read = (obj: object, size = 0) => {
      const json = JSON.stringify(obj);
      vi.stubGlobal('fetch', async () => new Response(json + ' '.repeat(Math.max(0, size - Buffer.byteLength(json)))));
      return readLatestRelease(DEFAULT_GITHUB_RELEASE_FEED, false, '2.4.0', new AbortController().signal, testSigning.publicKeyPem);
    };
    expect(verifyUpdateManifestSignature(testSigning.publicKeyPem, candidate.version, candidate.sha256, candidate.signature)).toBe(true);
    expect((await read(candidate, 65536)).body).toBe(notes);
    await expect(read(candidate, 65537)).rejects.toThrow('过大');
    expect((await read(manifest)).body).toBeUndefined();
    expect((await read({ ...candidate, notes: '改写' })).body).toBeUndefined();
    const changed = signedManifest(manifest.version, { ...sha256, 'VIGIL-Setup-2.4.1.exe': 'c'.repeat(64) });
    expect((await read({ ...candidate, ...changed })).body).toBeUndefined();
  });
  const updater = () => new AppUpdater({
    onStateChange: vi.fn(),
    onBeforeInstallQuit: vi.fn(),
    updatePublicKeyPem: testSigning.publicKeyPem,
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('offers an older stable only explicitly and rotates consent on each check and restart', async () => {
    electronMock.version = '2.5.0-nightly.2';
    try {
      const request = vi.fn(async () => Response.json(manifest));
      vi.stubGlobal('fetch', request);
      const client = updater();
      const first = await client.checkForUpdates('stable');
      expect(first.phase).toBe('available');
      expect(first.downgradeId).toBeTruthy();
      expect((await client.checkForUpdates()).downgradeId).toBeUndefined();
      expect((await client.checkForUpdates('stable')).downgradeId).not.toBe(first.downgradeId);
      expect((await updater().checkForUpdates('stable')).downgradeId).not.toBe(first.downgradeId);
      request.mockImplementationOnce(async () => Response.json({ ...manifest, signature: '' }));
      expect((await client.checkForUpdates('stable')).phase).toBe('error');
      electronMock.version = '2.4.1-nightly.2';
      expect(await updater().checkForUpdates('stable')).toMatchObject({ phase: 'available', downgradeId: undefined });
    } finally {
      electronMock.version = '2.4.0';
    }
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

  it('keeps a newer valid .part/.part.json across restart and prunes older .exe/.part entries', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-update-'));
    const dir = path.join(root, 'vigil-update');
    try {
      fs.mkdirSync(dir);
      const oldExe = path.join(dir, 'VIGIL-Setup-2.10.0.exe');
      const oldPart = path.join(dir, 'VIGIL-Setup-2.11.0.exe.part');
      const oldMeta = path.join(dir, 'VIGIL-Setup-2.11.0.exe.part.json');
      const newPart = path.join(dir, 'VIGIL-Setup-2.12.0.exe.part');
      const newMeta = path.join(dir, 'VIGIL-Setup-2.12.0.exe.part.json');
      fs.writeFileSync(oldExe, 'old');
      fs.writeFileSync(oldPart, 'oldpart');
      fs.writeFileSync(oldMeta, '{}');
      fs.writeFileSync(newPart, 'newpart');
      fs.writeFileSync(newMeta, '{}');
      fs.utimesSync(oldExe, new Date(1_000), new Date(1_000));
      fs.utimesSync(oldPart, new Date(1_500), new Date(1_500));
      fs.utimesSync(newPart, new Date(3_000), new Date(3_000));

      expect(newestUpdatePackage(dir)).toBe(oldExe);
      electronMock.tempDir = root;
      makeUpdater().pruneStaleDownloads();
      expect(fs.readdirSync(dir).sort()).toEqual([
        'VIGIL-Setup-2.12.0.exe.part',
        'VIGIL-Setup-2.12.0.exe.part.json',
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('post-update restart notice', () => {
  const markerFile = 'update-restart-marker.json';
  const makeUpdater = (onStateChange = vi.fn()) => new AppUpdater({
    onStateChange,
    onBeforeInstallQuit: vi.fn(),
    updatePublicKeyPem: testSigning.publicKeyPem,
  });

  afterEach(() => {
    electronMock.version = '2.4.0';
    electronMock.tempDir = '';
    vi.unstubAllGlobals();
  });

  it('validates marker fields, running version, freshness and URL allowlist', () => {
    const now = Date.UTC(2026, 0, 1);
    const good = {
      fromVersion: '2.4.0',
      toVersion: '2.4.1',
      releaseNotes: '修复通知',
      releaseUrl: 'https://github.com/Charlie929-dot/vigil/releases/tag/v2.4.1',
      channel: 'stable',
      installedAt: now - 1000,
    };
    expect(parseUpdateRestartMarker(good, '2.4.1', now)).toMatchObject({
      fromVersion: '2.4.0',
      toVersion: '2.4.1',
      releaseNotes: '修复通知',
      channel: 'stable',
    });
    expect(parseUpdateRestartMarker(good, '2.4.0', now)).toBeNull();
    expect(parseUpdateRestartMarker({ ...good, toVersion: '../2.4.1' }, '2.4.1', now)).toBeNull();
    expect(parseUpdateRestartMarker({ ...good, fromVersion: 'bad version' }, '2.4.1', now)).toBeNull();
    expect(parseUpdateRestartMarker({ ...good, releaseUrl: 'https://evil.example/download' }, '2.4.1', now)?.releaseUrl).toBeUndefined();
    expect(parseUpdateRestartMarker({ ...good, releaseNotes: 'x'.repeat(4000) }, '2.4.1', now)?.releaseNotes).toHaveLength(1800);
    expect(parseUpdateRestartMarker({ ...good, installedAt: now - UPDATE_RESTART_MARKER_TTL_MS - 1 }, '2.4.1', now)).toBeNull();
    expect(parseUpdateRestartMarker({ ...good, installedAt: now + 10 * 60_000 }, '2.4.1', now)).toBeNull();
    expect(parseUpdateRestartMarker({ ...good, installedAt: Number.NaN }, '2.4.1', now)).toBeNull();
    expect(parseUpdateRestartMarker(null, '2.4.1', now)).toBeNull();
    expect(parseUpdateRestartMarker([], '2.4.1', now)).toBeNull();
  });

  it('writes, consumes once, survives update checks and clears on dismiss', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-restart-'));
    electronMock.tempDir = root;
    electronMock.version = '2.4.1';
    try {
      expect(writeUpdateRestartMarker({
        fromVersion: '2.4.0',
        toVersion: '2.4.1',
        releaseNotes: '修复通知',
        releaseUrl: 'https://evil.example/notes',
        channel: 'stable',
      })).toBe(true);
      const markerPath = path.join(root, markerFile);
      expect(fs.existsSync(markerPath)).toBe(true);
      expect(JSON.parse(fs.readFileSync(markerPath, 'utf8')).releaseUrl).toBeUndefined();

      const states: string[] = [];
      const client = makeUpdater((state) => states.push(state.phase));
      expect(client.getState().justUpdated).toMatchObject({
        fromVersion: '2.4.0',
        toVersion: '2.4.1',
        releaseNotes: '修复通知',
        channel: 'stable',
      });
      expect(fs.existsSync(markerPath)).toBe(false);
      expect(makeUpdater().getState().justUpdated).toBeUndefined();

      vi.stubGlobal('fetch', async () => Response.json(signedManifest('2.4.1', {
        'VIGIL-Setup-2.4.1.exe': 'a'.repeat(64),
        'VIGIL-Portable-2.4.1.exe': 'b'.repeat(64),
      })));
      const checked = await client.checkForUpdates();
      expect(checked.phase).toBe('up_to_date');
      expect(checked.justUpdated?.toVersion).toBe('2.4.1');

      const dismissed = client.dismissJustUpdated();
      expect(dismissed.justUpdated).toBeUndefined();
      expect(client.getState().justUpdated).toBeUndefined();
      expect(client.dismissJustUpdated().justUpdated).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects and cleans stale, mismatched, malformed and oversized markers', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-restart-bad-'));
    electronMock.tempDir = root;
    electronMock.version = '2.4.1';
    const markerPath = path.join(root, markerFile);
    try {
      expect(writeUpdateRestartMarker({ fromVersion: 'bad version', toVersion: '2.4.1' })).toBe(false);
      expect(writeUpdateRestartMarker({ fromVersion: '2.4.0', toVersion: 'bad' })).toBe(false);

      const cases: Array<{ version: string; content: string }> = [
        { version: '2.4.0', content: JSON.stringify({ fromVersion: '2.3.0', toVersion: '2.4.1', installedAt: Date.now() }) },
        { version: '2.4.1', content: '{broken' },
        { version: '2.4.1', content: 'x'.repeat(17 * 1024) },
        { version: '2.4.1', content: JSON.stringify({ fromVersion: '2.4.0', toVersion: '2.4.1', installedAt: Date.now() - UPDATE_RESTART_MARKER_TTL_MS - 1000 }) },
      ];
      for (const item of cases) {
        electronMock.version = item.version;
        fs.writeFileSync(markerPath, item.content);
        expect(consumeUpdateRestartMarker(item.version)).toBeNull();
        expect(fs.existsSync(markerPath)).toBe(false);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('resumable download, cancel, timeouts and retries', () => {
  const name = 'VIGIL-Setup-2.4.1.exe';
  const makeUpdater = (onStateChange = vi.fn()) => new AppUpdater({
    onStateChange,
    onBeforeInstallQuit: vi.fn(),
    updatePublicKeyPem: testSigning.publicKeyPem,
  });

  function setupTemp() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-resume-'));
    const dir = path.join(root, 'vigil-update');
    fs.mkdirSync(dir, { recursive: true });
    electronMock.tempDir = root;
    return { root, dir };
  }

  afterEach(() => {
    electronMock.tempDir = '';
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('parses valid Content-Range headers strictly and rejects malformed ones', () => {
    expect(parseContentRange('bytes 10-99/100')).toEqual({ start: 10, end: 99, total: 100 });
    expect(parseContentRange('bytes 0-10/*')).toEqual({ start: 0, end: 10, total: undefined });
    expect(parseContentRange(null)).toBeNull();
    expect(parseContentRange('items 0-10/20')).toBeNull();
    expect(parseContentRange('bytes 20-10/30')).toBeNull();
    expect(parseContentRange('bytes 10-30/30')).toBeNull();
  });

  it('cancels a stalled download immediately, preserves .part progress, and avoids stale state overwrite', async () => {
    const { root, dir } = setupTemp();
    const firstChunk = Buffer.from('partial-chunk-');
    const fullBytes = Buffer.concat([firstChunk, Buffer.from('second-chunk!')]);
    const hash = crypto.createHash('sha256').update(fullBytes).digest('hex');
    const manifest = signedManifest('2.4.1', { [name]: hash, 'VIGIL-Portable-2.4.1.exe': 'b'.repeat(64) });
    let abortObserved = false;
    try {
      const request = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/latest.json')) return Response.json(manifest);
        if (url.endsWith('/SHA256SUMS.txt')) return new Response(`${hash}  ${name}\n`);
        if (url.endsWith('/' + name)) {
          const rangeHeader = new Headers(init?.headers).get('range');
          if (rangeHeader === `bytes=${firstChunk.length}-`) {
            return new Response(fullBytes.subarray(firstChunk.length), {
              status: 206,
              headers: {
                'content-range': `bytes ${firstChunk.length}-${fullBytes.length - 1}/${fullBytes.length}`,
                'content-length': String(fullBytes.length - firstChunk.length),
              },
            });
          }
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(firstChunk);
              init?.signal?.addEventListener('abort', () => {
                abortObserved = true;
                controller.error(Object.assign(new Error('aborted'), { name: 'AbortError' }));
              });
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { 'content-length': String(fullBytes.length), etag: '"v241"' },
          });
        }
        throw new Error('unexpected url: ' + url);
      });
      vi.stubGlobal('fetch', request);

      const states: string[] = [];
      const instance = makeUpdater((s) => states.push(s.phase));
      await instance.checkForUpdates();

      const firstPromise = instance.downloadUpdate();
      await vi.waitFor(() => {
        const p = path.join(dir, name + '.part');
        expect(fs.existsSync(p) && fs.statSync(p).size === firstChunk.length).toBe(true);
      });

      const cancelled = instance.cancelDownload();
      expect(cancelled.phase).toBe('available');
      expect(cancelled.receivedBytes).toBe(firstChunk.length);
      expect(cancelled.totalBytes).toBe(fullBytes.length);
      await firstPromise;
      expect(abortObserved).toBe(true);
      expect(instance.getState().phase).toBe('available');
      expect(instance.getState().receivedBytes).toBe(firstChunk.length);

      // Immediately resume after cancel.
      const resumed = await instance.downloadUpdate();
      expect(resumed).toMatchObject({ phase: 'ready', verifiedSha256: hash, receivedBytes: fullBytes.length });
      expect(fs.readFileSync(path.join(dir, name))).toEqual(fullBytes);
      expect(fs.existsSync(path.join(dir, name + '.part'))).toBe(false);
      expect(fs.existsSync(path.join(dir, name + '.part.json'))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('resumes with Range + If-Range from existing .part and populates progress on checkForUpdates', async () => {
    const { root, dir } = setupTemp();
    const part = Buffer.from('hello ');
    const rest = Buffer.from('world!');
    const full = Buffer.concat([part, rest]);
    const hash = crypto.createHash('sha256').update(full).digest('hex');
    const manifest = signedManifest('2.4.1', { [name]: hash, 'VIGIL-Portable-2.4.1.exe': 'b'.repeat(64) });
    try {
      fs.writeFileSync(path.join(dir, name + '.part'), part);
      fs.writeFileSync(
        path.join(dir, name + '.part.json'),
        JSON.stringify({ sha256: hash, etag: '"etag-1"', totalBytes: full.length }),
      );
      let seenRange: string | null = null;
      let seenIfRange: string | null = null;
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/latest.json')) return Response.json(manifest);
        if (url.endsWith('/SHA256SUMS.txt')) return new Response(`${hash}  ${name}\n`);
        if (url.endsWith('/' + name)) {
          const hdrs = new Headers(init?.headers);
          seenRange = hdrs.get('range');
          seenIfRange = hdrs.get('if-range');
          return new Response(rest, {
            status: 206,
            headers: {
              'content-range': `bytes ${part.length}-${full.length - 1}/${full.length}`,
              'content-length': String(rest.length),
            },
          });
        }
        throw new Error('unexpected url: ' + url);
      }));

      const instance = makeUpdater();
      const avail = await instance.checkForUpdates();
      expect(avail).toMatchObject({
        phase: 'available',
        receivedBytes: part.length,
        totalBytes: full.length,
        percent: 50,
      });

      const ready = await instance.downloadUpdate();
      expect(seenRange).toBe(`bytes=${part.length}-`);
      expect(seenIfRange).toBe('"etag-1"');
      expect(ready).toMatchObject({ phase: 'ready', verifiedSha256: hash });
      expect(fs.readFileSync(path.join(dir, name))).toEqual(full);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects missing, stale and version-mismatched consent before installer handoff', async () => {
    const { root } = setupTemp();
    const full = Buffer.from('test installer');
    const hash = crypto.createHash('sha256').update(full).digest('hex');
    const manifest = signedManifest('2.4.1', { [name]: hash, 'VIGIL-Portable-2.4.1.exe': 'b'.repeat(64) });
    try {
      electronMock.version = '2.5.0-nightly.2';
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        if (url.endsWith('/latest.json')) return Response.json(manifest);
        if (url.endsWith('/SHA256SUMS.txt')) return new Response(hash + '  ' + name);
        return new Response(full);
      }));
      const instance = makeUpdater();
      const old = await instance.checkForUpdates('stable');
      const candidate = await instance.checkForUpdates('stable');
      expect((await instance.downloadUpdate()).phase).toBe('ready');
      expect(await instance.installDownloadedUpdate()).toMatchObject({ ok: false, error: expect.stringContaining('降级') });
      expect(await instance.installDownloadedUpdate(old.downgradeId)).toMatchObject({ ok: false });
      electronMock.version = '2.5.0-nightly.3';
      expect(await instance.installDownloadedUpdate(candidate.downgradeId)).toMatchObject({ ok: false });
      expect(instance.getState().phase).toBe('ready');
    } finally {
      electronMock.version = '2.4.0';
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('overwrites on 200 OK instead of appending when server ignores Range', async () => {
    const { root, dir } = setupTemp();
    const full = Buffer.from('complete-installer-payload');
    const hash = crypto.createHash('sha256').update(full).digest('hex');
    const manifest = signedManifest('2.4.1', { [name]: hash, 'VIGIL-Portable-2.4.1.exe': 'b'.repeat(64) });
    try {
      fs.writeFileSync(path.join(dir, name + '.part'), 'stale-prefix');
      fs.writeFileSync(
        path.join(dir, name + '.part.json'),
        JSON.stringify({ sha256: hash, totalBytes: full.length }),
      );
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/latest.json')) return Response.json(manifest);
        if (url.endsWith('/SHA256SUMS.txt')) return new Response(`${hash}  ${name}\n`);
        if (url.endsWith('/' + name)) {
          return new Response(full, { status: 200, headers: { 'content-length': String(full.length) } });
        }
        throw new Error('unexpected url: ' + url);
      }));

      const instance = makeUpdater();
      await instance.checkForUpdates();
      expect((await instance.downloadUpdate()).phase).toBe('ready');
      expect(fs.readFileSync(path.join(dir, name))).toEqual(full);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('restarts from byte 0 on HTTP 416 or mismatched Content-Range', async () => {
    const { root, dir } = setupTemp();
    const full = Buffer.from('fresh-after-range-reset');
    const hash = crypto.createHash('sha256').update(full).digest('hex');
    const manifest = signedManifest('2.4.1', { [name]: hash, 'VIGIL-Portable-2.4.1.exe': 'b'.repeat(64) });
    for (const badResponse of [
      () => new Response(null, { status: 416 }),
      () => new Response(full.subarray(2), { status: 206, headers: { 'content-range': `bytes 0-${full.length - 1}/${full.length}` } }),
    ]) {
      try {
        fs.writeFileSync(path.join(dir, name + '.part'), full.subarray(0, 5));
        fs.writeFileSync(path.join(dir, name + '.part.json'), JSON.stringify({ sha256: hash, totalBytes: full.length }));
        let exeHits = 0;
        vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.endsWith('/latest.json')) return Response.json(manifest);
          if (url.endsWith('/SHA256SUMS.txt')) return new Response(`${hash}  ${name}\n`);
          if (url.endsWith('/' + name)) {
            exeHits += 1;
            if (exeHits === 1) return badResponse();
            return new Response(full, { status: 200, headers: { 'content-length': String(full.length) } });
          }
          throw new Error('unexpected url: ' + url);
        }));

        const instance = makeUpdater();
        await instance.checkForUpdates();
        expect((await instance.downloadUpdate()).phase).toBe('ready');
        expect(exeHits).toBe(2);
        expect(fs.readFileSync(path.join(dir, name))).toEqual(full);
      } finally {
        vi.unstubAllGlobals();
        for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f), { force: true });
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('discards corrupted or mismatched .part.json and fails closed on bad final SHA-256', async () => {
    const { root, dir } = setupTemp();
    const full = Buffer.from('good-installer');
    const hash = crypto.createHash('sha256').update(full).digest('hex');
    const manifest = signedManifest('2.4.1', { [name]: hash, 'VIGIL-Portable-2.4.1.exe': 'b'.repeat(64) });
    try {
      // Mismatched .part.json hash -> must discard and start from byte 0.
      fs.writeFileSync(path.join(dir, name + '.part'), 'tampered');
      fs.writeFileSync(path.join(dir, name + '.part.json'), JSON.stringify({ sha256: 'f'.repeat(64), totalBytes: 100 }));
      let sawRange = false;
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/latest.json')) return Response.json(manifest);
        if (url.endsWith('/SHA256SUMS.txt')) return new Response(`${hash}  ${name}\n`);
        if (url.endsWith('/' + name)) {
          if (new Headers(init?.headers).get('range')) sawRange = true;
          return new Response(Buffer.from('wrong-bytes-xx'), { status: 200, headers: { 'content-length': '14' } });
        }
        throw new Error('unexpected url: ' + url);
      }));

      const instance = makeUpdater();
      await instance.checkForUpdates();
      const failed = await instance.downloadUpdate();
      expect(sawRange).toBe(false);
      expect(failed.phase).toBe('error');
      expect(failed.canRetryDownload).toBe(true);
      expect(fs.existsSync(path.join(dir, name))).toBe(false);
      expect(fs.existsSync(path.join(dir, name + '.part'))).toBe(false);
      expect(fs.existsSync(path.join(dir, name + '.part.json'))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('auto-retries on stall timeout with Range and succeeds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { root, dir } = setupTemp();
    const first = Buffer.from('chunk-1-');
    const second = Buffer.from('chunk-2!');
    const full = Buffer.concat([first, second]);
    const hash = crypto.createHash('sha256').update(full).digest('hex');
    const manifest = signedManifest('2.4.1', { [name]: hash, 'VIGIL-Portable-2.4.1.exe': 'b'.repeat(64) });
    let exeHits = 0;
    // Disk writes and stream close use real time. Keep the simulated retry clock paused.
    const waitForCondition = async (label: string, check: () => boolean) => {
      const deadline = performance.now() + 3000;
      while (!check()) {
        if (performance.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
        await realDelay(5);
      }
    };
    const instance = makeUpdater();
    let pending: ReturnType<AppUpdater['downloadUpdate']> | undefined;
    try {
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/latest.json')) return Response.json(manifest);
        if (url.endsWith('/SHA256SUMS.txt')) return new Response(`${hash}  ${name}\n`);
        if (url.endsWith('/' + name)) {
          exeHits += 1;
          if (exeHits === 1) {
            return new Response(new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(first);
                init?.signal?.addEventListener('abort', () => {
                  try { controller.error(Object.assign(new Error('aborted'), { name: 'AbortError' })); } catch { /* already closed */ }
                });
              },
            }), { status: 200, headers: { 'content-length': String(full.length) } });
          }
          expect(new Headers(init?.headers).get('range')).toBe(`bytes=${first.length}-`);
          return new Response(second, {
            status: 206,
            headers: {
              'content-range': `bytes ${first.length}-${full.length - 1}/${full.length}`,
              'content-length': String(second.length),
            },
          });
        }
        throw new Error('unexpected url: ' + url);
      }));

      await instance.checkForUpdates();
      pending = instance.downloadUpdate();
      await waitForCondition('partial download', () => {
        const p = path.join(dir, name + '.part');
        return fs.existsSync(p) && fs.statSync(p).size === first.length;
      });
      await vi.advanceTimersByTimeAsync(UPDATE_DOWNLOAD_TIMEOUTS.stallMs + 10);
      await waitForCondition('retry backoff', () => instance.getState().retrying === true);
      await vi.advanceTimersByTimeAsync(UPDATE_DOWNLOAD_RETRY.baseBackoffMs + 10);
      const state = await pending;
      pending = undefined;
      expect(exeHits).toBe(2);
      expect(state).toMatchObject({ phase: 'ready', verifiedSha256: hash });
    } finally {
      if (pending) {
        instance.cancelDownload();
        await pending;
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 10_000);

  it('bounds transient retries, retries SHA256SUMS, respects permanent errors, and cancels during backoff', async () => {
    vi.useFakeTimers();
    const { root } = setupTemp();
    const full = Buffer.from('ok-after-sum-retry');
    const hash = crypto.createHash('sha256').update(full).digest('hex');
    const manifest = signedManifest('2.4.1', { [name]: hash, 'VIGIL-Portable-2.4.1.exe': 'b'.repeat(64) });
    try {
      // 1) Transient 503 on SHA256SUMS succeeds on retry; installer 503 exhausts retry cap and pauses auto-check.
      let sumHits = 0;
      let exeHits = 0;
      let latestHits = 0;
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/latest.json')) {
          latestHits += 1;
          return Response.json(manifest);
        }
        if (url.endsWith('/SHA256SUMS.txt')) {
          sumHits += 1;
          return sumHits === 1 ? new Response(null, { status: 503 }) : new Response(`${hash}  ${name}\n`);
        }
        if (url.endsWith('/' + name)) {
          exeHits += 1;
          return new Response(null, { status: 503 });
        }
        throw new Error('unexpected url: ' + url);
      }));

      const instance = makeUpdater();
      instance.startAutoChecks();
      await vi.advanceTimersByTimeAsync(5000);
      expect(latestHits).toBe(1);
      const dlPromise = instance.downloadUpdate();
      await vi.advanceTimersByTimeAsync(2000 + 2000 + 4000 + 8000 + 100);
      const failed = await dlPromise;
      expect(sumHits).toBe(2);
      expect(exeHits).toBe(UPDATE_DOWNLOAD_RETRY.maxConsecutive + 1);
      expect(failed).toMatchObject({ phase: 'error', canRetryDownload: true });
      // Auto-check must NOT wipe recoverable download error state.
      await vi.advanceTimersByTimeAsync(600_000);
      expect(latestHits).toBe(1);
      instance.stopAutoChecks();

      // 2) Cancel during retry backoff stops immediately with zero extra fetches.
      exeHits = 0;
      const dl2 = instance.downloadUpdate();
      await vi.advanceTimersByTimeAsync(10);
      expect(instance.getState().retrying).toBe(true);
      const hitsBeforeCancel = exeHits;
      expect(instance.cancelDownload().phase).toBe('available');
      await vi.advanceTimersByTimeAsync(30_000);
      await dl2;
      expect(exeHits).toBe(hitsBeforeCancel);

      // 3) Installer 403 does not auto-retry but sets canRetryDownload: true; 404 sets canRetryDownload: false.
      exeHits = 0;
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/SHA256SUMS.txt')) return new Response(`${hash}  ${name}\n`);
        if (url.endsWith('/' + name)) {
          exeHits += 1;
          return new Response(null, { status: 403 });
        }
        return Response.json(manifest);
      }));
      const forbidden = await instance.downloadUpdate();
      expect(exeHits).toBe(1);
      expect(forbidden).toMatchObject({ phase: 'error', canRetryDownload: true });

      exeHits = 0;
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/SHA256SUMS.txt')) return new Response(`${hash}  ${name}\n`);
        if (url.endsWith('/' + name)) {
          exeHits += 1;
          return new Response(null, { status: 404 });
        }
        return Response.json(manifest);
      }));
      const missing = await instance.downloadUpdate();
      expect(exeHits).toBe(1);
      expect(missing).toMatchObject({ phase: 'error', canRetryDownload: false });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('validates browser download URLs strictly and prefers direct installer URL', async () => {
    const { root } = setupTemp();
    const hash = 'a'.repeat(64);
    const manifest = signedManifest('2.4.1', { [name]: hash, 'VIGIL-Portable-2.4.1.exe': 'b'.repeat(64) });
    try {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(manifest)));
      const instance = makeUpdater();
      expect(instance.getBrowserDownloadUrl()).toBeUndefined();
      await instance.checkForUpdates();
      expect(instance.getBrowserDownloadUrl()).toBe(
        `https://github.com/Charlie929-dot/vigil/releases/download/v2.4.1/${name}`,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
