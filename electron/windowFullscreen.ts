import type { BrowserWindow } from 'electron';

export interface LockedInputEvent {
  key?: string;
  code?: string;
  alt?: boolean;
  control?: boolean;
  meta?: boolean;
  shift?: boolean;
  isComposing?: boolean;
}

const MEMO_ALLOWED_KEYS = new Set([
  'Backspace', 'Delete', 'Enter', 'Tab', 'Escape',
  'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown',
  'Home', 'End', 'PageUp', 'PageDown',
  'Shift', 'CapsLock',
]);
const MEMO_CTRL_KEYS = new Set(['a', 'c', 'v', 'x', 'z', 'y']);
const MEMO_CTRL_NAV_KEYS = new Set([
  'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'Backspace', 'Delete',
]);
const MEMO_CTRL_SHIFT_NAV_KEYS = new Set([
  'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End',
]);

export function shouldBlockLockedInput(input: LockedInputEvent, allowMemoInput = false): boolean {
  const hasInput = Boolean(input.key || input.code || input.alt || input.control || input.meta);
  if (!hasInput) return false;
  if (!allowMemoInput) return true;

  if (input.alt || input.meta) return true;
  const key = input.key ?? '';
  const code = input.code ?? '';
  if (/^F\d+$/i.test(key) || /^F\d+$/i.test(code)) return true;

  if (input.control) {
    if (key === 'Control') return false;
    const lower = key.toLowerCase();
    if (input.shift) {
      return !(lower === 'z' || MEMO_CTRL_SHIFT_NAV_KEYS.has(key));
    }
    return !(MEMO_CTRL_KEYS.has(lower) || MEMO_CTRL_NAV_KEYS.has(key));
  }

  if (input.isComposing || key === 'Process' || key === 'Dead') return false;
  if (MEMO_ALLOWED_KEYS.has(key)) return false;

  const chars = Array.from(key);
  if (chars.length === 1) {
    const cp = chars[0].codePointAt(0) ?? 0;
    if (cp >= 0x20 && cp !== 0x7f) return false;
  }
  return true;
}

export interface FullscreenTransitionMask {
  reapply?: () => void;
  release?: () => void;
}

export function createWindowFullscreen(
  getWindow: () => BrowserWindow | null,
  suspendBlurHide: () => (() => void) | undefined,
  shortcuts?: Pick<Electron.GlobalShortcut, 'register' | 'unregister'>,
  onUnlock?: () => void,
  maskTransition?: (win: BrowserWindow, next: boolean) => FullscreenTransitionMask | undefined,
) {
  const claimed = new Set<string>();
  let wanted = false;
  let locked = false;
  let memoInputAllowed = false;
  let lockBlurResume: (() => void) | undefined;
  let leaveTimer: ReturnType<typeof setTimeout> | undefined;
  function cancelLeave() {
    clearTimeout(leaveTimer);
    leaveTimer = undefined;
  }
  let refocusTimer: ReturnType<typeof setTimeout> | undefined;

  function clearRefocusTimer(): void {
    if (refocusTimer) {
      clearTimeout(refocusTimer);
      refocusTimer = undefined;
    }
  }

  function releaseLock(): void {
    memoInputAllowed = false;
    clearRefocusTimer();
    const resume = lockBlurResume;
    lockBlurResume = undefined;
    resume?.();
    if (!locked) return;
    locked = false;
    onUnlock?.();
    for (const key of claimed) {
      try { shortcuts?.unregister(key); } catch { /* app teardown */ }
    }
    claimed.clear();
    const win = getWindow();
    if (win && !win.isDestroyed()) {
      try {
        win.setAlwaysOnTop?.(false);
      } catch {
        // Ignore window teardown races.
      }
      try {
        win.setMinimizable?.(true);
      } catch {
        // Ignore window teardown races.
      }
      try {
        win.setClosable?.(true);
      } catch {
        // Ignore window teardown races.
      }
    }
  }

  function set(enabled: unknown): boolean {
    const win = getWindow();
    if (!win || win.isDestroyed()) return false;
    const next = enabled === true;
    if (!next) {
      cancelLeave();
      memoInputAllowed = false;
    }
    if (!next && locked) releaseLock();
    if (wanted === next) return next;
    // Electron reports isFullScreen() as false for transparent frameless windows on
    // Windows even while they cover the display, so track the requested state here.
    const previous = wanted;
    wanted = next;
    // Frameless transparent windows can emit a transient blur during the fullscreen switch.
    const resume = suspendBlurHide();
    const mask = maskTransition?.(win, next);
    try {
      win.setFullScreen(next);
      mask?.reapply?.();
    } catch {
      wanted = previous;
      mask?.release?.();
      resume?.();
      return previous;
    }
    if (resume) setTimeout(resume, 600);
    return next;
  }

  function setLock(enabled: unknown): boolean {
    const next = enabled === true;
    if (!next) {
      releaseLock();
      return false;
    }
    const win = getWindow();
    if (!win || win.isDestroyed()) return false;
    if (!set(true)) return false;
    if (locked) return true;
    cancelLeave();
    locked = true;
    lockBlurResume = suspendBlurHide();
    try {
      win.setAlwaysOnTop?.(true, 'screen-saver');
      win.setMinimizable?.(false);
      win.setClosable?.(false);
      win.focus?.();
      // Only release accelerators we successfully acquired for this lock.
      for (const key of ['VolumeUp', 'VolumeDown', 'VolumeMute', 'MediaPlayPause',
        'MediaNextTrack', 'MediaPreviousTrack', 'MediaStop']) {
        try {
          if (shortcuts?.register(key, () => {})) claimed.add(key);
        } catch { /* OS-reserved or unavailable accelerator */ }
      }
    } catch {
      releaseLock();
      return false;
    }
    return true;
  }

  function setMemoInput(enabled: unknown): boolean {
    const win = getWindow();
    if (!locked || !win || win.isDestroyed()) {
      memoInputAllowed = false;
      return false;
    }
    memoInputAllowed = enabled === true;
    return memoInputAllowed;
  }

  return {
    cancelLeave,
    reset(): void {
      cancelLeave();
      memoInputAllowed = false;
      releaseLock();
      wanted = false;
    },
    sync(active: boolean): void {
      if (!active) cancelLeave();
      wanted = active;
      if (!active && locked) {
        const win = getWindow();
        if (!win || win.isDestroyed()) releaseLock();
      } else if (!active && !locked) {
        memoInputAllowed = false;
      }
    },
    isActive(): boolean {
      return wanted;
    },
    isLocked(): boolean {
      return locked;
    },
    isMemoInputAllowed(): boolean {
      return locked && memoInputAllowed;
    },
    set,
    setLock,
    setMemoInput,
    onBlur(onLeave?: (win: BrowserWindow) => void): void {
      if (!locked) {
        const win = getWindow();
        // A native picker takes focus and disables its owner. Ignore that blur
        // even if the picker closes before the delayed focus check.
        if (!wanted || leaveTimer || !onLeave || !win || win.isDestroyed() || !win.isEnabled()) return;
        leaveTimer = setTimeout(() => {
          leaveTimer = undefined;
          if (win !== getWindow() || win.isDestroyed() || !wanted || locked) return;
          if (!win.isEnabled() || win.isFocused()) return;
          onLeave(win);
        }, 150);
        return;
      }
      if (refocusTimer) return;
      refocusTimer = setTimeout(() => {
        refocusTimer = undefined;
        if (!locked) return;
        const win = getWindow();
        if (!win || win.isDestroyed() || !win.isVisible() || !win.isEnabled()) return;
        try {
          win.show?.();
          win.moveTop?.();
          win.focus?.();
        } catch {
          // Ignore focus races when OS modal takes over.
        }
      }, 60);
    },
  };
}
