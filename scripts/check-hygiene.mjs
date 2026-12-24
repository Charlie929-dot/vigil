#!/usr/bin/env node
/**
 * Open-source repository hygiene check:
 * 1. Validates the independent browser extension version.
 * 2. Verifies package.json script targets, docs alignment (CHANGELOG/SECURITY/MCP tool count).
 * 3. Enforces lightweight security guardrails against known regressions.
 * 4. Scans tracked/source files for accidental secrets (private keys, live API/GitHub tokens).
 * 5. Rejects stale placeholder repository URLs (vigil-guardian/vigil).
 * 6. Warns (non-blocking) when source files grow past the reviewability line threshold.
 * 7. Supports optional private blocklist via VIGIL_HYGIENE_BLOCKLIST (comma-separated env var, never committed).
 */
import { extensionVersion } from './extension-version.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

const SKIP_DIRS = new Set([
  '.git',
  '.claude',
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
  try { extensionVersion(manifest.version); } catch (error) { errors.push(error.message); }

  const serverVersionPath = path.join(ROOT_DIR, 'server', 'version.mjs');
  const serverIndexPath = path.join(ROOT_DIR, 'server', 'index.mjs');
  let serverProtocolVersion = null;
  if (fs.existsSync(serverVersionPath)) {
    const verSrc = fs.readFileSync(serverVersionPath, 'utf8');
    const verMatch = verSrc.match(/export\s+const\s+VIGIL_VERSION\s*=\s*['"]([^'"]+)['"]/);
    if (!verMatch || verMatch[1] !== pkg.version) {
      errors.push(
        `Version mismatch: package.json=${pkg.version} vs server/version.mjs=${verMatch ? verMatch[1] : '<missing>'}`,
      );
    }
    const protoMatch = verSrc.match(/export\s+const\s+VIGIL_PROTOCOL_VERSION\s*=\s*(\d+)/);
    if (!protoMatch) {
      errors.push('Missing VIGIL_PROTOCOL_VERSION in server/version.mjs');
    } else {
      serverProtocolVersion = Number(protoMatch[1]);
    }
  } else if (fs.existsSync(serverIndexPath)) {
    const serverSrc = fs.readFileSync(serverIndexPath, 'utf8');
    const serverVerMatch = serverSrc.match(/service:\s*['"]vigil-digital-parent['"][\s\S]{0,120}?version:\s*['"]([^'"]+)['"]/);
    if (!serverVerMatch || serverVerMatch[1] !== pkg.version) {
      errors.push(
        `Version mismatch: package.json=${pkg.version} vs server/index.mjs=${serverVerMatch ? serverVerMatch[1] : '<missing>'}`,
      );
    }
  }

  const clientVersionPath = path.join(ROOT_DIR, 'src', 'engine', 'version.ts');
  if (fs.existsSync(clientVersionPath)) {
    const clientVerSrc = fs.readFileSync(clientVersionPath, 'utf8');
    const clientVerMatch = clientVerSrc.match(/export\s+const\s+CLIENT_VIGIL_VERSION\s*=\s*['"]([^'"]+)['"]/);
    if (!clientVerMatch || clientVerMatch[1] !== pkg.version) {
      errors.push(
        `Version mismatch: package.json=${pkg.version} vs src/engine/version.ts=${clientVerMatch ? clientVerMatch[1] : '<missing>'}`,
      );
    }
    const clientProtoMatch = clientVerSrc.match(/export\s+const\s+CLIENT_EXPECTED_PROTOCOL_VERSION\s*=\s*(\d+)/);
    if (serverProtocolVersion !== null && (!clientProtoMatch || Number(clientProtoMatch[1]) !== serverProtocolVersion)) {
      errors.push(
        `Protocol version mismatch: server/version.mjs=${serverProtocolVersion} vs src/engine/version.ts=${clientProtoMatch ? clientProtoMatch[1] : '<missing>'}`,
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

const LARGE_FILE_LINE_THRESHOLD = 1500;
const SOURCE_EXT_RE = /\.(ts|tsx|js|mjs|cjs|css|rs)$/i;
// Existing oversized files recorded at the last review; warn only when they grow past this baseline.
const LARGE_FILE_BASELINE = new Map([
  ['electron/main.ts', 1625],
  ['electron/sync.ts', 2366],
  ['server/store.mjs', 2399],
  ['src/styles/app.css', 6521],
]);

function checkPackageScripts(errors) {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
  const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
  for (const [name, cmd] of Object.entries(scripts)) {
    const matches = String(cmd).match(/node\s+(scripts\/[^\s"']+)/g) || [];
    for (const hit of matches) {
      const relPath = hit.replace(/^node\s+/, '');
      if (!fs.existsSync(path.join(ROOT_DIR, relPath))) {
        errors.push(`package.json script "${name}" references missing file: ${relPath}`);
      }
    }
  }
}

function checkDocsAlignment(errors) {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
  const version = String(pkg.version || '').trim();
  const [major, minor] = version.split('.');

  const changelogPath = path.join(ROOT_DIR, 'CHANGELOG.md');
  if (fs.existsSync(changelogPath) && version) {
    const changelog = fs.readFileSync(changelogPath, 'utf8');
    if (!changelog.includes(`## [${version}]`)) {
      errors.push(`CHANGELOG.md is missing section heading "## [${version}]"`);
    }
  }

  const securityPath = path.join(ROOT_DIR, 'SECURITY.md');
  if (fs.existsSync(securityPath) && major && minor) {
    const security = fs.readFileSync(securityPath, 'utf8');
    if (!security.includes(`${major}.${minor}.x`)) {
      errors.push(`SECURITY.md supported version table is missing "${major}.${minor}.x"`);
    }
  }

  const mcpPath = path.join(ROOT_DIR, 'server', 'mcp.mjs');
  if (fs.existsSync(mcpPath)) {
    const mcpSrc = fs.readFileSync(mcpPath, 'utf8');
    const actualCount = new Set(mcpSrc.match(/name:\s*'vigil_[a-z0-9_]+'/g) || []).size;
    if (actualCount > 0) {
      const readmePath = path.join(ROOT_DIR, 'README.md');
      if (fs.existsSync(readmePath)) {
        const readme = fs.readFileSync(readmePath, 'utf8');
        const mentions = readme.match(/\b(\d+)\s*个(?:标准\s*stdio\s*)?MCP\s*工具/g) || [];
        for (const m of mentions) {
          const n = Number(m.match(/\d+/)?.[0]);
          if (n !== actualCount) {
            errors.push(`README.md MCP tool count mismatch: "${m}" vs server/mcp.mjs=${actualCount}`);
          }
        }
      }
      const readmeEnPath = path.join(ROOT_DIR, 'README_EN.md');
      if (fs.existsSync(readmeEnPath)) {
        const readmeEn = fs.readFileSync(readmeEnPath, 'utf8');
        const mentions = readmeEn.match(/\b(\d+)\s*(?:stdio\s*)?MCP\s*tools\b/gi) || [];
        for (const m of mentions) {
          const n = Number(m.match(/\d+/)?.[0]);
          if (n !== actualCount) {
            errors.push(`README_EN.md MCP tool count mismatch: "${m}" vs server/mcp.mjs=${actualCount}`);
          }
        }
      }
    }
  }
}

function checkScriptLineEndings(errors) {
  const bootstrapPath = path.join(ROOT_DIR, 'server', 'companion-bootstrap.sh');
  if (fs.existsSync(bootstrapPath) && fs.readFileSync(bootstrapPath).includes(0x0d)) {
    errors.push('server/companion-bootstrap.sh must use LF line endings.');
  }
}

function checkSecurityGuardrails(errors) {
  for (const file of ['electron/main.ts', 'scripts/install-watchdog.ps1', 'scripts/uninstall-vigil.ps1']) {
    if (/-Verb\s+['"]?RunAs\b|-RunAsAdministrator/i.test(fs.readFileSync(path.join(ROOT_DIR, file), 'utf8'))) {
      errors.push(file + ' must not elevate user-writable scripts.');
    }
  }
  const watchdogPath = path.join(ROOT_DIR, 'scripts', 'install-watchdog.ps1');
  if (fs.existsSync(watchdogPath)) {
    const src = fs.readFileSync(watchdogPath, 'utf8');
    if (/-RunLevel\s+Highest\b/i.test(src)) {
      errors.push('scripts/install-watchdog.ps1 must not register VIGIL-Watchdog with "-RunLevel Highest" (LPE risk on user-writable installs).');
    }
  }

  const updaterPath = path.join(ROOT_DIR, 'electron', 'updater.ts');
  if (fs.existsSync(updaterPath)) {
    const src = fs.readFileSync(updaterPath, 'utf8');
    if (src.includes('VIGIL_UPDATE_URL') && !/resolveUpdateFeedUrl\([^)]*app\.isPackaged/.test(src)) {
      errors.push('electron/updater.ts must guard VIGIL_UPDATE_URL with app.isPackaged.');
    }
  }

  const manifestPath = path.join(ROOT_DIR, 'extension', 'manifest.json');
  if (fs.existsSync(manifestPath)) {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const entries = Array.isArray(manifest.web_accessible_resources) ? manifest.web_accessible_resources : [];
    for (const entry of entries) {
      const resources = Array.isArray(entry?.resources) ? entry.resources : [];
      for (const res of resources) {
        if (/\.(js|css)$/i.test(String(res))) {
          errors.push(`extension/manifest.json web_accessible_resources should not expose "${res}" to arbitrary web origins.`);
        }
      }
    }
  }

  const redirectChecks = [
    { rel: 'electron/sync.ts', minCount: 3 },
    { rel: 'electron/localServer.ts', minCount: 2 },
    { rel: 'electron/updater.ts', minCount: 2, pattern: /redirect:\s*['"]manual['"]/g, kind: "redirect: 'manual'" },
    { rel: 'server/companion.mjs', minCount: 1 },
    { rel: 'server/companion-mcp.mjs', minCount: 1 },
    { rel: 'server/service-control.mjs', minCount: 2 },
    { rel: 'server/mcp.mjs', minCount: 4 },
    { rel: 'server/bridge.mjs', minCount: 1 },
    { rel: 'src/engine/client.ts', minCount: 3 },
  ];
  for (const { rel, minCount, pattern = /redirect:\s*['"]error['"]/g, kind = "redirect: 'error'" } of redirectChecks) {
    const full = path.join(ROOT_DIR, rel);
    if (!fs.existsSync(full)) {
      errors.push(`${rel}: missing outbound fetch redirect guard file (expected at least ${minCount}).`);
      continue;
    }
    const src = fs.readFileSync(full, 'utf8');
    const count = (src.match(pattern) || []).length;
    const fetchCount = (src.match(/\bfetch\s*\(/g) || []).length;
    if (count < minCount || count < fetchCount) {
      errors.push(
        `${rel}: outbound fetch calls=${fetchCount}, ${kind} guard(s)=${count}; every fetch must guard redirects (expected at least ${Math.max(minCount, fetchCount)}).`,
      );
    }
  }
}

function main() {
  const errors = [];
  const warnings = [];
  checkVersions(errors);
  checkPackageScripts(errors);
  checkDocsAlignment(errors);
  checkScriptLineEndings(errors);
  checkSecurityGuardrails(errors);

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
      if (SOURCE_EXT_RE.test(entry.name) && !/\.test\./i.test(entry.name)) {
        const lineCount = text.split(/\r?\n/).length;
        const baseline = LARGE_FILE_BASELINE.get(rel);
        if (baseline !== undefined) {
          if (lineCount > baseline) {
            warnings.push(`${rel}: ${lineCount} lines grew past recorded baseline ${baseline}; split while touching it`);
          }
        } else if (lineCount > LARGE_FILE_LINE_THRESHOLD) {
          warnings.push(`${rel}: ${lineCount} lines (> ${LARGE_FILE_LINE_THRESHOLD}); consider splitting during refactor`);
        }
      }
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

  if (warnings.length > 0) {
    console.warn('[check-hygiene] Warnings (non-blocking):\n' + warnings.map((w) => `  - ${w}`).join('\n'));
  }
  if (errors.length > 0) {
    console.error('[check-hygiene] Failed:\n' + errors.map((e) => `  - ${e}`).join('\n'));
    process.exit(1);
  }
  console.log('[check-hygiene] Passed (0 issues, versions/docs/guardrails aligned).');
}

main();
