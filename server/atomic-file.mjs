import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const RETRYABLE_RENAME_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

export function renameWithRetry(tmpPath, filePath, options = {}) {
  const {
    maxRetries = 3,
    baseDelayMs = 5,
    retryOnAllPlatforms = false,
  } = options;
  const allowRetry = retryOnAllPlatforms || process.platform === 'win32';
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(tmpPath, filePath);
      return;
    } catch (err) {
      if (!allowRetry || attempt >= maxRetries || !RETRYABLE_RENAME_CODES.has(err?.code)) {
        throw err;
      }
      Atomics.wait(SLEEP_BUFFER, 0, 0, baseDelayMs * (2 ** attempt));
    }
  }
}

// Never truncate the committed file, even when the disk is full or another
// process prevents replacement. Only unlink a temporary file we created.
export function writeFileAtomic(filePath, content, options = {}) {
  const {
    encoding = 'utf8',
    mode = 0o600,
    dirMode,
    fsync = true,
    maxRetries = 3,
    baseDelayMs = 5,
    retryOnAllPlatforms = false,
  } = options;
  const dir = path.dirname(filePath);
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomBytes(12).toString('hex')}`,
  );
  let fd;
  try {
    fd = fs.openSync(tmpPath, 'wx', mode);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    fs.mkdirSync(dir, dirMode !== undefined ? { recursive: true, mode: dirMode } : { recursive: true });
    fd = fs.openSync(tmpPath, 'wx', mode);
  }
  try {
    try {
      if (Buffer.isBuffer(content) || ArrayBuffer.isView(content)) {
        fs.writeFileSync(fd, content);
      } else {
        fs.writeFileSync(fd, String(content), encoding);
      }
      if (fsync) fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    renameWithRetry(tmpPath, filePath, { maxRetries, baseDelayMs, retryOnAllPlatforms });
  } catch (error) {
    try { fs.unlinkSync(tmpPath); } catch { /* Preserve the original failure. */ }
    throw error;
  }
}

export function writeJsonAtomic(filePath, data, options = {}) {
  const { pretty = false, ...rest } = options;
  const json = pretty ? `${JSON.stringify(data, null, 2)}\n` : JSON.stringify(data);
  writeFileAtomic(filePath, json, { ...rest, encoding: 'utf8' });
}
