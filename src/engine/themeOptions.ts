export const palettes = { jade: '松青', slate: '雾蓝', clay: '陶土', plum: '灰紫' };
export const shapes = { normal: '标准', square: '小圆角', round: '大圆角' };
export const launcherAreas = {
  ball: '小悬浮球', panel: '快捷面板', panelDial: '面板表盘', panelButton: '计时按钮',
};
export type LauncherArea = keyof typeof launcherAreas;
export type LauncherEdit = { area: LauncherArea; look?: Look };
export type LauncherLook = Look & Partial<Record<LauncherArea, Look>>;
export type Look = { photo?: import('./controlPhoto').ControlPhoto; palette?: keyof typeof palettes; shape?: keyof typeof shapes; custom?: LauncherStyle };

export const colorFields = { color: '文字', 'background-color': '背景', 'border-color': '边框' };
export const ballDiameter = { min: 48, default: 62, max: 66 };
export const alignments = { left: '靠左', center: '居中', right: '靠右' };
export type LauncherStyle = Partial<Record<keyof typeof colorFields | 'border-radius' | 'font-size' | 'diameter' | 'align', string>>;
export const launcherLimits = {
  ball: { radius: 31, font: 16 }, panel: { radius: 32, font: 16 },
  panelDial: { radius: 0, font: 26 }, panelButton: { radius: 17, font: 15 },
};

// One fixed-size allowlist for imported themes, editor drafts and Electron messages.
export function validLauncherStyle(area: LauncherArea, style: unknown): style is LauncherStyle {
  if (!style || typeof style !== 'object' || Array.isArray(style)) return false;
  const limits = launcherLimits[area];
  return Object.entries(style).every(([key, value]) => {
    if (typeof value !== 'string' || value.length > 7) return false;
    if (Object.hasOwn(colorFields, key)) return /^#[0-9a-f]{6}$/i.test(value);
    if (key === 'align') return area === 'ball' && Object.hasOwn(alignments, value);
    if (!/^(0|[1-9][0-9]?)px$/.test(value)) return false;
    const px = parseInt(value, 10);
    if (key === 'diameter') return area === 'ball' && px >= ballDiameter.min && px <= ballDiameter.max;
    if (key === 'border-radius') return limits.radius > 0 && px <= limits.radius;
    return key === 'font-size' && px >= 10 && px <= limits.font;
  });
}
