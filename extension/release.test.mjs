import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { extensionVersion, publicationPlan } from '../scripts/extension-version.mjs';

const dir = path.dirname(fileURLToPath(import.meta.url));

describe('independent extension releases', () => {
  it('packs a UUID Gecko add-on ID that matches the Firefox docs', () => {
    const pack = fs.readFileSync(path.join(dir, '..', 'scripts', 'pack-extension.mjs'), 'utf8');
    const docs = fs.readFileSync(path.join(dir, '..', 'docs', 'FIREFOX.md'), 'utf8');
    const id = pack.match(/id:\s*'([^']+)'/)?.[1];
    expect(id).toMatch(/^\{[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}$/);
    expect(id).not.toBe('{00000000-0000-0000-0000-000000000000}');
    expect(docs).toContain(id);
  });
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
