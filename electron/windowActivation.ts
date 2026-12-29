import type { BrowserWindow } from 'electron';

/** Explicit user activation only. Leave modal dialogs and permanent pinning alone. */
export function focusMainWindow(win: BrowserWindow): void {
  if (win.isDestroyed() || !win.isEnabled()) return;
  if (process.platform === 'win32') win.moveTop();
  win.focus();
}
