import { inTour } from './tourFrame';

export type ZenFullscreenState = 'native' | 'simulated' | 'window';
export type ZenFullscreenStatus = ZenFullscreenState | 'idle' | 'pending';

// Desktop takes the native window fullscreen; browsers fall back to the Fullscreen API.
export async function enterAppFullscreen(): Promise<ZenFullscreenState> {
  if (typeof window === 'undefined') return 'window';
  if (inTour) return 'simulated';
  const desktop = window.vigilDesktop;
  if (desktop?.setFullScreen) {
    try {
      return (await desktop.setFullScreen(true)) ? 'native' : 'window';
    } catch {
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
    try {
      await desktop.setFullScreen(false);
    } catch {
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

// Desktop locks the native window on top and blocks window-switch/close shortcuts;
// browser preview enforces in-app lock only.
export async function setZenWindowLock(locked: boolean): Promise<'native' | 'in-app'> {
  if (typeof window === 'undefined' || inTour) return 'in-app';
  const desktop = window.vigilDesktop;
  if (desktop?.setZenLock) {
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
