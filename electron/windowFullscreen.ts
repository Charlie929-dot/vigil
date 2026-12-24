import type { BrowserWindow } from 'electron';

export function createWindowFullscreen(
  getWindow: () => BrowserWindow | null,
  suspendBlurHide: () => (() => void) | undefined,
) {
  let wanted = false;
  return {
    reset(): void {
      wanted = false;
    },
    sync(active: boolean): void {
      wanted = active;
    },
    set(enabled: unknown): boolean {
      const win = getWindow();
      if (!win || win.isDestroyed()) return false;
      const next = enabled === true;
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
    },
  };
}
