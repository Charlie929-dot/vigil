import type { BrowserWindow } from 'electron';

export interface LockedInputEvent {
  key?: string;
  code?: string;
  alt?: boolean;
  control?: boolean;
  meta?: boolean;
}

export function shouldBlockLockedInput(input: LockedInputEvent): boolean {
  return Boolean(input.key || input.code || input.alt || input.control || input.meta);
}

export function createWindowFullscreen(
  getWindow: () => BrowserWindow | null,
  suspendBlurHide: () => (() => void) | undefined,
  shortcuts?: Pick<Electron.GlobalShortcut, 'register' | 'unregister'>,
  onUnlock?: () => void,
) {
  const claimed = new Set<string>();
  let wanted = false;
  let locked = false;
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
    if (!next) cancelLeave();
    if (!next && locked) releaseLock();
    if (wanted === next) return next;
    // Electron reports isFullScreen() as false for transparent frameless windows on
    // Windows even while they cover the display, so track the requested state here.
    const previous = wanted;
    wanted = next;
    // Frameless transparent windows can emit a transient blur during the fullscreen switch.
    const resume = suspendBlurHide();
    try {
      win.setFullScreen(next);
    } catch {
      wanted = previous;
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

  return {
    cancelLeave,
    reset(): void {
      cancelLeave();
      releaseLock();
      wanted = false;
    },
    sync(active: boolean): void {
      if (!active) cancelLeave();
      wanted = active;
      if (!active && locked) {
        const win = getWindow();
        if (!win || win.isDestroyed()) releaseLock();
      }
    },
    isActive(): boolean {
      return wanted;
    },
    isLocked(): boolean {
      return locked;
    },
    set,
    setLock,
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
