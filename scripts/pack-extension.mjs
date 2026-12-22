#!/usr/bin/env node
/**
 * Build Chromium and Firefox ZIPs from the same extension sources.
 * Uses only Node.js built-ins so it works identically on Windows, macOS, and Linux CI.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PKG_PATH = path.join(ROOT_DIR, 'package.json');
const EXT_DIR = path.join(ROOT_DIR, 'extension');
const MANIFEST_PATH = path.join(EXT_DIR, 'manifest.json');
const RELEASE_DIR = path.join(ROOT_DIR, 'release');

const EXCLUDED_NAMES = new Set(['.DS_Store', 'Thumbs.db', '.git', '.gitignore']);

// Standard IEEE 802.3 CRC-32 lookup table
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

// Fixed UTC epoch for reproducible ZIP hashes across machines and timezones (2025-01-01T00:00:00Z)
const REPRODUCIBLE_EPOCH = new Date(Date.UTC(2025, 0, 1, 0, 0, 0));

function toDosTimeDate(mtime = REPRODUCIBLE_EPOCH) {
  const d = mtime instanceof Date ? mtime : new Date(mtime);
  const year = Math.max(1980, Math.min(2107, d.getUTCFullYear()));
  const dosDate = ((year - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate();
  const dosTime = (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | Math.floor(d.getUTCSeconds() / 2);
  return { dosTime, dosDate };
}

function collectFiles(dir, baseDir = dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (EXCLUDED_NAMES.has(entry.name)) continue;
    if (entry.name.endsWith('.test.js') || entry.name.endsWith('.test.mjs') || entry.name.endsWith('.map')) {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectFiles(fullPath, baseDir));
    } else if (entry.isFile()) {
      const relPosix = path.relative(baseDir, fullPath).split(path.sep).join('/');
      files.push({ fullPath, relPosix });
    }
  }
  return files.sort((a, b) => a.relPosix.localeCompare(b.relPosix));
}

function buildZip(files) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const file of files) {
    const raw = file.content ?? fs.readFileSync(file.fullPath);
    const nameBuf = Buffer.from(file.relPosix, 'utf8');
    const crc = crc32(raw);
    const deflated = zlib.deflateRawSync(raw, { level: 9 });
    const useDeflate = deflated.length < raw.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : raw;
    const { dosTime, dosDate } = toDosTimeDate(REPRODUCIBLE_EPOCH);
    const flags = 0x0800; // UTF-8 filename encoding

    // Local file header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed to extract (2.0)
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra field length

    localParts.push(localHeader, nameBuf, payload);

    // Central directory header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE((3 << 8) | 20, 4); // version made by (UNIX, 2.0)
    centralHeader.writeUInt16LE(20, 6); // version needed to extract
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra length
    centralHeader.writeUInt16LE(0, 32); // comment length
    centralHeader.writeUInt16LE(0, 34); // disk number start
    centralHeader.writeUInt16LE(0, 36); // internal file attrs
    centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38); // external file attrs
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // disk with central dir
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function main() {
  if (!fs.existsSync(PKG_PATH)) {
    console.error(`[pack-extension] Missing package.json at ${PKG_PATH}`);
    process.exit(1);
  }
  if (!fs.existsSync(MANIFEST_PATH)) {
    console.error(`[pack-extension] Missing extension/manifest.json at ${MANIFEST_PATH}`);
    process.exit(1);
  }

  const pkg = JSON.parse(fs.readFileSync(PKG_PATH, 'utf8'));
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));

  const pkgVersion = String(pkg.version || '').trim();
  const manifestVersion = String(manifest.version || '').trim();

  if (!pkgVersion || !manifestVersion) {
    console.error('[pack-extension] Both package.json and extension/manifest.json must specify a non-empty version.');
    process.exit(1);
  }
  if (pkgVersion !== manifestVersion) {
    console.error(
      `[pack-extension] Version mismatch: package.json=${pkgVersion} vs extension/manifest.json=${manifestVersion}.`,
    );
    process.exit(1);
  }

  const files = collectFiles(EXT_DIR);
  if (files.length === 0) {
    console.error(`[pack-extension] No files found in ${EXT_DIR}`);
    process.exit(1);
  }

  fs.mkdirSync(RELEASE_DIR, { recursive: true });
  const firefox = {
    ...manifest,
    background: { scripts: [manifest.background.service_worker], type: 'module' },
    browser_specific_settings: {
      gecko: {
        id: 'focus@vigil.local',
        strict_min_version: '142.0',
        data_collection_permissions: { required: ['browsingActivity'] },
      },
    },
  };
  for (const [name, config] of [['vigil-extension', manifest], ['vigil-firefox', firefox]]) {
    const zipPath = path.join(RELEASE_DIR, name + '-v' + pkgVersion + '.zip');
    const zipBuf = buildZip(files.map(file => file.relPosix === 'manifest.json'
      ? { ...file, content: Buffer.from(JSON.stringify(config, null, 2) + '\n') }
      : file));
    fs.writeFileSync(zipPath, zipBuf);
    console.log('[pack-extension] Packed', files.length, 'files ->', path.relative(ROOT_DIR, zipPath));
  }
}

main();
