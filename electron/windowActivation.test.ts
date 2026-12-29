import type { BrowserWindow } from 'electron';
import { expect, it, vi } from 'vitest';
import { focusMainWindow } from './windowActivation';

it('raises a covered Windows window before requesting focus without pinning it', () => {
  const calls: string[] = [];
  const win = {
    isDestroyed: vi.fn(() => false),
    isEnabled: vi.fn(() => true),
    moveTop: () => calls.push('raise'),
    focus: () => calls.push('focus'),
  };
  const activate = () => focusMainWindow(win as unknown as BrowserWindow);
  activate();
  expect(calls).toEqual(process.platform === 'win32' ? ['raise', 'focus'] : ['focus']);

  calls.length = 0;
  win.isEnabled.mockReturnValue(false);
  activate();
  win.isDestroyed.mockReturnValue(true);
  win.isEnabled.mockReturnValue(true);
  activate();
  expect(calls).toEqual([]);
});
