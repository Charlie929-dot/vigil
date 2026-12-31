import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import { createWindowFullscreen, shouldBlockLockedInput } from './windowFullscreen';

function fakeWindow(overrides: Partial<{ destroyed: boolean; fail: boolean }> = {}) {
  const win = {
    isDestroyed: () => overrides.destroyed === true,
    isEnabled: vi.fn(() => true),
    isFocused: vi.fn(() => false),
    isVisible: () => true,
    // Transparent frameless windows report false on Windows even when fullscreen.
    isFullScreen: () => false,
    setFullScreen: vi.fn((enabled: boolean) => {
      if (overrides.fail) throw new Error('fullscreen failed');
      return enabled;
    }),
    setAlwaysOnTop: vi.fn(),
    setMinimizable: vi.fn(),
    setClosable: vi.fn(),
    show: vi.fn(),
    moveTop: vi.fn(),
    focus: vi.fn(),
  };
  return win as unknown as BrowserWindow & {
    setFullScreen: ReturnType<typeof vi.fn>;
    setAlwaysOnTop: ReturnType<typeof vi.fn>;
    setMinimizable: ReturnType<typeof vi.fn>;
    setClosable: ReturnType<typeof vi.fn>;
    show: ReturnType<typeof vi.fn>;
    moveTop: ReturnType<typeof vi.fn>;
    focus: ReturnType<typeof vi.fn>;
  };
}

afterEach(() => vi.useRealTimers());

describe('桌面端窗口全屏控制', () => {
  it('透明无边框窗口 isFullScreen 恒为 false 时仍能进入并退出全屏', () => {
    vi.useFakeTimers();
    const win = fakeWindow();
    const controller = createWindowFullscreen(() => win, () => vi.fn());
    expect(controller.set(true)).toBe(true);
    expect(controller.set(true)).toBe(true);
    expect(win.setFullScreen).toHaveBeenCalledTimes(1);
    expect(win.setFullScreen).toHaveBeenLastCalledWith(true);
    expect(controller.set(false)).toBe(false);
    expect(win.setFullScreen).toHaveBeenCalledTimes(2);
    expect(win.setFullScreen).toHaveBeenLastCalledWith(false);
    controller.set(false);
    expect(win.setFullScreen).toHaveBeenCalledTimes(2);
  });

  it('切换全屏期间暂停失焦收起并在过渡结束后恢复', () => {
    vi.useFakeTimers();
    const win = fakeWindow();
    const resume = vi.fn();
    const suspend = vi.fn(() => resume);
    const controller = createWindowFullscreen(() => win, suspend);
    controller.set(true);
    expect(suspend).toHaveBeenCalledOnce();
    expect(resume).not.toHaveBeenCalled();
    vi.advanceTimersByTime(599);
    expect(resume).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(resume).toHaveBeenCalledOnce();
  });

  it('请求失败或窗口已销毁时保持原状态并释放失焦暂停', () => {
    const win = fakeWindow({ fail: true });
    const resume = vi.fn();
    const controller = createWindowFullscreen(() => win, () => resume);
    expect(controller.set(true)).toBe(false);
    expect(resume).toHaveBeenCalledOnce();
    expect(controller.set(true)).toBe(false);

    const missing = createWindowFullscreen(() => null, () => vi.fn());
    expect(missing.set(true)).toBe(false);
    const destroyed = fakeWindow({ destroyed: true });
    const gone = createWindowFullscreen(() => destroyed, () => vi.fn());
    expect(gone.set(true)).toBe(false);
    expect(destroyed.setFullScreen).not.toHaveBeenCalled();
  });

  it('只有 true 才进入全屏，外部状态同步会更新期望值', () => {
    const win = fakeWindow();
    const controller = createWindowFullscreen(() => win, () => undefined);
    expect(controller.set('yes')).toBe(false);
    expect(win.setFullScreen).not.toHaveBeenCalled();
    controller.sync(true);
    expect(controller.set(true)).toBe(true);
    expect(win.setFullScreen).not.toHaveBeenCalled();
    controller.sync(false);
    expect(controller.set(false)).toBe(false);
    expect(win.setFullScreen).not.toHaveBeenCalled();
    expect(controller.set(true)).toBe(true);
    expect(win.setFullScreen).toHaveBeenCalledTimes(1);
    expect(win.setFullScreen).toHaveBeenLastCalledWith(true);
    controller.reset();
    expect(controller.set(false)).toBe(false);
    expect(win.setFullScreen).toHaveBeenCalledTimes(1);
  });

  it('仅在真正离开时退出，忽略文件框、快速返回、锁定和过期的失焦事件', () => {
    vi.useFakeTimers();
    const win = fakeWindow();
    const controller = createWindowFullscreen(() => win, () => undefined);
    const leave = vi.fn(() => controller.set(false));
    controller.set(true);
    vi.mocked(win.isEnabled).mockReturnValue(false);
    controller.onBlur(leave);
    vi.mocked(win.isEnabled).mockReturnValue(true);
    vi.advanceTimersByTime(200);
    controller.onBlur(leave);
    vi.mocked(win.isEnabled).mockReturnValue(false);
    vi.advanceTimersByTime(200);
    vi.mocked(win.isEnabled).mockReturnValue(true);
    controller.onBlur(leave);
    controller.cancelLeave();
    vi.advanceTimersByTime(200);
    controller.onBlur(leave);
    controller.setLock(true);
    vi.advanceTimersByTime(200);
    controller.setLock(false);
    expect(leave).not.toHaveBeenCalled();
    controller.onBlur(leave);
    controller.onBlur(leave);
    vi.advanceTimersByTime(200);
    expect(leave).toHaveBeenCalledOnce();
    expect(controller.isActive()).toBe(false);
    expect(win.setFullScreen).toHaveBeenLastCalledWith(false);
    controller.set(true);
    controller.onBlur(leave);
    controller.reset();
    vi.advanceTimersByTime(200);
    expect(leave).toHaveBeenCalledOnce();
  });

  it('全屏锁定启用置顶与防最小化，失焦后拉回，解锁或退出全屏自动恢复', () => {
    vi.useFakeTimers();
    const win = fakeWindow();
    const resume = vi.fn();
    const controller = createWindowFullscreen(() => win, () => resume);

    expect(controller.setLock(true)).toBe(true);
    expect(controller.isLocked()).toBe(true);
    expect(win.setFullScreen).toHaveBeenCalledWith(true);
    expect(win.setAlwaysOnTop).toHaveBeenCalledWith(true, 'screen-saver');
    expect(win.setMinimizable).toHaveBeenCalledWith(false);
    expect(win.setClosable).toHaveBeenCalledWith(false);

    controller.onBlur();
    vi.advanceTimersByTime(60);
    expect(win.show).toHaveBeenCalled();
    expect(win.moveTop).toHaveBeenCalled();
    expect(win.focus).toHaveBeenCalled();

    // Exiting fullscreen while locked must automatically release lock and restore window flags.
    expect(controller.set(false)).toBe(false);
    expect(controller.isLocked()).toBe(false);
    expect(win.setAlwaysOnTop).toHaveBeenLastCalledWith(false);
    expect(win.setMinimizable).toHaveBeenLastCalledWith(true);
    expect(win.setClosable).toHaveBeenLastCalledWith(true);
    expect(resume).toHaveBeenCalled();
  });

  it('全屏锁定期间吃掉全部键盘输入，仅长按锁图标解锁', () => {
    expect(shouldBlockLockedInput({ key: 'F11' })).toBe(true);
    expect(shouldBlockLockedInput({ key: 'F5' })).toBe(true);
    expect(shouldBlockLockedInput({ key: 'F12' })).toBe(true);
    expect(shouldBlockLockedInput({ key: 'F4', alt: true })).toBe(true);
    expect(shouldBlockLockedInput({ key: 'Tab', alt: true })).toBe(true);
    expect(shouldBlockLockedInput({ key: 'w', control: true })).toBe(true);
    expect(shouldBlockLockedInput({ key: 'Escape' })).toBe(true);
    expect(shouldBlockLockedInput({ key: ' ' })).toBe(true);
    expect(shouldBlockLockedInput({ key: 'a' })).toBe(true);
    expect(shouldBlockLockedInput({ code: 'BrightnessUp' })).toBe(true);
    expect(shouldBlockLockedInput({ code: 'BrightnessDown' })).toBe(true);
    expect(shouldBlockLockedInput({})).toBe(false);
  });

  it('全屏锁键开启备忘输入白名单时，仅放行安全文字/编辑/IME，仍严格拦截逃逸与系统快捷键', () => {
    // Allowed normal text, CJK, emoji, IME, editing/navigation, and safe text shortcuts
    expect(shouldBlockLockedInput({ key: 'a' }, true)).toBe(false);
    expect(shouldBlockLockedInput({ key: 'A', shift: true }, true)).toBe(false);
    expect(shouldBlockLockedInput({ key: ' ' }, true)).toBe(false);
    expect(shouldBlockLockedInput({ key: '中' }, true)).toBe(false);
    expect(shouldBlockLockedInput({ key: '🎯' }, true)).toBe(false);
    expect(shouldBlockLockedInput({ key: 'Process' }, true)).toBe(false);
    expect(shouldBlockLockedInput({ key: 'Dead' }, true)).toBe(false);
    expect(shouldBlockLockedInput({ key: 'Unidentified', isComposing: true }, true)).toBe(false);
    for (const key of ['Backspace', 'Delete', 'Enter', 'Tab', 'Escape', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End']) {
      expect(shouldBlockLockedInput({ key }, true), key).toBe(false);
    }
    for (const key of ['a', 'c', 'v', 'x', 'z', 'y', 'A', 'C']) {
      expect(shouldBlockLockedInput({ key, control: true }, true), `Ctrl+${key}`).toBe(false);
    }
    expect(shouldBlockLockedInput({ key: 'z', control: true, shift: true }, true)).toBe(false);
    expect(shouldBlockLockedInput({ key: 'Control', control: true }, true)).toBe(false);

    // Strictly blocked escape/window/devtools/system shortcuts
    expect(shouldBlockLockedInput({ key: 'Tab', alt: true }, true)).toBe(true);
    expect(shouldBlockLockedInput({ key: 'F4', alt: true }, true)).toBe(true);
    expect(shouldBlockLockedInput({ key: 'a', alt: true }, true)).toBe(true);
    expect(shouldBlockLockedInput({ key: 'd', meta: true }, true)).toBe(true);
    expect(shouldBlockLockedInput({ key: 'Tab', meta: true }, true)).toBe(true);
    expect(shouldBlockLockedInput({ key: 'F11' }, true)).toBe(true);
    expect(shouldBlockLockedInput({ key: 'F12' }, true)).toBe(true);
    expect(shouldBlockLockedInput({ key: 'F5' }, true)).toBe(true);
    expect(shouldBlockLockedInput({ code: 'F11' }, true)).toBe(true);
    for (const key of ['w', 'q', 'r', 'n', 't', 'k']) {
      expect(shouldBlockLockedInput({ key, control: true }, true), `Ctrl+${key}`).toBe(true);
    }
    for (const key of ['I', 'R', 'W', 'C']) {
      expect(shouldBlockLockedInput({ key, control: true, shift: true }, true), `Ctrl+Shift+${key}`).toBe(true);
    }
    expect(shouldBlockLockedInput({ code: 'BrightnessUp' }, true)).toBe(true);
    expect(shouldBlockLockedInput({ key: 'AudioVolumeUp' }, true)).toBe(true);
  });

  it('setMemoInput 仅在锁定时生效，解锁、退出全屏、reset 或窗口销毁时 Fail-Closed 自动复位', () => {
    const win = fakeWindow();
    const controller = createWindowFullscreen(() => win, () => undefined);

    // Rejected when not locked
    expect(controller.setMemoInput(true)).toBe(false);
    expect(controller.isMemoInputAllowed()).toBe(false);

    // Allowed while locked; non-boolean values fail closed
    expect(controller.setLock(true)).toBe(true);
    expect(controller.setMemoInput('yes')).toBe(false);
    expect(controller.setMemoInput(true)).toBe(true);
    expect(controller.isMemoInputAllowed()).toBe(true);

    // Resets on explicit disable
    expect(controller.setMemoInput(false)).toBe(false);
    expect(controller.isMemoInputAllowed()).toBe(false);

    // Resets on unlock
    expect(controller.setMemoInput(true)).toBe(true);
    controller.setLock(false);
    expect(controller.isMemoInputAllowed()).toBe(false);

    // Resets on set(false)
    expect(controller.setLock(true)).toBe(true);
    expect(controller.setMemoInput(true)).toBe(true);
    controller.set(false);
    expect(controller.isMemoInputAllowed()).toBe(false);

    // Resets on reset()
    expect(controller.setLock(true)).toBe(true);
    expect(controller.setMemoInput(true)).toBe(true);
    controller.reset();
    expect(controller.isMemoInputAllowed()).toBe(false);

    // Fails closed when window is destroyed
    const destroyed = fakeWindow({ destroyed: true });
    const gone = createWindowFullscreen(() => destroyed, () => undefined);
    expect(gone.setMemoInput(true)).toBe(false);
    expect(gone.isMemoInputAllowed()).toBe(false);
  });
});

it('only releases acquired media keys, once per lock', () => {
  const win = fakeWindow();
  const shortcuts = {
    register: vi.fn((key: string) => key !== 'VolumeDown'),
    unregister: vi.fn(),
  };
  const windowState = createWindowFullscreen(() => win, () => undefined, shortcuts);
  windowState.setLock(true);
  windowState.setLock(true);
  expect(shortcuts.register).toHaveBeenCalledTimes(7);
  windowState.reset();
  windowState.setLock(false);
  expect(shortcuts.unregister).toHaveBeenCalledWith('VolumeUp');
  expect(shortcuts.unregister).not.toHaveBeenCalledWith('VolumeDown');
  expect(shortcuts.unregister).toHaveBeenCalledTimes(6);
});

it('releases system DND exactly once per lock on unlock or teardown', () => {
  const release = vi.fn();
  const win = fakeWindow();
  const controller = createWindowFullscreen(() => win, () => undefined, undefined, release);
  controller.set(true);
  controller.setLock(false);
  expect(release).not.toHaveBeenCalled();
  controller.setLock(true);
  controller.setLock(false);
  controller.setLock(false);
  expect(release).toHaveBeenCalledOnce();
  controller.setLock(true);
  controller.reset();
  expect(release).toHaveBeenCalledTimes(2);
});

it('masks native window before setFullScreen, reapplies after, and releases on error', () => {
  const order: string[] = [];
  const win = fakeWindow();
  win.setFullScreen.mockImplementation((enabled: boolean) => {
    order.push(`setFullScreen:${enabled}`);
  });
  const maskTransition = vi.fn((_w: BrowserWindow, next: boolean) => {
    order.push(`mask:${next}`);
    return {
      reapply: () => order.push(`reapply:${next}`),
      release: () => order.push(`release:${next}`),
    };
  });
  const controller = createWindowFullscreen(() => win, () => undefined, undefined, undefined, maskTransition);

  expect(controller.set(true)).toBe(true);
  expect(controller.set(true)).toBe(true); // no-op should not re-mask
  expect(controller.set(false)).toBe(false);
  expect(order).toEqual([
    'mask:true',
    'setFullScreen:true',
    'reapply:true',
    'mask:false',
    'setFullScreen:false',
    'reapply:false',
  ]);

  const failWin = fakeWindow({ fail: true });
  const failOrder: string[] = [];
  const failController = createWindowFullscreen(() => failWin, () => undefined, undefined, undefined, (_w, next) => {
    failOrder.push(`mask:${next}`);
    return {
      reapply: () => failOrder.push(`reapply:${next}`),
      release: () => failOrder.push(`release:${next}`),
    };
  });
  expect(failController.set(true)).toBe(false);
  expect(failOrder).toEqual(['mask:true', 'release:true']);
});
