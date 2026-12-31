import { inTour } from './tourFrame';

export type ZenFullscreenState = 'native' | 'simulated' | 'window';
export type ZenFullscreenStatus = ZenFullscreenState | 'idle' | 'pending';

const DESKTOP_FADE_OUT_MS = 85;
const DESKTOP_FADE_IN_MS = 140;
const DESKTOP_FADE_SAFETY_MS = 650;

let desktopFadeAnim: Animation | undefined;
let desktopFadeSeq = 0;
let desktopFadeOutPromise: Promise<void> | null = null;
let desktopFadeSafetyTimer: ReturnType<typeof setTimeout> | undefined;

function prefersReducedMotion(): boolean {
  try {
    return typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

function waitAnimationFrames(count: number): Promise<void> {
  if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const step = (remaining: number) => {
      window.requestAnimationFrame(() => {
        if (remaining > 1) step(remaining - 1);
        else resolve();
      });
    };
    step(Math.max(1, count));
  });
}

function clearDesktopFadeSafety(): void {
  if (desktopFadeSafetyTimer !== undefined) {
    clearTimeout(desktopFadeSafetyTimer);
    desktopFadeSafetyTimer = undefined;
  }
}

function resetDesktopFadeImmediate(): void {
  clearDesktopFadeSafety();
  desktopFadeAnim?.cancel();
  desktopFadeAnim = undefined;
}

/**
 * On Windows transparent layered windows, fade document.body to alpha=0 and commit
 * two frames BEFORE calling native setFullScreen(). That guarantees the HWND backing
 * bitmap is 100% transparent during Win32 SetWindowPos so no cropped/deformed frame
 * can ever appear.
 */
function fadeOutForDesktopFullscreen(): Promise<void> {
  if (typeof document === 'undefined' || !document.body || typeof document.body.animate !== 'function') {
    return Promise.resolve();
  }
  const body = document.body;
  const seq = ++desktopFadeSeq;
  const from = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
    ? (window.getComputedStyle(body).opacity || '1')
    : '1';
  desktopFadeAnim?.cancel();
  const duration = prefersReducedMotion() ? 0 : DESKTOP_FADE_OUT_MS;
  const anim = body.animate([{ opacity: from }, { opacity: 0 }], {
    duration,
    easing: 'ease-out',
    fill: 'both',
  });
  desktopFadeAnim = anim;
  clearDesktopFadeSafety();
  desktopFadeSafetyTimer = setTimeout(() => {
    if (seq === desktopFadeSeq) resetDesktopFadeImmediate();
  }, DESKTOP_FADE_SAFETY_MS);

  const p = new Promise<void>((resolve) => {
    const settle = () => {
      void waitAnimationFrames(2).then(resolve);
    };
    if (duration === 0) {
      anim.finish();
      settle();
      return;
    }
    let done = false;
    const once = () => {
      if (done) return;
      done = true;
      settle();
    };
    anim.onfinish = once;
    anim.oncancel = once;
    // Safety in case an animation stalls in a throttled tab.
    setTimeout(once, duration + 60);
  }).finally(() => {
    if (desktopFadeOutPromise === p) desktopFadeOutPromise = null;
  });
  desktopFadeOutPromise = p;
  return p;
}

function fadeInAfterDesktopFullscreen(): void {
  clearDesktopFadeSafety();
  if (typeof document === 'undefined' || !document.body || typeof document.body.animate !== 'function') {
    resetDesktopFadeImmediate();
    return;
  }
  if (!desktopFadeAnim) return;
  const body = document.body;
  const seq = ++desktopFadeSeq;
  const from = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
    ? (window.getComputedStyle(body).opacity || '0')
    : '0';
  desktopFadeAnim.cancel();
  const duration = prefersReducedMotion() ? 0 : DESKTOP_FADE_IN_MS;
  if (duration === 0) {
    desktopFadeAnim = undefined;
    return;
  }
  const anim = body.animate([{ opacity: from }, { opacity: 1 }], {
    duration,
    easing: 'ease-out',
    fill: 'both',
  });
  desktopFadeAnim = anim;
  anim.onfinish = () => {
    if (seq === desktopFadeSeq && desktopFadeAnim === anim) {
      anim.cancel();
      desktopFadeAnim = undefined;
    }
  };
}

// Desktop takes the native window fullscreen; browsers fall back to the Fullscreen API.
export async function enterAppFullscreen(): Promise<ZenFullscreenState> {
  if (typeof window === 'undefined') return 'window';
  if (inTour) return 'simulated';
  const desktop = window.vigilDesktop;
  if (desktop?.setFullScreen) {
    await fadeOutForDesktopFullscreen();
    try {
      const ok = await desktop.setFullScreen(true);
      if (!ok) fadeInAfterDesktopFullscreen();
      return ok ? 'native' : 'window';
    } catch {
      fadeInAfterDesktopFullscreen();
      return 'window';
    }
  }
  if (typeof document === 'undefined') return 'window';
  if (document.fullscreenElement) return 'native';
  const root = document.documentElement;
  if (!root || typeof root.requestFullscreen !== 'function') return 'window';
  try {
    await root.requestFullscreen({ navigationUI: 'hide' });
    return document.fullscreenElement ? 'native' : 'window';
  } catch {
    return 'window';
  }
}

export async function exitAppFullscreen(): Promise<void> {
  if (typeof window === 'undefined' || inTour) return;
  const desktop = window.vigilDesktop;
  if (desktop?.setFullScreen) {
    await fadeOutForDesktopFullscreen();
    try {
      await desktop.setFullScreen(false);
    } catch {
      fadeInAfterDesktopFullscreen();
      // Leaving zen must still work if the window is already gone.
    }
    return;
  }
  if (typeof document === 'undefined' || !document.fullscreenElement) return;
  if (typeof document.exitFullscreen !== 'function') return;
  try {
    await document.exitFullscreen();
  } catch {
    // The browser may have already left fullscreen.
  }
}

/**
 * Notify the desktop host that the renderer has committed a fresh frame at the
 * post-transition viewport dimensions so any native resize mask can be lifted,
 * then smoothly fade the document back in.
 */
export async function confirmAppFullscreenPaint(): Promise<void> {
  if (typeof window === 'undefined' || inTour) return;
  const desktop = window.vigilDesktop;
  if (desktop?.confirmFullscreenPaint) {
    try {
      await desktop.confirmFullscreenPaint();
    } catch {
      // Main process safety timer will unmask if the window is tearing down.
    }
  }
  fadeInAfterDesktopFullscreen();
}

export interface ViewportWaitOptions {
  /** Maximum time to wait for a native resize/fullscreen signal before settling anyway. */
  timeoutMs?: number;
  /** Viewport dimensions captured before calling enter/exit fullscreen. */
  prevWidth?: number;
  prevHeight?: number;
  /** Number of animation frames to wait after viewport resize so a fresh frame is composited. */
  frames?: number;
}

/**
 * Wait until a native fullscreen transition updates the viewport (or times out),
 * then settle after the requested animation frames so layout is painted at the final size.
 * Returns a cancel function that cleans up any pending listener, timer, or rAF.
 */
export function waitForFullscreenViewport(
  onReady: () => void,
  opts: ViewportWaitOptions = {},
): () => void {
  if (typeof window === 'undefined') {
    onReady();
    return () => {};
  }
  const timeoutMs = opts.timeoutMs ?? 200;
  const prevWidth = opts.prevWidth ?? window.innerWidth;
  const prevHeight = opts.prevHeight ?? window.innerHeight;
  const frames = Math.max(1, opts.frames ?? 2);
  let cancelled = false;
  let settled = false;
  let rafId = 0;
  let timerId: ReturnType<typeof setTimeout> | undefined;
  let desktopUnsub: (() => void) | undefined;

  const hasViewportChanged = () =>
    window.innerWidth !== prevWidth || window.innerHeight !== prevHeight;

  const scheduleFrames = (remaining: number, cb: () => void) => {
    if (typeof window.requestAnimationFrame === 'function') {
      rafId = window.requestAnimationFrame(() => {
        if (cancelled) return;
        if (remaining > 1) scheduleFrames(remaining - 1, cb);
        else cb();
      });
    } else {
      timerId = setTimeout(() => {
        if (!cancelled) cb();
      }, 0);
    }
  };

  const cleanup = () => {
    if (timerId !== undefined) {
      clearTimeout(timerId);
      timerId = undefined;
    }
    if (rafId && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(rafId);
      rafId = 0;
    }
    window.removeEventListener?.('resize', onResize);
    if (typeof document !== 'undefined') {
      document.removeEventListener?.('fullscreenchange', onFullscreenSignal);
    }
    desktopUnsub?.();
    desktopUnsub = undefined;
  };

  const finish = () => {
    if (cancelled || settled) return;
    settled = true;
    cleanup();
    scheduleFrames(frames, () => {
      if (!cancelled) onReady();
    });
  };

  const onResize = () => finish();
  // Electron emits enter/leave-full-screen before the OS finishes resizing the HWND;
  // only settle on fullscreen signals once the renderer viewport has actually changed.
  const onFullscreenSignal = () => {
    if (hasViewportChanged()) finish();
  };

  if (hasViewportChanged()) {
    finish();
  } else {
    window.addEventListener?.('resize', onResize);
    if (typeof document !== 'undefined') {
      document.addEventListener?.('fullscreenchange', onFullscreenSignal);
    }
    desktopUnsub = window.vigilDesktop?.onFullScreenChange?.(onFullscreenSignal);
    timerId = setTimeout(finish, timeoutMs);
  }

  return () => {
    cancelled = true;
    cleanup();
  };
}

// Desktop locks the native window on top and blocks window-switch/close shortcuts;
// browser preview enforces in-app lock only.
export async function setZenWindowLock(locked: boolean): Promise<'native' | 'in-app'> {
  if (typeof window === 'undefined' || inTour) return 'in-app';
  const desktop = window.vigilDesktop;
  if (desktop?.setZenLock) {
    // Wait for any in-flight fullscreen fade-out so lockOnEnter never triggers
    // native setFullScreen(true) while the window bitmap is still opaque.
    if (locked && desktopFadeOutPromise) {
      await desktopFadeOutPromise;
    }
    try {
      const active = await desktop.setZenLock(Boolean(locked));
      return active ? 'native' : 'in-app';
    } catch {
      return 'in-app';
    }
  }
  return 'in-app';
}

// Desktop silences native toast/warning overlays while DND is active without weakening enforcement.
export async function setZenDnd(enabled: boolean, system = false): Promise<boolean> {
  if (typeof window === 'undefined' || inTour) return false;
  const desktop = window.vigilDesktop;
  if (desktop?.setZenDnd) {
    try {
      return Boolean(await desktop.setZenDnd(Boolean(enabled), enabled && system));
    } catch {
      return false;
    }
  }
  return false;
}

// Desktop scoped input allowlist for Focus Memo while fullscreen lock remains active.
export async function setZenMemoInput(allowed: boolean): Promise<boolean> {
  if (typeof window === 'undefined' || inTour) return false;
  const desktop = window.vigilDesktop;
  if (desktop?.setZenMemoInput) {
    try {
      return Boolean(await desktop.setZenMemoInput(Boolean(allowed)));
    } catch {
      return false;
    }
  }
  return false;
}

const LOCKED_MEMO_CTRL_KEYS = new Set(['a', 'c', 'v', 'x', 'z', 'y']);
const LOCKED_MEMO_CTRL_NAV_KEYS = new Set([
  'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'Backspace', 'Delete',
]);
const LOCKED_MEMO_CTRL_SHIFT_NAV_KEYS = new Set([
  'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End',
]);

export interface LockedMemoKeyEvent {
  key: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  target: EventTarget | null;
}

// While fullscreen lock is active and Focus Memo is open, only allow safe keys
// whose target is inside the memo UI; keep blocking escape/system shortcuts and outside targets.
export function shouldBlockLockedMemoKey(e: LockedMemoKeyEvent): boolean {
  if (e.altKey || e.metaKey) return true;
  if (/^F\d+$/i.test(e.key)) return true;
  const target = e.target as { closest?: (selector: string) => unknown } | null;
  if (!target || typeof target.closest !== 'function' || !target.closest('.focus-memo, .memo-panel')) {
    return true;
  }
  if (e.ctrlKey) {
    if (e.key === 'Control') return false;
    const lower = e.key.toLowerCase();
    if (e.shiftKey) {
      return !(lower === 'z' || LOCKED_MEMO_CTRL_SHIFT_NAV_KEYS.has(e.key));
    }
    return !(LOCKED_MEMO_CTRL_KEYS.has(lower) || LOCKED_MEMO_CTRL_NAV_KEYS.has(e.key));
  }
  return false;
}
