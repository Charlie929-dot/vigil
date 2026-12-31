import { readFileSync } from 'node:fs';
import { createElement, createRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Clock, Target } from 'lucide-react';
import { describe, expect, it } from 'vitest';
import { CommandPalette, type PaletteItem } from './CommandPalette';
import { matchesFeature } from '../engine/exploration';

function read(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

describe('目标搜索与 Ctrl+K 快捷查找组件契约', () => {
  it('CommandPalette 渲染目标分组、高亮命中词、层级与备注详情、视图徽章及空状态', () => {
    const items: PaletteItem[] = [
      {
        id: 'page-today',
        group: 'pages',
        name: '今日专注',
        icon: Clock,
        shortcut: 'Alt+1',
        run: () => {},
      },
      {
        id: 'goal-c-priority',
        group: 'goals',
        name: '标注优先级',
        detail: '整理访谈笔记 › 整理反馈 · 备注：按紧急程度排序',
        badge: '今日',
        icon: Target,
        switchesView: true,
        run: () => {},
      },
    ];

    const html = renderToStaticMarkup(
      createElement(CommandPalette, {
        dialogRef: createRef<HTMLDialogElement>(),
        openerRef: createRef<HTMLElement>(),
        query: '优先级 紧急',
        onQueryChange: () => {},
        index: 1,
        onIndexChange: () => {},
        items,
        local: true,
        onCloseState: () => {},
      }),
    );

    expect(html).toContain('finder-group-label');
    expect(html).toContain('>目标<');
    expect(html).toContain('<mark class="finder-mark">优先级</mark>');
    expect(html).toContain('<mark class="finder-mark">紧急</mark>');
    expect(html).toContain('整理访谈笔记 › 整理反馈');
    expect(html).toContain('finder-badge');
    expect(html).toContain('>今日<');
    expect(html).toContain('搜索页面、目标、应用、网站、助手或操作…');

    const emptyHtml = renderToStaticMarkup(
      createElement(CommandPalette, {
        dialogRef: createRef<HTMLDialogElement>(),
        openerRef: createRef<HTMLElement>(),
        query: '不存在的关键词',
        onQueryChange: () => {},
        index: 0,
        onIndexChange: () => {},
        items: [],
        local: false,
        onCloseState: () => {},
      }),
    );
    expect(emptyHtml).toContain('没有匹配的目标、操作或记录');
  });

  it('GoalBoard、Workbench 与 App 完整接入搜索入口、跨视图空状态、定位与窄窗样式', () => {
    const board = read('./GoalBoard.tsx');
    expect(board).toContain('data-tour="goals-search"');
    expect(board).toContain('aria-label="搜索目标"');
    expect(board).toContain('aria-label="清空目标搜索"');
    expect(board).toContain('gt-search-empty');
    expect(board).toContain('gt-search-cross');
    expect(board).toContain('gt-search-snippet');
    expect(board).toContain("mode: 'search'");
    expect(board).toContain('revealAndFocusNode');

    const boardCss = read('./goalBoard.css');
    expect(boardCss).toContain('.gt-search');
    expect(boardCss).toContain('.gt-search-mark');
    expect(boardCss).toContain('@media (max-width: 740px)');

    const workbench = read('./Workbench.tsx');
    expect(workbench).toContain("id: 'search-goals'");
    expect(workbench).toContain("group: 'goals'");
    expect(workbench).toContain('searchGoals(');
    expect(workbench).toContain('onLocateGoal');

    const app = read('../App.tsx');
    expect(app).toContain('goalState={goals.state}');
    expect(app).toContain('goalLater={goals.calendar.later}');
    expect(app).toContain("mode: 'locate'");
    expect(app).toContain("mode: 'search'");
  });

  it('功能探索与 Ctrl+K 搜索词覆盖目标搜索入口', () => {
    expect(matchesFeature('goals', '搜索目标')).toBe(true);
    expect(matchesFeature('goals', '定位子目标')).toBe(true);
    expect(matchesFeature('orbit', '搜索目标')).toBe(true);
  });
});
