import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ZEN_LAYERS,
  parseZenLayers,
  serializeZenLayers,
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
