import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { signPayload } from './update-manifest.mjs';

const THEME_PACK_FORMAT = 'vigil-theme-pack';
const THEME_PACK_MAX_BYTES = 128 * 1024;
const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;
const SKIN_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const VERSION_RE = /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[a-z0-9.]{1,24})?$/;
const SVG_PATH_RE = /^[MmLlHhVvCcSsQqTtZz0-9.,\s-]+$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z)?$/;

function checkHex(value, field) {
  if (typeof value !== 'string' || !HEX_COLOR_RE.test(value)) {
    throw new Error(`Invalid hex color at ${field}`);
  }
  return value.toLowerCase();
}

function checkOpacity(value, field) {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0.02 || value > 1) {
    throw new Error(`Invalid opacity at ${field}`);
  }
  return Math.round(value * 1000) / 1000;
}

function checkPath(value, field) {
  if (typeof value !== 'string') throw new Error(`Invalid SVG path at ${field}`);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 512 || !SVG_PATH_RE.test(trimmed)) {
    throw new Error(`Disallowed SVG path at ${field}`);
  }
  return trimmed;
}

function checkFiniteRange(value, min, max, field) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(`Out-of-range number at ${field}`);
  }
  return Math.round(value * 100) / 100;
}

export function normalizeThemePack(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid theme pack root');
  if (raw.format !== THEME_PACK_FORMAT) throw new Error('Invalid theme pack format');
  const version = typeof raw.version === 'string' ? raw.version.trim() : '';
  if (!VERSION_RE.test(version)) throw new Error('Invalid theme pack version');
  let updatedAt;
  if (raw.updatedAt !== undefined) {
    if (typeof raw.updatedAt !== 'string' || !ISO_DATE_RE.test(raw.updatedAt.trim())) {
      throw new Error('Invalid updatedAt timestamp');
    }
    updatedAt = raw.updatedAt.trim();
  }
  if (!Array.isArray(raw.skins) || raw.skins.length === 0 || raw.skins.length > 24) {
    throw new Error('Theme pack skins must have 1..24 items');
  }
  const seen = new Set();
  const skins = raw.skins.map((item, idx) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error(`Invalid skin[${idx}]`);
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!SKIN_ID_RE.test(id) || id === 'custom') throw new Error(`Invalid skin id at skins[${idx}]`);
    if (seen.has(id)) throw new Error(`Duplicate skin id: ${id}`);
    seen.add(id);
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (!name || name.length > 20) throw new Error(`Invalid skin name: ${id}`);
    if (!Array.isArray(item.gradient) || item.gradient.length !== 3) {
      throw new Error(`Skin gradient must have 3 colors: ${id}`);
    }
    const clean = {
      id,
      name,
      accent: checkHex(item.accent, `${id}.accent`),
      ink: checkHex(item.ink, `${id}.ink`),
      gradient: [
        checkHex(item.gradient[0], `${id}.gradient[0]`),
        checkHex(item.gradient[1], `${id}.gradient[1]`),
        checkHex(item.gradient[2], `${id}.gradient[2]`),
      ],
    };
    if (item.layers !== undefined) {
      if (!Array.isArray(item.layers) || item.layers.length > 8) throw new Error(`Invalid layers: ${id}`);
      clean.layers = item.layers.map((layer, lIdx) => {
        const out = {
          d: checkPath(layer?.d, `${id}.layers[${lIdx}].d`),
          fill: checkHex(layer?.fill, `${id}.layers[${lIdx}].fill`),
        };
        const opacity = checkOpacity(layer?.opacity, `${id}.layers[${lIdx}].opacity`);
        if (opacity !== undefined) out.opacity = opacity;
        return out;
      });
    }
    if (item.moon !== undefined) {
      const m = item.moon;
      const out = {
        cx: checkFiniteRange(m?.cx, 0, 1600, `${id}.moon.cx`),
        cy: checkFiniteRange(m?.cy, 0, 1000, `${id}.moon.cy`),
        r: checkFiniteRange(m?.r, 4, 80, `${id}.moon.r`),
        fill: checkHex(m?.fill, `${id}.moon.fill`),
      };
      const opacity = checkOpacity(m?.opacity, `${id}.moon.opacity`);
      if (opacity !== undefined) out.opacity = opacity;
      clean.moon = out;
    }
    if (item.lines !== undefined) {
      const l = item.lines;
      if (!Array.isArray(l?.paths) || l.paths.length === 0 || l.paths.length > 6) {
        throw new Error(`Invalid lines.paths: ${id}`);
      }
      const out = {
        stroke: checkHex(l.stroke, `${id}.lines.stroke`),
        paths: l.paths.map((p, pIdx) => checkPath(p, `${id}.lines.paths[${pIdx}]`)),
      };
      const opacity = checkOpacity(l.opacity, `${id}.lines.opacity`);
      if (opacity !== undefined) out.opacity = opacity;
      if (l.width !== undefined) out.width = checkFiniteRange(l.width, 0.5, 6, `${id}.lines.width`);
      clean.lines = out;
    }
    return clean;
  });

  return {
    format: THEME_PACK_FORMAT,
    version,
    ...(updatedAt ? { updatedAt } : {}),
    skins,
  };
}

export function buildSignedThemePack(raw, signingKeyPem) {
  const clean = normalizeThemePack(raw);
  const payload = `vigil-theme-pack-v1\n${JSON.stringify(clean)}`;
  const signature = signPayload(signingKeyPem, payload);
  const signed = { ...clean, signature };
  const json = JSON.stringify(signed, null, 2) + '\n';
  if (Buffer.byteLength(json, 'utf8') > THEME_PACK_MAX_BYTES) {
    throw new Error('Signed theme-pack.json exceeds 128 KiB limit');
  }
  return { signed, json };
}

async function main() {
  const inputPath = resolve(process.argv[2] || 'themes/pack.json');
  const outputPath = resolve(process.argv[3] || 'dist-themes/theme-pack.json');
  const rawSigningKey = String(process.env.VIGIL_UPDATE_SIGNING_KEY || '').trim();
  if (!rawSigningKey) {
    throw new Error('VIGIL_UPDATE_SIGNING_KEY is required to sign theme-pack.json');
  }
  const signingKey = rawSigningKey.includes('-----BEGIN')
    ? rawSigningKey
    : (existsSync(rawSigningKey) ? readFileSync(rawSigningKey, 'utf8') : rawSigningKey);
  const raw = JSON.parse(await readFile(inputPath, 'utf8'));
  const { signed, json } = buildSignedThemePack(raw, signingKey);
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, json, 'utf8');
  console.log(`Signed theme pack v${signed.version} (${signed.skins.length} skins) -> ${outputPath}`);
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('theme-pack-manifest.mjs')) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
