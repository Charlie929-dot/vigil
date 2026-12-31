import { EventEmitter } from 'node:events';
import { ipcMain, type BrowserWindow } from 'electron';
import { afterEach, expect, it, vi } from 'vitest';
import { createWindowFullscreen } from './windowFullscreen';
import { createLauncher } from './launcher';
import { minimizeWithFallback } from './launcherLayout';

vi.mock('electron', () => ({
  screen: {
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 720 } }),
    getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 720 } }),
    on: vi.fn(), off: vi.fn(),
  },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn(), on: vi.fn(), off: vi.fn() },
}));
vi.mock('./overlayWindow', () => ({
  createOverlay: () => Object.assign(new EventEmitter(), {
    setVisibleOnAllWorkspaces: vi.fn(), isDestroyed: () => false, destroy: vi.fn(),
    webContents: Object.assign(new EventEmitter(), { send: vi.fn(), setWindowOpenHandler: vi.fn() }),
  }),
}));

function setup() {
  vi.useFakeTimers();
  const load = vi.fn();
  const open = vi.fn();
  const launcher = createLauncher(load, open, (): boolean => fullscreen.isActive());
  const ball = Object.assign(load.mock.calls[0][0] as EventEmitter & { webContents: { send: ReturnType<typeof vi.fn> } }, {
    isVisible: vi.fn(() => false), hide: vi.fn(), showInactive: vi.fn(),
  });
  ball.showInactive.mockImplementation(() => { ball.isVisible.mockReturnValue(true); });
  Object.assign(ball, { getBounds: () => ({ x: 20, y: 30, width: 96, height: 136 }) });
  ball.hide.mockImplementation(() => { ball.isVisible.mockReturnValue(false); });
  const win = Object.assign(new EventEmitter(), {
    webContents: new EventEmitter(), hide: vi.fn(), isFocused: vi.fn(() => true),
    isVisible: () => true, isMinimized: vi.fn(() => false), isDestroyed: () => false,
    setFullScreen: vi.fn(), isFullScreen: () => false,
    minimize: vi.fn(), isEnabled: vi.fn(() => true), moveTop: vi.fn(), focus: vi.fn(),
  });
  const fullscreen = createWindowFullscreen(
    () => win as unknown as BrowserWindow,
    () => launcher.suspendBlurHide(),
  );
  const fold = vi.fn();
  launcher.follow(win as unknown as BrowserWindow, fold);
  return { launcher, win, fold, ball, open, fullscreen };
}

afterEach(() => { vi.useRealTimers(); });

it.runIf(process.platform === 'win32')('retries a missed ball activation once without replaying navigation', () => {
  const { launcher, win, ball, open, fold } = setup();
  const gesture = vi.mocked(ipcMain.on).mock.calls.findLast(([name]) => name === 'launcher:gesture')![1];
  ball.emit('ready-to-show');
  win.isFocused.mockReturnValue(false);
  const click = () => {
    launcher.beginFolding();
    win.emit('blur');
    gesture({ sender: ball.webContents }, 'open');
  };
  click();
  vi.advanceTimersByTime(300);
  expect(open).toHaveBeenCalledOnce();
  expect(win.moveTop).toHaveBeenCalledOnce();
  expect(win.focus).toHaveBeenCalledOnce();
  expect(fold).not.toHaveBeenCalled();
  click();
  win.emit('focus');
  win.emit('blur');
  vi.advanceTimersByTime(200);
  expect(fold).toHaveBeenCalledOnce();
  click();
  win.isEnabled.mockReturnValue(false);
  vi.advanceTimersByTime(100);
  expect(win.focus).toHaveBeenCalledOnce();
  launcher.dispose();
});

it('leaves fullscreen blur handling to the window controller without folding or reclaiming focus', () => {
  const { launcher, win, fold, fullscreen } = setup();
  fullscreen.set(true);
  vi.advanceTimersByTime(1000);
  win.isFocused.mockReturnValue(false);
  win.emit('blur');
  win.webContents.emit('blur');
  launcher.dismissBackground(fold);
  vi.advanceTimersByTime(5000);
  expect(fold).not.toHaveBeenCalled();
  expect(win.focus).not.toHaveBeenCalled();
  expect(win.hide).not.toHaveBeenCalled();

  fullscreen.set(false);
  vi.advanceTimersByTime(600);
  win.emit('blur');
  fullscreen.sync(true);
  vi.advanceTimersByTime(200);
  expect(fold).not.toHaveBeenCalled();
  fullscreen.sync(false);
  win.emit('blur');
  vi.advanceTimersByTime(200);
  expect(fold).toHaveBeenCalledOnce();
  launcher.dispose();
});

it('keeps the owner visible during a native file picker, including a pending blur', () => {
  const { launcher, win, fold } = setup();
  win.isFocused.mockReturnValue(false);
  win.emit('blur');
  win.isEnabled.mockReturnValue(false);
  vi.advanceTimersByTime(200);
  win.emit('blur');
  vi.advanceTimersByTime(200);
  expect(fold).not.toHaveBeenCalled();

  win.isEnabled.mockReturnValue(true);
  win.isFocused.mockReturnValue(true);
  win.emit('focus');
  win.isFocused.mockReturnValue(false);
  win.emit('blur');
  vi.advanceTimersByTime(200);
  expect(fold).toHaveBeenCalledOnce();
  launcher.dispose();
});

it('drops a pending blur on minimize and keeps a rapid taskbar restore visible', () => {
  const { launcher, win, fold } = setup();
  win.isFocused.mockReturnValue(false);
  win.emit('blur');
  minimizeWithFallback(win as unknown as BrowserWindow);
  win.isMinimized.mockReturnValue(true);
  win.emit('minimize');
  vi.advanceTimersByTime(60);
  win.isMinimized.mockReturnValue(false);
  win.emit('restore');
  vi.advanceTimersByTime(160);
  expect(win.hide).not.toHaveBeenCalled();
  expect(fold).not.toHaveBeenCalled();
  win.emit('blur');
  vi.advanceTimersByTime(150);
  expect(fold).toHaveBeenCalledOnce();
  launcher.dispose();
});

it('hides on ignored minimize unless explicitly reopened or closed', () => {
  const { launcher, win } = setup();
  const minimize = () => minimizeWithFallback(win as unknown as BrowserWindow);
  const cancel = minimize();
  cancel();
  vi.advanceTimersByTime(120);
  expect(win.hide).not.toHaveBeenCalled();
  minimize();
  vi.advanceTimersByTime(120);
  expect(win.hide).toHaveBeenCalledOnce();
  minimize();
  win.emit('closed');
  expect(vi.getTimerCount()).toBe(0);
  launcher.dispose();
});

it('dismisses an explicit background press even when the window never blurred', () => {
  const { launcher, win, fold } = setup();
  launcher.setEnabled(false);
  launcher.dismissBackground(fold);
  launcher.setEnabled(true);
  const resume = launcher.suspendBlurHide();
  launcher.dismissBackground(fold);
  expect(win.hide).not.toHaveBeenCalled();
  expect(fold).not.toHaveBeenCalled();
  expect(launcher.canAutoHide()).toBe(false);
  resume();
  launcher.dismissBackground(fold);
  expect(fold).toHaveBeenCalledOnce();
  expect(win.hide).not.toHaveBeenCalled();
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

it('keeps the ball during show and focus, then hides it once on acknowledgement or timeout', () => {
  const { launcher, win, ball } = setup();
  ball.emit('ready-to-show');
  for (const acknowledge of [true, false]) {
    launcher.beginFolding();
    const hidden = () => process.platform === 'win32'
      ? ball.webContents.send.mock.calls.filter(([key, show]) => key === 'launcher:visible' && !show).length
      : ball.hide.mock.calls.length;
    const before = hidden();
    launcher.beginOpening();
    launcher.beginOpening();
    win.emit('show');
    win.emit('focus');
    expect(hidden()).toBe(before);
    if (acknowledge) {
      launcher.finishOpening();
      expect(hidden()).toBe(before + 1);
    }
    vi.advanceTimersByTime(700);
    win.emit('focus');
    expect(hidden()).toBe(before + 1);
  }
  launcher.beginFolding();
  launcher.beginOpening();
  launcher.dispose();
  expect(vi.getTimerCount()).toBe(0);
});

it('starts showing the ball while folding and does not show it again on hide', () => {
  const { launcher, win, ball } = setup();
  ball.emit('ready-to-show');
  launcher.beginFolding();
  expect(ball.showInactive).toHaveBeenCalledOnce();
  win.isVisible = () => false;
  win.emit('hide');
  expect(ball.showInactive).toHaveBeenCalledOnce();
  launcher.dispose();
});
