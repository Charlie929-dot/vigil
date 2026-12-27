import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Never truncate the committed file, even when the disk is full or another
// process prevents replacement. Only unlink a temporary file we created.
export function writeJsonAtomic(filePath, data) {
  const json = JSON.stringify(data);
  const tmpPath = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(12).toString('hex')}`;
  let fd;
  try {
    fd = fs.openSync(tmpPath, 'wx', 0o600);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fd = fs.openSync(tmpPath, 'wx', 0o600);
  }
  try {
    try {
      fs.writeFileSync(fd, json, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    try { fs.unlinkSync(tmpPath); } catch { /* Preserve the original failure. */ }
    throw error;
  }
}
