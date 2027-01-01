import { expect, it } from 'vitest';
import { historyLimit, historyMerge, record, redo, startHistory, undo } from './styleHistory';

it('merges quick edits of one property and undoes across controls in order', () => {
  let h = startHistory('a');
  h = record(h, 'b', '.x:color', 1000);
  h = record(h, 'c', '.x:color', 1000 + historyMerge - 1);
  h = record(h, 'd', '.y:width', 1100 + historyMerge);
  expect(h.past).toEqual(['a', 'c']);
  h = undo(h);
  expect(h.now).toBe('c');
  h = undo(h);
  expect(h.now).toBe('a');
  expect(undo(h)).toBe(h);
  h = redo(redo(h));
  expect(h.now).toBe('d');
  expect(redo(h)).toBe(h);
});

it('drops redo after a new edit, ignores no-ops and caps the stack', () => {
  let h = record(record(startHistory(0), 1, 'k', 0), 2, 'j', 0);
  h = record(undo(h), 3, 'k', 5000);
  expect(h.future).toEqual([]);
  expect(record(h, 3, 'k', 9000)).toBe(h);
  for (let i = 0; i < historyLimit + 20; i++) h = record(h, 100 + i, String(i), i);
  expect(h.past).toHaveLength(historyLimit);
});
