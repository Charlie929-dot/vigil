import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ModalLayer } from './ModalLayer';

const noop = () => {};

describe('ModalLayer 弹窗基础层', () => {
  it('输出统一的无障碍属性、退场类名与内容', () => {
    const html = renderToStaticMarkup(createElement(ModalLayer, {
      className: 'drawer-backdrop',
      closing: true,
      labelledBy: 'settings-title',
      onClose: noop,
      children: createElement('section', null, '内容'),
    }));
    expect(html).toContain('class="drawer-backdrop is-retracting"');
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('aria-labelledby="settings-title"');
    expect(html).toContain('inert=""');
    expect(html).toContain('内容');
  });

  it('支持 aria-label 作为弹窗名称且未退场时不设置 inert', () => {
    const html = renderToStaticMarkup(createElement(ModalLayer, {
      label: '编辑应用变动规则组',
      onClose: noop,
      children: 'body',
    }));
    expect(html).toContain('class="modal-backdrop"');
    expect(html).toContain('aria-label="编辑应用变动规则组"');
    expect(html).not.toContain('inert=');
  });
});
