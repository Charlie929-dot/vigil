import type { BrowserWindow } from 'electron';

export interface LockedInputEvent {
  key?: string;
  alt?: boolean;
  control?: boolean;
  meta?: boolean;
}

export function shouldBlockLockedInput(input: LockedInputEvent): boolean {
  const key = (input.key || '').toLowerCase();
  if (key === 'f11') return true;
  if (input.alt && (key === 'f4' || key === 'tab' || key === 'escape' || key === 'arrowleft' || key === 'arrowright')) {
    return true;
  }
  if (input.control && (key === 'w' || key === 'tab' || key === 'f4')) {
    return true;
  }
  if (input.meta && key === 'tab') {
    return true;
  }
  return false;
}

export function createWindowFullscreen(
  getWindow: () => BrowserWindow | null,
  suspendBlurHide: () => (() => void) | undefined,
) {
  let wanted = false;
  let locked = false;
  let lockBlurResume: (() => void) | undefined;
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
    }
  }

  function set(enabled: unknown): boolean {
    const win = getWindow();
    if (!win || win.isDestroyed()) return false;
    const next = enabled === true;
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
    locked = true;
    lockBlurResume = suspendBlurHide();
    try {
      win.setAlwaysOnTop?.(true, 'screen-saver');
      win.setMinimizable?.(false);
      win.focus?.();
    } catch {
      releaseLock();
      return false;
    }
    return true;
  }

  return {
    reset(): void {
      releaseLock();
      wanted = false;
    },
    sync(active: boolean): void {
      wanted = active;
      if (!active && locked) {
        const win = getWindow();
        if (!win || win.isDestroyed()) releaseLock();
      }
    },
    isLocked(): boolean {
      return locked;
    },
    set,
    setLock,
    onBlur(): void {
      if (!locked || refocusTimer) return;
      refocusTimer = setTimeout(() => {
        refocusTimer = undefined;
        if (!locked) return;
        const win = getWindow();
        if (!win || win.isDestroyed() || !win.isVisible()) return;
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
