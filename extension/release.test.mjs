import { describe, expect, it } from 'vitest';
import { extensionVersion, publicationPlan } from '../scripts/extension-version.mjs';

describe('independent extension releases', () => {
  it.each(['', '0.0.0', '01.1.0', '1.0', '1.0.65536', '1.0.0-beta', '1.0.0\n', '../1.0.0', 123, null])('rejects %j', version => {
    expect(() => extensionVersion(version)).toThrow();
  });
  it('distinguishes the first listing, updates and desktop-only releases', () => {
    expect(publicationPlan('2.6.1', undefined, false)).toBe('first');
    expect(publicationPlan('2.6.1', '2.6.1', false)).toBe('skip');
    expect(publicationPlan('2.10.0', '2.9.9', true)).toBe('update');
    expect(publicationPlan('3.0.0', '2.9.9', false)).toBe('update');
    expect(() => publicationPlan('2.6.1', '2.6.1', true)).toThrow(/Increment/);
    expect(() => publicationPlan('2.6.1', '2.10.0', true)).toThrow(/older/);
  });
});
