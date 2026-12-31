import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { StyleStudioPanel } from './StyleStudioPanel';
import { DEFAULT_STYLE_STUDIO, sanitizeStyleStudioConfig } from '../engine/styleStudio';

describe('StyleStudioPanel markup & contracts', () => {
  it('renders the paint-tool workbench canvas, 4 tool tabs, swatches, custom picker and readability status', () => {
    const html = renderToStaticMarkup(
      createElement(StyleStudioPanel, {
        config: DEFAULT_STYLE_STUDIO,
        theme: 'day',
        onChange: () => {},
        onReset: () => {},
      }),
    );

    expect(html).toContain('aria-label="画图风格样式工作台"');
    expect(html).toContain('data-tour="settings-style-studio"');
    expect(html).toContain('role="slider"');
    expect(html).toContain('调色盘');
    expect(html).toContain('大小与位置');
    expect(html).toContain('图片背景');
    expect(html).toContain('虚化与毛玻璃');
    expect(html).toContain('aria-label="选择自定义强调色"');
    expect(html).toContain('aria-label="面板不透明度"');
    expect(html).toContain('当前对比度清晰可读');
    expect(html).toContain('恢复工作台默认');
  });

  it('renders customized accent, sample background preview and caution readability notice', () => {
    const custom = sanitizeStyleStudioConfig({
      accentColor: '#a67224',
      surfaceOpacity: 60,
      scrimOpacity: 20,
      glassBlur: 2,
      offsetX: 48,
      offsetY: -24,
      uiScale: 110,
      background: { kind: 'sample', sampleId: 'mist-hills', fit: 'cover', positionX: 30, positionY: 70, scale: 120 },
    });
    const html = renderToStaticMarkup(
      createElement(StyleStudioPanel, {
        config: custom,
        theme: 'night',
        onChange: () => {},
        onReset: () => {},
      }),
    );

    expect(html).toContain('#a67224');
    expect(html).toContain('山岚晨雾');
    expect(html).toContain('偏移 48px, -24px · 缩放 110%');
    expect(html).toContain('is-caution');
    expect(html).toContain('建议调高遮罩不透明度或毛玻璃强度');
  });
});
