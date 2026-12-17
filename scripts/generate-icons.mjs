import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// Precompute CRC32 table for valid PNG chunks
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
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

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  const combined = Buffer.concat([typeBuf, data]);
  crcBuf.writeUInt32BE(crc32(combined), 0);
  return Buffer.concat([len, combined, crcBuf]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0; // filter None
    rgba.copy(raw, y * stride + 1, y * width * 4, (y + 1) * width * 4);
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function sdRoundedBox(px, py, bx, by, r) {
  const qx = Math.abs(px) - bx + r;
  const qy = Math.abs(py) - by + r;
  const outX = Math.max(qx, 0);
  const outY = Math.max(qy, 0);
  return Math.hypot(outX, outY) + Math.min(Math.max(qx, qy), 0) - r;
}

function distToSegment(px, py, ax, ay, bx, by) {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const denom = bax * bax + bay * bay;
  const h = denom > 0 ? Math.max(0, Math.min(1, (pax * bax + pay * bay) / denom)) : 0;
  return Math.hypot(pax - bax * h, pay - bay * h);
}

// Shield polyline in normalized [-1, 1] space
const SHIELD_PTS = [
  [0, -0.52],
  [0.44, -0.34],
  [0.44, 0.04],
  [0.34, 0.28],
  [0.16, 0.44],
  [0, 0.54],
  [-0.16, 0.44],
  [-0.34, 0.28],
  [-0.44, 0.04],
  [-0.44, -0.34],
];

function pointInPoly(px, py, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i][0];
    const yi = pts[i][1];
    const xj = pts[j][0];
    const yj = pts[j][1];
    const intersect = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function shieldOutlineDist(px, py) {
  let minD = Infinity;
  for (let i = 0; i < SHIELD_PTS.length; i++) {
    const a = SHIELD_PTS[i];
    const b = SHIELD_PTS[(i + 1) % SHIELD_PTS.length];
    const d = distToSegment(px, py, a[0], a[1], b[0], b[1]);
    if (d < minD) minD = d;
  }
  return minD;
}

function renderSample(nx, ny, strokeHalfWidth) {
  const bgDist = sdRoundedBox(nx, ny, 0.92, 0.92, 0.28);
  if (bgDist > 0.02) return [0, 0, 0, 0];

  const bgAlpha = bgDist < -0.02 ? 1 : Math.max(0, Math.min(1, (0.02 - bgDist) / 0.04));

  // Subtle top-to-bottom pine green gradient
  const t = Math.max(0, Math.min(1, (ny + 0.92) / 1.84));
  let r = 34 * (1 - t) + 23 * t;
  let g = 104 * (1 - t) + 79 * t;
  let b = 87 * (1 - t) + 67 * t;

  const insideShield = pointInPoly(nx, ny, SHIELD_PTS);
  if (insideShield) {
    // Soft translucent highlight inside shield
    r = r * 0.88 + 250 * 0.12;
    g = g * 0.88 + 248 * 0.12;
    b = b * 0.88 + 242 * 0.12;
  }

  const outlineDist = shieldOutlineDist(nx, ny);
  if (outlineDist < strokeHalfWidth + 0.015) {
    const lineCov = Math.max(0, Math.min(1, (strokeHalfWidth + 0.015 - outlineDist) / 0.03));
    r = r * (1 - lineCov) + 250 * lineCov;
    g = g * (1 - lineCov) + 248 * lineCov;
    b = b * (1 - lineCov) + 242 * lineCov;
  }

  // Center calm dot inside shield
  const centerDot = Math.hypot(nx, ny - 0.02);
  if (centerDot < 0.115) {
    const dotCov = Math.max(0, Math.min(1, (0.115 - centerDot) / 0.03));
    r = r * (1 - dotCov) + 224 * dotCov;
    g = g * (1 - dotCov) + 183 * dotCov;
    b = b * (1 - dotCov) + 109 * dotCov;
  }

  return [r, g, b, bgAlpha * 255];
}

function renderIconPng(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const ss = size <= 32 ? 4 : 3;
  const stroke = size <= 24 ? 0.095 : 0.072;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let rAcc = 0;
      let gAcc = 0;
      let bAcc = 0;
      let aAcc = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const ux = (x + (sx + 0.5) / ss) / size;
          const uy = (y + (sy + 0.5) / ss) / size;
          const [r, g, b, a] = renderSample(ux * 2 - 1, uy * 2 - 1, stroke);
          rAcc += r * (a / 255);
          gAcc += g * (a / 255);
          bAcc += b * (a / 255);
          aAcc += a;
        }
      }
      const samples = ss * ss;
      const avgA = aAcc / samples;
      const idx = (y * size + x) * 4;
      if (avgA > 0.5) {
        const scale = 255 / avgA;
        rgba[idx] = Math.min(255, Math.round((rAcc / samples) * scale));
        rgba[idx + 1] = Math.min(255, Math.round((gAcc / samples) * scale));
        rgba[idx + 2] = Math.min(255, Math.round((bAcc / samples) * scale));
        rgba[idx + 3] = Math.min(255, Math.round(avgA));
      }
    }
  }
  return encodePng(size, size, rgba);
}

function buildIco(pngEntries) {
  // ICONDIR (6 bytes) + ICONDIRENTRY * count (16 bytes each)
  const count = pngEntries.length;
  const headerSize = 6 + count * 16;
  const header = Buffer.alloc(headerSize);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type 1 = ICO
  header.writeUInt16LE(count, 4);

  let offset = headerSize;
  const chunks = [header];
  pngEntries.forEach(({ size, png }, idx) => {
    const pos = 6 + idx * 16;
    header[pos] = size >= 256 ? 0 : size;
    header[pos + 1] = size >= 256 ? 0 : size;
    header[pos + 2] = 0; // colors
    header[pos + 3] = 0; // reserved
    header.writeUInt16LE(1, pos + 4); // planes
    header.writeUInt16LE(32, pos + 6); // bpp
    header.writeUInt32LE(png.length, pos + 8);
    header.writeUInt32LE(offset, pos + 12);
    offset += png.length;
    chunks.push(png);
  });

  return Buffer.concat(chunks);
}

function writeOut(relPath, buf) {
  const full = path.join(ROOT, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, buf);
  console.log(`Generated ${relPath} (${buf.length} bytes)`);
}

const png16 = renderIconPng(16);
const png32 = renderIconPng(32);
const png48 = renderIconPng(48);
const png128 = renderIconPng(128);
const png256 = renderIconPng(256);

writeOut('build/icon.png', png256);
writeOut('build/tray.png', png32);
writeOut(
  'build/icon.ico',
  buildIco([
    { size: 16, png: png16 },
    { size: 32, png: png32 },
    { size: 48, png: png48 },
    { size: 256, png: png256 },
  ]),
);

writeOut('extension/icons/icon16.png', png16);
writeOut('extension/icons/icon48.png', png48);
writeOut('extension/icons/icon128.png', png128);
