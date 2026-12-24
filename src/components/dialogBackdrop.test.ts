import { expect, it } from 'vitest';
import { isOutsideDialog } from './dialogBackdrop';

const rect = { left: 100, right: 500, top: 80, bottom: 600 };

it('区分对话框内部与遮罩区域', () => {
  expect(isOutsideDialog(rect, 100, 80)).toBe(false);
  expect(isOutsideDialog(rect, 300, 300)).toBe(false);
  expect(isOutsideDialog(rect, 500, 600)).toBe(false);
  expect(isOutsideDialog(rect, 99, 300)).toBe(true);
  expect(isOutsideDialog(rect, 300, 79)).toBe(true);
  expect(isOutsideDialog(rect, 501, 300)).toBe(true);
  expect(isOutsideDialog(rect, 300, 601)).toBe(true);
});
