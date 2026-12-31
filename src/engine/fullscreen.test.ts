import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  confirmAppFullscreenPaint,
  enterAppFullscreen,
  exitAppFullscreen,
  setZenDnd,
  setZenMemoInput,
  setZenWindowLock,
  shouldBlockLockedMemoKey,
  waitForFullscreenViewport,
} from './fullscreen';

afterEach(() => {
  vi.useRealTimers();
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

  it('waitForFullscreenViewport 忽略尺寸未变时的全屏信号，在 resize 后等待两帧绘制完成，支持取消与超时兜底', async () => {
    vi.useFakeTimers();
    const listeners = new Map<string, Set<() => void>>();
    const fsListeners = new Set<(active: boolean) => void>();
    const rafQueue: Array<() => void> = [];
    const stepRaf = () => {
      const batch = rafQueue.splice(0, rafQueue.length);
      batch.forEach(cb => cb());
    };
    const confirmFullscreenPaint = vi.fn(async () => {});
    const win = {
      innerWidth: 1180,
      innerHeight: 780,
      vigilDesktop: {
        onFullScreenChange: vi.fn((cb: (active: boolean) => void) => {
          fsListeners.add(cb);
          return () => fsListeners.delete(cb);
        }),
        confirmFullscreenPaint,
      },
      addEventListener: vi.fn((type: string, cb: () => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(cb);
      }),
      removeEventListener: vi.fn((type: string, cb: () => void) => {
        listeners.get(type)?.delete(cb);
      }),
      requestAnimationFrame: vi.fn((cb: () => void) => {
        rafQueue.push(cb);
        return rafQueue.length;
      }),
      cancelAnimationFrame: vi.fn(() => {
        rafQueue.length = 0;
      }),
    };
    vi.stubGlobal('window', win);
    vi.stubGlobal('document', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });

    // 1. Premature onFullScreenChange before viewport actually resizes must NOT settle early.
    const onReady = vi.fn();
    waitForFullscreenViewport(onReady, { prevWidth: 1180, prevHeight: 780, timeoutMs: 200 });
    fsListeners.forEach(cb => cb(true));
    stepRaf();
    stepRaf();
    expect(onReady).not.toHaveBeenCalled();

    // Once resize updates dimensions, wait 2 animation frames before settling.
    win.innerWidth = 1920;
    win.innerHeight = 1080;
    listeners.get('resize')?.forEach(cb => cb());
    expect(onReady).not.toHaveBeenCalled();
    stepRaf();
    expect(onReady).not.toHaveBeenCalled();
    stepRaf();
    expect(onReady).toHaveBeenCalledOnce();

    // 2. Falls back to timeout when viewport size does not change.
    const onTimeout = vi.fn();
    waitForFullscreenViewport(onTimeout, { prevWidth: 1920, prevHeight: 1080, timeoutMs: 120 });
    vi.advanceTimersByTime(120);
    expect(onTimeout).not.toHaveBeenCalled();
    stepRaf();
    expect(onTimeout).not.toHaveBeenCalled();
    stepRaf();
    expect(onTimeout).toHaveBeenCalledOnce();

    // 3. Cancel prevents firing and cleans up listeners/timers.
    const onCancelled = vi.fn();
    const cancel = waitForFullscreenViewport(onCancelled, { prevWidth: 1920, prevHeight: 1080, timeoutMs: 120 });
    cancel();
    vi.advanceTimersByTime(200);
    stepRaf();
    stepRaf();
    expect(onCancelled).not.toHaveBeenCalled();

    // 4. confirmAppFullscreenPaint invokes desktop IPC safely.
    await confirmAppFullscreenPaint();
    expect(confirmFullscreenPaint).toHaveBeenCalledOnce();
  });

  it('桌面端进出全屏先将文档淡出到透明并等待两帧再调用 setFullScreen，锁定也等待淡出完成', async () => {
    const order: string[] = [];
    const animations: Array<{
      keyframes: unknown;
      onfinish: (() => void) | null;
      oncancel: (() => void) | null;
      cancel: ReturnType<typeof vi.fn>;
      finish: ReturnType<typeof vi.fn>;
    }> = [];
    const animate = vi.fn((keyframes: unknown) => {
      const anim = {
        keyframes,
        onfinish: null as (() => void) | null,
        oncancel: null as (() => void) | null,
        cancel: vi.fn(),
        finish: vi.fn(() => { anim.onfinish?.(); }),
      };
      animations.push(anim);
      order.push(`animate:${JSON.stringify(keyframes)}`);
      return anim;
    });
    const setFullScreen = vi.fn(async (enabled: boolean) => {
      order.push(`setFullScreen:${enabled}`);
      return enabled;
    });
    const setZenLock = vi.fn(async (locked: boolean) => {
      order.push(`setZenLock:${locked}`);
      return locked;
    });
    const confirmFullscreenPaint = vi.fn(async () => {
      order.push('confirmFullscreenPaint');
    });
    const rafQueue: Array<() => void> = [];
    const stepRaf = () => {
      const batch = rafQueue.splice(0, rafQueue.length);
      batch.forEach(cb => cb());
    };

    vi.stubGlobal('window', {
      vigilDesktop: { setFullScreen, setZenLock, confirmFullscreenPaint },
      getComputedStyle: () => ({ opacity: '1' }),
      matchMedia: () => ({ matches: false }),
      requestAnimationFrame: vi.fn((cb: () => void) => {
        rafQueue.push(cb);
        return rafQueue.length;
      }),
    });
    vi.stubGlobal('document', { body: { animate } });

    const enterP = enterAppFullscreen();
    const lockP = setZenWindowLock(true);
    // Neither setFullScreen nor setZenLock should fire before fade-out + 2 rAFs complete.
    expect(setFullScreen).not.toHaveBeenCalled();
    expect(setZenLock).not.toHaveBeenCalled();

    animations[0].onfinish?.();
    await Promise.resolve();
    expect(setFullScreen).not.toHaveBeenCalled();
    stepRaf();
    await Promise.resolve();
    expect(setFullScreen).not.toHaveBeenCalled();
    stepRaf();

    await expect(enterP).resolves.toBe('native');
    await expect(lockP).resolves.toBe('native');
    expect(order[0]).toContain('"opacity":0');
    expect(order[1]).toBe('setFullScreen:true');
    expect(order[2]).toBe('setZenLock:true');

    await confirmAppFullscreenPaint();
    expect(order[3]).toBe('confirmFullscreenPaint');
    expect(order[4]).toContain('"opacity":1');
    animations[1].onfinish?.();
    expect(animations[1].cancel).toHaveBeenCalledOnce();
  });

  it('全屏锁键备忘输入开关在桌面端透传 IPC，在浏览器预览或异常时安全返回 false', async () => {
    const setZenMemoInputApi = vi.fn(async (allowed: boolean) => allowed);
    vi.stubGlobal('window', { vigilDesktop: { setZenMemoInput: setZenMemoInputApi } });
    await expect(setZenMemoInput(true)).resolves.toBe(true);
    expect(setZenMemoInputApi).toHaveBeenCalledWith(true);
    await expect(setZenMemoInput(false)).resolves.toBe(false);
    expect(setZenMemoInputApi).toHaveBeenLastCalledWith(false);

    vi.stubGlobal('window', { vigilDesktop: { setZenMemoInput: vi.fn(async () => { throw new Error('ipc failed'); }) } });
    await expect(setZenMemoInput(true)).resolves.toBe(false);

    vi.stubGlobal('window', {});
    await expect(setZenMemoInput(true)).resolves.toBe(false);
  });

  it('前端锁键备忘按键放行仅允许备忘区域内的安全键，阻断外部目标与逃逸快捷键', () => {
    const inMemoTarget = { closest: (sel: string) => sel.includes('.focus-memo') } as unknown as EventTarget;
    const inPanelTarget = { closest: (sel: string) => sel.includes('.memo-panel') } as unknown as EventTarget;
    const outsideTarget = { closest: () => null } as unknown as EventTarget;
    const key = (overrides: Partial<Parameters<typeof shouldBlockLockedMemoKey>[0]> = {}) => ({
      key: 'a',
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      target: inMemoTarget,
      ...overrides,
    });

    // Allowed inside .focus-memo and .memo-panel
    expect(shouldBlockLockedMemoKey(key({ key: 'a' }))).toBe(false);
    expect(shouldBlockLockedMemoKey(key({ key: 'Escape' }))).toBe(false);
    expect(shouldBlockLockedMemoKey(key({ key: 'Enter', target: inPanelTarget }))).toBe(false);
    expect(shouldBlockLockedMemoKey(key({ key: 'c', ctrlKey: true }))).toBe(false);
    expect(shouldBlockLockedMemoKey(key({ key: 'v', ctrlKey: true }))).toBe(false);
    expect(shouldBlockLockedMemoKey(key({ key: 'z', ctrlKey: true, shiftKey: true }))).toBe(false);

    // Blocked outside memo UI
    expect(shouldBlockLockedMemoKey(key({ key: 'a', target: outsideTarget }))).toBe(true);
    expect(shouldBlockLockedMemoKey(key({ key: 'Escape', target: outsideTarget }))).toBe(true);
    expect(shouldBlockLockedMemoKey(key({ key: 'a', target: null }))).toBe(true);

    // Blocked escape/system/devtools shortcuts even inside memo UI
    expect(shouldBlockLockedMemoKey(key({ key: 'Tab', altKey: true }))).toBe(true);
    expect(shouldBlockLockedMemoKey(key({ key: 'd', metaKey: true }))).toBe(true);
    expect(shouldBlockLockedMemoKey(key({ key: 'F11' }))).toBe(true);
    expect(shouldBlockLockedMemoKey(key({ key: 'F12' }))).toBe(true);
    for (const k of ['w', 'q', 'r', 'n', 't']) {
      expect(shouldBlockLockedMemoKey(key({ key: k, ctrlKey: true })), `Ctrl+${k}`).toBe(true);
    }
    expect(shouldBlockLockedMemoKey(key({ key: 'I', ctrlKey: true, shiftKey: true }))).toBe(true);
    expect(shouldBlockLockedMemoKey(key({ key: 'R', ctrlKey: true, shiftKey: true }))).toBe(true);
  });
});
