import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PlanReminder } from './PlanReminder';
import type { FocusTask } from '../types';
import type { useGoals } from '../engine/useGoals';

afterEach(() => {
  vi.unstubAllGlobals();
});

function render(busy: boolean) {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} });
  const now = Date.now();
  const task = {
    id: 't1', name: '计划任务', createdAt: now - 120000, done: false,
    estimatedRounds: 1, completedRounds: 0, plan: now - 60000, remind: 0,
  } as FocusTask;
  const goals = {
    tasks: [task],
    dispatch: async () => true,
    error: '',
  } as unknown as ReturnType<typeof useGoals>;
  return renderToStaticMarkup(createElement(PlanReminder, { goals, busy, start: () => {} }));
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
});
