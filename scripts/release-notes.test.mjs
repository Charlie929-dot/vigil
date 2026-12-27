import { it, expect } from 'vitest';
import { readNotes, updateChangelog } from './release-notes.mjs';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { verifyReleaseNotes, verifyUpdateManifestSignature } from '../electron/updateSigning';

it('signs the handwritten text passed to the release page', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vigil-release-'));
  try {
    const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
    const ext = JSON.parse(readFileSync('extension/manifest.json', 'utf8')).version;
    const head = 'a'.repeat(40);
    const file = join(dir, 'release-notes.json');
    const notes = '支持批量添加目标。\n修复通知显示问题。';
    writeFileSync(join(dir, 'RELEASE_NOTES.md'), notes);
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ version }));
    const output = join(dir, 'output');
    execFileSync(process.execPath, [join(process.cwd(), 'scripts/release-notes.mjs'), 'stable'], {
      cwd: dir, env: { ...process.env, GITHUB_SHA: head, GITHUB_OUTPUT: output },
    });
    const record = JSON.parse(Buffer.from(readFileSync(output, 'utf8').trim().slice(7), 'base64').toString());
    expect(record).toEqual({ channel: 'stable', version, head, notes });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(record);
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

it('rejects empty, oversized, or level 1/2 heading notes without generating fallback text', () => {
  expect(() => readNotes('  ')).toThrow();
  expect(() => readNotes('字'.repeat(1801))).toThrow();
  expect(() => readNotes('# 标题\n- 条目')).toThrow(/###/);
  expect(() => readNotes('## 二级标题\n- 条目')).toThrow(/###/);
  expect(readNotes('### 新增\n- 条目')).toBe('### 新增\n- 条目');
  expect(readNotes('字'.repeat(1800))).toHaveLength(1800);
});

it('preserves manual edits and previous versions on repeated changelog generation', () => {
  const old = '## [Unreleased]\n- manual\n## [1.0]\n- old';
  const next = updateChangelog(old, '2.0.0', '### 新增\n- 摘要', '2026-12-28');
  expect(next).toContain('## [2.0.0] - 2026-12-28');
  expect(next).toContain('manual');
  expect(next).toContain('摘要');
  expect(next).toContain('old');
  expect(updateChangelog(next, '2.0.0', '替换', '2026-12-29')).toBe(next);
});
