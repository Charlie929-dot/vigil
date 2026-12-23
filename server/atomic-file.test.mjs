import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { writeJsonAtomic } from './atomic-file.mjs';

const dirs = [];

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-atomic-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('writeJsonAtomic', () => {
  it('writes valid JSON and uses owner-only permissions on POSIX', () => {
    const target = path.join(tempDir(), 'state.json');
    writeJsonAtomic(target, { hello: 'world' });
    expect(JSON.parse(fs.readFileSync(target, 'utf8'))).toEqual({ hello: 'world' });
    if (process.platform !== 'win32') {
      expect(fs.statSync(target).mode & 0o777).toBe(0o600);
    }
  });

  it('propagates persistence failures instead of silently losing data', () => {
    const dir = tempDir();
    const blocker = path.join(dir, 'not-a-directory');
    fs.writeFileSync(blocker, 'file');
    expect(() => writeJsonAtomic(path.join(blocker, 'state.json'), { value: 1 })).toThrow();
  });
});
