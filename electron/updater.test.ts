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
  const manifest = {
    version: '2.4.1',
    sha256: {
      'VIGIL-Setup-2.4.1.exe': 'a'.repeat(64),
      'VIGIL-Portable-2.4.1.exe': 'b'.repeat(64),
    },
  };
  const updater = () => new AppUpdater({ onStateChange: vi.fn(), onBeforeInstallQuit: vi.fn() });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('isolates Nightly checks and clears old assets on channel errors', async () => {
    expect(compareSemver('2.4.0-nightly.10', '2.4.0-nightly.9')).toBe(1);
    const nightly = JSON.parse(JSON.stringify(manifest).replaceAll('2.4.1', '2.4.0-nightly.10'));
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
    const data = await readLatestRelease(DEFAULT_GITHUB_RELEASE_FEED, false, '2.4.0', new AbortController().signal);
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
    const current = { version: '2.4.0', sha256: {
      'VIGIL-Setup-2.4.0.exe': 'a'.repeat(64), 'VIGIL-Portable-2.4.0.exe': 'b'.repeat(64),
    } };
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

describe('public release fallback', () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  const check = () => readLatestRelease(DEFAULT_GITHUB_RELEASE_FEED, false, '2.4.0', new AbortController().signal);
  const tag = 'https://github.com/Charlie929-dot/vigil/releases/tag/v2.4.1';
  function missingManifest(location: string) {
    const request = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location } }));
    vi.stubGlobal('fetch', request);
    return request;
  }

  it('only offers Windows binaries listed in the matching release checksums', async () => {
    const request = missingManifest(tag);
    request.mockResolvedValueOnce(new Response('a'.repeat(64) + '  VIGIL-Setup-2.4.1.exe'));
    const result = await check();
    expect(result?.assets?.map(a => a.name)).toEqual(['SHA256SUMS.txt', 'VIGIL-Setup-2.4.1.exe']);
    expect(request.mock.calls.every(([, init]) => init.redirect === 'manual')).toBe(true);
  });

  it('does not invent an installer for an incomplete release', async () => {
    missingManifest(tag).mockResolvedValueOnce(new Response('missing'));
    expect(selectWindowsAsset((await check())!.assets!, false).installer).toBeUndefined();
  });

  it.each([tag.replace('Charlie929-dot', 'other'), tag + '/extra', 'http://127.0.0.1/'])('rejects %s', async location => {
    const request = missingManifest(location);
    await expect(check()).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(2);
  });
});

describe('update cache hygiene', () => {
  const makeUpdater = () => new AppUpdater({ onStateChange: vi.fn(), onBeforeInstallQuit: vi.fn() });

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
      const manifest = {
        version: '2.4.1',
        sha256: { [name]: hash, 'VIGIL-Portable-2.4.1.exe': 'b'.repeat(64) },
      };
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
      const manifest = {
        version: '2.4.1',
        sha256: { [name]: hash, 'VIGIL-Portable-2.4.1.exe': 'b'.repeat(64) },
      };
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
