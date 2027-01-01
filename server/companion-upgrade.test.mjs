import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { ADAPTER_FILES, checkSafeDirs, installAdapter } from './companion-upgrade.mjs';

it('preserves the exact file set required by installed upgrade clients', () => {
  expect([...ADAPTER_FILES].sort()).toEqual([
    'package.json', 'companion-mcp.mjs', 'companion-profile.mjs', 'companion-upgrade.mjs',
    'mcp-rpc.mjs', 'assistant-catalog.mjs', 'assistant-discovery.mjs', 'assistant-dispatch.mjs',
    'version.mjs', 'limits.js',
  ].sort());
});

let dir;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.homedir(), '.vigil-upgrade-test-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
const sha = crypto.createHash('sha256').update('new').digest('hex');
const manifest = files => Buffer.from(JSON.stringify({ files, checksums: Object.fromEntries(files.map(f => [f,sha])) }));

it('rejects extra, substituted, missing and duplicate files before downloading executable content', async () => {
  for (const files of [[...ADAPTER_FILES,'run.sh'], ['vigil.env',...ADAPTER_FILES.slice(1)],
    ADAPTER_FILES.slice(1), [ADAPTER_FILES[1], ...ADAPTER_FILES.slice(1)]]) {
    const calls = [];
    await expect(installAdapter(dir, async file => { calls.push(file); return manifest(files); })).rejects.toThrow('清单无效');
    expect(calls).toEqual(['manifest.json']);
  }
});

it('leaves original files intact on checksum or destination failure and cleans staging files', async () => {
  const original = path.join(dir, ADAPTER_FILES[0]);
  fs.writeFileSync(original, 'old');
  const bad = ADAPTER_FILES.at(-1);
  const download = async file => file === 'manifest.json' ? manifest(ADAPTER_FILES) : Buffer.from('new');
  await expect(installAdapter(dir, file => file === bad ? Buffer.from('bad') : download(file))).rejects.toThrow('校验和');
  expect(fs.readdirSync(dir)).toEqual([ADAPTER_FILES[0]]);
  fs.mkdirSync(path.join(dir, bad));
  await expect(installAdapter(dir, download)).rejects.toThrow('安装目标');
  expect(fs.readFileSync(original, 'utf8')).toBe('old');
  expect(fs.readdirSync(dir).sort()).toEqual([bad, ADAPTER_FILES[0]].sort());
});

it.skipIf(!process.getuid)('rejects a group-writable installation before network access', async () => {
  fs.chmodSync(dir, 0o770);
  expect(checkSafeDirs(dir).ok).toBe(false);
  await expect(installAdapter(dir, () => { throw new Error('network'); })).rejects.toThrow('组/其他用户');
});

it('never sends a bearer or downloads a manifest after a route proof failure', async () => {
  const calls = [];
  const server = http.createServer((req, res) => {
    calls.push([req.url, req.headers.authorization]);
    res.end(JSON.stringify({ proof: 'invalid' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    for (const file of ADAPTER_FILES) fs.writeFileSync(path.join(dir,file),
      file === 'package.json' ? '{"type":"module"}' : fs.readFileSync(new URL('./' + file, import.meta.url)));
    const token = crypto.randomBytes(32).toString('base64url');
    await expect(promisify(execFile)(process.execPath, ['companion-mcp.mjs', '--upgrade'], {
      cwd: dir, timeout: 10000,
      env: { ...process.env, VIGIL_SERVER_URL: 'http://127.0.0.1:' + server.address().port, VIGIL_COMPANION_TOKEN: token },
    })).rejects.toMatchObject({code:1});
    expect(calls).toEqual([['/api/companion/pair', expect.not.stringContaining(token)]]);
  } finally { server.close(); }
}, 15000);
