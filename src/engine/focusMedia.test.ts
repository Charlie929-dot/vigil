import { describe, expect, it } from 'vitest';
import { backgroundLimit, restoreChoice } from './focusMedia';
import { photoPrefix } from './focusImage';

const photo = photoPrefix + 'AAAA';

describe('focus background library', () => {
  it('retains a legacy upload even while a built-in skin is active', () => {
    expect(restoreChoice({ id: 'mist', photo, dim: 60 })).toMatchObject({
      id: 'mist', index: 0, items: [{ photo, dim: 60 }],
    });
  });

  it('keeps the selected item when skipping an invalid entry', () => {
    const choice = restoreChoice({ id: 'custom', index: 2, items: [
      { photo }, { photo: 'https://invalid.example' }, { photo, still: true, dim: 55 },
    ] });
    expect(choice.index).toBe(1);
    expect(choice.items[1]).toMatchObject({ still: true, dim: 55 });
    expect(choice.items[0].key).not.toBe(choice.items[1].key);
  });

  it('bounds the library and falls back safely when the selection is missing', () => {
    const choice = restoreChoice({ id: 'custom', index: backgroundLimit,
      items: Array(backgroundLimit + 1).fill({ photo }) });
    expect(choice.items).toHaveLength(backgroundLimit);
    expect(choice.id).toBe('mist');
  });
});
