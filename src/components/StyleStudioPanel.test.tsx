import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { StyleStudioTools, type StudioTool } from './StyleStudioPanel';
import { hexToHsv, hsvToHex } from './StyleTools';
import { DEFAULT_STYLE_STUDIO, sanitizeStyleStudioConfig } from '../engine/styleStudio';

const render = (tool: StudioTool, config = DEFAULT_STYLE_STUDIO, theme: 'day' | 'night' = 'day') =>
  renderToStaticMarkup(createElement(StyleStudioTools, { tool, config, theme, onChange: () => {} }));

describe('window-wide style tools', () => {
  it('shows only the pane for the chosen tool', () => {
    const color = render('color');
    expect(color).toContain('aria-label="主题色饱和度与亮度"');
    expect(color).toContain('aria-label="主题色色相"');
    expect(color).toContain('aria-label="面板不透明度"');
    expect(color).toContain('当前对比度清晰可读');
    expect(color).not.toContain('界面缩放');

    const size = render('size');
    expect(size).toContain('aria-label="界面缩放"');
    expect(size).toContain('aria-label="悬浮球大小"');
    expect(size).not.toContain('color-pad');

    expect(render('move')).toContain('aria-label="移动悬浮球位置"');

    const photo = render('photo');
    expect(photo).toContain('aria-label="上传窗口背景"');
    expect(photo).toContain('山岚晨雾');
    expect(photo).not.toContain('背景缩放');
  });

  it('reveals fit, focus and blur controls once a background is set', () => {
    const custom = sanitizeStyleStudioConfig({
      surfaceOpacity: 60, scrimOpacity: 20, glassBlur: 2, offsetX: 48, offsetY: -24,
      background: { kind: 'sample', sampleId: 'mist-hills', fit: 'cover', positionX: 30, positionY: 70, scale: 120 },
    });
    const html = render('photo', custom, 'night');
    expect(html).toContain('aria-label="移动背景焦点"');
    expect(html).toContain('水平 -20%，垂直 20%');
    expect(html).toContain('aria-label="背景缩放"');
    expect(html).toContain('is-caution');
    expect(render('move', custom)).toContain('水平 48px，垂直 -24px');
  });
});

describe('hand-drawn palette colour maths', () => {
  it('round trips hex through HSV', () => {
    for (const hex of ['#306c5d', '#ffffff', '#000000', '#a84448', '#3b4d8a', '#f3d6e3'])
      expect(hsvToHex(hexToHsv(hex))).toBe(hex);
    expect(hexToHsv('#ff0000')).toEqual({ h: 0, s: 100, v: 100 });
    expect(hsvToHex({ h: 120, s: 100, v: 100 })).toBe('#00ff00');
  });
});
