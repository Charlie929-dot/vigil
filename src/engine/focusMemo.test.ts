import { expect, it } from 'vitest';
import { memoRows, memoText, moveMemo } from './focusMemo';
import { parseList } from './goalTree';

it('moves a whole branch, refuses cycles and promotes children to roots', () => {
  const rows = memoRows('a\n\tb\nc');
  expect(moveMemo(rows, 0, 1, 'inside')).toBe(rows);
  expect(memoText(moveMemo(rows, 0, 2, 'inside'))).toBe('c\n\ta\n\t\tb');
  expect(memoText(moveMemo(rows, 1, 2, 'after'))).toBe('a\nc\nb');
  expect(memoText(moveMemo(rows, 2, 0, 'before'))).toBe('c\na\n\tb');
});

it('preserves literal list syntax and hierarchy when writing goals', () => {
  const rows = memoRows('[x] literal\n\t- child\n\n2. item');
  const groups = parseList(memoText(rows, true), 1);
  expect(groups.flat().map(row => row.name)).toEqual(rows.map(row => row.name));
  expect(groups[0][1].parentId).toBe(groups[0][0].id);
  expect(groups.flat().every(row => !row.done)).toBe(true);
});

it('rejects moves beyond the goal tree depth limit', () => {
  const rows = Array.from({ length: 32 }, (_, depth) => ({ name: 'a', depth }));
  rows.push({ name: 'b', depth: 0 });
  expect(() => moveMemo(rows, 32, 31, 'inside')).toThrow('32');
});
