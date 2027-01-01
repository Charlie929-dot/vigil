import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renameWithRetry, writeFileAtomic, writeJsonAtomic } from './atomic-file.mjs';

const dirs = [];

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-atomic-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('writeJsonAtomic / writeFileAtomic', () => {
  it('writes valid JSON and uses owner-only permissions on POSIX', () => {
    const target = path.join(tempDir(), 'state.json');
    writeJsonAtomic(target, { hello: 'world' });
    expect(JSON.parse(fs.readFileSync(target, 'utf8'))).toEqual({ hello: 'world' });
    if (process.platform !== 'win32') {
      expect(fs.statSync(target).mode & 0o777).toBe(0o600);
    }
  });

  it('supports pretty JSON formatting and raw binary Buffer writes', () => {
    const dir = tempDir();
    const jsonTarget = path.join(dir, 'pretty.json');
    writeJsonAtomic(jsonTarget, { a: 1 }, { pretty: true });
    expect(fs.readFileSync(jsonTarget, 'utf8')).toBe('{\n  "a": 1\n}\n');

    const binTarget = path.join(dir, 'nested', 'blob.bin');
    const bytes = Buffer.from([0, 1, 2, 255, 42]);
    writeFileAtomic(binTarget, bytes, { dirMode: 0o700 });
    expect(fs.readFileSync(binTarget)).toEqual(bytes);
  });

  it('retries EBUSY and EPERM on rename and cleans up temp file when retries are exhausted', () => {
    const dir = tempDir();
    const target = path.join(dir, 'retry.json');
    const realRename = fs.renameSync.bind(fs);
    let attempts = 0;
    vi.spyOn(fs, 'renameSync').mockImplementation((src, dst) => {
      attempts += 1;
      if (attempts === 1) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      if (attempts === 2) throw Object.assign(new Error('perm'), { code: 'EPERM' });
      return realRename(src, dst);
    });

    writeJsonAtomic(target, { ok: true }, { baseDelayMs: 1, retryOnAllPlatforms: true });
    expect(attempts).toBe(3);
    expect(JSON.parse(fs.readFileSync(target, 'utf8'))).toEqual({ ok: true });

    const failTarget = path.join(dir, 'fail.json');
    vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw Object.assign(new Error('still busy'), { code: 'EBUSY' });
    });
    expect(() =>
      writeJsonAtomic(failTarget, { ok: false }, { maxRetries: 2, baseDelayMs: 1, retryOnAllPlatforms: true }),
    ).toThrow('still busy');
    expect(fs.readdirSync(dir).filter((f) => f.includes('.tmp-'))).toEqual([]);
  });

  it('does not retry non-retryable rename errors like ENOENT', () => {
    let calls = 0;
    vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      calls += 1;
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    expect(() =>
      renameWithRetry('a', 'b', { maxRetries: 3, baseDelayMs: 1, retryOnAllPlatforms: true }),
    ).toThrow('missing');
    expect(calls).toBe(1);
  });

  it('propagates persistence failures instead of silently losing data', () => {
    const dir = tempDir();
    const blocker = path.join(dir, 'not-a-directory');
    fs.writeFileSync(blocker, 'file');
    expect(() => writeJsonAtomic(path.join(blocker, 'state.json'), { value: 1 })).toThrow();
  });
});
