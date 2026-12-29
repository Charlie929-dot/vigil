export const THEME_PACK_FORMAT = 'vigil-theme-pack' as const;
export const THEME_PACK_MAX_BYTES = 128 * 1024;
export const THEME_PACK_MAX_SKINS = 24;
export const THEME_PACK_MAX_LAYERS = 8;
export const THEME_PACK_MAX_LINES = 6;
export const THEME_PACK_MAX_PATH_LENGTH = 512;

export interface ThemePackLayer {
  d: string;
  fill: string;
  opacity?: number;
}

export interface ThemePackMoon {
  cx: number;
  cy: number;
  r: number;
  fill: string;
  opacity?: number;
}

export interface ThemePackLines {
  stroke: string;
  opacity?: number;
  width?: number;
  paths: string[];
}

export interface ThemePackSkin {
  id: string;
  name: string;
  accent: string;
  ink: string;
  gradient: [string, string, string];
  layers?: ThemePackLayer[];
  moon?: ThemePackMoon;
  lines?: ThemePackLines;
}

export interface ThemePackData {
  format: typeof THEME_PACK_FORMAT;
  version: string;
  updatedAt?: string;
  skins: ThemePackSkin[];
}

export interface SignedThemePack extends ThemePackData {
  signature: string;
}

export interface ThemePackSnapshot {
  source: 'builtin' | 'cached' | 'remote' | 'preview';
  version: string;
  updatedAt?: string;
  skins: ThemePackSkin[];
  error?: string;
}

const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;
export const SKIN_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const VERSION_RE = /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[a-z0-9.]{1,24})?$/;
const SVG_PATH_RE = /^[MmLlHhVvCcSsQqTtZz0-9.,\s-]+$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z)?$/;

export const BUILTIN_THEME_PACK_VERSION = '1.0.0';

export const BUILTIN_THEME_SKINS: ThemePackSkin[] = [
  {
    id: 'mist',
    name: '雾灰',
    accent: '#e3ece9',
    ink: '#1f2d2f',
    gradient: ['#3c484b', '#303b3e', '#263033'],
    layers: [
      { d: 'M0 0H1600V310C1320 355 1040 245 760 285C480 325 220 265 0 300Z', fill: '#48575b', opacity: 0.22 },
      { d: 'M0 540C290 485 570 515 860 555C1130 592 1380 540 1600 505V1000H0Z', fill: '#435256', opacity: 0.34 },
      { d: 'M0 645C310 605 620 670 940 650C1210 633 1420 595 1600 620V1000H0Z', fill: '#2c373a', opacity: 0.58 },
      { d: 'M0 780C340 745 690 815 1050 785C1280 766 1460 748 1600 765V1000H0Z', fill: '#222c2f', opacity: 0.82 },
    ],
  },
  {
    id: 'alpine',
    name: '青山月夜',
    accent: '#d0ece4',
    ink: '#132d30',
    gradient: ['#1b2c38', '#243b49', '#2e4b58'],
    moon: { cx: 1140, cy: 162, r: 22, fill: '#e8e3d2', opacity: 0.84 },
    layers: [
      { d: 'M0 585C210 520 410 540 620 595C840 652 1080 535 1310 515C1430 505 1525 525 1600 545V1000H0Z', fill: '#375966' },
      { d: 'M0 645C240 605 470 675 720 660C980 644 1210 580 1440 610C1510 620 1560 630 1600 638V1000H0Z', fill: '#294754' },
      { d: 'M0 725C280 685 560 765 860 745C1140 726 1380 678 1600 712V1000H0Z', fill: '#1d3642' },
      { d: 'M0 820C320 788 640 858 980 835C1240 818 1440 790 1600 808V1000H0Z', fill: '#13252f' },
    ],
  },
  {
    id: 'ink',
    name: '静谧墨蓝',
    accent: '#dbe3f7',
    ink: '#182138',
    gradient: ['#1d2638', '#171f2f', '#121826'],
    layers: [
      { d: 'M0 0H1600V355C1280 395 970 310 640 340C380 364 170 330 0 350Z', fill: '#243045', opacity: 0.46 },
      { d: 'M0 575C320 545 640 610 980 585C1240 566 1440 545 1600 565V1000H0Z', fill: '#1b2436', opacity: 0.68 },
      { d: 'M0 725C360 695 720 760 1080 735C1310 719 1480 702 1600 716V1000H0Z', fill: '#141c2b', opacity: 0.82 },
      { d: 'M0 855C380 832 760 882 1140 860C1340 848 1490 838 1600 846V1000H0Z', fill: '#0f1522', opacity: 0.9 },
    ],
    lines: {
      stroke: '#8ea4c9',
      opacity: 0.09,
      width: 1.5,
      paths: ['M180 650H1420', 'M280 785H1320', 'M360 905H1240'],
    },
  },
];

function checkHex(value: unknown, field: string): string {
  if (typeof value !== 'string' || !HEX_COLOR_RE.test(value)) {
    throw new Error(`主题包颜色字段无效：${field}`);
  }
  return value.toLowerCase();
}

function checkOpacity(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0.02 || value > 1) {
    throw new Error(`主题包透明度无效：${field}`);
  }
  return Math.round(value * 1000) / 1000;
}

function checkPath(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new Error(`主题包路径无效：${field}`);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > THEME_PACK_MAX_PATH_LENGTH || !SVG_PATH_RE.test(trimmed)) {
    throw new Error(`主题包路径包含不允许的字符或过长：${field}`);
  }
  return trimmed;
}

function checkFiniteRange(value: unknown, min: number, max: number, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(`主题包数值越界：${field}`);
  }
  return Math.round(value * 100) / 100;
}

function validateSkin(raw: unknown, index: number): ThemePackSkin {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`主题包壁纸条目无效：skins[${index}]`);
  }
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' ? obj.id.trim() : '';
  if (!SKIN_ID_RE.test(id) || id === 'custom') {
    throw new Error(`主题包壁纸 ID 无效：skins[${index}]`);
  }
  const name = typeof obj.name === 'string' ? obj.name.trim() : '';
  if (!name || name.length > 20) {
    throw new Error(`主题包壁纸名称无效：${id}`);
  }
  const accent = checkHex(obj.accent, `${id}.accent`);
  const ink = checkHex(obj.ink, `${id}.ink`);
  if (!Array.isArray(obj.gradient) || obj.gradient.length !== 3) {
    throw new Error(`主题包渐变色必须为 3 个颜色：${id}`);
  }
  const gradient: [string, string, string] = [
    checkHex(obj.gradient[0], `${id}.gradient[0]`),
    checkHex(obj.gradient[1], `${id}.gradient[1]`),
    checkHex(obj.gradient[2], `${id}.gradient[2]`),
  ];

  const skin: ThemePackSkin = { id, name, accent, ink, gradient };

  if (obj.layers !== undefined) {
    if (!Array.isArray(obj.layers) || obj.layers.length > THEME_PACK_MAX_LAYERS) {
      throw new Error(`主题包图层数量无效：${id}`);
    }
    skin.layers = obj.layers.map((layer, layerIndex) => {
      if (!layer || typeof layer !== 'object' || Array.isArray(layer)) {
        throw new Error(`主题包图层格式无效：${id}.layers[${layerIndex}]`);
      }
      const item = layer as Record<string, unknown>;
      const clean: ThemePackLayer = {
        d: checkPath(item.d, `${id}.layers[${layerIndex}].d`),
        fill: checkHex(item.fill, `${id}.layers[${layerIndex}].fill`),
      };
      const opacity = checkOpacity(item.opacity, `${id}.layers[${layerIndex}].opacity`);
      if (opacity !== undefined) clean.opacity = opacity;
      return clean;
    });
  }

  if (obj.moon !== undefined) {
    if (!obj.moon || typeof obj.moon !== 'object' || Array.isArray(obj.moon)) {
      throw new Error(`主题包天体配置无效：${id}.moon`);
    }
    const moon = obj.moon as Record<string, unknown>;
    const cleanMoon: ThemePackMoon = {
      cx: checkFiniteRange(moon.cx, 0, 1600, `${id}.moon.cx`),
      cy: checkFiniteRange(moon.cy, 0, 1000, `${id}.moon.cy`),
      r: checkFiniteRange(moon.r, 4, 80, `${id}.moon.r`),
      fill: checkHex(moon.fill, `${id}.moon.fill`),
    };
    const opacity = checkOpacity(moon.opacity, `${id}.moon.opacity`);
    if (opacity !== undefined) cleanMoon.opacity = opacity;
    skin.moon = cleanMoon;
  }

  if (obj.lines !== undefined) {
    if (!obj.lines || typeof obj.lines !== 'object' || Array.isArray(obj.lines)) {
      throw new Error(`主题包纹理配置无效：${id}.lines`);
    }
    const lines = obj.lines as Record<string, unknown>;
    if (!Array.isArray(lines.paths) || lines.paths.length === 0 || lines.paths.length > THEME_PACK_MAX_LINES) {
      throw new Error(`主题包纹理线条数量无效：${id}.lines.paths`);
    }
    const cleanLines: ThemePackLines = {
      stroke: checkHex(lines.stroke, `${id}.lines.stroke`),
      paths: lines.paths.map((p, idx) => checkPath(p, `${id}.lines.paths[${idx}]`)),
    };
    const opacity = checkOpacity(lines.opacity, `${id}.lines.opacity`);
    if (opacity !== undefined) cleanLines.opacity = opacity;
    if (lines.width !== undefined) {
      cleanLines.width = checkFiniteRange(lines.width, 0.5, 6, `${id}.lines.width`);
    }
    skin.lines = cleanLines;
  }

  return skin;
}

export function validateThemePackData(raw: unknown): ThemePackData {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('主题包格式无效');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.format !== THEME_PACK_FORMAT) {
    throw new Error('主题包格式标识不匹配');
  }
  const version = typeof obj.version === 'string' ? obj.version.trim() : '';
  if (!VERSION_RE.test(version)) {
    throw new Error('主题包版本号无效');
  }
  let updatedAt: string | undefined;
  if (obj.updatedAt !== undefined) {
    if (typeof obj.updatedAt !== 'string' || !ISO_DATE_RE.test(obj.updatedAt.trim())) {
      throw new Error('主题包更新时间格式无效');
    }
    updatedAt = obj.updatedAt.trim();
  }
  if (!Array.isArray(obj.skins) || obj.skins.length === 0 || obj.skins.length > THEME_PACK_MAX_SKINS) {
    throw new Error('主题包壁纸列表为空或超出数量上限');
  }
  const seen = new Set<string>();
  const skins = obj.skins.map((item, idx) => {
    const clean = validateSkin(item, idx);
    if (seen.has(clean.id)) throw new Error(`主题包存在重复壁纸 ID：${clean.id}`);
    seen.add(clean.id);
    return clean;
  });

  const data: ThemePackData = { format: THEME_PACK_FORMAT, version, skins };
  if (updatedAt) data.updatedAt = updatedAt;
  return data;
}

export function canonicalThemePackPayload(data: ThemePackData): string {
  const clean = validateThemePackData(data);
  const body = {
    format: clean.format,
    version: clean.version,
    ...(clean.updatedAt ? { updatedAt: clean.updatedAt } : {}),
    skins: clean.skins.map((skin) => ({
      id: skin.id,
      name: skin.name,
      accent: skin.accent,
      ink: skin.ink,
      gradient: skin.gradient,
      ...(skin.layers ? { layers: skin.layers } : {}),
      ...(skin.moon ? { moon: skin.moon } : {}),
      ...(skin.lines ? { lines: skin.lines } : {}),
    })),
  };
  return `vigil-theme-pack-v1\n${JSON.stringify(body)}`;
}

export function mergeThemePackSkins(remoteSkins: ThemePackSkin[]): ThemePackSkin[] {
  const byId = new Map<string, ThemePackSkin>();
  for (const skin of BUILTIN_THEME_SKINS) byId.set(skin.id, skin);
  for (const skin of remoteSkins) byId.set(skin.id, skin);
  return [...byId.values()];
}

export function skinCssClass(id: string): string {
  if (id === 'mist') return 'focus-mist';
  if (id === 'alpine') return 'focus-landscape';
  if (id === 'ink') return 'focus-ink';
  return `focus-pack-skin focus-skin-${id}`;
}
