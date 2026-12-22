import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { extensionVersion, publicationPlan } from './extension-version.mjs';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', timeout: 15000 }).trim();
const current = extensionVersion(JSON.parse(readFileSync('extension/manifest.json', 'utf8')).version);
const prefix = 'amo-submitted-v';
const tag = git('tag', '--list', prefix + '*', '--sort=-version:refname').split('\n')[0];
const previous = tag ? extensionVersion(tag.slice(prefix.length)) : undefined;
const changed = previous === current && !!git('diff', '--name-only', tag, 'HEAD', '--',
  'extension', 'scripts/pack-extension.mjs', ':(exclude)extension/**/*.test.js',
  ':(exclude)extension/**/*.test.mjs', ':(exclude)extension/**/*.map');
const plan = publicationPlan(current, previous, changed);
console.log('Firefox', current, plan, 'last submitted:', previous || 'none');
if (process.env.GITHUB_OUTPUT) {
  appendFileSync(process.env.GITHUB_OUTPUT, 'plan=' + plan + '\nversion=' + current + '\n');
}
if (plan === 'first') {
  const metadata = JSON.parse(readFileSync('.github/firefox/listing.json', 'utf8'));
  metadata.version = { custom_license: {
    name: { 'en-US': 'Apache License 2.0' },
    text: { 'en-US': readFileSync('LICENSE', 'utf8') },
  } };
  writeFileSync('release/amo-metadata.json', JSON.stringify(metadata));
}
