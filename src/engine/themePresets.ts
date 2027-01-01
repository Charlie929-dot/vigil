import { validPhoto, maxControlPhotos, type ControlPhoto } from './controlPhoto';
import { validLauncherStyle, type LauncherArea, launcherAreas, palettes, shapes, type Look, type LauncherLook } from './themeOptions';
import { compileTheme, scopedSelector } from './themeCss';
import { preferences } from './tourFrame';
import { SKIN_ID_RE } from './themePack';
import type { Choice } from './focusMedia';
import { validateStrictStyleStudioConfig, type StyleStudioConfig } from './styleStudio';

export { palettes, shapes, type Look };
export const areas = {
  all: '整个应用', orbit: '悬浮球与工具栏', ...launcherAreas, today: '今日专注', goals: '目标列表',
  rules: '守护规则', guardian: '申请记录', review: '专注回顾', settings: '偏好设置', search: '快捷搜索',
};
export type Area = keyof typeof areas;
export type Prefs = Partial<Record<Area, Look>> & { css?: string; photos?: Record<string, ControlPhoto> };
export const key = 'vigil.appearance.v1';

const parents: Partial<Record<Area, Area>> = {
  goals: 'today', ball: 'orbit', panel: 'orbit', panelDial: 'panel', panelButton: 'panel',
};

export function resolvedLook(prefs: Prefs, area: Area): Look {
  const local = prefs[area];
  const parent = area === 'all' ? undefined : resolvedLook(prefs, parents[area] ?? 'all');
  return { palette: local?.palette ?? parent?.palette, shape: local?.shape ?? parent?.shape };
}

export function launcherLook(prefs: Prefs): LauncherLook {
  return {
    ...resolvedLook(prefs, 'orbit'),
    ball: prefs.ball, panel: prefs.panel, panelDial: prefs.panelDial, panelButton: prefs.panelButton,
  };
}

export function validate(parsed: Prefs): Prefs {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
      Object.keys(parsed).some(k => k !== 'css' && k !== 'photos' && !Object.hasOwn(areas,k))) throw Error('主题区域无效');
    compileTheme(parsed.css ?? '');
    const next: Prefs = { css: parsed.css ?? '' };
    if (parsed.photos !== undefined) {
      if (!parsed.photos || typeof parsed.photos !== 'object' || Array.isArray(parsed.photos) ||
          Object.keys(parsed.photos).length > maxControlPhotos) throw Error('控件背景数量超出限制');
      for (const [selector, photo] of Object.entries(parsed.photos)) {
        scopedSelector(selector);
        if (!validPhoto(photo)) throw Error('控件图片无效');
      }
      next.photos = { ...parsed.photos };
    }
    for (const area of Object.keys(areas) as Area[]) {
      const entry = parsed?.[area];
      if (entry === undefined) continue;
      if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
        Object.keys(entry).some(k => !['palette','shape','custom','photo'].includes(k)) ||
        (entry.palette !== undefined && (typeof entry.palette !== 'string' || !Object.hasOwn(palettes,entry.palette))) ||
        (entry.shape !== undefined && (typeof entry.shape !== 'string' || !Object.hasOwn(shapes,entry.shape)))) throw Error('主题配色或圆角无效');
      if (entry.custom !== undefined && (!Object.hasOwn(launcherAreas, area) ||
        !validLauncherStyle(area as LauncherArea, entry.custom))) throw Error('悬浮球或面板样式无效');
      if (entry.photo !== undefined && (!Object.hasOwn(launcherAreas, area) || !validPhoto(entry.photo))) throw Error('控件图片无效');
      next[area] = {
        ...(entry.photo && { photo: entry.photo }),
        ...(entry.custom && { custom: { ...entry.custom } }),
        palette: entry.palette,
        shape: entry.shape,
      };
    }
    return next;
}
export const presetKey = 'vigil.theme-presets.v1';
export const presetLimit = 24;
type SkinRef = { id: string; key?: string; dim?: number; still?: boolean };
export type Preset = { name: string; mode: 'day' | 'night'; prefs: Prefs; skin: SkinRef; studio?: StyleStudioConfig };

export function captureSkin(choice: Choice): SkinRef {
  if (choice.id !== 'custom') return { id: choice.id };
  const { key, dim, still } = choice.items[choice.index];
  return { id: 'custom', key, dim, still };
}

export function applySkin(choice: Choice, skin: SkinRef): Choice | undefined {
  if (skin.id !== 'custom') return { ...choice, id: skin.id };
  const index = choice.items.findIndex(item => item.key === skin.key);
  if (index < 0) return;
  const items = choice.items.slice();
  items[index] = { ...items[index], dim: skin.dim!, still: skin.still };
  return { id: 'custom', items, index };
}

export function parsePresets(raw: string): Preset[] {
  const list = JSON.parse(raw);
  if (!Array.isArray(list) || list.length > presetLimit) throw Error();
  const names = new Set<string>();
  return list.map(({ name, mode, prefs, skin, studio }: Preset) => {
    if (typeof name !== 'string' || !name.trim() || name.length > 32 || names.has(name)
      || (mode !== 'day' && mode !== 'night') || typeof skin?.id !== 'string'
      || !SKIN_ID_RE.test(skin.id)) throw Error();
    names.add(name);
    const { id, key, dim, still } = skin;
    if (id === 'custom' && (typeof key !== 'string' || !/^[a-z0-9-]{1,64}$/.test(key)
      || typeof dim !== 'number' || !Number.isInteger(dim) || dim < 20 || dim > 80
      || typeof still !== 'boolean')) throw Error();
    return {
      name, mode, prefs: validate(prefs), skin: id === 'custom' ? { id, key, dim, still } : { id },
      ...(studio !== undefined && { studio: validateStrictStyleStudioConfig(studio) }),
    };
  });
}

export function readPresets() {
  try { return parsePresets(preferences.getItem(presetKey) ?? '[]'); }
  catch { return null; }
}

export function withoutPhotos(prefs: Prefs): Prefs {
  const next = { ...prefs };
  delete next.photos;
  for (const area of Object.keys(launcherAreas) as LauncherArea[]) {
    const look = next[area];
    if (!look?.photo) continue;
    if (look.custom || look.palette || look.shape) {
      const copy = { ...look };
      delete copy.photo;
      next[area] = copy;
    } else delete next[area];
  }
  return next;
}
