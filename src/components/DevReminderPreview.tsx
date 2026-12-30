import type { FocusTask } from '../types';

export type DevReminderScenario = 'single' | 'multi';

function planTask(
  id: string,
  name: string,
  now: number,
  plan: number,
  extra: Partial<FocusTask> = {},
): FocusTask {
  return {
    id,
    name,
    createdAt: now - 600_000,
    done: false,
    estimatedRounds: 1,
    completedRounds: 0,
    plan,
    planEnd: plan + 30 * 60_000,
    remind: [0],
    ...extra,
  };
}

export function buildDevReminderTasks(scenario: DevReminderScenario, now = Date.now()): FocusTask[] {
  if (scenario === 'single') {
    return [
      planTask('dev-reminder-single', '复习高数第三章', now, now - 5 * 60_000, {
        note: '完成课后习题 1–6',
      }),
    ];
  }
  return [
    planTask('dev-reminder-parent', '写周报', now, now - 4 * 60_000),
    planTask('dev-reminder-child', '整理本周数据', now, now - 2 * 60_000, {
      parentId: 'dev-reminder-parent',
    }),
    planTask('dev-reminder-words', '背诵英语单词', now, now - 20 * 60_000, {
      remind: [15],
    }),
  ];
}
