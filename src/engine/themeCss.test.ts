import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compileTheme, controlShift, readControlRule, withoutControlRule, writeControlRule } from './themeCss';

describe('picked control rules', () => {
  const css = '/* note */ .a { color: #111111; }\n.b > span { width: 120px; translate: 4px 0; }\n.a { color: #222222 !important; font-size: 14px; }';

  it('reads the latest declarations for exactly one selector', () => {
    expect(readControlRule(css, '.a')).toEqual({ color: '#222222', 'font-size': '14px' });
    expect(readControlRule(css, '.b > span')).toEqual({ width: '120px', translate: '4px 0' });
    expect(readControlRule(css, '.b')).toEqual({});
  });

  it('drops only that selector so a re-edit replaces its rule', () => {
    const stripped = withoutControlRule(css, '.a');
    expect(stripped).not.toContain('.a');
    expect(readControlRule(stripped, '.b > span')).toEqual({ width: '120px', translate: '4px 0' });
    expect(withoutControlRule(css, '.missing')).toBe(css);
  });

  it('writes one rule per control and removes it when emptied', () => {
    const written = writeControlRule(css, '.a', { color: '#333333' });
    expect(readControlRule(written, '.a')).toEqual({ color: '#333333' });
    expect(written.match(/(^|\n)\.a \{/g)).toHaveLength(1);
    expect(readControlRule(written, '.b > span')).toEqual({ width: '120px', translate: '4px 0' });
    expect(readControlRule(writeControlRule(written, '.a', {}), '.a')).toEqual({});
    expect(writeControlRule('', '.c', { width: '40px' })).toBe('.c { width: 40px; }');
  });
});

describe('joystick offsets', () => {
  beforeEach(() => { vi.stubGlobal('CSS', { supports: () => true }); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('accepts small px translations and rejects anything larger or non-px', () => {
    expect(compileTheme('.a { translate: 12px -8px; }')).toContain('translate:12px -8px !important');
    expect(compileTheme(`.a { translate: 0 -${controlShift}px; }`)).toContain('translate:0');
    for (const value of [`${controlShift + 1}px 0`, '10% 0', '1px 2px 3px', '4em 0', '-0px 0'])
      expect(() => compileTheme(`.a { translate: ${value}; }`)).toThrow();
  });
});
