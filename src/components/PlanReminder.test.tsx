import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PlanReminder } from './PlanReminder';
import type { FocusTask } from '../types';
import type { useGoals } from '../engine/useGoals';

afterEach(() => {
  vi.unstubAllGlobals();
});

function makeGoals() {
  const now = Date.now();
  const task = {
    id: 't1', name: '计划任务', createdAt: now - 120000, done: false,
    estimatedRounds: 1, completedRounds: 0, plan: now - 60000, remind: 0,
  } as FocusTask;
  return {
    tasks: [task],
    dispatch: async () => true,
    error: '',
  } as unknown as ReturnType<typeof useGoals>;
}

function render(busy: boolean, suppressed = false) {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} });
  return renderToStaticMarkup(createElement(PlanReminder, {
    goals: makeGoals(), busy, start: () => {}, suppressed,
  }));
}

describe('PlanReminder 计划提醒', () => {
  it('到点提醒支持直接标记完成，且计时中仍可完成', () => {
    for (const busy of [false, true]) {
      const html = render(busy);
      expect(html).toContain('展开计划提醒（1）');
      expect(html).toContain('aria-expanded="false"');
      expect(html).toContain('hidden=""');
      expect(html).toContain('收起提醒');
      expect(html).toContain('计划任务');
      expect(html).toContain('aria-label="标记完成 计划任务"');
      expect(html).toContain('稍后提醒');
      expect(html).toContain('忽略');
    }
  });

  it('多条到期提醒同时存在时展示排队数量角标并聚合在同一卡片中', () => {
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} });
    const now = Date.now();
    const goals = {
      tasks: [
        {
          id: 't1', name: '第一项提醒', createdAt: now - 180000, done: false,
          estimatedRounds: 1, completedRounds: 0, plan: now - 90000, remind: 0,
        },
        {
          id: 't2', name: '第二项提醒', createdAt: now - 120000, done: false,
          estimatedRounds: 1, completedRounds: 0, plan: now - 30000, remind: 0,
        },
      ] as FocusTask[],
      dispatch: async () => true,
      error: '',
    } as unknown as ReturnType<typeof useGoals>;
    const html = renderToStaticMarkup(createElement(PlanReminder, {
      goals, busy: false, start: () => {}, suppressed: false,
    }));
    expect(html).toContain('第一项提醒');
    expect(html).toContain('第二项提醒');
    expect(html).toContain('plan-reminder-queue-badge');
    expect(html).toContain('+1');
    expect(html).toContain('全部稍后');
    expect(html).toContain('全部忽略');
  });

  it('父子任务同时到期时归组展示，计时中支持加入本轮，并将低频操作收纳进更多菜单避免控件堆积', () => {
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} });
    const now = Date.now();
    const goals = {
      tasks: [
        {
          id: 'p1', name: '写周报', createdAt: now - 180000, done: false,
          estimatedRounds: 1, completedRounds: 0, plan: now - 90000, remind: [0],
        },
        {
          id: 'c1', parentId: 'p1', name: '整理数据', createdAt: now - 120000, done: false,
          estimatedRounds: 1, completedRounds: 0, plan: now - 60000, remind: [0],
        },
      ] as FocusTask[],
      dispatch: async () => true,
      error: '',
    } as unknown as ReturnType<typeof useGoals>;
    const html = renderToStaticMarkup(createElement(PlanReminder, {
      goals,
      busy: true,
      start: () => {},
      suppressed: false,
      onLocate: () => {},
      onSchedule: () => {},
      onAddToRound: async () => {},
      canAddToRound: () => true,
    }));
    expect(html).toContain('写周报');
    expect(html).toContain('整理数据');
    expect(html).toContain('plan-reminder-group-children');
    expect(html).toContain('加入本轮');
    expect(html).toContain('plan-reminder-snooze');
    expect(html).toContain('aria-label="更多操作 写周报"');
    expect(html).not.toContain('role="menuitem"');
    expect(html).not.toContain('>改时间<');
    expect(html).not.toContain('>关提醒<');
    const source = readFileSync(new URL('./PlanReminder.tsx', import.meta.url), 'utf8');
    expect(source).toContain('role="menuitem"');
    expect(source).toContain('定位');
    expect(source).toContain('改时间');
    expect(source).toContain('关提醒');
  });

  it('被弹窗/沉浸/引导遮挡时隐藏且不渲染提醒', () => {
    expect(render(false, true)).toBe('');
  });

  it('打开紧急恢复时不因弹窗外的全局指针事件收起已展开提醒', () => {
    const source = readFileSync(new URL('./PlanReminder.tsx', import.meta.url), 'utf8');
    expect(source).toContain('[data-action="emergency"], .emergency-modal-backdrop');
    expect(source).toContain('[data-tour="orbit-settings-btn"]');
    expect(source).toContain("document.querySelector('.emergency-modal-backdrop, .quota-dialog[open], .drawer-backdrop')");
  });

  it('提醒随主内容流排布不遮挡计时器和目标清单，并低于弹窗、抽屉、沉浸与引导层', () => {
    const css = readFileSync(new URL('./PlanReminder.css', import.meta.url), 'utf8');
    const stack = css.match(/\.notice-stack\s*\{([^}]*)\}/s)?.[1] ?? '';
    expect(stack).toMatch(/position:\s*relative/);
    expect(stack).not.toMatch(/position:\s*(fixed|absolute|sticky)/);
    expect(stack).not.toMatch(/(^|[;{\s])(top|bottom|left|right):/);
    expect(stack).toMatch(/flex:\s*none/);
    expect(stack).toMatch(/margin:\s*0 auto 10px/);
    const zIndex = Number(stack.match(/z-index:\s*(\d+)/)?.[1]);
    expect(zIndex).toBeLessThan(80);
    expect(css).toMatch(
      /body:has\([\s\S]*\.modal-backdrop:not\(\.emergency-modal-backdrop\)[\s\S]*dialog\[open\]:not\(\.quota-dialog\)[\s\S]*\.zen-backdrop[\s\S]*\.tour-layer[\s\S]*\.health-popover[\s\S]*\)\s*\.notice-stack\s*\{[^}]*display:\s*none/s,
    );
    expect(css).toMatch(/\.plan-reminder\s*\{[^}]*position:\s*absolute[^}]*top:\s*calc\(100% \+ 8px\)/s);
    expect(css).toMatch(/\.plan-reminder\[hidden\]\s*\{[^}]*display:\s*none/s);
    expect(css).toMatch(/\.plan-reminder-menu\s*\{[^}]*top:\s*calc\(100% \+ 6px\)/s);
    expect(css).toMatch(/\.plan-reminder\s*\{[^}]*max-height:\s*min\(42dvh,\s*360px\)/s);
    const mobile = css.slice(css.indexOf('@media (max-width: 420px)'));
    expect(mobile).toMatch(/\.notice-stack\s*\{[^}]*width:\s*calc\(100vw - 16px\)/s);
    expect(mobile).toMatch(/\.plan-reminder\s*\{[^}]*max-height:\s*min\(42dvh,\s*360px\)/s);
  });
});
