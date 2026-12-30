import { describe, expect, it } from 'vitest';
import { dueAlerts } from '../engine/planAlerts';
import { buildDevReminderTasks } from './DevReminderPreview';

describe('开发者工具箱的计划到点数据', () => {
  it('提供单条及含父子关系的多条到期目标', () => {
    const now = 1_700_000_000_000;
    const single = buildDevReminderTasks('single', now);
    expect(single.every((task) => task.id.startsWith('dev-reminder-'))).toBe(true);
    expect(dueAlerts(single, {}, now)[0].task.name).toBe('复习高数第三章');

    const multi = buildDevReminderTasks('multi', now);
    expect(multi.every((task) => task.id.startsWith('dev-reminder-'))).toBe(true);
    expect(multi.some((task) => task.parentId === 'dev-reminder-parent')).toBe(true);
    expect(dueAlerts(multi, {}, now)).toHaveLength(3);
  });
});
