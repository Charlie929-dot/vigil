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

  it('提醒层低于弹窗、抽屉、沉浸与引导层，并避让窄屏悬浮工具', () => {
    const css = readFileSync(new URL('./PlanReminder.css', import.meta.url), 'utf8');
    const zIndex = Number(css.match(/\.notice-stack\s*\{[^}]*z-index:\s*(\d+)/s)?.[1]);
    expect(zIndex).toBeGreaterThan(32);
    expect(zIndex).toBeLessThan(80);
    expect(css).toMatch(
      /body:has\([\s\S]*\.modal-backdrop[\s\S]*\.drawer-backdrop[\s\S]*dialog\[open\][\s\S]*\.zen-backdrop[\s\S]*\.tour-layer[\s\S]*\.health-popover[\s\S]*\)\s*\.notice-stack\s*\{[^}]*display:\s*none/s,
    );
    const mobile = css.slice(css.indexOf('@media (max-width: 420px)'));
    expect(mobile).toMatch(/\.notice-stack\s*\{[^}]*bottom:\s*(\d+)px/s);
    const bottom = Number(mobile.match(/\.notice-stack\s*\{[^}]*bottom:\s*(\d+)px/s)?.[1]);
    expect(bottom).toBeGreaterThanOrEqual(80);
    expect(mobile).toMatch(/max-height:\s*min\(55vh,\s*calc\(100dvh - 104px\)\)/);
  });
});
