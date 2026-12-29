import { describe, expect, it } from 'vitest';
import { applySkin, captureSkin, parsePresets, presetLimit } from './themePresets';
import { restoreChoice } from './focusMedia';
import { photoPrefix } from './focusImage';

const preset = { name: '晨间', mode: 'day', prefs: { goals: { shape: 'square' } }, skin: { id: 'mist' } };

describe('theme presets', () => {
  it('retains area overrides and rejects unsafe CSS, invalid names and overflow', () => {
    expect(parsePresets(JSON.stringify([preset]))[0]).toMatchObject(preset);
    for (const list of [
      [preset, preset], [{ ...preset, name: ' ' }], [{ ...preset, mode: 'invalid' }],
      [{ ...preset, prefs: { css: 'button { background: url(https://example.org); }' } }],
      [{ ...preset, skin: { id: 'custom' } }],
      Array.from({ length: presetLimit + 1 }, (_, i) => ({ ...preset, name: String(i) })),
    ]) expect(() => parsePresets(JSON.stringify(list))).toThrow();
  });

  it('restores a reordered background by key, without copying media into the preset', () => {
    const photo = photoPrefix + 'AAAA';
    const choice = restoreChoice({ id: 'custom', index: 1, items: [
      { key: 'a', photo }, { key: 'b', photo, dim: 60, still: true },
    ] });
    const skin = captureSkin(choice);
    expect(skin).toEqual({ id: 'custom', key: 'b', dim: 60, still: true });
    const current = restoreChoice({ id: 'mist', items: [{ key: 'b', photo, dim: 25 }] });
    expect(applySkin(current, skin)).toMatchObject({ id: 'custom', index: 0, items: [{ dim: 60, still: true }] });
    expect(current.items[0].dim).toBe(25);
    expect(applySkin({ ...current, items: [] }, skin)).toBeUndefined();
  });
});
