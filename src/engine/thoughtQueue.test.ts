import { expect, it } from 'vitest';
import { consumeThought, emptyThoughtQueue, reconcileThoughts, restoreThoughtQueue } from './thoughtQueue';
import { MAX_LAUNCHER_THOUGHTS, type LauncherThought } from './thoughts';

const item = (id: string): LauncherThought => ({ id, text: id, action: 'today', kind: 'plan' });

it('keeps pending order, ignores duplicates and fills a dismissed slot', () => {
  const items = ['a', 'b', 'c', 'd', 'e', 'a'].map(item);
  const queue = reconcileThoughts(emptyThoughtQueue, items);
  expect(consumeThought(queue, 'e')).toBe(queue);
  const next = consumeThought(queue, 'b');
  expect(next.pending).toEqual(['a', 'c', 'd', 'e']);
  expect(consumeThought(next, 'b')).toBe(next);
  expect(reconcileThoughts(next, items.reverse())).toBe(next);
});

it('does not replay handled IDs on minimize or text changes, but allows a new occurrence', () => {
  const queue = consumeThought(reconcileThoughts(emptyThoughtQueue, [item('a')]), 'a');
  expect(reconcileThoughts(queue, [{ ...item('a'), text: 'private' }])).toBe(queue);
  const resolved = reconcileThoughts(queue, []);
  expect(resolved).toEqual(emptyThoughtQueue);
  expect(reconcileThoughts(resolved, [item('a')]).pending).toEqual(['a']);
});

it('bounds the queue and drops withdrawn records immediately', () => {
  const queue = reconcileThoughts(emptyThoughtQueue, Array.from({ length: 100 }, (_, i) => item(String(i))));
  expect(queue.pending).toHaveLength(MAX_LAUNCHER_THOUGHTS);
  expect(reconcileThoughts(queue, [item('new')]).pending).toEqual(['new']);
});

it('restores only handled IDs through partial startup and allows recurrence after resolution', () => {
  const saved = consumeThought(reconcileThoughts(emptyThoughtQueue, [item('a'), item('b')]), 'b');
  const loaded = restoreThoughtQueue(JSON.stringify(saved.handled));
  const startup = reconcileThoughts(loaded, [item('a')], () => false);
  const ready = reconcileThoughts(startup, [item('a'), item('b')]);
  expect(ready).toEqual(saved);
  expect(reconcileThoughts(reconcileThoughts(ready, []), [item('b')]).pending).toEqual(['b']);
});

it('ignores damaged, invalid and oversized local preferences', () => {
  for (const raw of [null, '{', '{}', '[1]', '["a b"]', JSON.stringify(Array(13).fill('a')), 'x'.repeat(5000)]) {
    expect(restoreThoughtQueue(raw)).toEqual(emptyThoughtQueue);
  }
  expect(restoreThoughtQueue('["a","a"]').handled).toEqual(['a']);
});

it('满载时撤回的提醒不占替换名额，窗口缩小时保留后续顺序', () => {
  const items = Array.from({ length: MAX_LAUNCHER_THOUGHTS }, (_, i) => item(String(i)));
  const full = reconcileThoughts(emptyThoughtQueue, items);
  const next = reconcileThoughts(full, [...items.slice(1), item('replacement')]);
  expect(next.pending).toEqual([...full.pending.slice(1), 'replacement']);
  expect(consumeThought(next, '1').pending.slice(0, 2)).toEqual(['2', '3']);
});
