import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { VerdictToast } from './VerdictToast';

const noop = () => {};

describe('VerdictToast 通知提示', () => {
  it('空队列也保留实时区域', () => {
    const html = renderToStaticMarkup(createElement(VerdictToast, { toasts: [], onDismiss: noop }));
    expect(html).toContain('role="status"');
    expect(html).not.toContain('verdict-pill');
  });

  it('同时展示多条提示，并为撤销和关闭提供独立按钮', () => {
    const html = renderToStaticMarkup(createElement(VerdictToast, {
      toasts: [
        { id: '1', tone: 'emerald', title: '已复制', detail: '可直接粘贴到扩展弹窗' },
        { id: '2', tone: 'slate', title: '已移至「已删除」', detail: '30 天内可恢复', undo: noop },
        { id: '3', tone: 'crimson', title: '更新规则失败', detail: '签名无效' },
      ],
      onDismiss: noop,
    }));
    expect(html.match(/class="verdict-pill /g)).toHaveLength(3);
    expect(html).toContain('可直接粘贴到扩展弹窗');
    expect(html).toContain('撤销');
    expect(html.match(/aria-label="关闭提示"/g)).toHaveLength(3);
    expect(html).toContain('tone-crimson');
    expect(html).toContain('role="alert"');
    expect(html.match(/verdict-pill-progress/g)).toHaveLength(3);
  });
});
