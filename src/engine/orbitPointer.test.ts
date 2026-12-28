import { expect, it } from 'vitest';
import { orbPassThrough } from './orbitPointer';

function targetInside(className: string) {
  return {
    closest(selector: string) {
      return className.split(' ').some(name => selector.includes('.' + name)) ? {} : null;
    },
  };
}

it('计划提醒和其他浮层通知的任何区域都不穿透鼠标', () => {
  for (const name of ['plan-reminder', 'app-change-banner', 'verdict-pill', 'tour-clipboard']) {
    expect(orbPassThrough(targetInside(name), () => false)).toBe(false);
  }
});

it('首页空白区域可穿透，弹窗或非元素目标不穿透', () => {
  expect(orbPassThrough(targetInside('app-shell'), () => false)).toBe(true);
  expect(orbPassThrough(targetInside('app-shell'), () => true)).toBe(false);
  expect(orbPassThrough(null, () => false)).toBe(false);
});

it('工具栏和工作区内移动鼠标无需查询全局弹窗', () => {
  for (const name of ['orbit-tools', 'workspace']) {
    expect(orbPassThrough(targetInside(name), () => { throw new Error('unexpected scan'); })).toBe(false);
  }
});
