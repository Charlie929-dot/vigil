import { extensionVersion } from './extension-version.mjs';
import { signReleaseNotes, signUpdateManifest } from './update-manifest.mjs';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, createReadStream } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const ext = extensionVersion(JSON.parse(await readFile(new URL('../extension/manifest.json', import.meta.url), 'utf8')).version);
const dir = process.argv[2] || 'release';
const rawSigningKey = String(process.env.VIGIL_UPDATE_SIGNING_KEY || '').trim();
if (!rawSigningKey) {
  throw new Error('VIGIL_UPDATE_SIGNING_KEY is required to sign latest.json');
}
const signingKey = rawSigningKey.includes('-----BEGIN')
  ? rawSigningKey
  : (existsSync(rawSigningKey) ? readFileSync(rawSigningKey, 'utf8') : rawSigningKey);
const isNightly = version.includes('-nightly.');
const files = [
  `VIGIL-Setup-${version}.exe`,
  `VIGIL-Portable-${version}.exe`,
  ...(isNightly ? [] : [
    `vigil-extension-v${ext}.zip`,
    `vigil-firefox-v${ext}.zip`,
  ]),
];
const sha256 = {};
for (const name of files) {
  const hash = createHash('sha256');
  const input = createReadStream(join(dir, name));
  for await (const chunk of input) hash.update(chunk);
  if (!input.bytesRead) throw new Error(`Empty release asset: ${name}`);
  sha256[name] = hash.digest('hex');
}

const sums = files.map(name => `${sha256[name]}  ${name}\n`).join('');
await writeFile(join(dir, 'SHA256SUMS.txt'), sums);
const signature = signUpdateManifest(signingKey, version, sha256);
const manifest = { version, sha256, signature };
if (process.argv[3]) {
  const { notes, version: expected, head, channel } = JSON.parse(await readFile(process.argv[3], 'utf8'));
  if (expected !== version || head !== process.env.GITHUB_SHA ||
      channel !== (version.includes('-nightly.') ? 'nightly' : 'stable')) throw Error('Release notes mismatch');
  manifest.notes = notes;
  manifest.notesSignature = signReleaseNotes(signingKey, version, sha256, notes);
}
const json = JSON.stringify(manifest, null, 2) + '\n';
if (Buffer.byteLength(json) > 65536) throw Error('latest.json exceeds 64 KiB');
await writeFile(join(dir, 'latest.json'), json);
