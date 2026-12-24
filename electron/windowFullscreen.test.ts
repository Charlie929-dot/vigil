import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import { createWindowFullscreen } from './windowFullscreen';

function fakeWindow(overrides: Partial<{ destroyed: boolean; fail: boolean }> = {}) {
  const win = {
    isDestroyed: () => overrides.destroyed === true,
    // Transparent frameless windows report false on Windows even when fullscreen.
    isFullScreen: () => false,
    setFullScreen: vi.fn((enabled: boolean) => {
      if (overrides.fail) throw new Error('fullscreen failed');
      return enabled;
    }),
  };
  return win as unknown as BrowserWindow & { setFullScreen: ReturnType<typeof vi.fn> };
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
});
