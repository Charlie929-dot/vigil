export const palettes = { jade: '松青', slate: '雾蓝', clay: '陶土', plum: '灰紫' };
export const shapes = { normal: '标准', square: '小圆角', round: '大圆角' };
export type Look = { palette?: keyof typeof palettes; shape?: keyof typeof shapes };
