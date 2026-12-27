import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ZEN_LAYERS,
  DEFAULT_ZEN_PREFERENCES,
  formatAutoEnterDelay,
  parseZenLayers,
  parseZenPreferences,
  serializeZenLayers,
  serializeZenPreferences,
  shouldAutoEnterZen,
  zenPartVisible,
  zenStageStateClass,
} from './zenMode';

describe('纯净模式显示内容', () => {
  it('默认只保留倒计时并记住用户的开关组合', () => {
    expect(DEFAULT_ZEN_LAYERS).toEqual({ timer: true, goals: false });
    expect(parseZenLayers(null)).toEqual({ timer: true, goals: false });
    const custom = { timer: false, goals: true };
    expect(parseZenLayers(serializeZenLayers(custom))).toEqual(custom);
  });

  it('忽略损坏或不完整的历史配置，回退到默认值', () => {
    expect(parseZenLayers('{broken')).toEqual(DEFAULT_ZEN_LAYERS);
    expect(parseZenLayers('null')).toEqual(DEFAULT_ZEN_LAYERS);
    expect(parseZenLayers('[]')).toEqual(DEFAULT_ZEN_LAYERS);
    expect(parseZenLayers('{"timer":"yes","goals":1}')).toEqual(DEFAULT_ZEN_LAYERS);
    expect(parseZenLayers('{"timer":false}')).toEqual({ timer: false, goals: false });
  });

  it('恢复控件或未开启纯净模式时显示全部内容', () => {
    const layers = { timer: false, goals: false };
    expect(zenPartVisible('timer', false, false, layers)).toBe(true);
    expect(zenPartVisible('goals', false, false, layers)).toBe(true);
    expect(zenPartVisible('timer', true, true, layers)).toBe(true);
    expect(zenPartVisible('goals', true, true, layers)).toBe(true);
  });

  it('纯净模式控件隐藏时只显示勾选的图层', () => {
    expect(zenPartVisible('timer', true, false, { timer: true, goals: false })).toBe(true);
    expect(zenPartVisible('goals', true, false, { timer: true, goals: false })).toBe(false);
    expect(zenPartVisible('timer', true, false, { timer: false, goals: true })).toBe(false);
    expect(zenPartVisible('goals', true, false, { timer: false, goals: true })).toBe(true);
  });

  it('生成对应的舞台样式类，且不污染普通卡片视图', () => {
    expect(zenStageStateClass(false, true, false, { timer: false, goals: false })).toBe('');
    expect(zenStageStateClass(true, true, false, { timer: true, goals: false }))
      .toBe('is-pure is-pure-chrome-hidden is-layer-goals-off');
    expect(zenStageStateClass(true, true, true, { timer: false, goals: true }))
      .toBe('is-pure is-layer-timer-off');
    expect(zenStageStateClass(true, false, false, { timer: true, goals: true })).toBe('');
  });
});

describe('全屏专注偏好（锁定、勿扰与自动休眠）', () => {
  it('默认开启勿扰与 3 分钟自动休眠，不默认锁定，并能可靠往返序列化', () => {
    expect(DEFAULT_ZEN_PREFERENCES).toEqual({
      dnd: true,
      lockOnEnter: false,
      autoEnter: true,
      autoEnterDelaySec: 180,
      autoEnterPure: true,
      autoEnterLock: false,
    });
    expect(parseZenPreferences(null)).toEqual(DEFAULT_ZEN_PREFERENCES);
    const custom = {
      dnd: false,
      lockOnEnter: true,
      autoEnter: true,
      autoEnterDelaySec: 300,
      autoEnterPure: false,
      autoEnterLock: true,
    };
    expect(parseZenPreferences(serializeZenPreferences(custom))).toEqual(custom);
  });

  it('损坏配置回退默认值，等待时长严格限制在安全边界内', () => {
    expect(parseZenPreferences('{bad')).toEqual(DEFAULT_ZEN_PREFERENCES);
    expect(parseZenPreferences('[]')).toEqual(DEFAULT_ZEN_PREFERENCES);
    expect(parseZenPreferences('{"autoEnterDelaySec":2}').autoEnterDelaySec).toBe(10);
    expect(parseZenPreferences('{"autoEnterDelaySec":99999}').autoEnterDelaySec).toBe(3600);
    expect(parseZenPreferences('{"dnd":"yes","lockOnEnter":1}')).toEqual(DEFAULT_ZEN_PREFERENCES);
  });

  it('格式化休眠等待时长与自动进入触发条件判定准确', () => {
    expect(formatAutoEnterDelay(10)).toBe('10 秒');
    expect(formatAutoEnterDelay(180)).toBe('3 分钟');
    expect(formatAutoEnterDelay(90)).toBe('1 分 30 秒');

    expect(shouldAutoEnterZen({ autoEnter: true, focusing: true, zenOpen: false, blocked: false })).toBe(true);
    expect(shouldAutoEnterZen({ autoEnter: false, focusing: true, zenOpen: false, blocked: false })).toBe(false);
    expect(shouldAutoEnterZen({ autoEnter: true, focusing: false, zenOpen: false, blocked: false })).toBe(false);
    expect(shouldAutoEnterZen({ autoEnter: true, focusing: true, zenOpen: true, blocked: false })).toBe(false);
    expect(shouldAutoEnterZen({ autoEnter: true, focusing: true, zenOpen: false, blocked: true })).toBe(false);
  });
});
