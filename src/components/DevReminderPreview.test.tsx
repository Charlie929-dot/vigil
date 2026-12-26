import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  DEV_REMINDER_ALERT_KEY,
  DevReminderPreview,
  buildDevReminderTasks,
  devReminderNotificationBody,
} from './DevReminderPreview';

describe('DevReminderPreview 计划提醒开发模拟', () => {
  it('构建与真实任务隔离的单条和多条到期示例', () => {
    const now = 1_700_000_000_000;
    const single = buildDevReminderTasks('single', now);
    expect(single.every((task) => task.id.startsWith('dev-reminder-'))).toBe(true);
    expect(devReminderNotificationBody(single, now + 60_000)).toBe('复习高数第三章');

    const multi = buildDevReminderTasks('multi', now);
    expect(multi.every((task) => task.id.startsWith('dev-reminder-'))).toBe(true);
    expect(multi.some((task) => task.parentId === 'dev-reminder-parent')).toBe(true);
    expect(devReminderNotificationBody(multi, now + 60_000)).toBe('背诵英语单词 等 3 项已到计划时间');
    expect(DEV_REMINDER_ALERT_KEY).not.toBe('vigil-alerts-v1');
  });

  it('明确标注开发预览与模拟系统通知，并复用真实提醒组件', () => {
    const html = renderToStaticMarkup(
      createElement(DevReminderPreview, { isNight: false, onClose: () => {} }),
    );
    expect(html).toContain('计划提醒 · 开发模拟');
    expect(html).toContain('仅开发预览');
    expect(html).toContain('模拟系统通知');
    expect(html).toContain('不调用系统通知');
    expect(html).toContain('单条提醒');
    expect(html).toContain('多条 + 子任务');
    expect(html).toContain('模拟后台到点');
    expect(html).toContain('展开计划提醒（1）');
    expect(html).toContain('复习高数第三章');
  });
});
