import { inTour, preferences } from './tourFrame';

export const STYLE_STUDIO_STORAGE_KEY = 'vigil.style-studio.v1';
export const STYLE_STUDIO_DEV_STORAGE_KEY = 'vigil.style-studio.dev.v1';
export const STYLE_STUDIO_VERSION = 1;

export const STYLE_STUDIO_LIMITS = {
  surfaceOpacity: { min: 55, max: 100, default: 92 },
  uiScale: { min: 85, max: 120, default: 100 },
  orbScale: { min: 80, max: 130, default: 100 },
  offsetX: { min: -120, max: 120, default: 0 },
  offsetY: { min: -80, max: 80, default: 0 },
  bgPositionX: { min: 0, max: 100, default: 50 },
  bgPositionY: { min: 0, max: 100, default: 50 },
  bgScale: { min: 100, max: 200, default: 100 },
  bgBlur: { min: 0, max: 24, default: 0 },
  glassBlur: { min: 0, max: 28, default: 12 },
  scrimOpacity: { min: 15, max: 85, default: 36 },
  maxImageFileBytes: 8 * 1024 * 1024,
  maxImagePixels: 25_000_000,
  maxImageDimension: 1600,
  maxImageDataUrlLength: 450_000,
  maxImageNameLength: 80,
} as const;

export const ALLOWED_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const SAFE_IMAGE_DATA_URL_RE = /^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+/]+=*$/;
const HEX_6_RE = /^#[0-9a-f]{6}$/i;
const HEX_3_RE = /^#[0-9a-f]{3}$/i;

export type BackgroundFit = 'cover' | 'contain' | 'fill' | 'tile';

export const BACKGROUND_FITS: ReadonlyArray<{ id: BackgroundFit; label: string; hint: string }> = [
  { id: 'cover', label: '填充裁切', hint: '铺满画布并保持比例' },
  { id: 'contain', label: '完整适应', hint: '完整显示整张图片' },
  { id: 'fill', label: '拉伸铺满', hint: '贴合画布宽高' },
  { id: 'tile', label: '平铺纹理', hint: '重复平铺背景图案' },
];

const BACKGROUND_FIT_SET = new Set<string>(BACKGROUND_FITS.map((item) => item.id));

export type SampleBackgroundId = 'mist-hills' | 'warm-dusk' | 'pine-paper';

export interface SampleBackground {
  id: SampleBackgroundId;
  label: string;
  description: string;
  dayBackground: string;
  nightBackground: string;
  previewSwatch: string;
}

export const STYLE_SAMPLE_BACKGROUNDS: ReadonlyArray<SampleBackground> = [
  {
    id: 'mist-hills',
    label: '山岚晨雾',
    description: '柔和青岚层次，适合日间与夜间毛玻璃卡片',
    dayBackground:
      'radial-gradient(circle at 18% 22%, rgba(92, 168, 149, 0.42), transparent 46%), ' +
      'radial-gradient(circle at 82% 76%, rgba(182, 152, 98, 0.34), transparent 52%), ' +
      'linear-gradient(140deg, #dcece6 0%, #f3efe4 52%, #d5e4df 100%)',
    nightBackground:
      'radial-gradient(circle at 20% 24%, rgba(72, 154, 133, 0.36), transparent 48%), ' +
      'radial-gradient(circle at 80% 78%, rgba(145, 110, 62, 0.28), transparent 50%), ' +
      'linear-gradient(140deg, #10201d 0%, #172725 52%, #1d312d 100%)',
    previewSwatch: 'linear-gradient(135deg, #74b4a2, #ede6d4 58%, #90b9ae)',
  },
  {
    id: 'warm-dusk',
    label: '暮色微光',
    description: '暖陶与晚霞过渡，突出柔和暖调氛围',
    dayBackground:
      'radial-gradient(circle at 75% 24%, rgba(214, 130, 92, 0.38), transparent 48%), ' +
      'radial-gradient(circle at 22% 80%, rgba(126, 98, 148, 0.26), transparent 52%), ' +
      'linear-gradient(145deg, #f5e6dc 0%, #f4ede8 52%, #e6deec 100%)',
    nightBackground:
      'radial-gradient(circle at 74% 24%, rgba(196, 108, 74, 0.32), transparent 48%), ' +
      'radial-gradient(circle at 24% 78%, rgba(114, 88, 142, 0.30), transparent 52%), ' +
      'linear-gradient(145deg, #271a18 0%, #231d25 55%, #1c1928 100%)',
    previewSwatch: 'linear-gradient(135deg, #d89271, #f1dfd3 56%, #9b84b4)',
  },
  {
    id: 'pine-paper',
    label: '松林纸纹',
    description: '微纹理纸感与靛青光晕，对比清晰耐看',
    dayBackground:
      'repeating-linear-gradient(135deg, rgba(48, 108, 93, 0.045) 0 12px, transparent 12px 24px), ' +
      'radial-gradient(circle at 28% 18%, rgba(69, 114, 152, 0.28), transparent 48%), ' +
      'linear-gradient(155deg, #eaf0f4 0%, #f5f2ea 58%, #e4ece7 100%)',
    nightBackground:
      'repeating-linear-gradient(135deg, rgba(164, 220, 193, 0.05) 0 12px, transparent 12px 24px), ' +
      'radial-gradient(circle at 28% 18%, rgba(74, 122, 166, 0.30), transparent 48%), ' +
      'linear-gradient(155deg, #131d28 0%, #182325 56%, #13211e 100%)',
    previewSwatch: 'linear-gradient(135deg, #5c87ad, #ece9e0 55%, #5b9384)',
  },
];

const SAMPLE_BG_MAP = new Map<SampleBackgroundId, SampleBackground>(
  STYLE_SAMPLE_BACKGROUNDS.map((item) => [item.id, item]),
);

export interface ColorSwatch {
  id: string;
  label: string;
  hex: string;
}

export const STYLE_PRESET_SWATCHES: ReadonlyArray<ColorSwatch> = [
  { id: 'jade', label: '松青', hex: '#306c5d' },
  { id: 'slate', label: '雾蓝', hex: '#395e80' },
  { id: 'clay', label: '陶土', hex: '#85513d' },
  { id: 'plum', label: '灰紫', hex: '#675581' },
  { id: 'bamboo', label: '翠竹', hex: '#2d7a64' },
  { id: 'amber', label: '琥珀', hex: '#a67224' },
  { id: 'crimson', label: '绯红', hex: '#a84448' },
  { id: 'indigo', label: '靛青', hex: '#3b4d8a' },
  { id: 'moss', label: '苔绿', hex: '#536b3e' },
  { id: 'coral', label: '珊瑚', hex: '#b85a3a' },
  { id: 'graphite', label: '墨灰', hex: '#49545c' },
  { id: 'lilac', label: '丁香', hex: '#7d5a8c' },
];

export const SURFACE_TINT_SWATCHES: ReadonlyArray<ColorSwatch> = [
  { id: 'paper-warm', label: '暖宣', hex: '#fffdf7' },
  { id: 'paper-cool', label: '霜白', hex: '#f4f8fb' },
  { id: 'paper-sage', label: '竹雾', hex: '#f1f7f4' },
  { id: 'paper-sand', label: '砂纸', hex: '#f7f1e8' },
  { id: 'night-pine', label: '深松', hex: '#1d2d29' },
  { id: 'night-slate', label: '深靛', hex: '#1b2431' },
];

export interface StyleBackgroundConfig {
  kind: 'none' | 'sample' | 'image';
  sampleId: SampleBackgroundId | null;
  dataUrl: string | null;
  name: string;
  fit: BackgroundFit;
  positionX: number;
  positionY: number;
  scale: number;
}

export interface StyleStudioConfig {
  version: typeof STYLE_STUDIO_VERSION;
  accentColor: string | null;
  surfaceTint: string | null;
  surfaceOpacity: number;
  uiScale: number;
  orbScale: number;
  offsetX: number;
  offsetY: number;
  bgBlur: number;
  glassBlur: number;
  scrimOpacity: number;
  background: StyleBackgroundConfig;
}

export const DEFAULT_STYLE_BACKGROUND: StyleBackgroundConfig = {
  kind: 'none',
  sampleId: null,
  dataUrl: null,
  name: '',
  fit: 'cover',
  positionX: STYLE_STUDIO_LIMITS.bgPositionX.default,
  positionY: STYLE_STUDIO_LIMITS.bgPositionY.default,
  scale: STYLE_STUDIO_LIMITS.bgScale.default,
};

export const DEFAULT_STYLE_STUDIO: StyleStudioConfig = {
  version: STYLE_STUDIO_VERSION,
  accentColor: null,
  surfaceTint: null,
  surfaceOpacity: STYLE_STUDIO_LIMITS.surfaceOpacity.default,
  uiScale: STYLE_STUDIO_LIMITS.uiScale.default,
  orbScale: STYLE_STUDIO_LIMITS.orbScale.default,
  offsetX: STYLE_STUDIO_LIMITS.offsetX.default,
  offsetY: STYLE_STUDIO_LIMITS.offsetY.default,
  bgBlur: STYLE_STUDIO_LIMITS.bgBlur.default,
  glassBlur: STYLE_STUDIO_LIMITS.glassBlur.default,
  scrimOpacity: STYLE_STUDIO_LIMITS.scrimOpacity.default,
  background: { ...DEFAULT_STYLE_BACKGROUND },
};

export function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const rounded = Math.round(value);
  return Math.max(min, Math.min(max, rounded));
}

export function normalizeHexColor(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (HEX_6_RE.test(trimmed)) return trimmed.toLowerCase();
  if (HEX_3_RE.test(trimmed)) {
    const [, r, g, b] = trimmed;
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  return null;
}

export function isSafeImageDataUrl(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= STYLE_STUDIO_LIMITS.maxImageDataUrlLength &&
    SAFE_IMAGE_DATA_URL_RE.test(value)
  );
}

export function isSampleBackgroundId(value: unknown): value is SampleBackgroundId {
  return typeof value === 'string' && SAMPLE_BG_MAP.has(value as SampleBackgroundId);
}

export function getSampleBackground(id: SampleBackgroundId | null): SampleBackground | null {
  if (!id) return null;
  return SAMPLE_BG_MAP.get(id) ?? null;
}

export function validateImageMagicBytes(bytes: Uint8Array): 'image/jpeg' | 'image/png' | 'image/webp' | null {
  if (bytes.length < 12) return null;
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  // WebP: RIFF....WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

export function validateImageFileMeta(file: {
  name?: string;
  size: number;
  type?: string;
}): { ok: true } | { ok: false; error: string } {
  if (!Number.isFinite(file.size) || file.size <= 0) {
    return { ok: false, error: '图片文件为空，请重新选择。' };
  }
  if (file.size > STYLE_STUDIO_LIMITS.maxImageFileBytes) {
    const maxMB = Math.round(STYLE_STUDIO_LIMITS.maxImageFileBytes / (1024 * 1024));
    return { ok: false, error: `图片不能超过 ${maxMB} MB。` };
  }
  if (file.type && !ALLOWED_IMAGE_MIMES.has(file.type.toLowerCase())) {
    return { ok: false, error: '仅支持 PNG、JPEG 或 WebP 图片，不支持 SVG 或其他文件。' };
  }
  return { ok: true };
}

function sanitizeImageName(name: unknown): string {
  if (typeof name !== 'string') return '';
  return name.replace(/[\r\n\t\0<>]/g, '').trim().slice(0, STYLE_STUDIO_LIMITS.maxImageNameLength);
}

export function sanitizeStyleStudioConfig(input: unknown): StyleStudioConfig {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ...DEFAULT_STYLE_STUDIO, background: { ...DEFAULT_STYLE_BACKGROUND } };
  }
  const raw = input as Record<string, unknown>;
  const rawBg = raw.background && typeof raw.background === 'object' && !Array.isArray(raw.background)
    ? (raw.background as Record<string, unknown>)
    : {};

  const fit: BackgroundFit =
    typeof rawBg.fit === 'string' && BACKGROUND_FIT_SET.has(rawBg.fit)
      ? (rawBg.fit as BackgroundFit)
      : DEFAULT_STYLE_BACKGROUND.fit;

  const positionX = clampInt(
    rawBg.positionX,
    STYLE_STUDIO_LIMITS.bgPositionX.min,
    STYLE_STUDIO_LIMITS.bgPositionX.max,
    STYLE_STUDIO_LIMITS.bgPositionX.default,
  );
  const positionY = clampInt(
    rawBg.positionY,
    STYLE_STUDIO_LIMITS.bgPositionY.min,
    STYLE_STUDIO_LIMITS.bgPositionY.max,
    STYLE_STUDIO_LIMITS.bgPositionY.default,
  );
  const scale = clampInt(
    rawBg.scale,
    STYLE_STUDIO_LIMITS.bgScale.min,
    STYLE_STUDIO_LIMITS.bgScale.max,
    STYLE_STUDIO_LIMITS.bgScale.default,
  );

  let background: StyleBackgroundConfig = {
    ...DEFAULT_STYLE_BACKGROUND,
    fit,
    positionX,
    positionY,
    scale,
  };

  if (rawBg.kind === 'sample' && isSampleBackgroundId(rawBg.sampleId)) {
    const sample = SAMPLE_BG_MAP.get(rawBg.sampleId)!;
    background = {
      ...background,
      kind: 'sample',
      sampleId: sample.id,
      dataUrl: null,
      name: sample.label,
    };
  } else if (rawBg.kind === 'image' && isSafeImageDataUrl(rawBg.dataUrl)) {
    background = {
      ...background,
      kind: 'image',
      sampleId: null,
      dataUrl: rawBg.dataUrl,
      name: sanitizeImageName(rawBg.name) || '本地背景图',
    };
  }

  return {
    version: STYLE_STUDIO_VERSION,
    accentColor: normalizeHexColor(raw.accentColor),
    surfaceTint: normalizeHexColor(raw.surfaceTint),
    surfaceOpacity: clampInt(
      raw.surfaceOpacity,
      STYLE_STUDIO_LIMITS.surfaceOpacity.min,
      STYLE_STUDIO_LIMITS.surfaceOpacity.max,
      STYLE_STUDIO_LIMITS.surfaceOpacity.default,
    ),
    uiScale: clampInt(
      raw.uiScale,
      STYLE_STUDIO_LIMITS.uiScale.min,
      STYLE_STUDIO_LIMITS.uiScale.max,
      STYLE_STUDIO_LIMITS.uiScale.default,
    ),
    orbScale: clampInt(
      raw.orbScale,
      STYLE_STUDIO_LIMITS.orbScale.min,
      STYLE_STUDIO_LIMITS.orbScale.max,
      STYLE_STUDIO_LIMITS.orbScale.default,
    ),
    offsetX: clampInt(
      raw.offsetX,
      STYLE_STUDIO_LIMITS.offsetX.min,
      STYLE_STUDIO_LIMITS.offsetX.max,
      STYLE_STUDIO_LIMITS.offsetX.default,
    ),
    offsetY: clampInt(
      raw.offsetY,
      STYLE_STUDIO_LIMITS.offsetY.min,
      STYLE_STUDIO_LIMITS.offsetY.max,
      STYLE_STUDIO_LIMITS.offsetY.default,
    ),
    bgBlur: clampInt(
      raw.bgBlur,
      STYLE_STUDIO_LIMITS.bgBlur.min,
      STYLE_STUDIO_LIMITS.bgBlur.max,
      STYLE_STUDIO_LIMITS.bgBlur.default,
    ),
    glassBlur: clampInt(
      raw.glassBlur,
      STYLE_STUDIO_LIMITS.glassBlur.min,
      STYLE_STUDIO_LIMITS.glassBlur.max,
      STYLE_STUDIO_LIMITS.glassBlur.default,
    ),
    scrimOpacity: clampInt(
      raw.scrimOpacity,
      STYLE_STUDIO_LIMITS.scrimOpacity.min,
      STYLE_STUDIO_LIMITS.scrimOpacity.max,
      STYLE_STUDIO_LIMITS.scrimOpacity.default,
    ),
    background,
  };
}

export function validateStrictStyleStudioConfig(input: unknown): StyleStudioConfig {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('样式工作台配置无效。');
  }
  const raw = input as Record<string, unknown>;
  const allowedKeys = new Set([
    'version',
    'accentColor',
    'surfaceTint',
    'surfaceOpacity',
    'uiScale',
    'orbScale',
    'offsetX',
    'offsetY',
    'bgBlur',
    'glassBlur',
    'scrimOpacity',
    'background',
  ]);
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) throw new Error(`包含不支持的样式字段：${key}`);
  }
  if (raw.accentColor !== undefined && raw.accentColor !== null && !normalizeHexColor(raw.accentColor)) {
    throw new Error('自定义强调色格式无效。');
  }
  if (raw.surfaceTint !== undefined && raw.surfaceTint !== null && !normalizeHexColor(raw.surfaceTint)) {
    throw new Error('自定义面板底色格式无效。');
  }
  if (raw.background !== undefined) {
    if (!raw.background || typeof raw.background !== 'object' || Array.isArray(raw.background)) {
      throw new Error('背景配置格式无效。');
    }
    const bg = raw.background as Record<string, unknown>;
    if (bg.kind !== undefined && !['none', 'sample', 'image'].includes(String(bg.kind))) {
      throw new Error('背景类型无效。');
    }
    if (bg.kind === 'image' && !isSafeImageDataUrl(bg.dataUrl)) {
      throw new Error('背景图片数据不合法或超出安全大小限制。');
    }
    if (bg.kind === 'sample' && !isSampleBackgroundId(bg.sampleId)) {
      throw new Error('示例背景编号无效。');
    }
    if (bg.fit !== undefined && !BACKGROUND_FIT_SET.has(String(bg.fit))) {
      throw new Error('背景适配方式无效。');
    }
  }
  return sanitizeStyleStudioConfig(raw);
}

export function parseStyleStudioConfig(raw: string | null): StyleStudioConfig {
  if (!raw) return sanitizeStyleStudioConfig(null);
  try {
    return sanitizeStyleStudioConfig(JSON.parse(raw));
  } catch {
    return sanitizeStyleStudioConfig(null);
  }
}

export function serializeStyleStudioConfig(
  config: StyleStudioConfig,
  options?: { stripImageData?: boolean },
): string {
  const clean = sanitizeStyleStudioConfig(config);
  if (options?.stripImageData && clean.background.kind === 'image') {
    return JSON.stringify({
      ...clean,
      background: {
        ...DEFAULT_STYLE_BACKGROUND,
        fit: clean.background.fit,
        positionX: clean.background.positionX,
        positionY: clean.background.positionY,
        scale: clean.background.scale,
      },
    });
  }
  return JSON.stringify(clean);
}

export function isStyleStudioCustomized(config: StyleStudioConfig): boolean {
  const clean = sanitizeStyleStudioConfig(config);
  return (
    clean.accentColor !== null ||
    clean.surfaceTint !== null ||
    clean.surfaceOpacity !== DEFAULT_STYLE_STUDIO.surfaceOpacity ||
    clean.uiScale !== DEFAULT_STYLE_STUDIO.uiScale ||
    clean.orbScale !== DEFAULT_STYLE_STUDIO.orbScale ||
    clean.offsetX !== DEFAULT_STYLE_STUDIO.offsetX ||
    clean.offsetY !== DEFAULT_STYLE_STUDIO.offsetY ||
    clean.bgBlur !== DEFAULT_STYLE_STUDIO.bgBlur ||
    clean.glassBlur !== DEFAULT_STYLE_STUDIO.glassBlur ||
    clean.scrimOpacity !== DEFAULT_STYLE_STUDIO.scrimOpacity ||
    clean.background.kind !== 'none'
  );
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = normalizeHexColor(hex) ?? '#306c5d';
  return [
    parseInt(clean.slice(1, 3), 16),
    parseInt(clean.slice(3, 5), 16),
    parseInt(clean.slice(5, 7), 16),
  ];
}

export function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((channel) => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(hexA: string, hexB: string): number {
  const lumA = relativeLuminance(hexA);
  const lumB = relativeLuminance(hexB);
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

export function pickReadableInk(hexBg: string): '#ffffff' | '#12211e' {
  return contrastRatio(hexBg, '#ffffff') >= contrastRatio(hexBg, '#12211e') ? '#ffffff' : '#12211e';
}

export function evaluateReadability(
  config: StyleStudioConfig,
  theme: 'day' | 'night',
): { level: 'good' | 'caution'; message: string } {
  const hasBg = config.background.kind !== 'none';
  if (hasBg && config.surfaceOpacity < 72 && config.scrimOpacity < 32 && config.glassBlur < 8) {
    return {
      level: 'caution',
      message: '当前通透度较高，建议调高遮罩不透明度或毛玻璃强度以保证文字清晰。',
    };
  }
  if (config.surfaceTint) {
    const ink = theme === 'night' ? '#eae7e0' : '#243e38';
    const ratio = contrastRatio(config.surfaceTint, ink);
    if (ratio < 4.5) {
      return {
        level: 'caution',
        message: `当前面板底色与${theme === 'night' ? '夜间' : '日间'}文字对比度偏低（${ratio.toFixed(1)}:1），建议调整底色或切换日夜模式。`,
      };
    }
  }
  return {
    level: 'good',
    message: hasBg ? '已启用背景保护遮罩，文字可读性良好。' : '当前对比度清晰可读。',
  };
}

export function isIsolatedStyleStudioEnv(): boolean {
  if (inTour) return true;
  if (typeof window === 'undefined') return false;
  return Boolean(import.meta.env.DEV && !window.vigilDesktop);
}

function activeStorage(): { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void; key: string } {
  if (inTour) {
    return {
      key: STYLE_STUDIO_STORAGE_KEY,
      getItem: (k) => preferences.getItem(k),
      setItem: (k, v) => preferences.setItem(k, v),
      removeItem: (k) => preferences.removeItem(k),
    };
  }
  if (isIsolatedStyleStudioEnv()) {
    return {
      key: STYLE_STUDIO_DEV_STORAGE_KEY,
      getItem: (k) => window.sessionStorage.getItem(k),
      setItem: (k, v) => window.sessionStorage.setItem(k, v),
      removeItem: (k) => window.sessionStorage.removeItem(k),
    };
  }
  return {
    key: STYLE_STUDIO_STORAGE_KEY,
    getItem: (k) => preferences.getItem(k),
    setItem: (k, v) => preferences.setItem(k, v),
    removeItem: (k) => preferences.removeItem(k),
  };
}

export function loadStyleStudioConfig(): StyleStudioConfig {
  try {
    const store = activeStorage();
    return parseStyleStudioConfig(store.getItem(store.key));
  } catch {
    return sanitizeStyleStudioConfig(null);
  }
}

export function saveStyleStudioConfig(config: StyleStudioConfig): StyleStudioConfig {
  const clean = sanitizeStyleStudioConfig(config);
  const store = activeStorage();
  store.setItem(store.key, serializeStyleStudioConfig(clean));
  return clean;
}

export function resetStyleStudioConfig(): StyleStudioConfig {
  const store = activeStorage();
  try {
    store.removeItem(store.key);
  } catch {
    // Ignore storage removal errors and still return defaults.
  }
  return sanitizeStyleStudioConfig(null);
}

export async function prepareStudioImageFile(
  file: File,
  signal?: AbortSignal,
  bounds?: { dimension: number; length: number },
): Promise<{ dataUrl: string; name: string; width: number; height: number }> {
  const meta = validateImageFileMeta(file);
  if (!meta.ok) throw new Error(meta.error);

  const header = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  signal?.throwIfAborted();
  const detectedMime = validateImageMagicBytes(header);
  if (!detectedMime) {
    throw new Error('文件内容校验未通过，仅支持标准 PNG、JPEG 或 WebP 图片。');
  }

  const objectUrl = URL.createObjectURL(file);
  const image = new Image();
  let rejectLoad: (reason: Error) => void = () => {};
  const loaded = new Promise<void>((resolve, reject) => {
    rejectLoad = reject;
    image.onload = () => resolve();
    image.onerror = () => reject(new Error('无法解码该图片，请换一张再试。'));
  });
  const onAbort = () => {
    image.removeAttribute('src');
    rejectLoad(new Error('图片读取超时或已取消，请重试。'));
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = window.setTimeout(onAbort, 15000);

  try {
    image.src = objectUrl;
    await loaded;
    signal?.throwIfAborted();
    const { naturalWidth: w, naturalHeight: h } = image;
    if (!w || !h || w * h > STYLE_STUDIO_LIMITS.maxImagePixels) {
      throw new Error('图片分辨率过高，请选择 2500 万像素以内的图片。');
    }
    if (typeof image.decode === 'function') {
      await image.decode().catch(() => {
        throw new Error('无法解码该图片，请换一张再试。');
      });
    }
    signal?.throwIfAborted();

    const scale = Math.min(1, Math.min(bounds?.dimension ?? Infinity, STYLE_STUDIO_LIMITS.maxImageDimension) / Math.max(w, h));
    const width = Math.max(1, Math.round(w * scale));
    const height = Math.max(1, Math.round(h * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('当前环境无法处理图片，请稍后重试。');
    ctx.drawImage(image, 0, 0, width, height);

    for (const mime of ['image/webp', 'image/jpeg'] as const) {
      for (const quality of [0.84, 0.68, 0.5, 0.36]) {
        const dataUrl = canvas.toDataURL(mime, quality);
        if (isSafeImageDataUrl(dataUrl) && dataUrl.length <= (bounds?.length ?? Infinity)) {
          return {
            dataUrl,
            name: sanitizeImageName(file.name) || '本地背景图',
            width,
            height,
          };
        }
      }
    }
    throw new Error('图片压缩后仍超出本机安全存储上限，请换一张较小的图片。');
  } finally {
    window.clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    URL.revokeObjectURL(objectUrl);
  }
}

export function buildBackgroundStyle(
  config: StyleStudioConfig,
  theme: 'day' | 'night',
): {
  active: boolean;
  backgroundImage?: string;
  backgroundSize?: string;
  backgroundRepeat?: string;
  backgroundPosition?: string;
} {
  const { background } = config;
  if (background.kind === 'none') return { active: false };

  const pos = `${background.positionX}% ${background.positionY}%`;
  const zoom = background.scale;

  let backgroundImage: string | undefined;
  if (background.kind === 'sample') {
    const sample = getSampleBackground(background.sampleId);
    if (!sample) return { active: false };
    backgroundImage = theme === 'night' ? sample.nightBackground : sample.dayBackground;
  } else if (background.kind === 'image' && isSafeImageDataUrl(background.dataUrl)) {
    backgroundImage = `url("${background.dataUrl}")`;
  } else {
    return { active: false };
  }

  let backgroundSize = 'cover';
  let backgroundRepeat = 'no-repeat';
  if (background.fit === 'cover') {
    backgroundSize = zoom > 100 ? `${zoom}% auto` : 'cover';
  } else if (background.fit === 'contain') {
    backgroundSize = zoom > 100 ? `${zoom}% auto` : 'contain';
  } else if (background.fit === 'fill') {
    backgroundSize = `${zoom}% ${zoom}%`;
  } else if (background.fit === 'tile') {
    const tilePx = Math.round(240 * (zoom / 100));
    backgroundSize = `${tilePx}px auto`;
    backgroundRepeat = 'repeat';
  }

  return {
    active: true,
    backgroundImage,
    backgroundSize,
    backgroundRepeat,
    backgroundPosition: pos,
  };
}
