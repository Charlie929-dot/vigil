import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { VerdictToast } from './VerdictToast';

const noop = () => {};

function read(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

describe('VerdictToast 通知提示', () => {
  it('空队列也保留实时区域', () => {
    const html = renderToStaticMarkup(createElement(VerdictToast, { toasts: [], onDismiss: noop }));
    expect(html).toContain('role="status"');
    expect(html).not.toContain('verdict-pill');
  });

  it('同时展示多条提示，并将撤销与关闭按钮紧凑编组在右侧', () => {
    const html = renderToStaticMarkup(createElement(VerdictToast, {
      toasts: [
        { id: '1', tone: 'emerald', title: '已复制', detail: '可直接粘贴到扩展弹窗' },
        { id: '2', tone: 'slate', title: '已移至「已删除」', detail: '30 天内可恢复', undo: noop },
        { id: '3', tone: 'crimson', title: '更新规则失败', detail: '签名无效' },
      ],
      onDismiss: noop,
    }));
    expect(html.match(/class="verdict-pill /g)).toHaveLength(3);
    expect(html.match(/class="verdict-pill-actions"/g)).toHaveLength(3);
    expect(html).toContain('可直接粘贴到扩展弹窗');
    expect(html).toContain('撤销');
    expect(html.match(/aria-label="关闭提示"/g)).toHaveLength(3);
    expect(html).toContain('tone-crimson');
    expect(html).toContain('role="alert"');
    expect(html.match(/verdict-pill-progress/g)).toHaveLength(3);
  });

  it('全局轻提示保持紧凑宽度，且 GoalBoard 不再保留局部 .gt-toast', () => {
    const appCss = read('../styles/app.css');
    const boardTsx = read('./GoalBoard.tsx');
    const boardCss = read('./goalBoard.css');
    expect(appCss).toMatch(/\.verdict-pill\s*\{[^}]*width:\s*fit-content;[^}]*max-width:\s*min\(380px,\s*calc\(100vw - 32px\)\)/s);
    expect(appCss).toContain('.verdict-pill-actions');
    expect(boardTsx).not.toContain('gt-toast');
    expect(boardCss).not.toContain('.gt-toast');
  });
});
