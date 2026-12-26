import { updateScript,waitForInstaller } from './updateHandoff';
import {
  UPDATE_SIGNING_PUBLIC_KEY_PEM,
  verifyInstallerAuthenticode,
  verifyUpdateManifestSignature,
  verifyReleaseNotes,
} from './updateSigning';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import type { AppUpdateCompleted, AppUpdateState } from './sharedTypes';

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

async function followAllowedUpdateRedirects(
  initialUrl: string,
  init: RequestInit,
  allowLoopback: boolean,
  maxRedirects: number,
  send: (url: string, init: RequestInit) => Promise<Response>,
): Promise<Response> {
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    if (!isAllowedDownloadUrl(currentUrl, allowLoopback)) {
      throw new Error('更新地址不在受信任的 GitHub 发布域名白名单内，已拒绝访问');
    }
    const res = await send(currentUrl, init);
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

async function fetchAllowedUpdateUrl(
  initialUrl: string,
  init: RequestInit,
  allowLoopback: boolean,
  maxRedirects = 5,
): Promise<Response> {
  return followAllowedUpdateRedirects(
    initialUrl,
    init,
    allowLoopback,
    maxRedirects,
    (url, requestInit) => fetch(url, { ...requestInit, redirect: 'manual' }),
  );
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

function parseManifest(
  nightly: boolean,
  manifest: { version?: unknown; sha256?: Record<string, unknown>; signature?: unknown; notes?: unknown; notesSignature?: unknown },
  publicKeyPem: string,
): ReleasePayload {
  const version = manifest?.version;
  const pattern = nightly ? /^\d{1,9}\.\d{1,9}\.\d{1,9}-nightly\.\d{1,12}$/ : /^\d{1,9}\.\d{1,9}\.\d{1,9}$/;
  if (typeof version !== 'string' || !pattern.test(version)) {
    throw new Error('latest.json 版本号无效');
  }
  const rawSha = manifest?.sha256;
  if (!rawSha || typeof rawSha !== 'object' || Array.isArray(rawSha)) {
    throw new Error('latest.json 缺少校验值');
  }
  const normalizedSha: Record<string, string> = {};
  for (const [name, value] of Object.entries(rawSha)) {
    normalizedSha[name] = typeof value === 'string' ? value.toLowerCase() : '';
  }
  const signature = typeof manifest?.signature === 'string' ? manifest.signature : '';
  let signedOk = false;
  try {
    signedOk = verifyUpdateManifestSignature(publicKeyPem, version, normalizedSha, signature);
  } catch {
    signedOk = false;
  }
  if (!signedOk) {
    throw new Error('latest.json 签名校验失败，已拒绝更新');
  }
  const tag = nightly ? 'nightly' : 'v' + version;
  const assets = ['Setup', 'Portable'].map(kind => {
    const name = `VIGIL-${kind}-${version}.exe`;
    const hash = normalizedSha[name];
    if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/i.test(hash)) {
      throw new Error(`latest.json 缺少有效的 ${name} 校验值`);
    }
    return { ...releaseAsset(tag, name), sha256: hash.toLowerCase() };
  });
  return {
    tag_name: 'v' + version,
    body: typeof manifest.notes === 'string' && typeof manifest.notesSignature === 'string' &&
      verifyReleaseNotes(publicKeyPem, version, normalizedSha, manifest.notes, manifest.notesSignature)
      ? manifest.notes : undefined,
    html_url: releases + '/tag/' + tag,
    assets: [...assets, releaseAsset(tag, 'SHA256SUMS.txt')],
  };
}

export async function readLatestRelease(
  url: string,
  allowLoopback: boolean,
  current: string,
  signal: AbortSignal,
  publicKeyPem = UPDATE_SIGNING_PUBLIC_KEY_PEM,
): Promise<ReleasePayload> {
  const headers = { 'User-Agent': 'VIGIL/' + current };
  const res = await fetchAllowedUpdateUrl(url, { headers, signal }, allowLoopback);
  if (res.ok) {
    const data = JSON.parse(await readUpdateText(res, 65536));
    // Preserve the unpackaged development fixture format.
    if (url !== DEFAULT_GITHUB_RELEASE_FEED && url !== NIGHTLY_FEED && data?.tag_name) return data;
    return parseManifest(url === NIGHTLY_FEED, data, publicKeyPem);
  }
  await res.body?.cancel();
  throw new Error(`检查更新失败（HTTP ${res.status}）`);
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

const UPDATE_CACHE_DIR_NAME = 'vigil-update';
const PART_SUFFIX = '.part';
const PART_META_SUFFIX = '.part.json';
const UPDATE_RESTART_MARKER_FILE = 'update-restart-marker.json';
const UPDATE_RESTART_MARKER_MAX_BYTES = 16 * 1024;
export const UPDATE_RESTART_MARKER_TTL_MS = 24 * 60 * 60 * 1000;
const SAFE_UPDATE_VERSION = /^\d{1,9}\.\d{1,9}\.\d{1,9}(?:-[0-9A-Za-z][0-9A-Za-z.-]{0,39})?$/;

export function sanitizeUpdateVersion(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const normalized = normalizeVersion(raw);
  return SAFE_UPDATE_VERSION.test(normalized) ? normalized : undefined;
}

function updateRestartMarkerPath(): string | null {
  try {
    const dir = app.getPath('userData');
    if (typeof dir !== 'string' || !dir.trim()) return null;
    return path.join(dir, UPDATE_RESTART_MARKER_FILE);
  } catch {
    return null;
  }
}

// The marker lives in a user-writable directory, so it is only display data:
// validate fields and the running version, never use it for installer or trust decisions.
export function writeUpdateRestartMarker(
  entry: Partial<AppUpdateCompleted> & { toVersion: string },
  now = Date.now(),
): boolean {
  const target = updateRestartMarkerPath();
  if (!target) return false;
  const toVersion = sanitizeUpdateVersion(entry.toVersion);
  const fromVersion = sanitizeUpdateVersion(entry.fromVersion);
  if (!toVersion || !fromVersion) return false;
  const installedAt = typeof entry.installedAt === 'number' && Number.isFinite(entry.installedAt)
    ? entry.installedAt
    : now;
  const releaseNotes = typeof entry.releaseNotes === 'string' ? entry.releaseNotes.trim().slice(0, 1800) : '';
  const releaseUrl = typeof entry.releaseUrl === 'string' && isAllowedDownloadUrl(entry.releaseUrl, false)
    ? entry.releaseUrl
    : undefined;
  const payload: AppUpdateCompleted = {
    fromVersion,
    toVersion,
    installedAt,
    ...(releaseNotes ? { releaseNotes } : {}),
    ...(releaseUrl ? { releaseUrl } : {}),
    ...(entry.channel === 'stable' || entry.channel === 'nightly' ? { channel: entry.channel } : {}),
  };
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, target);
    return true;
  } catch {
    removeFileSafe(tmp);
    return false;
  }
}

export function parseUpdateRestartMarker(
  raw: unknown,
  runningVersion: string,
  now = Date.now(),
): AppUpdateCompleted | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const data = raw as Record<string, unknown>;
  const running = sanitizeUpdateVersion(runningVersion);
  const toVersion = sanitizeUpdateVersion(data.toVersion);
  const fromVersion = sanitizeUpdateVersion(data.fromVersion);
  if (!running || !toVersion || !fromVersion || running !== toVersion) return null;
  const installedAt = data.installedAt;
  if (typeof installedAt !== 'number' || !Number.isFinite(installedAt)) return null;
  if (installedAt > now + 5 * 60_000 || now - installedAt > UPDATE_RESTART_MARKER_TTL_MS) return null;
  const releaseNotes = typeof data.releaseNotes === 'string' ? data.releaseNotes.trim().slice(0, 1800) : '';
  const releaseUrl = typeof data.releaseUrl === 'string' && isAllowedDownloadUrl(data.releaseUrl, false)
    ? data.releaseUrl
    : undefined;
  const channel = data.channel === 'stable' || data.channel === 'nightly' ? data.channel : undefined;
  return {
    fromVersion,
    toVersion,
    installedAt,
    ...(releaseNotes ? { releaseNotes } : {}),
    ...(releaseUrl ? { releaseUrl } : {}),
    ...(channel ? { channel } : {}),
  };
}

export function consumeUpdateRestartMarker(runningVersion: string, now = Date.now()): AppUpdateCompleted | null {
  const target = updateRestartMarkerPath();
  if (!target) return null;
  let raw: unknown;
  let readable = false;
  try {
    const stat = fs.lstatSync(target);
    if (stat.isFile() && stat.size > 0 && stat.size <= UPDATE_RESTART_MARKER_MAX_BYTES) {
      raw = JSON.parse(fs.readFileSync(target, 'utf8'));
      readable = true;
    }
  } catch {
    // Missing, unreadable or malformed markers are rejected and cleaned up below.
  }
  try {
    fs.rmSync(target, { force: true });
  } catch {
    // ignore cleanup failures
  }
  return readable ? parseUpdateRestartMarker(raw, runningVersion, now) : null;
}

export const UPDATE_DOWNLOAD_TIMEOUTS = {
  checksumsMs: 15_000,
  headersMs: 20_000,
  stallMs: 20_000,
} as const;

export const UPDATE_DOWNLOAD_RETRY = {
  maxConsecutive: 3,
  maxTotalAttempts: 8,
  progressResetBytes: 512 * 1024,
  baseBackoffMs: 2_000,
} as const;

const TRANSIENT_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

interface PartMeta {
  sha256: string;
  etag?: string;
  lastModified?: string;
  totalBytes?: number;
}

class DownloadAttemptError extends Error {
  constructor(
    message: string,
    public readonly kind: 'transient' | 'permanent' | 'reset_range' | 'fail_closed',
    public readonly canRetryDownload: boolean,
    public readonly keepPartial = true,
  ) {
    super(message);
    this.name = 'DownloadAttemptError';
  }
}

function samePath(a: string, b: string): boolean {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

export function isUpdatePackageName(name: string): boolean {
  return /^VIGIL-(?:Setup|Portable)-.+\.exe$/i.test(name);
}

function extractPackageNameFromCacheEntry(name: string): string | null {
  if (isUpdatePackageName(name)) return name;
  if (name.endsWith(PART_SUFFIX)) {
    const base = name.slice(0, -PART_SUFFIX.length);
    if (isUpdatePackageName(base)) return base;
  }
  if (name.endsWith(PART_META_SUFFIX)) {
    const base = name.slice(0, -PART_META_SUFFIX.length);
    if (isUpdatePackageName(base)) return base;
  }
  return null;
}

function partFilePath(targetPath: string): string {
  return targetPath + PART_SUFFIX;
}

function partMetaFilePath(targetPath: string): string {
  return targetPath + PART_META_SUFFIX;
}

function removeFileSafe(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // ignore files locked by another process
  }
}

function discardPartial(targetPath: string): void {
  removeFileSafe(partFilePath(targetPath));
  removeFileSafe(partMetaFilePath(targetPath));
}

function sanitizeHeaderToken(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 512 || /[\r\n]/.test(trimmed)) return undefined;
  return trimmed;
}

function readPartMeta(metaPath: string, expectedSha256: string): PartMeta | null {
  try {
    const stat = fs.lstatSync(metaPath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > 16 * 1024) return null;
    const raw = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const sha256 = typeof raw.sha256 === 'string' ? raw.sha256.toLowerCase() : '';
    if (!/^[a-f0-9]{64}$/.test(sha256) || sha256 !== expectedSha256.toLowerCase()) return null;
    const totalBytes = typeof raw.totalBytes === 'number' && Number.isSafeInteger(raw.totalBytes) && raw.totalBytes > 0
      ? raw.totalBytes
      : undefined;
    return {
      sha256,
      etag: sanitizeHeaderToken(raw.etag),
      lastModified: sanitizeHeaderToken(raw.lastModified),
      totalBytes,
    };
  } catch {
    return null;
  }
}

function writePartMeta(metaPath: string, meta: PartMeta): void {
  const tmpPath = `${metaPath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(meta), 'utf8');
    fs.renameSync(tmpPath, metaPath);
  } catch {
    removeFileSafe(tmpPath);
  }
}

function readResumableProgress(
  targetPath: string,
  expectedSha256: string,
  knownTotalBytes?: number,
): { offset: number; meta: PartMeta } | null {
  const meta = readPartMeta(partMetaFilePath(targetPath), expectedSha256);
  if (!meta) return null;
  try {
    const stat = fs.lstatSync(partFilePath(targetPath));
    if (!stat.isFile() || stat.size <= 0) return null;
    const limit = meta.totalBytes || (knownTotalBytes && knownTotalBytes > 0 ? knownTotalBytes : undefined);
    if (limit !== undefined && stat.size > limit) return null;
    return { offset: stat.size, meta };
  } catch {
    return null;
  }
}

export function parseContentRange(
  header: string | null,
): { start: number; end: number; total?: number } | null {
  if (!header) return null;
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(header.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = match[3] === '*' ? undefined : Number(match[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return null;
  if (total !== undefined && (!Number.isSafeInteger(total) || total <= end)) return null;
  return { start, end, total };
}

function isRealDirectory(dir: string): boolean {
  try {
    return fs.lstatSync(dir).isDirectory();
  } catch {
    return false;
  }
}

export function pruneUpdateCache(dir: string, keepFile?: string | null): string[] {
  const removed: string[] = [];
  if (!isRealDirectory(dir)) return removed;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return removed;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) continue;
    const baseName = extractPackageNameFromCacheEntry(entry.name);
    if (!baseName) continue;
    const full = path.join(dir, entry.name);
    if (keepFile && samePath(path.join(dir, baseName), keepFile)) continue;
    try {
      fs.unlinkSync(full);
      removed.push(full);
    } catch {
      // ignore files locked by a running installer or another process
    }
  }
  return removed;
}

export function newestUpdatePackage(dir: string): string | null {
  if (!isRealDirectory(dir)) return null;
  try {
    let newest: { file: string; mtimeMs: number } | null = null;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() || !isUpdatePackageName(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const stat = fs.lstatSync(full);
      if (!stat.isFile()) continue;
      if (!newest || stat.mtimeMs > newest.mtimeMs) newest = { file: full, mtimeMs: stat.mtimeMs };
    }
    return newest?.file ?? null;
  } catch {
    return null;
  }
}

function newestResumablePackage(dir: string): { exePath: string; mtimeMs: number } | null {
  if (!isRealDirectory(dir)) return null;
  try {
    let newest: { exePath: string; mtimeMs: number } | null = null;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() || !entry.name.endsWith(PART_SUFFIX)) continue;
      const baseName = entry.name.slice(0, -PART_SUFFIX.length);
      if (!isUpdatePackageName(baseName)) continue;
      const exePath = path.join(dir, baseName);
      const partPath = partFilePath(exePath);
      const metaPath = partMetaFilePath(exePath);
      try {
        const partStat = fs.lstatSync(partPath);
        const metaStat = fs.lstatSync(metaPath);
        if (!partStat.isFile() || !metaStat.isFile() || partStat.size <= 0) continue;
        if (!newest || partStat.mtimeMs > newest.mtimeMs) {
          newest = { exePath, mtimeMs: partStat.mtimeMs };
        }
      } catch {
        continue;
      }
    }
    return newest;
  } catch {
    return null;
  }
}

async function fetchWithAttemptTimeout(
  url: string,
  init: RequestInit,
  allowLoopback: boolean,
  timeoutMs: number,
  parentSignal: AbortSignal,
  timeoutMessage: string,
): Promise<{ res: Response; attemptController: AbortController; timedOut: () => boolean }> {
  const attemptController = new AbortController();
  let didTimeout = false;
  const onParentAbort = () => attemptController.abort();
  if (parentSignal.aborted) {
    attemptController.abort();
  } else {
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => {
    didTimeout = true;
    attemptController.abort();
  }, timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchAllowedUpdateUrl(url, { ...init, signal: attemptController.signal }, allowLoopback);
    return { res, attemptController, timedOut: () => didTimeout };
  } catch (err) {
    if (parentSignal.aborted) throw err;
    if (didTimeout) throw new DownloadAttemptError(timeoutMessage, 'transient', true, true);
    throw err;
  } finally {
    clearTimeout(timer);
    parentSignal.removeEventListener('abort', onParentAbort);
  }
}

async function readChunkWithStallTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  stallMs: number,
  signal: AbortSignal,
  onTimeout: () => void,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (signal.aborted) {
    throw Object.assign(new Error('下载已中止'), { name: 'AbortError' });
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      reader.read(),
      new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(Object.assign(new Error('下载已中止'), { name: 'AbortError' }));
        signal.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(() => {
          onTimeout();
          reject(new DownloadAttemptError('下载连接长时间无响应，正在尝试恢复…', 'transient', true, true));
        }, stallMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

async function writeChunkSafe(
  stream: fs.WriteStream,
  chunk: Uint8Array,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted || stream.destroyed) throw new Error('下载已中止');
  if (stream.write(chunk)) return;
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      stream.off('drain', onDrain);
      stream.off('error', onError);
      stream.off('close', onClose);
      signal.removeEventListener('abort', onAbort);
    };
    const onDrain = () => { cleanup(); resolve(); };
    const onError = (err: Error) => { cleanup(); reject(err); };
    const onClose = () => { cleanup(); reject(new Error('写入流已提前关闭')); };
    const onAbort = () => { cleanup(); reject(new Error('下载已中止')); };
    stream.once('drain', onDrain);
    stream.once('error', onError);
    stream.once('close', onClose);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function closeWriteStreamSafe(stream: fs.WriteStream, abort: boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    if (stream.closed) {
      resolve();
      return;
    }
    if (stream.destroyed) {
      if (abort) resolve();
      else reject(new Error('写入流已中断'));
      return;
    }
    const onClose = () => {
      stream.off('error', onError);
      resolve();
    };
    const onError = (err: Error) => {
      stream.off('close', onClose);
      if (abort) resolve();
      else reject(err);
    };
    stream.once('close', onClose);
    stream.once('error', onError);
    if (abort) stream.destroy();
    else stream.end();
  });
}

function computePercent(receivedBytes: number, totalBytes?: number): number {
  if (!totalBytes || totalBytes <= 0) return 0;
  return Math.min(99, Math.round((receivedBytes / totalBytes) * 100));
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

export class AppUpdater {
  private state: AppUpdateState;
  private onStateChange: (state: AppUpdateState) => void;
  private onBeforeInstallQuit: () => void;
  private installerAsset: ReleaseAsset | null = null;
  private checksumAsset: ReleaseAsset | null = null;
  private allowLoopbackFeed = false;
  private checkTimer?: ReturnType<typeof setTimeout>;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private checking?: AbortController;
  private downloading?: AbortController;
  private lastWriteCleanup: Promise<void> | null = null;
  private downloadedFilePath: string | null = null;
  private readonly updatePublicKeyPem: string;

  constructor(opts: {
    onStateChange: (state: AppUpdateState) => void;
    onBeforeInstallQuit: () => void;
    updatePublicKeyPem?: string;
  }) {
    this.onStateChange = opts.onStateChange;
    this.onBeforeInstallQuit = opts.onBeforeInstallQuit;
    this.updatePublicKeyPem = opts.updatePublicKeyPem || UPDATE_SIGNING_PUBLIC_KEY_PEM;
    const isPortable = Boolean(process.env.PORTABLE_EXECUTABLE_FILE);
    const currentVersion = app.getVersion();
    const justUpdated = consumeUpdateRestartMarker(currentVersion);
    this.state = {
      phase: 'idle',
      channel: currentVersion.includes('-nightly.') ? 'nightly' : 'stable',
      currentVersion,
      isPortable,
      ...(justUpdated ? { justUpdated } : {}),
    };
  }

  public getState(): AppUpdateState {
    return { ...this.state };
  }

  public getBrowserDownloadUrl(): string | undefined {
    const direct = this.installerAsset?.browser_download_url;
    if (direct && isAllowedDownloadUrl(direct, false)) return direct;
    const releasePage = this.state.releaseUrl;
    if (releasePage && isAllowedDownloadUrl(releasePage, false)) return releasePage;
    return undefined;
  }

  private updateCacheDir(): string | null {
    try {
      if (typeof app?.getPath !== 'function') return null;
      return path.join(app.getPath('temp'), UPDATE_CACHE_DIR_NAME);
    } catch {
      return null;
    }
  }

  public pruneStaleDownloads(): void {
    const dir = this.updateCacheDir();
    if (!dir) return;
    let keep = this.downloadedFilePath;
    if (!keep) {
      const newestExe = newestUpdatePackage(dir);
      const newestPart = newestResumablePackage(dir);
      let newestExeMtime = -Infinity;
      if (newestExe) {
        try {
          newestExeMtime = fs.lstatSync(newestExe).mtimeMs;
        } catch {
          newestExeMtime = -Infinity;
        }
      }
      if (newestPart && (!newestExe || newestPart.mtimeMs >= newestExeMtime)) {
        keep = newestPart.exePath;
      } else {
        keep = newestExe;
      }
    }
    pruneUpdateCache(dir, keep);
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
    if (
      this.state.phase === 'idle'
      || this.state.phase === 'up_to_date'
      || (this.state.phase === 'error' && !this.state.canRetryDownload)
    ) {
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
    if (!this.autoEnabled || this.checking || this.downloading || performance.now() - this.lastRecovery < 15_000) return;
    this.lastRecovery = performance.now();
    this.runAutoCheck();
  };

  public stopAutoChecks(): void {
    this.autoEnabled = false;
    clearTimeout(this.checkTimer);
    this.checkTimer = undefined;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.checking?.abort();
    this.checking = undefined;
    this.downloading?.abort();
    this.downloading = undefined;
    if (this.state.phase === 'checking') this.state = { ...this.state, phase: 'idle' };
    this.failures = 0;
    this.lastRecovery = -Infinity;
  }

  private readActivePartialProgress(installer: ReleaseAsset): { receivedBytes: number; totalBytes?: number } {
    const updateDir = this.updateCacheDir();
    if (!updateDir || !installer.sha256) {
      return { receivedBytes: 0, totalBytes: installer.size };
    }
    const targetPath = path.join(updateDir, path.basename(installer.name));
    const resumed = readResumableProgress(targetPath, installer.sha256, installer.size);
    if (!resumed) return { receivedBytes: 0, totalBytes: installer.size };
    return {
      receivedBytes: resumed.offset,
      totalBytes: installer.size || resumed.meta.totalBytes,
    };
  }

  public cancelDownload(): AppUpdateState {
    if (!this.downloading) return this.getState();
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    const controller = this.downloading;
    this.downloading = undefined;
    controller.abort();

    const installer = this.installerAsset;
    if (!installer) {
      return this.setState({
        phase: 'idle',
        bytesPerSecond: undefined,
        retrying: undefined,
        retryAttempt: undefined,
        maxRetries: undefined,
        canRetryDownload: undefined,
        error: undefined,
      });
    }
    const resumed = this.readActivePartialProgress(installer);
    const totalBytes = resumed.totalBytes ?? this.state.totalBytes;
    const receivedBytes = resumed.receivedBytes || this.state.receivedBytes || 0;
    return this.setState({
      phase: 'available',
      receivedBytes,
      totalBytes,
      percent: computePercent(receivedBytes, totalBytes),
      bytesPerSecond: undefined,
      retrying: undefined,
      retryAttempt: undefined,
      maxRetries: undefined,
      canRetryDownload: undefined,
      error: undefined,
    });
  }

  private waitForRetry(delayMs: number, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      const onAbort = () => {
        clearTimeout(this.retryTimer);
        this.retryTimer = undefined;
        resolve(false);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.retryTimer = setTimeout(() => {
        this.retryTimer = undefined;
        signal.removeEventListener('abort', onAbort);
        resolve(!signal.aborted);
      }, delayMs);
      this.retryTimer.unref?.();
    });
  }

  public async checkForUpdates(requestedChannel?: AppUpdateState['channel']): Promise<AppUpdateState> {
    const channel = requestedChannel ?? this.state.channel;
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
    this.state = {
      phase: 'checking',
      channel,
      currentVersion: this.state.currentVersion,
      isPortable: this.state.isPortable,
      ...(this.state.justUpdated ? { justUpdated: this.state.justUpdated } : {}),
    };
    this.onStateChange(this.getState());

    try {
      const timeout = setTimeout(() => controller.abort(), 12_000);
      let data: ReleasePayload;
      try {
        data = await readLatestRelease(url, allowLoopback, this.state.currentVersion, controller.signal, this.updatePublicKeyPem);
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
      const downgrade = requestedChannel === 'stable' && this.state.currentVersion.includes('-nightly.') && cmp < 0;
      if (cmp <= 0 && !sameBaseNightly && !downgrade) {
        this.installerAsset = null;
        this.checksumAsset = null;
        return this.setState({
          phase: 'up_to_date',
          latestVersion,
          releaseUrl: data.html_url,
          checkedAt: Date.now(),
          error: undefined,
          canRetryDownload: undefined,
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
      const resumed = this.readActivePartialProgress(installer);

      return this.setState({
        phase: 'available',
        latestVersion,
        downgradeId: downgrade ? crypto.randomUUID() : undefined,
        releaseNotes: String(data.body || '').trim().slice(0, 1800),
        releaseUrl: data.html_url,
        assetName: installer.name,
        totalBytes: resumed.totalBytes,
        percent: computePercent(resumed.receivedBytes, resumed.totalBytes),
        receivedBytes: resumed.receivedBytes,
        bytesPerSecond: undefined,
        retrying: undefined,
        retryAttempt: undefined,
        maxRetries: undefined,
        canRetryDownload: undefined,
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
        canRetryDownload: false,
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
      return this.setState({
        phase: 'error',
        error: '请先检查更新以获取新版本信息',
        canRetryDownload: false,
      });
    }
    if (this.state.phase === 'downloading' || this.state.phase === 'verifying' || this.state.phase === 'installing') {
      return this.getState();
    }

    const installer = this.installerAsset;
    const checksums = this.checksumAsset;
    const safeName = path.basename(installer.name);
    if (!isUpdatePackageName(safeName)) {
      return this.setState({
        phase: 'error',
        error: '安装包文件名无效，已拒绝下载',
        canRetryDownload: false,
      });
    }
    const updateDir = this.updateCacheDir();
    if (!updateDir) {
      return this.setState({
        phase: 'error',
        error: '无法定位更新缓存目录',
        canRetryDownload: false,
      });
    }
    const targetPath = path.join(updateDir, safeName);
    const partPath = partFilePath(targetPath);
    const metaPath = partMetaFilePath(targetPath);
    const initialProgress = this.readActivePartialProgress(installer);
    const controller = new AbortController();
    this.downloading = controller;

    this.setState({
      phase: 'downloading',
      receivedBytes: initialProgress.receivedBytes,
      totalBytes: initialProgress.totalBytes,
      percent: computePercent(initialProgress.receivedBytes, initialProgress.totalBytes),
      bytesPerSecond: undefined,
      retrying: false,
      retryAttempt: 0,
      maxRetries: UPDATE_DOWNLOAD_RETRY.maxConsecutive,
      canRetryDownload: undefined,
      error: undefined,
    });

    const isActive = () => this.downloading === controller && !controller.signal.aborted;

    const failDownload = (err: unknown, fallbackMessage: string): AppUpdateState => {
      if (!isActive()) return this.getState();
      const attemptErr = err instanceof DownloadAttemptError ? err : null;
      if (attemptErr && !attemptErr.keepPartial) {
        discardPartial(targetPath);
      }
      const message = attemptErr?.message || (err instanceof Error ? err.message : fallbackMessage);
      const canRetryDownload = attemptErr ? attemptErr.canRetryDownload : true;
      const keptBytes = attemptErr && !attemptErr.keepPartial
        ? 0
        : (fs.existsSync(partPath) ? fs.lstatSync(partPath).size : 0);
      return this.setState({
        phase: 'error',
        receivedBytes: keptBytes,
        percent: computePercent(keptBytes, this.state.totalBytes),
        bytesPerSecond: undefined,
        retrying: false,
        retryAttempt: undefined,
        maxRetries: undefined,
        canRetryDownload,
        error: message,
      });
    };

    try {
      if (this.lastWriteCleanup) {
        await this.lastWriteCleanup.catch(() => {});
      }
      if (!isActive()) return this.getState();
      fs.mkdirSync(updateDir, { recursive: true });

      let expectedHash: string | null = null;
      const manifestHash = installer.sha256?.toLowerCase();
      let consecutiveFailures = 0;
      let totalAttempts = 0;

      const scheduleRetryOrThrow = async (err: DownloadAttemptError): Promise<void> => {
        if (!isActive()) return;
        if (err.kind === 'reset_range') {
          discardPartial(targetPath);
          if (totalAttempts >= UPDATE_DOWNLOAD_RETRY.maxTotalAttempts) {
            throw new DownloadAttemptError(err.message, 'fail_closed', true, false);
          }
          return;
        }
        if (err.kind !== 'transient') {
          throw err;
        }
        consecutiveFailures += 1;
        if (
          consecutiveFailures > UPDATE_DOWNLOAD_RETRY.maxConsecutive
          || totalAttempts >= UPDATE_DOWNLOAD_RETRY.maxTotalAttempts
        ) {
          throw new DownloadAttemptError(err.message, 'fail_closed', true, true);
        }
        const delayMs = UPDATE_DOWNLOAD_RETRY.baseBackoffMs * (2 ** (consecutiveFailures - 1));
        const keptBytes = fs.existsSync(partPath) ? fs.lstatSync(partPath).size : 0;
        this.setState({
          phase: 'downloading',
          receivedBytes: keptBytes,
          percent: computePercent(keptBytes, this.state.totalBytes),
          bytesPerSecond: undefined,
          retrying: true,
          retryAttempt: consecutiveFailures,
          maxRetries: UPDATE_DOWNLOAD_RETRY.maxConsecutive,
          error: undefined,
        });
        const continued = await this.waitForRetry(delayMs, controller.signal);
        if (!continued || !isActive()) return;
      };

      // Step 1: Fetch and verify SHA256SUMS.txt (shares retry budget for transient failures).
      while (expectedHash === null && isActive()) {
        totalAttempts += 1;
        try {
          const { res: sumRes, attemptController } = await fetchWithAttemptTimeout(
            checksums.browser_download_url,
            { headers: { 'User-Agent': `VIGIL/${this.state.currentVersion}` } },
            this.allowLoopbackFeed,
            UPDATE_DOWNLOAD_TIMEOUTS.checksumsMs,
            controller.signal,
            '下载校验文件超时，请稍后重试',
          );
          if (!sumRes.ok) {
            await sumRes.body?.cancel?.().catch(() => {});
            const status = sumRes.status;
            const transient = TRANSIENT_HTTP_STATUSES.has(status);
            throw new DownloadAttemptError(
              `下载 SHA256SUMS.txt 失败（HTTP ${status}）`,
              transient ? 'transient' : 'permanent',
              transient,
              true,
            );
          }
          const sumText = await readUpdateText(sumRes, 65536).catch((err) => {
            attemptController.abort();
            if (controller.signal.aborted) throw err;
            throw new DownloadAttemptError(
              err instanceof Error ? err.message : '读取 SHA256SUMS.txt 失败',
              'transient',
              true,
              true,
            );
          });
          const map = parseSha256Sums(sumText);
          const foundHash = map.get(safeName);
          if (!foundHash) {
            throw new DownloadAttemptError(
              `SHA256SUMS.txt 中未找到 ${safeName} 的校验值，已中止安装`,
              'fail_closed',
              false,
              false,
            );
          }
          if (manifestHash && manifestHash !== foundHash) {
            throw new DownloadAttemptError(
              '更新清单与 SHA256SUMS.txt 的校验值不一致，已拒绝下载',
              'fail_closed',
              false,
              false,
            );
          }
          expectedHash = foundHash;
          consecutiveFailures = 0;
        } catch (err) {
          if (!isActive() || isAbortError(err) && controller.signal.aborted) return this.getState();
          const attemptErr = err instanceof DownloadAttemptError
            ? err
            : new DownloadAttemptError(
              err instanceof Error ? err.message : '下载 SHA256SUMS.txt 失败',
              'transient',
              true,
              true,
            );
          await scheduleRetryOrThrow(attemptErr);
        }
      }

      if (!isActive() || !expectedHash) return this.getState();

      // Step 2: Reuse a fully verified cached .exe installer if present.
      pruneUpdateCache(updateDir, targetPath);
      if (fs.existsSync(targetPath)) {
        const cachedHash = await computeFileSha256(targetPath);
        if (!isActive()) return this.getState();
        if (cachedHash === expectedHash && (!manifestHash || cachedHash === manifestHash)) {
          discardPartial(targetPath);
          const cachedSize = fs.statSync(targetPath).size;
          this.downloadedFilePath = targetPath;
          return this.setState({
            phase: 'ready',
            percent: 100,
            receivedBytes: cachedSize,
            totalBytes: installer.size || cachedSize,
            bytesPerSecond: undefined,
            retrying: false,
            retryAttempt: undefined,
            maxRetries: undefined,
            canRetryDownload: undefined,
            verifiedSha256: cachedHash,
            error: undefined,
          });
        }
        removeFileSafe(targetPath);
      }

      // Step 3: Validate existing .part + .part.json; discard if untrusted or stale.
      let existing = readResumableProgress(targetPath, expectedHash, installer.size);
      if (!existing && (fs.existsSync(partPath) || fs.existsSync(metaPath))) {
        discardPartial(targetPath);
      }
      if (existing) {
        const knownTotal = installer.size || existing.meta.totalBytes;
        if (knownTotal && knownTotal > 0 && existing.offset === knownTotal) {
          const candidateHash = await computeFileSha256(partPath);
          if (!isActive()) return this.getState();
          if (candidateHash === expectedHash && (!manifestHash || candidateHash === manifestHash)) {
            fs.renameSync(partPath, targetPath);
            removeFileSafe(metaPath);
            this.downloadedFilePath = targetPath;
            return this.setState({
              phase: 'ready',
              percent: 100,
              receivedBytes: existing.offset,
              totalBytes: knownTotal,
              bytesPerSecond: undefined,
              retrying: false,
              retryAttempt: undefined,
              maxRetries: undefined,
              canRetryDownload: undefined,
              verifiedSha256: candidateHash,
              error: undefined,
            });
          }
          discardPartial(targetPath);
          existing = null;
        }
      }

      // Step 4: Resumable download loop with timeouts and bounded automatic retries.
      let completed = false;
      let totalBytes = installer.size || existing?.meta.totalBytes || 0;
      let receivedBytes = existing?.offset || 0;

      while (!completed && isActive()) {
        totalAttempts += 1;
        existing = readResumableProgress(targetPath, expectedHash, installer.size);
        const offset = existing?.offset || 0;
        if (offset === 0 && (fs.existsSync(partPath) || fs.existsSync(metaPath))) {
          discardPartial(targetPath);
        }
        const headers: Record<string, string> = {
          'User-Agent': `VIGIL/${this.state.currentVersion}`,
          'Accept-Encoding': 'identity',
        };
        if (offset > 0 && existing) {
          headers.Range = `bytes=${offset}-`;
          const validator = existing.meta.etag || existing.meta.lastModified;
          if (validator) headers['If-Range'] = validator;
        }

        let res: Response | undefined;
        let attemptController: AbortController | undefined;
        let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
        let fileStream: fs.WriteStream | undefined;
        let bytesThisAttempt = 0;

        try {
          const fetched = await fetchWithAttemptTimeout(
            installer.browser_download_url,
            { headers },
            this.allowLoopbackFeed,
            UPDATE_DOWNLOAD_TIMEOUTS.headersMs,
            controller.signal,
            '连接安装包下载地址超时',
          );
          res = fetched.res;
          attemptController = fetched.attemptController;

          if (!isActive()) {
            await res.body?.cancel?.().catch(() => {});
            return this.getState();
          }

          if (res.status === 416 && offset > 0) {
            await res.body?.cancel?.().catch(() => {});
            throw new DownloadAttemptError('服务器拒绝续传区间（HTTP 416），将重新下载', 'reset_range', true, false);
          }

          if (!res.ok || !res.body) {
            await res.body?.cancel?.().catch(() => {});
            const status = res.status;
            if (TRANSIENT_HTTP_STATUSES.has(status)) {
              throw new DownloadAttemptError(`下载安装包失败（HTTP ${status}）`, 'transient', true, true);
            }
            throw new DownloadAttemptError(
              `下载安装包失败（HTTP ${status}）`,
              'permanent',
              status === 403,
              true,
            );
          }

          const headerLength = Number(res.headers.get('content-length') || 0);
          const etag = sanitizeHeaderToken(res.headers.get('etag'));
          const lastModified = sanitizeHeaderToken(res.headers.get('last-modified'));
          let append = false;

          if (res.status === 206) {
            if (offset <= 0) {
              await res.body.cancel().catch(() => {});
              throw new DownloadAttemptError('服务器返回异常的部分内容响应（HTTP 206）', 'reset_range', true, false);
            }
            const range = parseContentRange(res.headers.get('content-range'));
            const knownTotal = existing?.meta.totalBytes || (installer.size && installer.size > 0 ? installer.size : undefined);
            if (!range || range.start !== offset || (knownTotal !== undefined && range.total !== undefined && range.total !== knownTotal)) {
              await res.body.cancel().catch(() => {});
              throw new DownloadAttemptError('服务器返回的续传范围与本地进度不一致，将重新下载', 'reset_range', true, false);
            }
            append = true;
            receivedBytes = offset;
            totalBytes = range.total || (headerLength > 0 ? offset + headerLength : totalBytes);
          } else {
            // 200 OK (or server ignored Range / If-Range mismatch): overwrite from byte 0.
            append = false;
            receivedBytes = 0;
            totalBytes = headerLength > 0 ? headerLength : installer.size || 0;
          }

          writePartMeta(metaPath, {
            sha256: expectedHash,
            etag: etag || (append ? existing?.meta.etag : undefined),
            lastModified: lastModified || (append ? existing?.meta.lastModified : undefined),
            totalBytes: totalBytes > 0 ? totalBytes : undefined,
          });

          this.setState({
            phase: 'downloading',
            receivedBytes,
            totalBytes: totalBytes > 0 ? totalBytes : undefined,
            percent: computePercent(receivedBytes, totalBytes),
            bytesPerSecond: undefined,
            retrying: false,
            error: undefined,
          });

          fileStream = fs.createWriteStream(partPath, { flags: append ? 'a' : 'w' });
          reader = res.body.getReader();
          let lastEmitAt = Date.now();
          let speedWindowStart = lastEmitAt;
          let speedWindowBytes = 0;
          let smoothedSpeed = 0;

          while (isActive()) {
            const { done, value } = await readChunkWithStallTimeout(
              reader,
              UPDATE_DOWNLOAD_TIMEOUTS.stallMs,
              controller.signal,
              () => attemptController?.abort(),
            );
            if (done) break;
            if (!isActive()) break;
            if (!value || value.byteLength === 0) continue;

            await writeChunkSafe(fileStream, value, controller.signal);
            bytesThisAttempt += value.byteLength;
            receivedBytes += value.byteLength;
            speedWindowBytes += value.byteLength;

            if (bytesThisAttempt >= UPDATE_DOWNLOAD_RETRY.progressResetBytes) {
              consecutiveFailures = 0;
            }

            const now = Date.now();
            if (now - speedWindowStart >= 500) {
              const sample = (speedWindowBytes * 1000) / Math.max(1, now - speedWindowStart);
              smoothedSpeed = smoothedSpeed > 0
                ? Math.round(smoothedSpeed * 0.65 + sample * 0.35)
                : Math.round(sample);
              speedWindowStart = now;
              speedWindowBytes = 0;
            }
            if (now - lastEmitAt >= 120) {
              lastEmitAt = now;
              this.setState({
                phase: 'downloading',
                receivedBytes,
                totalBytes: totalBytes > 0 ? totalBytes : undefined,
                percent: computePercent(receivedBytes, totalBytes),
                bytesPerSecond: smoothedSpeed > 0 ? smoothedSpeed : undefined,
                retrying: false,
              });
            }
          }

          if (!isActive()) return this.getState();
          const streamToClose = fileStream;
          fileStream = undefined;
          const closePromise = closeWriteStreamSafe(streamToClose, false);
          this.lastWriteCleanup = closePromise.catch(() => {});
          await closePromise;
          if (totalBytes > 0 && receivedBytes < totalBytes) {
            throw new DownloadAttemptError('下载连接提前断开，正在从断点继续…', 'transient', true, true);
          }
          completed = true;
        } catch (err) {
          attemptController?.abort();
          if (reader) {
            const activeReader = reader;
            reader = undefined;
            void activeReader.cancel().catch(() => {});
          }
          if (fileStream) {
            const streamToClose = fileStream;
            fileStream = undefined;
            const closePromise = closeWriteStreamSafe(streamToClose, true);
            this.lastWriteCleanup = closePromise.catch(() => {});
            await closePromise;
          }

          if (!isActive() || (isAbortError(err) && controller.signal.aborted)) {
            return this.getState();
          }
          if (bytesThisAttempt >= UPDATE_DOWNLOAD_RETRY.progressResetBytes) {
            consecutiveFailures = 0;
          }
          const attemptErr = err instanceof DownloadAttemptError
            ? err
            : new DownloadAttemptError(
              err instanceof Error ? err.message : '下载安装包时连接中断',
              'transient',
              true,
              true,
            );
          await scheduleRetryOrThrow(attemptErr);
        } finally {
          if (!completed || !isActive()) attemptController?.abort();
          if (reader) {
            const activeReader = reader;
            reader = undefined;
            void activeReader.cancel().catch(() => {});
          }
          if (fileStream) {
            const streamToClose = fileStream;
            fileStream = undefined;
            const closePromise = closeWriteStreamSafe(streamToClose, !completed || !isActive());
            this.lastWriteCleanup = closePromise.catch(() => {});
            await closePromise;
          }
        }
      }

      if (!isActive() || !completed) return this.getState();

      this.setState({
        phase: 'verifying',
        receivedBytes,
        totalBytes: totalBytes > 0 ? totalBytes : receivedBytes,
        percent: 100,
        bytesPerSecond: undefined,
        retrying: false,
        retryAttempt: undefined,
        maxRetries: undefined,
      });

      const actualHash = await computeFileSha256(partPath);
      if (!isActive()) return this.getState();
      if (actualHash !== expectedHash || (manifestHash && actualHash !== manifestHash)) {
        throw new DownloadAttemptError(
          '安装包 SHA-256 校验不匹配，文件可能已损坏或被篡改，已删除',
          'fail_closed',
          true,
          false,
        );
      }

      fs.renameSync(partPath, targetPath);
      removeFileSafe(metaPath);
      this.downloadedFilePath = targetPath;
      return this.setState({
        phase: 'ready',
        percent: 100,
        receivedBytes,
        totalBytes: totalBytes > 0 ? totalBytes : receivedBytes,
        bytesPerSecond: undefined,
        retrying: false,
        retryAttempt: undefined,
        maxRetries: undefined,
        canRetryDownload: undefined,
        verifiedSha256: actualHash,
        error: undefined,
      });
    } catch (err) {
      return failDownload(err, '下载或校验更新包失败');
    } finally {
      if (this.downloading === controller) {
        this.downloading = undefined;
      }
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
  }

  public dismissJustUpdated(): AppUpdateState {
    if (!this.state.justUpdated) return this.getState();
    const { justUpdated: _completed, ...rest } = this.state;
    this.state = rest;
    this.onStateChange(this.getState());
    return this.getState();
  }

  public async installDownloadedUpdate(downgradeId?: string): Promise<{ ok: boolean; error?: string }> {
    if (this.state.phase !== 'ready' || !this.downloadedFilePath || !fs.existsSync(this.downloadedFilePath)) {
      return { ok: false, error: '尚未下载并校验新版本安装包' };
    }
    const { currentVersion, channel, latestVersion, verifiedSha256 } = this.state;
    if (currentVersion !== app.getVersion() || downgradeId !== this.state.downgradeId ||
        (channel === 'stable' && latestVersion && compareSemver(latestVersion, currentVersion) < 0 &&
          (!downgradeId || !verifiedSha256 || verifiedSha256 !== this.installerAsset?.sha256))) {
      return { ok: false, error: '请重新检查并确认降级版本' };
    }
    if (process.platform !== 'win32') {
      return { ok: false, error: '自动覆盖安装当前仅支持 Windows' };
    }

    const installerPath = this.downloadedFilePath;
    this.setState({ phase: 'installing', error: undefined });

    try {
      const hash=this.state.verifiedSha256;
      if(!hash||await computeFileSha256(installerPath)!==hash)throw new Error('安装包变更，请重新下载');
      await verifyInstallerAuthenticode(installerPath);
      const log=path.join(app.getPath('userData'),'update-handoff.log');
      await waitForInstaller(updateScript(process.pid,process.execPath,installerPath,hash,log,this.state.isPortable));
      if (latestVersion) {
        writeUpdateRestartMarker({
          fromVersion: currentVersion,
          toVersion: latestVersion,
          releaseNotes: this.state.releaseNotes,
          releaseUrl: this.state.releaseUrl,
          channel,
        });
      }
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
