import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { GoalChanges } from './GoalChanges';
import type { GoalState } from '../engine/goals';
import type { FocusTask } from '../types';

function read(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

describe('TodayView & GoalBoard 交互升级契约', () => {
  it('TodayView 具备专注中跳过确认、键盘快捷键、白噪记忆与沉浸焦点管理', () => {
    const src = read('./TodayView.tsx');
    expect(src).toContain("useState<FocusStyle | 'reset' | 'skip' | null>(null)");
    expect(src).toContain("openPendingSwitch('skip')");
    expect(src).toContain('放弃本段并切换到${FOCUS_STYLES[pendingSwitch]}？');
    expect(src).toContain('lastSoundRef');
    expect(src).toContain('data-autofocus={isZen ? \'\' : undefined}');
    expect(src).toContain('[data-tour="zen-btn"]');
    expect(src).toContain('ag-zen-goals-popover');
    expect(src).toContain('showGuardPill');
    expect(src).toContain('ag-goal-pill-row');
    expect(src).not.toContain('card-pure-btn');
    expect(src).not.toContain('zen-pure-btn');
    expect(src).not.toContain('cardPure');
    const polish = read('../styles/views-polish.css');
    expect(polish).not.toContain("ag-time[data-editable='true']::after");
    expect(src).toContain("e.code === 'Space'");
    expect(src).toContain("e.key === 'z' || e.key === 'Z'");
    expect(src).toContain("e.key === 'm' || e.key === 'M'");
    expect(src).toContain('handleStageClick(e, isZen)');
    expect(src).toContain('isStageBlankTarget(event.target, event.currentTarget)');
    expect(src).not.toContain('ZEN_CHROME_IDLE_MS');
  });

  it('点击空白处判定函数区分背景空白与交互控件/信息胶囊，且不被外层 Zen dialog 误拦', () => {
    const src = read('./TodayView.tsx');
    expect(src).toContain('return stage ? !stage.contains(hit) : false;');
    expect(src).toContain("'.afterglow-stats-pill'");
    expect(src).toContain("'.ag-guard-pill'");
    expect(src).toContain("'.ag-time'");
    expect(src).toContain("'.round-plan'");
    expect(src).toContain("'.ag-actions'");
    expect(src).toContain("'.ag-popover-scrim'");
    expect(src).toContain("if (!isZen || event.button !== 0 || pureBlockers) return;");
    expect(src).toContain("if (window.getSelection()?.toString()) return;");
    expect(src).toContain('data-tour="zen-dnd-btn"');
    expect(src).toContain('data-tour="zen-settings-btn"');
    expect(src).not.toContain('ag-more-panel');
    expect(src).not.toContain('setToolsOpen');
  });

  it('全屏锁定仅锁定键盘与退出，保留鼠标切换纯净，解锁控件以纯图标呈现且仅长按解锁', () => {
    const src = read('./TodayView.tsx');
    const lockCtrl = read('./ZenLockControl.tsx');
    expect(src).toContain('is-locked');
    expect(src).toContain("window.addEventListener('keydown', blockKey, true)");
    expect(src).not.toContain('onContextMenuCapture');
    expect(src).not.toContain('onWheelCapture');
    expect(lockCtrl).toContain('ag-lock-icon-btn');
    expect(lockCtrl).not.toContain('已锁定 · 长按解锁');
    expect(lockCtrl).not.toContain('onKeyDown');
  });

  it('全屏大时钟数字不接收点击，避免溢出的文字盒盖住上方模式切换按钮', () => {
    const src = read('../styles/app.css');
    expect(src).toMatch(/\.ag-time > \[role=timer\]\s*\{[^}]*pointer-events:\s*none/s);
  });

  it('全屏进出同步视口尺寸与桌面端绘制确认，并在桌面透明窗口禁用全屏毛玻璃重采样', () => {
    const view = read('./TodayView.tsx');
    const appCss = read('../styles/app.css');
    const dsCss = read('../styles/design-system.css');
    expect(view).toContain('waitForFullscreenViewport');
    expect(view).toContain('confirmAppFullscreenPaint');
    expect(view).toContain("effectiveZenPhase === 'entering'");
    expect(view).toContain("effectiveZenPhase === 'exiting'");
    expect(view).toContain("aria-hidden={effectiveZenPhase === 'exiting' ? true : undefined}");
    expect(view).toContain("data-desktop={isDesktopHost ? 'true' : undefined}");
    expect(appCss).toContain('.zen-backdrop.is-afterglow.is-entering');
    expect(appCss).toContain('.zen-backdrop.is-afterglow.is-exiting');
    expect(dsCss).toContain('.zen-backdrop[data-desktop=true]');
  });

  it('goalBoard.css 与 goals.css 保障零跳动纯净模式、窄屏按钮不重叠与拖拽不塌陷', () => {
    const boardCss = read('./goalBoard.css');
    const goalsCss = read('../styles/goals.css');
    const css = boardCss + '\n' + goalsCss;
    expect(css).toMatch(/\.app-shell \.workspace\[data-view='today'\]\s*\{[^}]*max-height:\s*920px/s);
    expect(css).toMatch(/\.afterglow-stage\.is-zen\.is-pure\.is-pure-chrome-hidden[\s\S]*opacity:\s*0;[\s\S]*visibility:\s*hidden;[\s\S]*pointer-events:\s*none;/s);
    expect(css).toMatch(/\.afterglow-stage \.ag-time-edit\s*\{[^}]*inset:\s*-4px -8px/s);
    expect(css).toMatch(/\.afterglow-stage \.ag-actions\s*\{[^}]*z-index:\s*1/s);
    expect(boardCss).toMatch(/\.gt-board\.dragging \.gt-quick\s*\{[^}]*opacity:\s*0;[^}]*pointer-events:\s*none;/s);
    expect(boardCss).not.toMatch(/\.gt-board\.dragging \.gt-quick\s*\{[^}]*display:\s*none;/s);
  });

  it('GoalBoard 与 useGoalDrag 保护交互控件点击、支持键盘排序与完成撤销', () => {
    const drag = read('./useGoalDrag.ts');
    expect(drag).toContain("targetEl.closest('button, input, textarea, label, select, a')");
    expect(drag).not.toContain('window.setTimeout');

    const board = read('./GoalBoard.tsx');
    expect(board).not.toContain('🤖');
    expect(board).toContain('<Bot size={14} />');
    expect(board).toContain("e.key === 'F2'");
    expect(board).toContain("e.key === 'ArrowUp'");
    expect(board).toContain("e.key === 'ArrowRight'");
    expect(board).toContain('上移');
    expect(board).toContain('下移');
    expect(board).toContain('移到顶层');
    expect(board).toContain('· 已归档');
    expect(board).toContain('buildTodayTimeline');
    expect(board).toContain('gt-now-banner');
    expect(board).toContain('gt-time-rail');
    expect(board).toContain('gt-now-line');
    expect(board).toContain('data-slot-anchor');
    expect(board).toContain('locateFocusSlot');

    const popover = read('./GoalPopover.tsx');
    expect(popover).toContain("role={menu ? 'group' : 'dialog'}");
    expect(popover).toContain("e.key === 'Tab'");
  });

  it('点击目标主体展开收起，加入专注只走靶心或拖入左侧专注区', () => {
    const board = read('./GoalBoard.tsx');
    expect(board).not.toContain('pick()');
    expect(board).not.toContain("op: 'pick'");
    expect(board).toContain('toggleFold');
    expect(board).toContain('canFold');
    expect(board).toContain('isTaskTreeRoot');
    expect(board).toContain('dropToFocus');
    expect(board).toContain('加入本轮专注');
    expect(board).toContain("aria-label={(selected ? '取消专注选择 ' : '加入专注 ') + t.name}");

    const drag = read('./useGoalDrag.ts');
    expect(drag).toContain('[data-zone="focus"]');
    expect(drag).toContain("place: 'focus'");
    expect(drag).toContain('focusDrop?.drop(id)');

    const view = read('./TodayView.tsx');
    expect(view).toContain("data-zone={!isZen ? 'focus' : undefined}");
    expect(view).toContain("data-tour={!isZen ? 'timer-stage' : undefined}");
    expect(board).toContain("data-zone={showCalendar ? 'focus' : undefined}");
  });

  it('展开已排期目标时左侧时间轴跨过完整子树', () => {
    const board = read('./GoalBoard.tsx');
    const boardCss = read('./goalBoard.css');
    expect(boardCss).toMatch(
      /\.gt-tree\[data-timed='true'\]\s*\{[^}]*grid-template-rows:\s*auto auto;/s,
    );
    expect(boardCss).toMatch(
      /\.gt-tree\[data-timed='true'\]\s*> \.gt-tl-gutter\s*\{[^}]*grid-row:\s*1\s*\/\s*-1;/s,
    );
    expect(board).toContain("data-tl-first={showRail && slotMeta?.tlFirst ? 'true' : undefined}");
    expect(board).toContain("data-tl-last={showRail && slotMeta?.tlLast ? 'true' : undefined}");
  });

  it('GoalChanges 渲染扩展字段 diff 与多项待确认时的全部接受入口', () => {
    const beforeTask = {
      id: 'g1',
      name: '写周报',
      done: false,
      createdAt: 1000,
      note: '旧备注',
      repeat: 'none',
      remind: [],
      ordered: false,
      backlog: true,
    } as FocusTask;
    const afterTask = {
      ...beforeTask,
      note: '新备注',
      repeat: 'weekly',
      remind: [15],
      ordered: true,
      backlog: false,
    } as FocusTask;
    const state = {
      goals: [
        {
          id: 'g1',
          revision: 2,
          versions: [
            { at: 1000, actor: '用户', label: '创建', items: [beforeTask] },
            { at: 2000, actor: '助手A', label: '更新', unread: true, items: [afterTask] },
          ],
        },
      ],
      pending: [
        { seq: 1, goalId: 'p1', actor: '助手A', at: 3000, name: '待确认一' },
        { seq: 2, goalId: 'p2', actor: '助手A', at: 4000, name: '待确认二' },
      ],
      trash: [],
    } as unknown as GoalState;

    const html = renderToStaticMarkup(
      createElement(GoalChanges, {
        goals: { state, dispatch: async () => true, error: '' },
        panel: { kind: 'changes' },
        show: () => {},
      }),
    );

    expect(html).toContain('全部接受');
    expect(html).toContain('备注：旧备注 → 新备注');
    expect(html).toContain('重复：不重复 → 每周');
    expect(html).toContain('提醒：不提醒 → 15 分钟前');
    expect(html).toContain('步骤顺序：无序 → 有序');
    expect(html).toContain('状态：待安排 → 已生效');
  });
});
