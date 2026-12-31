import { afterEach, describe, expect, it, vi } from 'vitest';
import { enterAppFullscreen, exitAppFullscreen, setZenDnd, setZenWindowLock } from './fullscreen';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('沉浸全屏', () => {
  it('桌面端通过预加载接口请求和恢复系统全屏', async () => {
    const setFullScreen = vi.fn(async (enabled: boolean) => enabled);
    vi.stubGlobal('window', { vigilDesktop: { setFullScreen } });
    await expect(enterAppFullscreen()).resolves.toBe('native');
    await exitAppFullscreen();
    expect(setFullScreen).toHaveBeenNthCalledWith(1, true);
    expect(setFullScreen).toHaveBeenNthCalledWith(2, false);
  });

  it('桌面端拒绝全屏时报告仅铺满窗口，不抛出异常', async () => {
    const setFullScreen = vi.fn(async () => false);
    vi.stubGlobal('window', { vigilDesktop: { setFullScreen } });
    await expect(enterAppFullscreen()).resolves.toBe('window');
  });

  it('浏览器预览使用 Fullscreen API，被拒绝时回退到窗口铺满', async () => {
    const requestFullscreen = vi.fn(async () => {});
    const exitFullscreen = vi.fn(async () => {});
    const doc = { documentElement: { requestFullscreen }, fullscreenElement: null as unknown, exitFullscreen };
    requestFullscreen.mockImplementation(async () => {
      doc.fullscreenElement = doc.documentElement;
    });
    vi.stubGlobal('window', {});
    vi.stubGlobal('document', doc);
    await expect(enterAppFullscreen()).resolves.toBe('native');
    await exitAppFullscreen();
    expect(exitFullscreen).toHaveBeenCalledOnce();

    const denied = vi.fn(async () => { throw new Error('denied'); });
    vi.stubGlobal('document', {
      documentElement: { requestFullscreen: denied },
      fullscreenElement: null,
      exitFullscreen: vi.fn(),
    });
    await expect(enterAppFullscreen()).resolves.toBe('window');
  });

  it('全屏锁定与勿扰在桌面端透传 IPC，在浏览器预览安全回退', async () => {
    const setZenLock = vi.fn(async (locked: boolean) => locked);
    const setZenDndApi = vi.fn(async (enabled: boolean) => enabled);
    vi.stubGlobal('window', { vigilDesktop: { setZenLock, setZenDnd: setZenDndApi } });
    await expect(setZenWindowLock(true)).resolves.toBe('native');
    await expect(setZenWindowLock(false)).resolves.toBe('in-app');
    await expect(setZenDnd(true, true)).resolves.toBe(true);
    expect(setZenDndApi).toHaveBeenCalledWith(true, true);
    await setZenDnd(false, true);
    expect(setZenDndApi).toHaveBeenLastCalledWith(false, false);
    await expect(setZenDnd(false)).resolves.toBe(false);

    vi.stubGlobal('window', {});
    await expect(setZenWindowLock(true)).resolves.toBe('in-app');
    await expect(setZenDnd(true)).resolves.toBe(false);
  });
});
