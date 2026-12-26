import { it, expect } from 'vitest';
import { buildNotes, collectChanges, updateChangelog, generate, baseline } from './release-notes.mjs';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { verifyReleaseNotes, verifyUpdateManifestSignature } from '../electron/updateSigning';

it('reuses the exact record on retry and signs the same summary as the release page', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vigil-release-'));
  try {
    const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
    const ext = JSON.parse(readFileSync('extension/manifest.json', 'utf8')).version;
    const head = 'a'.repeat(40);
    const file = join(dir, 'record.json');
    const input = { head, version, channel: 'stable', file };
    const notes = await buildNotes({ changes: ['feat: 支持批量添加目标'] });
    const record = await generate({ ...input, produce: async () => ({ base: 'v1', notes }) });
    expect(await generate({ ...input, produce: () => { throw Error('retry regenerated'); } })).toEqual(record);
    for (const asset of [`VIGIL-Setup-${version}.exe`, `VIGIL-Portable-${version}.exe`,
      `vigil-extension-v${ext}.zip`, `vigil-firefox-v${ext}.zip`]) writeFileSync(join(dir, asset), asset);
    const { publicKey, privateKey } = generateKeyPairSync('ec', {
      namedCurve: 'prime256v1', privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    execFileSync(process.execPath, ['scripts/release-manifest.mjs', dir, file], {
      env: { ...process.env, GITHUB_SHA: head, VIGIL_UPDATE_SIGNING_KEY: privateKey }, timeout: 5000,
    });
    const signed = JSON.parse(readFileSync(join(dir, 'latest.json'), 'utf8'));
    expect(signed.notes).toBe(record.notes);
    expect(verifyUpdateManifestSignature(publicKey, version, signed.sha256, signed.signature)).toBe(true);
    expect(verifyReleaseNotes(publicKey, version, signed.sha256, notes, signed.notesSignature)).toBe(true);
    expect(verifyReleaseNotes(publicKey, version + '-nightly.1', signed.sha256, notes, signed.notesSignature)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('excludes drafts, the current tag and prereleases when rerunning stable builds', () => {
  expect(baseline('stable', '2.0.0', [
    { tagName: 'nightly', isPrerelease: true }, { tagName: 'v2.0.0' },
    { tagName: 'v1.9.0', isDraft: true }, { tagName: 'v1.8.0' },
  ])).toBe('v1.8.0');
});

it('uses first-release records, then independent nightly and stable ranges', async () => {
  const entries = {
    a: '## [Unreleased]\n- 修复首次启动\n## [1.0]\n- old',
    b: '## [Unreleased]\n- 修复首次启动\n## [1.0]\n- old',
    c: '## [Unreleased]\n- 修复首次启动\n## [1.0]\n- old',
  };
  const git = (...args) => args[0] === 'show' ? entries[args.at(-1)[0]] : {
    'a..b': 'feat: 新增任务搜索', 'b..c': 'fix: 修复通知', 'a..c': 'feat: 新增任务搜索\nfix: 修复通知',
  }[args.at(-1)];
  const notes = (base, head, channel = 'nightly') => buildNotes({
    base, head, channel, version: '2.0.0', changes: collectChanges(base, head, git),
  });
  expect(await notes('', 'a')).toContain('首次启动');
  expect(await notes('a', 'b')).toContain('任务搜索');
  expect(await notes('b', 'c')).not.toContain('任务搜索');
  expect(await notes('a', 'c', 'stable')).toMatch(/任务搜索[\s\S]*通知/);
});

it('falls back on unavailable models or invalid source IDs, omits internal work and bounds notes', async () => {
  const changes = ['docs: 计划', 'ci: build', 'fix: 修复通知', 'fix: 修复通知'];
  const expected = await buildNotes({ changes });
  expect(expected.match(/通知/g)).toHaveLength(1);
  expect(expected).not.toMatch(/计划|build/);
  expect(await buildNotes({ changes, model: async () => { throw Error(); } })).toBe(expected);
  expect(await buildNotes({ changes, model: async () => [99] })).toBe(expected);
  const entry = { id: 0, quote: '修复通知', label: '修复', summary: '通知问题' };
  expect(await buildNotes({ changes, model: async () => [entry] })).toContain('通知问题');
  expect(await buildNotes({ changes, model: async () => [{ ...entry, quote: '没有来源' }] })).toBe(expected);
  expect((await buildNotes({ changes: Array.from({length: 300}, (_, i) => 'feat: 新增测试功能' + i) })).length).toBeLessThanOrEqual(1800);
});

it('preserves manual edits and previous versions on repeated changelog generation', () => {
  const old = '## [Unreleased]\n- manual\n## [1.0]\n- old';
  const next = updateChangelog(old, '2.0.0', '摘要');
  expect(next).toContain('manual');
  expect(next).toContain('摘要');
  expect(next).toContain('old');
  expect(updateChangelog(next, '2.0.0', '替换')).toBe(next);
});
