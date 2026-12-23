import { EventEmitter } from 'node:events';
import type { BrowserWindow } from 'electron';
import { afterEach, expect, it, vi } from 'vitest';
import { createLauncher } from './launcher';

vi.mock('electron', () => ({
  screen: {
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 720 } }),
    on: vi.fn(), off: vi.fn(),
  },
  ipcMain: { on: vi.fn(), off: vi.fn() },
}));
vi.mock('./overlayWindow', () => ({
  createOverlay: () => Object.assign(new EventEmitter(), {
    setVisibleOnAllWorkspaces: vi.fn(), isDestroyed: () => false, destroy: vi.fn(),
    webContents: Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() }),
  }),
}));

function setup() {
  vi.useFakeTimers();
  const launcher = createLauncher(vi.fn(), vi.fn());
  const win = Object.assign(new EventEmitter(), {
    webContents: new EventEmitter(), hide: vi.fn(), isFocused: vi.fn(() => true),
    isVisible: () => true, isMinimized: () => false, isDestroyed: () => false,
  });
  const fold = vi.fn();
  launcher.follow(win as unknown as BrowserWindow, fold);
  return { launcher, win, fold };
}

afterEach(() => { vi.useRealTimers(); });

it('dismisses an explicit background press even when the window never blurred', () => {
  const { launcher, win } = setup();
  launcher.setEnabled(false);
  launcher.dismissBackground();
  launcher.setEnabled(true);
  const resume = launcher.suspendBlurHide();
  launcher.dismissBackground();
  expect(win.hide).not.toHaveBeenCalled();
  resume();
  launcher.dismissBackground();
  expect(win.hide).toHaveBeenCalledOnce();
  launcher.dispose();
});

it('coalesces focus loss and cancels stale checks on refocus, hide and disposal', () => {
  const { launcher, win, fold } = setup();
  win.isFocused.mockReturnValue(false);
  for (const event of ['focus', 'hide']) {
    win.emit('blur');
    win.emit(event);
    vi.advanceTimersByTime(160);
    expect(fold).not.toHaveBeenCalled();
  }
  win.emit('blur');
  win.webContents.emit('blur');
  expect(vi.getTimerCount()).toBe(1);
  vi.advanceTimersByTime(150);
  expect(fold).toHaveBeenCalledOnce();
  win.emit('blur');
  launcher.dispose();
  expect(vi.getTimerCount()).toBe(0);
});
