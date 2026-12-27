import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, renameSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', timeout: 90000 }).trim();
const check = (ok, message) => { if (!ok) throw Error(message); };
const run = (bin, ...args) => execFileSync(bin, args, { stdio: 'inherit', timeout: 900000 });
const npm = name => run(process.execPath, process.env.npm_execpath, 'run', name);
const day = 86400000;
const suite = ['check:hygiene', 'build:web', 'test'];

export function reusable(record, key, now) {
  return record?.key === key && Number.isSafeInteger(record.time) &&
    now >= record.time && now - record.time < day && record.passed === true;
}

export function candidate(text, tag, version, now) {
  check(tag === 'v' + version, 'Release tag/version mismatch');
  const entries = [...text.matchAll(/^VIGIL-REVIEW (v\S+) ([a-f0-9]{40}) (\d{4}-\d\d-\d\d) (.+)$/gm)]
    .filter(m => m[1] === tag);
  check(entries.length === 1, 'Expected one VIGIL-REVIEW entry in docs/AUDIT_STATE.md for ' + tag);
  const [, , sha, date, evidence] = entries[0];
  const time = Date.parse(date);
  check(time <= now && now - time < 60 * day && new Date(time).toISOString().startsWith(date)
    && evidence.trim(), 'Invalid or expired release review');
  return sha;
}

function reviewed(tag) {
  const path = 'docs/AUDIT_STATE.md';
  const version = JSON.parse(git('show', 'HEAD:package.json')).version;
  const sha = candidate(git('show', 'HEAD:' + path), tag, version, Date.now());
  git('merge-base', '--is-ancestor', sha, 'HEAD');
  git('diff', '--exit-code', '--quiet', sha, 'HEAD', '--', '.', ':(exclude)' + path);
  console.log('Reviewed candidate', sha, tag);
}

export function matchingRun(runs, head, branch, since) {
  return runs.find(r => r.headSha === head && r.headBranch === branch &&
    r.event === 'push' && Date.parse(r.createdAt) >= since && Number.isSafeInteger(r.databaseId));
}

async function watch(head, branch, since) {
  check(/^[a-f0-9]{40}$/.test(head) && ['main', 'master'].includes(branch)
    && Number.isFinite(Date.parse(since)), 'Expected SHA, main/master, UTC start time');
  const ref = 'refs/heads/' + branch;
  check(git('ls-remote', '--exit-code', 'origin', ref).split(/\s/)[0] === head, 'Remote SHA mismatch');
  const url = git('remote', 'get-url', 'origin');
  const repo = /^(?:https:\/\/github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(url)?.[1];
  check(repo, 'Expected a GitHub origin');
  const workflow = branch === 'main' ? 'release.yml' : 'ci.yml';
  for (let i = 0; i < 12; i++) {
    const runs = JSON.parse(execFileSync('gh', ['run', 'list', '--repo', repo, '--workflow', workflow,
      '--commit', head, '--branch', branch, '--event', 'push', '--limit', '10',
      '--json', 'headSha,headBranch,event,createdAt,databaseId,url'], { timeout: 20000, encoding: 'utf8' }));
    const match = matchingRun(runs, head, branch, Date.parse(since));
    if (match) {
      console.log(match.url);
      execFileSync('gh', ['run', 'watch', String(match.databaseId), '--repo', repo, '--exit-status',
        '--interval', '15'], { stdio: 'inherit', timeout: 7200000 });
      return;
    }
    await delay(5000);
  }
  throw Error('No matching push run found. Check GitHub Actions before reporting success.');
}

async function main(mode, tag, branchName, since) {
  if (mode === 'watch') return watch(tag, branchName, since);
  if (mode === 'candidate') return reviewed(tag);
  check(['verify', 'status', 'release', 'push'].includes(mode), 'Unknown workflow');
  const head = git('rev-parse', 'HEAD');
  const clean = () => !git('status', '--porcelain', '--untracked-files=normal');
  const initial = clean();
  const file = join(git('rev-parse', '--git-common-dir'), 'vigil-validation.json');
  const key = [head, process.platform, process.arch, process.version, suite.join(',')].join('/');
  let record;
  try {
    if (statSync(file).size < 4096) record = JSON.parse(readFileSync(file, 'utf8'));
  } catch { /* Missing or invalid evidence requires fresh checks. */ }
  const reuse = initial && reusable(record, key, Date.now());
  console.log({ head, clean: initial, reuse, suite, last: record, path: resolve(file) });
  if (mode === 'status') return;
  if (mode !== 'verify') check(initial, 'Commit changes before push or release checks');
  if (mode === 'release') reviewed(tag);
  let branch, base, ui = false;
  if (mode === 'push') {
    branch = git('symbolic-ref', '--short', 'HEAD');
    check(git('remote', 'get-url', '--push', '--all', 'origin') === git('remote', 'get-url', 'origin'),
      'Verify different fetch and push destinations manually');
    base = git('rev-parse', '--symbolic-full-name', '@{upstream}');
    check(base === 'refs/remotes/origin/' + branch, 'Expected matching branch on origin');
    git('fetch', '--no-tags', 'origin', 'refs/heads/' + branch + ':' + base);
    base = git('rev-parse', base);
    git('merge-base', '--is-ancestor', base, head);
    if (base === head) return console.log('Already up to date');
    console.log(git('log', '--oneline', base + '..' + head));
    git('diff', '--check', base, head);
    ui = !!git('diff', '--name-only', base, head, '--', 'src', 'index.html', 'vite.config.ts', 'scripts/*smoke.py');
  }
  git('diff', '--check', 'HEAD');
  git('diff', '--cached', '--check');
  if (mode !== 'push' || !reuse) {
    if (initial) writeFileSync(file, '{}');
    for (const name of suite) npm(name);
  }
  if (ui || mode === 'release') {
    if (mode === 'push' && reuse) npm('build:web');
    run(process.execPath, 'scripts/ui-review.mjs');
  }
  if (mode === 'release') {
    for (const cmd of ['clippy', 'test']) run('cargo', cmd, '--locked', '--manifest-path',
      'native/vigil-win-watcher/Cargo.toml', ...(cmd === 'clippy' ? ['--all-targets', '--', '-D', 'warnings'] : []));
    for (const name of ['build:electron', 'build:watcher', 'pack:extension']) npm(name);
  }
  check(head === git('rev-parse', 'HEAD'), 'HEAD changed during verification');
  if (!initial) return console.log('Dirty worktree checked. No reusable record saved.');
  check(clean(), 'Worktree changed during verification');
  if (mode !== 'push' || !reuse) {
    const tmp = file + '.' + process.pid;
    writeFileSync(tmp, JSON.stringify({ key, time: Date.now(), passed: true }), { flag: 'wx' });
    renameSync(tmp, file);
  }
  if (mode === 'push') {
    check(git('symbolic-ref', '--short', 'HEAD') === branch, 'Branch changed');
    check(git('ls-remote', '--exit-code', 'origin', 'refs/heads/' + branch).split(/\s/)[0] === base, 'Remote changed');
    console.log('Ready for reviewed fast-forward push:', head, branch);
    if (['main', 'master'].includes(branch)) {
      console.log('After pushing: npm run push:watch --', head, branch, new Date().toISOString().split('.')[0] + 'Z');
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await main(...process.argv.slice(2)); }
  catch (e) { console.error(e.message); process.exitCode = 1; }
}
