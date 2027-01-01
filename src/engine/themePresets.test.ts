import { describe, expect, it } from 'vitest';
import { withoutPhotos, launcherLook, resolvedLook, validate, applySkin, captureSkin, parsePresets, presetLimit } from './themePresets';
import { restoreChoice } from './focusMedia';
import { photoPrefix } from './focusImage';
import { DEFAULT_STYLE_STUDIO } from './styleStudio';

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

  it('keeps window-wide tools with a saved style and stays compatible with older presets', () => {
    const studio = { ...DEFAULT_STYLE_STUDIO, accentColor: '#a84448', uiScale: 110, offsetX: 24 };
    expect(parsePresets(JSON.stringify([{ ...preset, studio }]))[0].studio).toMatchObject({ accentColor: '#a84448', uiScale: 110, offsetX: 24 });
    expect(parsePresets(JSON.stringify([preset]))[0]).not.toHaveProperty('studio');
    for (const bad of [{ ...studio, accentColor: 'red;' }, { ...studio, extra: 1 }, { background: { kind: 'image', dataUrl: 'https://example.org/a.png' } }])
      expect(() => parsePresets(JSON.stringify([{ ...preset, studio: bad }]))).toThrow();
  });

  it('inherits each launcher attribute independently and preserves nested presets', () => {
    const prefs = validate({
      all: { palette: 'slate', shape: 'square' }, orbit: { shape: 'round' },
      panel: { palette: 'clay' }, panelButton: { shape: 'normal' }, ball: { palette: 'plum' },
    });
    expect(resolvedLook(prefs, 'panelDial')).toEqual({ palette: 'clay', shape: 'round' });
    expect(resolvedLook(prefs, 'panelButton')).toEqual({ palette: 'clay', shape: 'normal' });
    expect(launcherLook(prefs)).toMatchObject({ palette: 'slate', shape: 'round', ball: { palette: 'plum' } });
    expect(parsePresets(JSON.stringify([{ ...preset, prefs }]))[0].prefs).toEqual(prefs);
    expect(() => validate({ panel: { palette: 'invalid' as never } })).toThrow();
  });

  it('round trips launcher styling and rejects unknown or out-of-range properties', () => {
    const custom = { diameter: '48px', align: 'right', color: '#ab1234', 'background-color': '#fedCBA', 'border-radius': '0px', 'font-size': '16px' };
    const prefs = validate({ ball: { custom } });
    expect(parsePresets(JSON.stringify([{ ...preset, prefs }]))[0].prefs.ball?.custom).toEqual(custom);
    for (const invalid of [{ color: 'url(x)' }, { color: '#abcdef;' }, { opacity: 0 }, { diameter: '47px' }, { diameter: '67px' }, { align: 'middle' },
      { 'font-size': '17px' }, { 'border-radius': '-1px' }, { 'border-radius': '32px' }, [], null]) {
      expect(() => validate({ ball: { custom: invalid as never } })).toThrow();
    }
    expect(() => validate({ panelButton: { custom: { diameter: '62px' } } })).toThrow();
    expect(() => validate({ panel: { custom: { align: 'left' } } })).toThrow();
    expect(() => validate({ all: { custom } })).toThrow();
    expect(() => validate({ panelDial: { custom } })).toThrow();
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

it('keeps local crops editable but excludes image content from theme files', () => {
  const photo = { src: 'data:image/webp;base64,UklGRiIAAABXRUJQ', ratio: 2, frame: 1, x: 35, y: 60, zoom: 1.5 };
  const prefs = validate({ ball: { photo }, panel: { photo, palette: 'clay' } });
  expect(launcherLook(prefs).ball?.photo).toEqual(photo);
  const exported = withoutPhotos({ ...prefs, photos: { button: photo } });
  expect(JSON.stringify(exported)).not.toContain('base64');
  expect(exported.panel?.palette).toBe('clay');
  expect(prefs.panel?.photo).toEqual(photo);
  for (const patch of [{ src: 'https://example.org' }, { src: 'data:image/svg+xml;base64,AAAA' },
    { src: photo.src + 'A'.repeat(180000) }, { zoom: 7 }, { x: -1 }, { y: Infinity }, { frame: 0 }, { extra: true }]) {
    expect(() => validate({ ball: { photo: { ...photo, ...patch } } })).toThrow();
  }
});
