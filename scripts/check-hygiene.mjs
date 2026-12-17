#!/usr/bin/env node
/**
 * Open-source repository hygiene check:
 * 1. Verifies version alignment between package.json and extension/manifest.json.
 * 2. Scans tracked/source files for accidental secrets (private keys, live API/GitHub tokens).
 * 3. Rejects stale placeholder repository URLs (vigil-guardian/vigil).
 * 4. Supports optional private blocklist via VIGIL_HYGIENE_BLOCKLIST (comma-separated env var, never committed).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'dist-electron',
  'dist-native',
  'release',
  'target',
  'obj',
  'bin',
  'vigil-server-data',
]);

const SKIP_REL_DIRS = new Set([
  'server/data',
]);

const SKIP_FILES = new Set([
  'package-lock.json',
  'native/vigil-win-watcher/Cargo.lock',
  'scripts/check-hygiene.mjs',
]);

const BINARY_EXT_RE = /\.(png|ico|jpg|jpeg|webp|gif|zip|exe|dll|pdb|woff2?|ttf|eot|pdf|dat|db|sqlite|asar|node)$/i;

const SECRET_RULES = [
  { name: 'PEM private key', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/ },
  { name: 'GitHub PAT/OAuth token', re: /\bgh[pousr]_[A-Za-z0-9_]{24,}\b/ },
  { name: 'OpenAI live project key', re: /\bsk-proj-[A-Za-z0-9_-]{20,}\b/ },
  { name: 'Anthropic live API key', re: /\bsk-ant-api[0-9]{2}-[A-Za-z0-9_-]{20,}\b/ },
  { name: 'Stale placeholder org URL', re: /github\.com\/vigil-guardian\/vigil/i },
];

function checkVersions(errors) {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'extension', 'manifest.json'), 'utf8'));
  if (!pkg.version || pkg.version !== manifest.version) {
    errors.push(`Version mismatch: package.json=${pkg.version} vs extension/manifest.json=${manifest.version}`);
  }

  const serverIndexPath = path.join(ROOT_DIR, 'server', 'index.mjs');
  if (fs.existsSync(serverIndexPath)) {
    const serverSrc = fs.readFileSync(serverIndexPath, 'utf8');
    const serverVerMatch = serverSrc.match(/service:\s*['"]vigil-digital-parent['"][\s\S]{0,120}?version:\s*['"]([^'"]+)['"]/);
    if (!serverVerMatch || serverVerMatch[1] !== pkg.version) {
      errors.push(
        `Version mismatch: package.json=${pkg.version} vs server/index.mjs=${serverVerMatch ? serverVerMatch[1] : '<missing>'}`,
      );
    }
  }

  const cargoPath = path.join(ROOT_DIR, 'native', 'vigil-win-watcher', 'Cargo.toml');
  if (fs.existsSync(cargoPath)) {
    const cargoSrc = fs.readFileSync(cargoPath, 'utf8');
    const pkgSection = cargoSrc.match(/\[package\][\s\S]*?(?=\r?\n\[|$)/)?.[0] || '';
    const cargoVerMatch = pkgSection.match(/^\s*version\s*=\s*"([^"]+)"/m);
    if (!cargoVerMatch || cargoVerMatch[1] !== pkg.version) {
      errors.push(
        `Version mismatch: package.json=${pkg.version} vs native/vigil-win-watcher/Cargo.toml=${cargoVerMatch ? cargoVerMatch[1] : '<missing>'}`,
      );
    }
  }
}

function main() {
  const errors = [];
  checkVersions(errors);

  const customTerms = String(process.env.VIGIL_HYGIENE_BLOCKLIST || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(ROOT_DIR, full).split(path.sep).join('/');
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && !SKIP_REL_DIRS.has(rel)) walk(full);
        continue;
      }
      if (SKIP_FILES.has(rel) || BINARY_EXT_RE.test(entry.name)) continue;

      const text = fs.readFileSync(full, 'utf8');
      for (const rule of SECRET_RULES) {
        if (rule.re.test(text)) {
          errors.push(`${rel}: matched ${rule.name}`);
        }
      }
      if (customTerms.length > 0) {
        const lower = text.toLowerCase();
        for (const term of customTerms) {
          if (lower.includes(term)) {
            errors.push(`${rel}: matched custom hygiene blocklist term`);
          }
        }
      }
    }
  }

  walk(ROOT_DIR);

  if (errors.length > 0) {
    console.error('[check-hygiene] Failed:\n' + errors.map((e) => `  - ${e}`).join('\n'));
    process.exit(1);
  }
  console.log('[check-hygiene] Passed (0 issues, versions aligned).');
}

main();
