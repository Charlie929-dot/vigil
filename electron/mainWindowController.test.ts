import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MainWindowController, type MainWindowLauncherLike } from './mainWindowController';

function makeFakeWindow(overrides: Record<string, unknown> = {}) {
  let visible = true;
  let minimized = false;
  let focused = true;
  let destroyed = false;
  const shapes: unknown[] = [];
  const sent: Array<[string, ...unknown[]]> = [];
  const ignoreCalls: Array<[boolean, unknown]> = [];
  return {
    shapes,
    sent,
    ignoreCalls,
    setVisible: (v: boolean) => { visible = v; },
    setMinimized: (v: boolean) => { minimized = v; },
    setFocused: (v: boolean) => { focused = v; },
    setDestroyed: (v: boolean) => { destroyed = v; },
    win: {
      isDestroyed: () => destroyed,
      isVisible: () => visible,
      isMinimized: () => minimized,
      isFocused: () => focused,
      setShape: vi.fn((rects: unknown[]) => { shapes.push(rects); }),
      setIgnoreMouseEvents: vi.fn((pass: boolean, opts: unknown) => { ignoreCalls.push([pass, opts]); }),
      hide: vi.fn(() => { visible = false; }),
      show: vi.fn(() => { visible = true; }),
      restore: vi.fn(() => { minimized = false; }),
      getBounds: vi.fn(() => ({ x: 0, y: 0, width: 1000, height: 700 })),
      webContents: {
        isLoadingMainFrame: () => false,
        send: vi.fn((ch: string, ...args: unknown[]) => { sent.push([ch, ...args]); }),
      },
      ...overrides,
    } as any,
  };
}

function makeFakeLauncher(enabled = true): MainWindowLauncherLike {
  return {
    enabled,
    canAutoHide: vi.fn(() => true),
    beginFolding: vi.fn(),
    beginOpening: vi.fn(),
    finishOpening: vi.fn(),
    pulse: vi.fn(),
    getBallBounds: vi.fn(() => ({ x: 10, y: 10, width: 48, height: 48 })),
  };
}

describe('MainWindowController', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('deduplicates pass-through toggles and ignores hidden or destroyed windows', () => {
    const ctrl = new MainWindowController({ getLauncher: () => undefined, platform: 'win32', focusWindow: vi.fn() });
    const fake = makeFakeWindow();

    ctrl.setPassThrough(fake.win, true);
    ctrl.setPassThrough(fake.win, true);
    expect(fake.ignoreCalls).toEqual([[true, { forward: true }]]);

    ctrl.setPassThrough(fake.win, false);
    expect(fake.ignoreCalls).toHaveLength(2);

    fake.setVisible(false);
    ctrl.setPassThrough(fake.win, true);
    expect(fake.ignoreCalls).toHaveLength(2);

    fake.setVisible(true);
    fake.setDestroyed(true);
    ctrl.setPassThrough(fake.win, true);
    expect(fake.ignoreCalls).toHaveLength(2);
  });

  it('keeps window masked until all concurrent mask reasons are released and ignores stale fullscreen handles', () => {
    const ctrl = new MainWindowController({ getLauncher: () => undefined, platform: 'win32', focusWindow: vi.fn() });
    const fake = makeFakeWindow();

    ctrl.maskStaleFrame(fake.win);
    const fs1 = ctrl.maskFullscreenTransition(fake.win);
    const fs2 = ctrl.maskFullscreenTransition(fake.win);
    expect(fs1).toBeTruthy();
    expect(fs2).toBeTruthy();

    // Stale fs1 release must NOT remove the fullscreen reason owned by fs2
    fs1!.release();
    ctrl.reveal(fake.win);
    expect(fake.shapes.at(-1)).toEqual([{ x: 0, y: 0, width: 1, height: 1 }]);

    // Releasing fs2 finally unmasks the window
    fs2!.release();
    expect(fake.shapes.at(-1)).toEqual([]);
  });

  it('clears pending mask timers cleanly on clearMasks', () => {
    const ctrl = new MainWindowController({ getLauncher: () => undefined, platform: 'win32', focusWindow: vi.fn() });
    const fake = makeFakeWindow();

    ctrl.maskFullscreenTransition(fake.win);
    ctrl.clearMasks(fake.win);
    expect(fake.shapes.at(-1)).toEqual([]);

    const countBefore = fake.shapes.length;
    vi.advanceTimersByTime(1000);
    expect(fake.shapes.length).toBe(countBefore);
  });

  it('coordinates win32 fold-to-ball fade, hides on fade ack, and unmasks on painted ack', () => {
    const launcher = makeFakeLauncher(true);
    const focusWindow = vi.fn();
    const ctrl = new MainWindowController({ getLauncher: () => launcher, platform: 'win32', focusWindow });
    const fake = makeFakeWindow();

    ctrl.foldToBall(fake.win, 'minimize');
    expect(launcher.beginFolding).toHaveBeenCalledTimes(1);
    expect(fake.sent[0]?.[0]).toBe('vigil:window-fade');
    const foldId = fake.sent[0]?.[1] as number;

    // Renderer acknowledges fade completion -> hides window & masks stale frame
    ctrl.handleWindowFaded(foldId);
    expect(fake.win.hide).toHaveBeenCalledTimes(1);
    expect(launcher.pulse).toHaveBeenCalledWith('absorb');
    expect(fake.shapes.at(-1)).toEqual([{ x: 0, y: 0, width: 1, height: 1 }]);

    // Window shown again -> beginReveal emits next sequence, painted ack unmasks
    fake.setVisible(true);
    ctrl.beginReveal(fake.win);
    const revealSeq = fake.sent.at(-1)?.[2] as number;
    ctrl.handleWindowPainted(fake.win, revealSeq);
    expect(fake.shapes.at(-1)).toEqual([]);
    ctrl.handleWindowVisible(revealSeq);
    expect(launcher.finishOpening).toHaveBeenCalledTimes(1);
  });
});
