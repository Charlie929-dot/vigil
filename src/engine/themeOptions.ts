export const palettes = { jade: '松青', slate: '雾蓝', clay: '陶土', plum: '灰紫' };
export const shapes = { normal: '标准', square: '小圆角', round: '大圆角' };
export const launcherAreas = {
  ball: '小悬浮球', panel: '快捷面板', panelDial: '面板表盘', panelButton: '计时按钮',
};
export type LauncherArea = keyof typeof launcherAreas;
export type LauncherLook = Look & Partial<Record<LauncherArea, Look>>;
export type Look = { palette?: keyof typeof palettes; shape?: keyof typeof shapes };
