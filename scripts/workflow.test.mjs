import { expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { candidate, matchingRun, reusable } from './workflow.mjs';

const now = Date.parse('2026-12-27');
const sha = 'a'.repeat(40);
const entry = 'VIGIL-REVIEW v1.2.3 ' + sha + ' 2026-12-26 audit report';

it('ignores previous, unrelated and manually dispatched runs', () => {
  const run = { headSha: sha, headBranch: 'main', event: 'push', createdAt: new Date(now).toISOString(), databaseId: 10 };
  const others = [{ ...run, headSha: 'other' }, { ...run, headBranch: 'master' },
    { ...run, event: 'workflow_dispatch' }, { ...run, createdAt: '2026-12-25' }];
  expect(matchingRun(others, sha, 'main', now)).toBeUndefined();
  expect(matchingRun([...others, run], sha, 'main', now)).toBe(run);
});

it('rejects mismatched, failed, future, stale and absent evidence', () => {
  const valid = { key: sha, time: now, passed: true };
  expect(reusable(valid, sha, now)).toBe(true);
  for (const diff of [{ key: 'other' }, { passed: false }, { time: now + 1 }, { time: now - 86400000 }]) {
    expect(reusable({ ...valid, ...diff }, sha, now)).toBe(false);
  }
  expect(reusable(null, sha, now)).toBe(false);
});

it('requires one dated review for the exact release', () => {
  const parse = text => candidate(text, 'v1.2.3', '1.2.3', now);
  expect(parse(entry)).toBe(sha);
  for (const text of ['', entry + '\n' + entry, entry.replace('12-26', '01-01'),
    entry.replace('12-26', '12-28'), entry.replace('1.2.3', '1.2.4')]) {
    expect(() => parse(text)).toThrow();
  }
  expect(() => candidate(entry, 'v1.2.3', '1.2.4', now)).toThrow();
});

it('rejects code changes after the reviewed commit', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'vigil-review-'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^git_|^npm_execpath$/i.test(k)));
  const opts = { cwd, env, encoding: 'utf8', stdio: 'pipe' };
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=disabled',
    '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], opts).trim();
  const review = () => execFileSync(process.execPath, [resolve('scripts/workflow.mjs'), 'candidate', 'v1.2.3'], opts);
  const commit = () => { git('add', '.'); git('commit', '-qm', 'fixture'); };
  try {
    git('init', '-q');
    writeFileSync(join(cwd, 'package.json'), '{"version":"1.2.3"}');
    commit();
    mkdirSync(join(cwd, 'docs'));
    writeFileSync(join(cwd, 'docs/AUDIT_STATE.md'), entry.replace(sha, git('rev-parse', 'HEAD'))
      .replace('2026-12-26', new Date().toISOString().slice(0, 10)));
    commit();
    expect(review()).toContain('Reviewed candidate');
    writeFileSync(join(cwd, 'changed.js'), 'changed');
    commit();
    expect(review).toThrow();
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

it('checks release evidence before publication and verifies uploaded bytes afterwards', () => {
  const read = name => readFileSync('.github/workflows/' + name + '.yml', 'utf8').replaceAll('\r', '');
  expect(read('ci')).toContain('  workflow_call:');
  const release = read('release');
  expect(release).toMatch(/notes:\n    needs: checks[\s\S]*workflow.mjs candidate[\s\S]*release-windows:\n    needs: \[checks, notes\]/);
  expect(release).toMatch(/action-gh-release@[\s\S]*gh release download[\s\S]*Get-FileHash[\s\S]*firefox:/);
});

it('checks a local upstream, reuses clean results and stops on dirty or divergent history', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'vigil-prepush-'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^git_|^npm_execpath$/i.test(k)));
  const opts = { cwd, env, encoding: 'utf8', stdio: 'pipe' };
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=disabled',
    '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], opts).trim();
  const check = () => execFileSync(process.execPath, [resolve('scripts/workflow.mjs'), 'push'], opts);
  try {
    git('init', '-q', '-b', 'main');
    env.npm_execpath = join(cwd, 'mock.cjs');
    writeFileSync(env.npm_execpath, 'console.log("running", process.argv[3])');
    git('add', '.');
    git('commit', '-qm', 'base');
    git('branch', 'remote');
    // Use a separate local repository so the fetch path is identical to production.
    const upstream = join(cwd, '.git', 'upstream.git');
    git('clone', '-q', '--bare', '.', upstream);
    git('remote', 'add', 'origin', upstream);
    git('fetch', 'origin');
    git('branch', '--set-upstream-to=origin/main');
    expect(check()).toContain('Already up to date');
    git('commit', '--allow-empty', '-qm', 'ahead');
    expect(check()).toContain('running build:web');
    expect(check()).not.toContain('running build:web');
    writeFileSync(join(cwd, 'dirty'), 'changed');
    expect(check).toThrow(/Commit changes/);
    rmSync(join(cwd, 'dirty'));
    git('switch', '-q', 'remote');
    git('commit', '--allow-empty', '-qm', 'other');
    git('push', 'origin', 'HEAD:refs/heads/main');
    git('switch', '-q', 'main');
    expect(check).toThrow(/merge-base/);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}, 60000);
