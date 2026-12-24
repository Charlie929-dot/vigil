import { expect, it } from 'vitest';
import { shouldDismissModalOnEscape } from './modalPolicy';

const open = {
  key: 'Escape',
  isComposing: false,
  defaultPrevented: false,
  isTopmost: true,
  nativeDialogOpen: false,
  canClose: true,
};

it('仅最顶层且可关闭的弹窗响应 Esc', () => {
  expect(shouldDismissModalOnEscape(open)).toBe(true);
  expect(shouldDismissModalOnEscape({ ...open, isTopmost: false })).toBe(false);
  expect(shouldDismissModalOnEscape({ ...open, canClose: false })).toBe(false);
});

it('输入法组合、已处理事件、其他按键或原生对话框打开时不关闭', () => {
  expect(shouldDismissModalOnEscape({ ...open, key: 'Enter' })).toBe(false);
  expect(shouldDismissModalOnEscape({ ...open, isComposing: true })).toBe(false);
  expect(shouldDismissModalOnEscape({ ...open, defaultPrevented: true })).toBe(false);
  expect(shouldDismissModalOnEscape({ ...open, nativeDialogOpen: true })).toBe(false);
});
