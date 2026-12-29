import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  BUILTIN_THEME_SKINS,
  THEME_PACK_FORMAT,
  canonicalThemePackPayload,
  mergeThemePackSkins,
  validateThemePackData,
} from './themePack';

describe('themePack schema & built-in source of truth', () => {
  it('validates repository themes/pack.json and matches built-in skin IDs', () => {
    const raw = JSON.parse(
      fs.readFileSync(new URL('../../themes/pack.json', import.meta.url), 'utf8'),
    );
    const data = validateThemePackData(raw);
    expect(data.skins.map(s => s.id)).toEqual(BUILTIN_THEME_SKINS.map(s => s.id));
    expect(canonicalThemePackPayload(data).startsWith('vigil-theme-pack-v1\n')).toBe(true);
  });

  it('rejects disallowed SVG paths, colors, reserved IDs and excessive counts', () => {
    const base = {
      format: THEME_PACK_FORMAT,
      version: '1.0.1',
      skins: [{
        id: 'soft',
        name: '柔和',
        accent: '#e0ece9',
        ink: '#1f2d2f',
        gradient: ['#3c484b', '#303b3e', '#263033'],
      }],
    };
    expect(() => validateThemePackData({
      ...base,
      skins: [{ ...base.skins[0], id: 'custom' }],
    })).toThrow();
    expect(() => validateThemePackData({
      ...base,
      skins: [{ ...base.skins[0], gradient: ['radial-gradient(#fff,#000)', '#303b3e', '#263033'] }],
    })).toThrow();
    expect(() => validateThemePackData({
      ...base,
      skins: [{
        ...base.skins[0],
        layers: [{ d: 'M0 0 <script>alert(1)</script>', fill: '#112233' }],
      }],
    })).toThrow();
    expect(() => validateThemePackData({
      ...base,
      skins: [base.skins[0], base.skins[0]],
    })).toThrow();
  });

  it('merges remote overrides and appended skins while preserving built-in fallback', () => {
    const merged = mergeThemePackSkins([
      {
        id: 'mist',
        name: '雾灰 · 新',
        accent: '#e5eeec',
        ink: '#1e2c2e',
        gradient: ['#3b474a', '#2f3a3d', '#252f32'],
      },
      {
        id: 'pine-smoke',
        name: '松烟',
        accent: '#dcebe4',
        ink: '#1a2a24',
        gradient: ['#26342e', '#1e2b26', '#17211d'],
      },
    ]);
    expect(merged.map(s => s.id)).toEqual(['mist', 'alpine', 'ink', 'pine-smoke']);
    expect(merged[0].name).toBe('雾灰 · 新');
  });
});
