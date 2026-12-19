#!/usr/bin/env node
/**
 * Build the Rust native Windows watcher (native/vigil-win-watcher) and place
 * the stripped release binary at dist-native/VigilWinWatcher.exe (< 2 MB).
 *
 * Flags:
 *   --if-needed   Skip cargo build when dist-native/VigilWinWatcher.exe already exists
 *                 and is newer than all Rust source & Cargo manifest files.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const WATCHER_DIR = path.join(ROOT_DIR, 'native', 'vigil-win-watcher');
const MANIFEST_PATH = path.join(WATCHER_DIR, 'Cargo.toml');
// Opt-in cross build for Linux verification. Keep the default Windows build unchanged.
const CROSS_TARGET = process.env.VIGIL_WATCHER_TARGET === 'x86_64-pc-windows-gnu'
  ? 'x86_64-pc-windows-gnu' : '';
const RELEASE_DIR = path.join(WATCHER_DIR, 'target', CROSS_TARGET, 'release');
const DIST_NATIVE_DIR = path.join(ROOT_DIR, 'dist-native');
const TARGET_BIN_NAME = 'VigilWinWatcher.exe';
const DEST_BIN = path.join(DIST_NATIVE_DIR, TARGET_BIN_NAME);
const MAX_SIZE_BYTES = 2 * 1024 * 1024;
const RELEASES_URL = 'https://github.com/Charlie929-dot/vigil/releases';

function buildEnvWithCargo() {
  const env = { ...process.env };
  const cargoBin = path.join(os.homedir(), '.cargo', 'bin');
  if (!fs.existsSync(cargoBin)) return env;

  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH';
  const current = env[pathKey] || '';
  const parts = current.split(path.delimiter).filter(Boolean);
  const alreadyPresent = parts.some(
    (entry) => path.resolve(entry).toLowerCase() === path.resolve(cargoBin).toLowerCase(),
  );
  if (!alreadyPresent) {
    env[pathKey] = current ? `${cargoBin}${path.delimiter}${current}` : cargoBin;
  }
  return env;
}

function getLatestSourceMtimeMs(dir) {
  let latest = 0;
  const walk = (current) => {
    if (!fs.existsSync(current)) return;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.name === 'target' || entry.name === '.git') continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && /\.(rs|toml|lock)$/i.test(entry.name)) {
        const mtime = fs.statSync(full).mtimeMs;
        if (mtime > latest) latest = mtime;
      }
    }
  };
  walk(dir);
  return latest;
}

function isBinaryFresh() {
  if (!fs.existsSync(DEST_BIN)) return false;
  const binStat = fs.statSync(DEST_BIN);
  if (binStat.size <= 0 || binStat.size >= MAX_SIZE_BYTES) return false;
  return binStat.mtimeMs >= getLatestSourceMtimeMs(WATCHER_DIR);
}

function cleanLegacyDistNative(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir)) {
    if (entry.toLowerCase() === TARGET_BIN_NAME.toLowerCase()) continue;
    if (/\.(dll|pdb|json|config)$/i.test(entry)) {
      fs.rmSync(path.join(dir, entry), { force: true });
    }
  }
}

function resolveCargoCommand() {
  const probe = spawnSync('cargo', ['--version'], { stdio: 'ignore' });
  if (!probe.error && probe.status === 0) return 'cargo';
  const fallback = path.join(
    os.homedir(),
    '.cargo',
    'bin',
    process.platform === 'win32' ? 'cargo.exe' : 'cargo',
  );
  return fs.existsSync(fallback) ? fallback : 'cargo';
}

function main() {
  if (process.platform !== 'win32' && !CROSS_TARGET) {
    console.error(
      '[build-watcher] VIGIL desktop app and VigilWinWatcher.exe require Windows 10/11.\n' +
        'On macOS/Linux you can run the zero-dependency guardian server directly with:\n' +
        '  node server/index.mjs   (or: docker compose up -d --build)',
    );
    process.exit(1);
  }

  if (!fs.existsSync(MANIFEST_PATH)) {
    console.error(`[build-watcher] Missing Rust manifest at ${MANIFEST_PATH}`);
    process.exit(1);
  }

  const ifNeeded = process.argv.includes('--if-needed');
  if (ifNeeded && isBinaryFresh()) {
    const sizeKb = (fs.statSync(DEST_BIN).size / 1024).toFixed(1);
    console.log(`[build-watcher] Up-to-date: ${path.relative(ROOT_DIR, DEST_BIN)} (${sizeKb} KB)`);
    return;
  }

  const env = buildEnvWithCargo();
  const cargoCmd = resolveCargoCommand();
  const res = spawnSync(
    cargoCmd,
    ['build', '--release', '--manifest-path', MANIFEST_PATH, ...(CROSS_TARGET ? ['--locked', '--target', CROSS_TARGET] : [])],
    { cwd: ROOT_DIR, env, stdio: 'inherit' },
  );

  if (res.error) {
    if (res.error.code === 'ENOENT') {
      console.error(
        '[build-watcher] Rust toolchain (cargo) was not found on PATH or ~/.cargo/bin.\n' +
          'Install Rust stable from https://rustup.rs and re-run this command,\n' +
          `or download a prebuilt Windows installer from ${RELEASES_URL}`,
      );
    } else {
      console.error(`[build-watcher] Failed to run cargo: ${res.error.message}`);
    }
    process.exit(1);
  }
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }

  const candidates = [
    path.join(RELEASE_DIR, TARGET_BIN_NAME),
    path.join(RELEASE_DIR, 'vigil-win-watcher.exe'),
  ];
  const srcBin = candidates.find((p) => fs.existsSync(p));
  if (!srcBin) {
    console.error(`[build-watcher] Built binary not found in ${RELEASE_DIR}`);
    process.exit(1);
  }

  fs.mkdirSync(DIST_NATIVE_DIR, { recursive: true });
  cleanLegacyDistNative(DIST_NATIVE_DIR);
  fs.copyFileSync(srcBin, DEST_BIN);

  const sizeBytes = fs.statSync(DEST_BIN).size;
  const sizeKb = (sizeBytes / 1024).toFixed(1);
  const sizeMb = (sizeBytes / (1024 * 1024)).toFixed(2);
  console.log(
    `[build-watcher] Ready: ${path.relative(ROOT_DIR, DEST_BIN)} (${sizeKb} KB / ${sizeMb} MB, ${sizeBytes} bytes)`,
  );

  if (sizeBytes >= MAX_SIZE_BYTES) {
    console.error(`[build-watcher] Binary exceeds 2 MB budget (${sizeBytes} bytes >= ${MAX_SIZE_BYTES}).`);
    process.exit(1);
  }
}

main();
