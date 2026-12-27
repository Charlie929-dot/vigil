import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AgentAlias, agentLabel } from './RuleGuide';

function createStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('AgentAlias 助手名称行内编辑', () => {
  it('非编辑态同时提供名称触发按钮与独立重命名铅笔按钮，并展示本机备注与原名', () => {
    vi.stubGlobal('localStorage', createStorage({ 'agent-alias:peer-1': '读书助手' }));
    const html = renderToStaticMarkup(createElement(AgentAlias, { id: 'peer-1', name: 'Claude Code' }));
    expect(html).toContain('class="agent-alias"');
    expect(html).toContain('class="agent-alias-trigger"');
    expect(html).toContain('<strong>读书助手</strong>');
    expect(html).toContain('<small>（Claude Code）</small>');
    expect(html).toContain('class="agent-alias-pencil"');
    expect(html).toContain('aria-label="重命名 读书助手"');
    expect(agentLabel('peer-1', 'Claude Code')).toBe('读书助手（Claude Code）');
  });

  it('未设置本机备注且原名为空时回退到设置名称占位', () => {
    vi.stubGlobal('localStorage', createStorage());
    const html = renderToStaticMarkup(createElement(AgentAlias, { id: 'peer-2', name: '' }));
    expect(html).toContain('<strong>设置名称</strong>');
    expect(html).toContain('aria-label="重命名 设置名称"');
  });

  it('行内编辑交互与样式对齐目标名称修改（全选、失焦保存、Esc 阻止冒泡、F2 与图标确认取消）', () => {
    const source = readFileSync(new URL('./RuleGuide.tsx', import.meta.url), 'utf8');
    const css = readFileSync(new URL('../styles/app.css', import.meta.url), 'utf8');
    expect(source).toContain("if (e.key === 'F2')");
    expect(source).toContain('onFocus={(e) => e.currentTarget.select()}');
    expect(source).toContain('if (e.nativeEvent.isComposing) return;');
    expect(source).toContain('e.stopPropagation();');
    expect(source).toContain('onBlur={(e) => finishRename(true, e.currentTarget.value, true)}');
    expect(source).toContain('onMouseDown={(e) => e.preventDefault()}');
    expect(source).toContain('className="agent-alias-rename-wrap"');
    expect(source).toContain('className="agent-alias-rename-btn is-save"');
    expect(source).toContain('triggerRef.current?.focus({ preventScroll: true })');
    expect(css).toContain('.agent-alias-trigger');
    expect(css).toContain('cursor: text;');
    expect(css).toContain('.agent-alias:not(:hover, :focus-within) .agent-alias-pencil');
    expect(css).toContain('.agent-alias-rename-wrap');
    expect(css).toContain('.agent-alias-rename:focus-visible');
    expect(css).toContain('.agent-alias-rename-btn.is-save');
  });
});
