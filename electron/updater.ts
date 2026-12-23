import { updateScript,waitForInstaller } from './updateHandoff';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import type { AppUpdateState } from './sharedTypes';

const releases = 'https://github.com/Charlie929-dot/vigil/releases';
export const DEFAULT_GITHUB_RELEASE_FEED = releases + '/latest/download/latest.json';

export const NIGHTLY_FEED = releases + '/download/nightly/latest.json';

export interface ReleaseAsset {
  name: string;
  browser_download_url: string;
  size?: number;
  sha256?: string;
}

export interface ReleasePayload {
  tag_name?: string;
  body?: string;
  html_url?: string;
  assets?: ReleaseAsset[];
}

export function normalizeVersion(raw: string): string {
  return String(raw || '').trim().replace(/^v/i, '');
}

export function compareSemver(a: string, b: string): number {
  const parse = (v: string) => {
    const clean = normalizeVersion(v);
    const [core, pre = ''] = clean.split('-', 2);
    const nums = core.split('.').map((n) => {
      const parsed = Number.parseInt(n, 10);
      return Number.isFinite(parsed) ? parsed : 0;
    });
    while (nums.length < 3) nums.push(0);
    return { nums: nums.slice(0, 3), pre };
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] > pb.nums[i] ? 1 : -1;
  }
  if (!pa.pre && pb.pre) return 1;
  if (pa.pre && !pb.pre) return -1;
  if (pa.pre === pb.pre) return 0;
  if (/^nightly\.\d+$/.test(pa.pre) && /^nightly\.\d+$/.test(pb.pre)) {
    return Math.sign(Number(pa.pre.slice(8)) - Number(pb.pre.slice(8)));
  }
  return pa.pre > pb.pre ? 1 : -1;
}

export function parseSha256Sums(content: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const rawLine of String(content || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line);
    if (!match) continue;
    const hash = match[1].toLowerCase();
    const file = path.basename(match[2].trim());
    if (file) map.set(file, hash);
  }
  return map;
}

export function selectWindowsAsset(
  assets: ReleaseAsset[],
  isPortable: boolean,
): { installer?: ReleaseAsset; checksums?: ReleaseAsset } {
  const list = Array.isArray(assets) ? assets : [];
  const checksums = list.find((a) => /^sha256sums(\.txt)?$/i.test(String(a?.name || '').trim()));
  const setup = list.find((a) => /vigil-setup-.*\.exe$/i.test(String(a?.name || '').trim()));
  const portable = list.find((a) => /vigil-portable-.*\.exe$/i.test(String(a?.name || '').trim()));
  const fallbackExe = list.find((a) => /\.exe$/i.test(String(a?.name || '').trim()));
  const installer = isPortable ? portable || setup || fallbackExe : setup || portable || fallbackExe;
  return { installer, checksums };
}

const ALLOWED_GITHUB_UPDATE_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

export function isAllowedDownloadUrl(rawUrl: string, allowLoopback = false): boolean {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    if (u.protocol === 'https:') {
      return ALLOWED_GITHUB_UPDATE_HOSTS.has(host);
    }
    if (
      allowLoopback &&
      u.protocol === 'http:' &&
      (host === '127.0.0.1' || host === 'localhost')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function resolveUpdateFeedUrl(
  envUrl?: string,
  isPackaged = false,
): { url: string; allowLoopback: boolean } {
  if (isPackaged) {
    return { url: DEFAULT_GITHUB_RELEASE_FEED, allowLoopback: false };
  }
  const trimmed = String(envUrl || '').trim();
  if (trimmed && isAllowedDownloadUrl(trimmed, true)) {
    return { url: trimmed, allowLoopback: trimmed.startsWith('http://') };
  }
  return { url: DEFAULT_GITHUB_RELEASE_FEED, allowLoopback: false };
}

async function fetchAllowedUpdateUrl(
  initialUrl: string,
  init: RequestInit,
  allowLoopback: boolean,
  maxRedirects = 5,
): Promise<Response> {
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    if (!isAllowedDownloadUrl(currentUrl, allowLoopback)) {
      throw new Error('更新地址不在受信任的 GitHub 发布域名白名单内，已拒绝访问');
    }
    const res = await fetch(currentUrl, { ...init, redirect: 'manual' });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      await res.body?.cancel?.().catch(() => {});
      if (!loc) {
        throw new Error(`更新服务器返回无效重定向（HTTP ${res.status}）`);
      }
      currentUrl = new URL(loc, currentUrl).toString();
      continue;
    }
    return res;
  }
  throw new Error('更新下载重定向次数过多');
}

async function readUpdateText(res: Response, limit: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) throw new Error('更新服务器返回空内容');
  const decoder = new TextDecoder();
  let text = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    limit -= value.byteLength;
    if (limit < 0) {
      await reader.cancel();
      throw new Error('更新信息过大');
    }
    text += decoder.decode(value, { stream: true });
  }
}

function releaseAsset(tag: string, name: string): ReleaseAsset {
  return { name, browser_download_url: releases + '/download/' + tag + '/' + name };
}

function parseManifest(nightly: boolean, manifest: { version?: unknown; sha256?: Record<string, unknown> }): ReleasePayload {
  const version = manifest?.version;
  const pattern = nightly ? /^\d{1,9}\.\d{1,9}\.\d{1,9}-nightly\.\d{1,12}$/ : /^\d{1,9}\.\d{1,9}\.\d{1,9}$/;
  if (typeof version !== 'string' || !pattern.test(version)) {
    throw new Error('latest.json 版本号无效');
  }
  const tag = nightly ? 'nightly' : 'v' + version;
  const assets = ['Setup', 'Portable'].map(kind => {
    const name = `VIGIL-${kind}-${version}.exe`;
    const hash = manifest.sha256?.[name];
    if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/i.test(hash)) {
      throw new Error(`latest.json 缺少有效的 ${name} 校验值`);
    }
    return { ...releaseAsset(tag, name), sha256: hash.toLowerCase() };
  });
  return {
    tag_name: 'v' + version,
    html_url: releases + '/tag/' + tag,
    assets: [...assets, releaseAsset(tag, 'SHA256SUMS.txt')],
  };
}

export async function readLatestRelease(url: string, allowLoopback: boolean, current: string, signal: AbortSignal): Promise<ReleasePayload> {
  const headers = { 'User-Agent': 'VIGIL/' + current };
  const res = await fetchAllowedUpdateUrl(url, { headers, signal }, allowLoopback);
  if (res.ok) {
    const data = JSON.parse(await readUpdateText(res, 65536));
    // Preserve the unpackaged development fixture format.
    if (url !== DEFAULT_GITHUB_RELEASE_FEED && url !== NIGHTLY_FEED && data?.tag_name) return data;
    return parseManifest(url === NIGHTLY_FEED, data);
  }
  await res.body?.cancel();
  if (url !== DEFAULT_GITHUB_RELEASE_FEED || res.status !== 404) {
    throw new Error(`检查更新失败（HTTP ${res.status}）`);
  }

  // Older releases have SHA256SUMS.txt but no latest.json.
  const latest = await fetch(releases + '/latest', { headers, signal, redirect: 'manual' });
  await latest.body?.cancel();
  const location = latest.headers.get('location') || '';
  const tag = location.split('/').pop() || '';
  if (![301, 302, 307, 308].includes(latest.status) || !/^v\d+\.\d+\.\d+$/.test(tag) ||
      location !== releases + '/tag/' + tag) {
    throw new Error('无法确认 GitHub 官方发布版本');
  }
  const release: ReleasePayload = { tag_name: tag, html_url: location };
  if (compareSemver(tag, current) <= 0) return release;
  const asset = (name: string) => releaseAsset(tag, name);
  const sums = asset('SHA256SUMS.txt');
  const manifest = await fetchAllowedUpdateUrl(sums.browser_download_url, { headers, signal }, false);
  if (!manifest.ok) {
    await manifest.body?.cancel();
    throw new Error(`下载 SHA256SUMS.txt 失败（HTTP ${manifest.status}）`);
  }
  const hashes = parseSha256Sums(await readUpdateText(manifest, 65536));
  const names = ['Setup', 'Portable'].map(kind => `VIGIL-${kind}-${normalizeVersion(tag)}.exe`);
  release.assets = [sums, ...names.filter(name => hashes.has(name)).map(asset)];
  return release;
}

async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex').toLowerCase()));
  });
}

export class AppUpdater {
  private state: AppUpdateState;
  private onStateChange: (state: AppUpdateState) => void;
  private onBeforeInstallQuit: () => void;
  private installerAsset: ReleaseAsset | null = null;
  private checksumAsset: ReleaseAsset | null = null;
  private allowLoopbackFeed = false;
  private checkTimer?: ReturnType<typeof setTimeout>;
  private checking?: AbortController;
  private downloadedFilePath: string | null = null;

  constructor(opts: {
    onStateChange: (state: AppUpdateState) => void;
    onBeforeInstallQuit: () => void;
  }) {
    this.onStateChange = opts.onStateChange;
    this.onBeforeInstallQuit = opts.onBeforeInstallQuit;
    const isPortable = Boolean(process.env.PORTABLE_EXECUTABLE_FILE);
    this.state = {
      phase: 'idle',
      channel: app.getVersion().includes('-nightly.') ? 'nightly' : 'stable',
      currentVersion: app.getVersion(),
      isPortable,
    };
  }

  public getState(): AppUpdateState {
    return { ...this.state };
  }

  private setState(patch: Partial<AppUpdateState>): AppUpdateState {
    this.state = { ...this.state, ...patch };
    this.onStateChange(this.getState());
    return this.getState();
  }

  private autoEnabled = false;
  private failures = 0;
  private lastRecovery = -Infinity;

  private scheduleCheck(delay: number): void {
    if (!this.autoEnabled) return;
    clearTimeout(this.checkTimer);
    this.checkTimer = setTimeout(() => {
      this.checkTimer = undefined;
      this.runAutoCheck();
    }, delay);
    this.checkTimer.unref?.();
  }

  private runAutoCheck(): void {
    if (!this.autoEnabled) return;
    if (['idle', 'up_to_date', 'error'].includes(this.state.phase)) {
      void this.checkForUpdates();
    } else {
      this.scheduleCheck(600_000);
    }
  }

  public startAutoChecks(): void {
    if (this.autoEnabled) return;
    this.autoEnabled = true;
    this.scheduleCheck(5000);
  }

  public readonly checkOnRecovery = (): void => {
    // Resume and network restoration commonly arrive together.
    if (!this.autoEnabled || this.checking || performance.now() - this.lastRecovery < 15_000) return;
    this.lastRecovery = performance.now();
    this.runAutoCheck();
  };

  public stopAutoChecks(): void {
    this.autoEnabled = false;
    clearTimeout(this.checkTimer);
    this.checkTimer = undefined;
    this.checking?.abort();
    this.checking = undefined;
    if (this.state.phase === 'checking') this.state = { ...this.state, phase: 'idle' };
    this.failures = 0;
    this.lastRecovery = -Infinity;
  }

  public async checkForUpdates(channel = this.state.channel): Promise<AppUpdateState> {
    if (channel !== 'stable' && channel !== 'nightly') throw new Error('无效更新渠道');
    if (this.state.phase === 'checking' || this.state.phase === 'downloading' || this.state.phase === 'verifying' || this.state.phase === 'installing') {
      return this.getState();
    }
    const { url, allowLoopback } = channel === 'nightly'
      ? { url: NIGHTLY_FEED, allowLoopback: false }
      : resolveUpdateFeedUrl(process.env.VIGIL_UPDATE_URL, app.isPackaged);
    this.installerAsset = null;
    this.checksumAsset = null;
    this.downloadedFilePath = null;
    this.allowLoopbackFeed = allowLoopback;
    const controller = new AbortController();
    this.checking = controller;
    this.state = { phase: 'checking', channel, currentVersion: this.state.currentVersion, isPortable: this.state.isPortable };
    this.onStateChange(this.getState());

    try {
      const timeout = setTimeout(() => controller.abort(), 12_000);
      let data: ReleasePayload;
      try {
        data = await readLatestRelease(url, allowLoopback, this.state.currentVersion, controller.signal);
      } finally {
        clearTimeout(timeout);
      }

      if (this.checking !== controller) return this.getState();
      const latestVersion = normalizeVersion(data.tag_name || '');
      if (!latestVersion) {
        throw new Error('更新源未返回有效版本号');
      }

      const cmp = compareSemver(latestVersion, this.state.currentVersion);
      // An explicit switch may select a prerelease of the same base version.
      const sameBaseNightly = channel === 'nightly' && latestVersion.split('-')[0] === this.state.currentVersion;
      if (cmp <= 0 && !sameBaseNightly) {
        this.installerAsset = null;
        this.checksumAsset = null;
        return this.setState({
          phase: 'up_to_date',
          latestVersion,
          releaseUrl: data.html_url,
          checkedAt: Date.now(),
          error: undefined,
        });
      }

      const { installer, checksums } = selectWindowsAsset(data.assets || [], this.state.isPortable);
      if (!installer || !isAllowedDownloadUrl(installer.browser_download_url, allowLoopback)) {
        throw new Error(`发现新版本 v${latestVersion}，但未找到有效的 Windows 安装包`);
      }
      if (!checksums || !isAllowedDownloadUrl(checksums.browser_download_url, allowLoopback)) {
        throw new Error(`发现新版本 v${latestVersion}，但缺少 SHA256SUMS.txt 校验文件，已拒绝不安全更新`);
      }

      this.installerAsset = installer;
      this.checksumAsset = checksums;
      this.downloadedFilePath = null;

      return this.setState({
        phase: 'available',
        latestVersion,
        releaseNotes: String(data.body || '').trim().slice(0, 1800),
        releaseUrl: data.html_url,
        assetName: installer.name,
        totalBytes: installer.size,
        percent: 0,
        receivedBytes: 0,
        verifiedSha256: undefined,
        checkedAt: Date.now(),
        error: undefined,
      });
    } catch (err) {
      if (this.checking !== controller) return this.getState();
      const msg =
        err instanceof Error && err.name === 'AbortError'
          ? '连接更新服务器超时，请稍后重试'
          : err instanceof Error
            ? err.message
            : '检查更新失败';
      return this.setState({
        phase: 'error',
        checkedAt: Date.now(),
        error: msg,
      });
    } finally {
      if (this.checking === controller) {
        this.checking = undefined;
        this.failures = this.state.phase === 'error' ? Math.min(3, this.failures + 1) : 0;
        this.scheduleCheck(this.failures === 1 ? 60_000 : this.failures === 2 ? 300_000 : 600_000);
      }
    }
  }

  public async downloadUpdate(): Promise<AppUpdateState> {
    if (this.state.phase === 'checking') return this.getState();
    if (!this.installerAsset || !this.checksumAsset) {
      return this.setState({ phase: 'error', error: '请先检查更新以获取新版本信息' });
    }
    if (this.state.phase === 'downloading' || this.state.phase === 'verifying' || this.state.phase === 'installing') {
      return this.getState();
    }

    const installer = this.installerAsset;
    const checksums = this.checksumAsset;
    const safeName = path.basename(installer.name);
    const updateDir = path.join(app.getPath('temp'), 'vigil-update');
    const targetPath = path.join(updateDir, safeName);

    this.setState({
      phase: 'downloading',
      percent: 0,
      receivedBytes: 0,
      totalBytes: installer.size,
      error: undefined,
    });

    try {
      fs.mkdirSync(updateDir, { recursive: true });
      if (fs.existsSync(targetPath)) {
        try {
          fs.unlinkSync(targetPath);
        } catch {
          // ignore
        }
      }

      const res = await fetchAllowedUpdateUrl(
        installer.browser_download_url,
        {
          headers: { 'User-Agent': `VIGIL/${this.state.currentVersion}` },
        },
        this.allowLoopbackFeed,
      );
      if (!res.ok || !res.body) {
        throw new Error(`下载安装包失败（HTTP ${res.status}）`);
      }

      const headerTotal = Number(res.headers.get('content-length') || 0);
      const totalBytes = headerTotal > 0 ? headerTotal : installer.size || 0;
      const fileStream = fs.createWriteStream(targetPath);
      const reader = res.body.getReader();
      let receivedBytes = 0;
      let lastEmitAt = 0;

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            receivedBytes += value.byteLength;
            if (!fileStream.write(value)) {
              await new Promise<void>((resolve) => fileStream.once('drain', resolve));
            }
            const now = Date.now();
            if (now - lastEmitAt >= 120) {
              lastEmitAt = now;
              const percent = totalBytes > 0 ? Math.min(99, Math.round((receivedBytes / totalBytes) * 100)) : 0;
              this.setState({ phase: 'downloading', receivedBytes, totalBytes, percent });
            }
          }
        }
      } finally {
        await new Promise<void>((resolve, reject) => {
          fileStream.end((err?: Error | null) => (err ? reject(err) : resolve()));
        });
      }

      this.setState({ phase: 'verifying', receivedBytes, totalBytes, percent: 100 });

      const sumRes = await fetchAllowedUpdateUrl(
        checksums.browser_download_url,
        {
          headers: { 'User-Agent': `VIGIL/${this.state.currentVersion}` },
        },
        this.allowLoopbackFeed,
      );
      if (!sumRes.ok) {
        throw new Error(`下载 SHA256SUMS.txt 失败（HTTP ${sumRes.status}）`);
      }
      const sumText = await readUpdateText(sumRes, 65536);
      const map = parseSha256Sums(sumText);
      const expectedHash = map.get(safeName);
      if (!expectedHash) {
        throw new Error(`SHA256SUMS.txt 中未找到 ${safeName} 的校验值，已中止安装`);
      }

      const actualHash = await computeFileSha256(targetPath);
      if (actualHash !== expectedHash || (installer.sha256 && actualHash !== installer.sha256)) {
        try {
          fs.unlinkSync(targetPath);
        } catch {
          // ignore
        }
        throw new Error('安装包 SHA-256 校验不匹配，文件可能已损坏或被篡改，已删除');
      }

      this.downloadedFilePath = targetPath;
      return this.setState({
        phase: 'ready',
        percent: 100,
        verifiedSha256: actualHash,
        error: undefined,
      });
    } catch (err) {
      try {
        if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath);
      } catch {
        // ignore
      }
      return this.setState({
        phase: 'error',
        error: err instanceof Error ? err.message : '下载或校验更新包失败',
      });
    }
  }

  public async installDownloadedUpdate(): Promise<{ ok: boolean; error?: string }> {
    if (this.state.phase !== 'ready' || !this.downloadedFilePath || !fs.existsSync(this.downloadedFilePath)) {
      return { ok: false, error: '尚未下载并校验新版本安装包' };
    }
    if (process.platform !== 'win32') {
      return { ok: false, error: '自动覆盖安装当前仅支持 Windows' };
    }

    const installerPath = this.downloadedFilePath;
    this.setState({ phase: 'installing', error: undefined });

    try {
      const hash=this.state.verifiedSha256;
      if(!hash||await computeFileSha256(installerPath)!==hash)throw new Error('安装包变更，请重新下载');
      const log=path.join(app.getPath('userData'),'update-handoff.log');
      await waitForInstaller(updateScript(process.pid,process.execPath,installerPath,hash,log,this.state.isPortable));
      this.onBeforeInstallQuit();
      app.isQuitting = true;
      setTimeout(() => app.quit(), 150);
      return { ok: true };
    } catch (err) {
      this.setState({ phase: 'error', error: err instanceof Error ? err.message : '启动自动升级失败' });
      return { ok: false, error: this.state.error };
    }
  }
}
