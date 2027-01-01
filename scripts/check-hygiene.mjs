#!/usr/bin/env node
/**
 * Open-source repository hygiene check:
 * 1. Validates the independent browser extension version.
 * 2. Verifies package.json script targets, docs alignment (CHANGELOG/SECURITY/MCP tool count).
 * 3. Enforces lightweight security guardrails against known regressions.
 * 4. Scans tracked/source files for accidental secrets (private keys, live API/GitHub tokens).
 * 5. Rejects stale placeholder repository URLs (vigil-guardian/vigil).
 * 6. Verifies package-lock root dependency classification and official npm registry URLs.
 * 7. Requires third-party GitHub Actions to be pinned to full commit SHAs and core workflow checks to stay present.
 * 8. Verifies docker-compose environment variables are referenced by code and Docker base images are digest-pinned.
 * 9. Verifies documentation links and referenced repository/packaged files exist.
 * 10. Warns (non-blocking) when source files grow past the reviewability line threshold.
 * 11. Supports optional private blocklist via VIGIL_HYGIENE_BLOCKLIST (comma-separated env var, never committed).
 */
import { extensionVersion } from './extension-version.mjs';
import { readNotes } from './release-notes.mjs';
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

  const releaseNotesPath = path.join(ROOT_DIR, 'RELEASE_NOTES.md');
  if (fs.existsSync(releaseNotesPath)) {
    try {
      readNotes(fs.readFileSync(releaseNotesPath, 'utf8'));
    } catch (error) {
      errors.push(error.message);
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
      const setupGuidesPath = path.join(ROOT_DIR, 'src', 'engine', 'setupGuides.ts');
      if (fs.existsSync(setupGuidesPath)) {
        const setupGuides = fs.readFileSync(setupGuidesPath, 'utf8');
        const mentions = setupGuides.match(/共提供\s*(\d+)\s*个/g) || [];
        if (mentions.length === 0) {
          errors.push('src/engine/setupGuides.ts: missing MCP tool count check anchor ("共提供 N 个").');
        }
        for (const m of mentions) {
          const n = Number(m.match(/\d+/)?.[0]);
          if (n !== actualCount) {
            errors.push(`src/engine/setupGuides.ts MCP tool count mismatch: "${m}" vs server/mcp.mjs=${actualCount}`);
          }
        }
      }
    }
  }
}

function checkLockfileHygiene(errors) {
  const lockPath = path.join(ROOT_DIR, 'package-lock.json');
  if (!fs.existsSync(lockPath)) {
    errors.push('package-lock.json is missing.');
    return;
  }
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
  } catch (error) {
    errors.push(`package.json parse failed: ${error.message}`);
    return;
  }
  let lock;
  try {
    lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  } catch (error) {
    errors.push(`package-lock.json parse failed: ${error.message}`);
    return;
  }

  const root = lock.packages && typeof lock.packages === 'object' ? lock.packages[''] : null;
  if (!root || typeof root !== 'object') {
    errors.push('package-lock.json is missing packages[""] root entry.');
  } else {
    for (const field of ['dependencies', 'devDependencies']) {
      const expected = pkg[field] && typeof pkg[field] === 'object' ? pkg[field] : {};
      const actual = root[field] && typeof root[field] === 'object' ? root[field] : {};
      const names = [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort();
      for (const name of names) {
        if (!(name in expected)) {
          errors.push(
            `package-lock.json root ${field} contains "${name}" not present in package.json ${field} (check dependencies/devDependencies classification).`,
          );
        } else if (!(name in actual)) {
          errors.push(`package-lock.json root ${field} is missing "${name}" from package.json ${field}.`);
        } else if (actual[name] !== expected[name]) {
          errors.push(
            `package-lock.json root ${field} range mismatch for "${name}": "${actual[name]}" vs package.json "${expected[name]}".`,
          );
        }
      }
    }
  }

  const packages = lock.packages && typeof lock.packages === 'object' ? lock.packages : {};
  for (const [key, entry] of Object.entries(packages)) {
    if (!entry || typeof entry !== 'object' || typeof entry.resolved !== 'string') continue;
    let url;
    try {
      url = new URL(entry.resolved);
    } catch {
      errors.push(`package-lock.json ${key}: invalid resolved URL "${entry.resolved}".`);
      continue;
    }
    if (url.protocol !== 'https:' || url.hostname !== 'registry.npmjs.org') {
      errors.push(
        `package-lock.json ${key}: resolved URL must use https://registry.npmjs.org (got "${entry.resolved}").`,
      );
    }
  }
}

function checkWorkflowActionPins(errors) {
  const workflowsDir = path.join(ROOT_DIR, '.github', 'workflows');
  if (!fs.existsSync(workflowsDir)) return;
  for (const entry of fs.readdirSync(workflowsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !/\.ya?ml$/i.test(entry.name)) continue;
    const rel = `.github/workflows/${entry.name}`;
    const lines = fs.readFileSync(path.join(workflowsDir, entry.name), 'utf8').split(/\r?\n/);
    lines.forEach((line, index) => {
      const match = line.match(/^\s*(?:-\s*)?uses:\s*(.+?)\s*$/);
      if (!match) return;
      const value = match[1].replace(/\s+#.*$/, '').replace(/^['"]|['"]$/g, '').trim();
      if (!value || value.startsWith('./')) return;
      if (/^docker:\/\//i.test(value)) {
        errors.push(`${rel}:${index + 1}: docker:// action "${value}" is not allowed; pin a 40-char commit SHA.`);
        return;
      }
      if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*@[0-9a-fA-F]{40}$/.test(value)) {
        errors.push(
          `${rel}:${index + 1}: uses "${value}" must be pinned to a full 40-char commit SHA (local ./ actions are allowed).`,
        );
      }
    });
  }
}

function checkWorkflowGuardrails(errors) {
  const requiredChecks = [
    { label: 'cargo test --locked', pattern: /cargo\s+test\s+--locked\b/ },
    { label: 'cargo clippy --locked', pattern: /cargo\s+clippy\s+--locked\b/ },
    { label: 'PSScriptAnalyzer (Invoke-ScriptAnalyzer)', pattern: /Invoke-ScriptAnalyzer\b/ },
  ];
  const workflow = name => fs.readFileSync(path.join(ROOT_DIR, '.github/workflows', name), 'utf8').replaceAll('\r', '');
  const release = workflow('release.yml');
  if (!/  checks:\n[^\n]*\n    uses: \.\/\.github\/workflows\/ci\.yml/.test(release) ||
      !release.includes('release-windows:\n    needs: [checks, notes]')) {
    errors.push('Release must depend on the reusable CI workflow.');
  }
  const ci = workflow('ci.yml');
  for (const { label, pattern } of requiredChecks) {
    if (!pattern.test(ci)) errors.push(`.github/workflows/ci.yml: missing required repository check "${label}".`);
  }
}

function checkComposeAndDockerHygiene(errors) {
  const composePath = path.join(ROOT_DIR, 'docker-compose.yml');
  if (fs.existsSync(composePath)) {
    const compose = fs.readFileSync(composePath, 'utf8');
    const envKeys = [];
    let inEnvironment = false;
    let envIndent = 0;
    for (const raw of compose.split(/\r?\n/)) {
      const trimmed = raw.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const indent = raw.match(/^\s*/)[0].length;
      if (!inEnvironment && /^environment:\s*$/.test(trimmed)) {
        inEnvironment = true;
        envIndent = indent;
        continue;
      }
      if (!inEnvironment) continue;
      if (indent <= envIndent) {
        inEnvironment = false;
        continue;
      }
      const match = trimmed.match(/^(?:-\s*)?["']?([A-Z][A-Z0-9_]*)["']?\s*(?::|=|$)/);
      if (match) envKeys.push(match[1]);
    }
    if (envKeys.length > 0) {
      const sourceTexts = [];
      const collect = (dir) => {
        const full = path.join(ROOT_DIR, dir);
        if (!fs.existsSync(full)) return;
        for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
          const entryPath = path.join(full, entry.name);
          const rel = path.relative(ROOT_DIR, entryPath).split(path.sep).join('/');
          if (entry.isDirectory()) {
            if (entry.name === 'node_modules' || entry.name === 'data' || entry.name === 'dist') continue;
            collect(path.join(dir, entry.name));
          } else if (
            /\.(?:mjs|cjs|js|ts|tsx)$/i.test(entry.name) &&
            !/\.test\./i.test(entry.name) &&
            rel !== 'scripts/check-hygiene.mjs'
          ) {
            sourceTexts.push(fs.readFileSync(entryPath, 'utf8'));
          }
        }
      };
      for (const dir of ['server', 'electron', 'src', 'scripts', 'extension']) collect(dir);
      const code = sourceTexts.join('\n');
      for (const key of envKeys) {
        if (!new RegExp(`\\b${key}\\b`).test(code)) {
          errors.push(`docker-compose.yml environment variable ${key} is not referenced by application code; remove it or wire it up.`);
        }
      }
    }
  }

  const dockerfilePath = path.join(ROOT_DIR, 'server', 'Dockerfile');
  if (fs.existsSync(dockerfilePath)) {
    const lines = fs.readFileSync(dockerfilePath, 'utf8').split(/\r?\n/);
    lines.forEach((line, index) => {
      const match = line.match(/^\s*FROM\s+(?:--\S+\s+)*(\S+)/i);
      if (!match) return;
      const image = match[1];
      if (image.toLowerCase() === 'scratch') return;
      if (!/@sha256:[0-9a-f]{64}$/.test(image)) {
        errors.push(`server/Dockerfile:${index + 1}: base image "${image}" must be pinned by @sha256 digest.`);
      }
    });
  }
}

function checkDocFileReferences(errors) {
  const files = ['README.md', 'README_EN.md'];
  const docsDir = path.join(ROOT_DIR, 'docs');
  if (fs.existsSync(docsDir)) {
    for (const entry of fs.readdirSync(docsDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.md')) files.push(`docs/${entry.name}`);
    }
  }
  const generatedArtifacts = new Set();
  const packScriptPath = path.join(ROOT_DIR, 'scripts', 'pack-extension.mjs');
  if (fs.existsSync(packScriptPath) && fs.readFileSync(packScriptPath, 'utf8').includes('vigil-firefox.zip')) {
    generatedArtifacts.add('build/vigil-firefox.zip');
  }
  const HISTORICAL_LINE_RE = /(?:已删除|删除|移除|removed|deleted)/i;
  const artifactRe = /\b(?:build|release)\/[A-Za-z0-9._-]+/g;
  const codePathRe = /`((?:build|release|scripts|docs|src|server|electron|extension|native|\.github)\/[^`\s]+)`/g;

  for (const rel of files) {
    const full = path.join(ROOT_DIR, rel);
    if (!fs.existsSync(full)) continue;
    const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
    lines.forEach((line, index) => {
      if (!HISTORICAL_LINE_RE.test(line)) {
        artifactRe.lastIndex = 0;
        let match;
        while ((match = artifactRe.exec(line))) {
          const artifact = match[0];
          const nextChar = line[match.index + artifact.length] || '';
          if (nextChar && !/[\s`)\]）.,;，。；]/.test(nextChar)) continue; // placeholder suffix such as <版本>/...
          if (fs.existsSync(path.join(ROOT_DIR, artifact))) continue;
          if (generatedArtifacts.has(artifact)) continue;
          errors.push(`${rel}:${index + 1}: references missing packaged file "${artifact}".`);
        }
      }
      if (!HISTORICAL_LINE_RE.test(line)) {
        let match;
        while ((match = codePathRe.exec(line))) {
          const target = match[1].replace(/[),.;，。；]+$/, '');
          if (!target || /[<>*{}]/.test(target) || target.includes('版本') || target.includes('...')) continue;
          if (generatedArtifacts.has(target)) continue;
          if (!fs.existsSync(path.join(ROOT_DIR, target))) {
            errors.push(`${rel}:${index + 1}: references missing repository path "${target}".`);
          }
        }
      }
      const linkRe = /\]\(([^)\s]+)\)/g;
      let match;
      while ((match = linkRe.exec(line))) {
        let target = match[1].trim();
        if (/^(?:https?:|mailto:|#|data:)/i.test(target)) continue;
        target = target.split('#')[0];
        if (!target || /[<>*{}]/.test(target) || target.includes('版本') || target.includes('...')) continue;
        const resolved = path.resolve(ROOT_DIR, path.dirname(rel), target);
        if (!fs.existsSync(resolved)) {
          errors.push(`${rel}:${index + 1}: broken relative link "${match[1]}".`);
        }
      }
    });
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
    { rel: 'electron/releaseFetch.ts', minCount: 1, pattern: /redirect:\s*['"]manual['"]/g, kind: "redirect: 'manual'" },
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

  // Every outbound fetch in source files must carry an explicit redirect policy.
  const walkSource = (dir) => {
    const fullDir = path.join(ROOT_DIR, dir);
    if (!fs.existsSync(fullDir)) return [];
    const out = [];
    for (const entry of fs.readdirSync(fullDir, { withFileTypes: true })) {
      const full = path.join(fullDir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'dist-electron' || entry.name === 'data') continue;
        out.push(...walkSource(path.relative(ROOT_DIR, full).split(path.sep).join('/')));
      } else if (/\.(?:ts|tsx|mjs|cjs|js)$/i.test(entry.name) && !/\.test\./i.test(entry.name)) {
        out.push(full);
      }
    }
    return out;
  };
  for (const dir of ['electron', 'server', 'src', 'scripts', 'extension']) {
    for (const full of walkSource(dir)) {
      const rel = path.relative(ROOT_DIR, full).split(path.sep).join('/');
      if (rel === 'scripts/check-hygiene.mjs') continue;
      const src = fs.readFileSync(full, 'utf8');
      const fetchCount = (src.match(/(?<![A-Za-z0-9_$])fetch\s*\(/g) || []).length;
      if (!fetchCount) continue;
      const guardCount = (src.match(/redirect:\s*['"](?:error|manual)['"]/g) || []).length;
      if (guardCount < fetchCount) {
        errors.push(`${rel}: ${fetchCount} outbound fetch call(s) but only ${guardCount} redirect guard(s).`);
      }
    }
  }
}

function main() {
  const errors = [];
  const warnings = [];
  checkVersions(errors);
  checkPackageScripts(errors);
  checkDocsAlignment(errors);
  checkLockfileHygiene(errors);
  checkWorkflowActionPins(errors);
  checkWorkflowGuardrails(errors);
  checkComposeAndDockerHygiene(errors);
  checkDocFileReferences(errors);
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
      if (entry.isSymbolicLink()) continue;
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
