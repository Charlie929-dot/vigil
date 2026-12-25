import { expect, it } from 'vitest';
import {
  appendToast,
  maxVisibleToasts,
  removeToast,
  resumeToastRemaining,
  toastDuration,
  UNDO_RESUME_FLOOR_MS,
} from './toasts';
import type { VerdictToastItem } from '../types';

function item(id: string, undo = false): VerdictToastItem {
  return { id, tone: 'emerald', title: id, undo: undo ? () => {} : undefined };
}

it('错误与可撤销提示停留更久', () => {
  expect(toastDuration({ tone: 'emerald' })).toBe(3800);
  expect(toastDuration({ tone: 'crimson' })).toBe(8000);
  expect(toastDuration({ tone: 'emerald', undo: () => {} })).toBe(8000);
});

it('可撤销提示取消悬停后至少保留 1200ms 缓冲时间', () => {
  expect(resumeToastRemaining(300, true)).toBe(UNDO_RESUME_FLOOR_MS);
  expect(resumeToastRemaining(2600, true)).toBe(2600);
  expect(resumeToastRemaining(300, false)).toBe(300);
  expect(resumeToastRemaining(-50, false)).toBe(0);
});

it('新提示不会无声覆盖正在显示的提示，并限制可见数量', () => {
  let queue: VerdictToastItem[] = [];
  for (let i = 0; i < 5; i++) queue = appendToast(queue, item(String(i)));
  expect(queue).toHaveLength(maxVisibleToasts);
  expect(queue.map((entry) => entry.id)).toEqual(['2', '3', '4']);
});

it('超出上限时优先保留可撤销提示', () => {
  let queue = appendToast([], item('undo', true));
  queue = appendToast(queue, item('a'));
  queue = appendToast(queue, item('b'));
  queue = appendToast(queue, item('c'));
  expect(queue.map((entry) => entry.id)).toEqual(['undo', 'b', 'c']);
  const allUndo = appendToast(
    appendToast(appendToast([], item('u1', true)), item('u2', true)),
    item('u3', true),
  );
  const kept = appendToast(allUndo, item('new'));
  expect(kept.map((entry) => entry.id)).toEqual(['u1', 'u2', 'u3']);
});

it('只移除指定提示', () => {
  const queue = [item('a'), item('b')];
  expect(removeToast(queue, 'a').map((entry) => entry.id)).toEqual(['b']);
  expect(removeToast(queue, 'missing')).toEqual(queue);
});
