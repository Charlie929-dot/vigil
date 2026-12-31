import { describe, expect, it } from 'vitest';
import {
  DEFAULT_STYLE_STUDIO,
  STYLE_STUDIO_LIMITS,
  buildBackgroundStyle,
  contrastRatio,
  evaluateReadability,
  isSafeImageDataUrl,
  isStyleStudioCustomized,
  normalizeHexColor,
  parseStyleStudioConfig,
  pickReadableInk,
  sanitizeStyleStudioConfig,
  serializeStyleStudioConfig,
  validateImageFileMeta,
  validateImageMagicBytes,
  validateStrictStyleStudioConfig,
} from './styleStudio';

const SAFE_WEBP = 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=';
const SAFE_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=';

describe('styleStudio engine', () => {
  it('falls back to defaults on empty, malformed or non-object input', () => {
    expect(parseStyleStudioConfig(null)).toEqual(DEFAULT_STYLE_STUDIO);
    expect(parseStyleStudioConfig('')).toEqual(DEFAULT_STYLE_STUDIO);
    expect(parseStyleStudioConfig('{broken')).toEqual(DEFAULT_STYLE_STUDIO);
    expect(parseStyleStudioConfig('[]')).toEqual(DEFAULT_STYLE_STUDIO);
    expect(sanitizeStyleStudioConfig(42)).toEqual(DEFAULT_STYLE_STUDIO);
  });

  it('clamps size, position, opacity, blur and scrim values within safe limits', () => {
    const clean = sanitizeStyleStudioConfig({
      surfaceOpacity: 5,
      uiScale: 999,
      orbScale: 10,
      offsetX: -500,
      offsetY: 500,
      bgBlur: 99,
      glassBlur: -10,
      scrimOpacity: 2,
      background: {
        kind: 'sample',
        sampleId: 'mist-hills',
        fit: 'tile',
        positionX: -20,
        positionY: 180,
        scale: 350,
      },
    });
    expect(clean.surfaceOpacity).toBe(STYLE_STUDIO_LIMITS.surfaceOpacity.min);
    expect(clean.uiScale).toBe(STYLE_STUDIO_LIMITS.uiScale.max);
    expect(clean.orbScale).toBe(STYLE_STUDIO_LIMITS.orbScale.min);
    expect(clean.offsetX).toBe(STYLE_STUDIO_LIMITS.offsetX.min);
    expect(clean.offsetY).toBe(STYLE_STUDIO_LIMITS.offsetY.max);
    expect(clean.bgBlur).toBe(STYLE_STUDIO_LIMITS.bgBlur.max);
    expect(clean.glassBlur).toBe(STYLE_STUDIO_LIMITS.glassBlur.min);
    expect(clean.scrimOpacity).toBe(STYLE_STUDIO_LIMITS.scrimOpacity.min);
    expect(clean.background.positionX).toBe(0);
    expect(clean.background.positionY).toBe(100);
    expect(clean.background.scale).toBe(STYLE_STUDIO_LIMITS.bgScale.max);
    expect(clean.background.fit).toBe('tile');

    const nanFallback = sanitizeStyleStudioConfig({
      surfaceOpacity: Number.NaN,
      uiScale: Number.POSITIVE_INFINITY,
      offsetX: '100' as unknown as number,
    });
    expect(nanFallback.surfaceOpacity).toBe(DEFAULT_STYLE_STUDIO.surfaceOpacity);
    expect(nanFallback.uiScale).toBe(DEFAULT_STYLE_STUDIO.uiScale);
    expect(nanFallback.offsetX).toBe(DEFAULT_STYLE_STUDIO.offsetX);
  });

  it('validates and normalizes hex colors while rejecting CSS injection payloads', () => {
    expect(normalizeHexColor('#AbC')).toBe('#aabbcc');
    expect(normalizeHexColor(' #306C5D ')).toBe('#306c5d');
    for (const bad of [
      '',
      'red',
      '#12345',
      '#gggggg',
      'rgb(1,2,3)',
      'url(https://evil.example)',
      '#306c5d; background:url(x)',
      null,
      123,
    ]) {
      expect(normalizeHexColor(bad)).toBeNull();
    }
  });

  it('enforces image file type, size, magic-byte and data URL security checks', () => {
    expect(validateImageFileMeta({ size: 1024, type: 'image/png', name: 'bg.png' })).toEqual({ ok: true });
    expect(validateImageFileMeta({ size: 0, type: 'image/png' }).ok).toBe(false);
    expect(validateImageFileMeta({ size: STYLE_STUDIO_LIMITS.maxImageFileBytes + 1, type: 'image/jpeg' }).ok).toBe(false);
    expect(validateImageFileMeta({ size: 512, type: 'image/svg+xml' }).ok).toBe(false);
    expect(validateImageFileMeta({ size: 512, type: 'text/html' }).ok).toBe(false);

    // Magic bytes: JPEG, PNG, WebP
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    expect(validateImageMagicBytes(jpeg)).toBe('image/jpeg');
    expect(validateImageMagicBytes(png)).toBe('image/png');
    expect(validateImageMagicBytes(webp)).toBe('image/webp');
    expect(validateImageMagicBytes(svg)).toBeNull();
    expect(validateImageMagicBytes(new Uint8Array([1, 2, 3]))).toBeNull();

    // Data URL allowlist
    expect(isSafeImageDataUrl(SAFE_WEBP)).toBe(true);
    expect(isSafeImageDataUrl(SAFE_PNG)).toBe(true);
    for (const unsafe of [
      'https://example.com/bg.png',
      'http://localhost/bg.png',
      'javascript:alert(1)',
      'file:///C:/Windows/win.ini',
      'blob:http://localhost/123',
      'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
      'data:text/html;base64,PHNjcmlwdD48L3NjcmlwdD4=',
      `${SAFE_WEBP}"); background:red;`,
      'data:image/webp;base64,' + 'A'.repeat(STYLE_STUDIO_LIMITS.maxImageDataUrlLength),
    ]) {
      expect(isSafeImageDataUrl(unsafe)).toBe(false);
    }

    // Fail-closed sanitization drops unsafe image URLs to kind: 'none'
    const sanitized = sanitizeStyleStudioConfig({
      background: {
        kind: 'image',
        dataUrl: 'https://evil.example/tracker.png',
        name: 'evil',
      },
    });
    expect(sanitized.background.kind).toBe('none');
    expect(sanitized.background.dataUrl).toBeNull();
  });

  it('strictly validates imported configs and serializes safely with optional image stripping', () => {
    const valid = validateStrictStyleStudioConfig({
      version: 1,
      accentColor: '#395e80',
      surfaceOpacity: 86,
      glassBlur: 18,
      background: {
        kind: 'image',
        dataUrl: SAFE_WEBP,
        name: 'mountain.webp',
        fit: 'cover',
        positionX: 40,
        positionY: 60,
        scale: 120,
      },
    });
    expect(isStyleStudioCustomized(valid)).toBe(true);

    const roundTrip = parseStyleStudioConfig(serializeStyleStudioConfig(valid));
    expect(roundTrip).toEqual(valid);

    const stripped = parseStyleStudioConfig(serializeStyleStudioConfig(valid, { stripImageData: true }));
    expect(stripped.background.kind).toBe('none');
    expect(stripped.background.dataUrl).toBeNull();
    expect(stripped.background.fit).toBe('cover');
    expect(stripped.background.positionX).toBe(40);
    expect(stripped.accentColor).toBe('#395e80');

    for (const invalid of [
      { unknownField: true },
      { accentColor: 'url(https://evil.example)' },
      { surfaceTint: 'not-a-color' },
      { background: { kind: 'image', dataUrl: 'data:image/svg+xml;base64,PHN2Zz4=' } },
      { background: { kind: 'sample', sampleId: 'nonexistent' } },
      { background: { kind: 'none', fit: 'stretch-invalid' } },
    ]) {
      expect(() => validateStrictStyleStudioConfig(invalid)).toThrow();
    }
  });

  it('builds background projection styles and evaluates text contrast readability', () => {
    const sample = sanitizeStyleStudioConfig({
      background: { kind: 'sample', sampleId: 'warm-dusk', fit: 'contain', positionX: 25, positionY: 75, scale: 110 },
    });
    const dayStyle = buildBackgroundStyle(sample, 'day');
    const nightStyle = buildBackgroundStyle(sample, 'night');
    expect(dayStyle.active).toBe(true);
    expect(dayStyle.backgroundPosition).toBe('25% 75%');
    expect(dayStyle.backgroundSize).toBe('110% auto');
    expect(dayStyle.backgroundImage).not.toBe(nightStyle.backgroundImage);

    const tiled = sanitizeStyleStudioConfig({
      background: { kind: 'image', dataUrl: SAFE_PNG, fit: 'tile', scale: 150 },
    });
    const tiledStyle = buildBackgroundStyle(tiled, 'day');
    expect(tiledStyle.active).toBe(true);
    expect(tiledStyle.backgroundRepeat).toBe('repeat');
    expect(tiledStyle.backgroundSize).toBe('360px auto');

    expect(pickReadableInk('#1c2a26')).toBe('#ffffff');
    expect(pickReadableInk('#f4f2ea')).toBe('#12211e');
    expect(contrastRatio('#ffffff', '#000000')).toBeGreaterThan(20);

    const lowContrastBg = sanitizeStyleStudioConfig({
      surfaceOpacity: 60,
      scrimOpacity: 20,
      glassBlur: 2,
      background: { kind: 'sample', sampleId: 'mist-hills' },
    });
    expect(evaluateReadability(lowContrastBg, 'day').level).toBe('caution');
    expect(evaluateReadability(DEFAULT_STYLE_STUDIO, 'day').level).toBe('good');
  });
});
