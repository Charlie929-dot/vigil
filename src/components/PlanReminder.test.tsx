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
      expect(html).toContain('计划任务');
      expect(html).toContain('aria-label="标记完成 计划任务"');
      expect(html).toContain('稍后提醒');
      expect(html).toContain('忽略');
    }
  });

  it('多条到期提醒同时存在时展示排队数量角标', () => {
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
    expect(html).toContain('plan-reminder-queue-badge');
    expect(html).toContain('+1');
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
    expect(mobile).toMatch(/\.app-shell:has\(\.orbit\.docked\)\s*\.notice-stack\s*\{[^}]*bottom:\s*(\d+)px/s);
    const bottom = Number(mobile.match(/\.app-shell:has\(\.orbit\.docked\)\s*\.notice-stack\s*\{[^}]*bottom:\s*(\d+)px/s)?.[1]);
    expect(bottom).toBeGreaterThanOrEqual(80);
    expect(mobile).toMatch(/max-height:\s*min\(55vh,\s*calc\(100dvh - 104px\)\)/);
  });
});
