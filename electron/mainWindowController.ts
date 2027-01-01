import type { BrowserWindow } from 'electron';
import { computeBallVector, finishFold, hideToLauncher, minimizeWithFallback } from './launcherLayout';
import { focusMainWindow } from './windowActivation';

export type WindowMaskReason = 'fold' | 'fullscreen';

export interface MainWindowLauncherLike {
  enabled: boolean;
  canAutoHide(): boolean | undefined;
  beginFolding(): void;
  beginOpening(): void;
  finishOpening(): void;
  pulse(kind: 'absorb'): void;
  getBallBounds(): Electron.Rectangle | null;
}

export interface FullscreenMaskHandle {
  reapply: () => void;
  release: () => void;
}

export interface MainWindowControllerOptions {
  getLauncher: () => MainWindowLauncherLike | undefined;
  platform?: NodeJS.Platform;
  focusWindow?: (win: BrowserWindow) => void;
}

/**
 * Consolidates main-window mouse pass-through, Win32 stale-frame/fullscreen shape masking,
 * and fold-to-ball / reveal transition state that previously lived as module globals in main.ts.
 */
export class MainWindowController {
  private readonly getLauncher: () => MainWindowLauncherLike | undefined;
  private readonly platform: NodeJS.Platform;
  private readonly focusWindow: (win: BrowserWindow) => void;

  private passingMouse = false;
  private maskedWindow: BrowserWindow | undefined;
  private readonly activeMaskReasons = new Set<WindowMaskReason>();
  private revealTimer: NodeJS.Timeout | undefined;
  private fullscreenRevealTimer: NodeJS.Timeout | undefined;
  private fullscreenMaskSeq = 0;

  private foldSequence = 0;
  private pendingFade: { id: number; finish: () => void } | undefined;
  private foldTimer: NodeJS.Timeout | null = null;
  private cancelMinimize: (() => void) | undefined;

  constructor(opts: MainWindowControllerOptions) {
    this.getLauncher = opts.getLauncher;
    this.platform = opts.platform ?? process.platform;
    this.focusWindow = opts.focusWindow ?? focusMainWindow;
  }

  public resetPassThrough(): void {
    this.passingMouse = false;
  }

  // On a software-composited Windows window even a redundant reset can remove
  // WS_EX_LAYERED until the next paint. Never change it in the show path.
  public setPassThrough(win: BrowserWindow, pass: boolean): void {
    if (this.passingMouse === pass || win.isDestroyed() || (pass && !win.isVisible())) return;
    win.setIgnoreMouseEvents(pass, { forward: true });
    this.passingMouse = pass;
  }

  private applyWindowMaskShape(win: BrowserWindow): void {
    if (!win.isDestroyed()) win.setShape([{ x: 0, y: 0, width: 1, height: 1 }]);
  }

  // An occluded HWND or a layered fullscreen resize can retain a stale desktop bitmap
  // from the previous bounds/opacity. Keep it out of view until a fresh frame lands.
  public maskWindow(win: BrowserWindow, reason: WindowMaskReason): void {
    if (this.maskedWindow && this.maskedWindow !== win) {
      this.activeMaskReasons.clear();
      clearTimeout(this.revealTimer);
      clearTimeout(this.fullscreenRevealTimer);
    }
    if (reason === 'fold') clearTimeout(this.revealTimer);
    else clearTimeout(this.fullscreenRevealTimer);
    this.maskedWindow = win;
    this.activeMaskReasons.add(reason);
    this.applyWindowMaskShape(win);
  }

  public unmaskWindow(win: BrowserWindow, reason: WindowMaskReason): void {
    if (this.maskedWindow !== win) return;
    if (reason === 'fold') clearTimeout(this.revealTimer);
    else clearTimeout(this.fullscreenRevealTimer);
    this.activeMaskReasons.delete(reason);
    if (this.activeMaskReasons.size > 0) return;
    this.maskedWindow = undefined;
    if (!win.isDestroyed()) win.setShape([]);
  }

  public clearMasks(win: BrowserWindow): void {
    if (this.maskedWindow !== win) return;
    clearTimeout(this.revealTimer);
    clearTimeout(this.fullscreenRevealTimer);
    this.activeMaskReasons.clear();
    this.maskedWindow = undefined;
    if (!win.isDestroyed()) win.setShape([]);
  }

  public maskStaleFrame(win: BrowserWindow): void {
    this.maskWindow(win, 'fold');
  }

  public reveal(win: BrowserWindow): void {
    this.unmaskWindow(win, 'fold');
  }

  public maskFullscreenTransition(win: BrowserWindow): FullscreenMaskHandle | undefined {
    if (this.platform !== 'win32' || win.isDestroyed() || !win.isVisible() || win.isMinimized()) {
      return undefined;
    }
    const seq = ++this.fullscreenMaskSeq;
    this.maskWindow(win, 'fullscreen');
    this.fullscreenRevealTimer = setTimeout(() => {
      if (seq === this.fullscreenMaskSeq) this.unmaskWindow(win, 'fullscreen');
    }, 450);
    return {
      reapply: () => {
        if (seq === this.fullscreenMaskSeq && this.maskedWindow === win && this.activeMaskReasons.has('fullscreen')) {
          this.applyWindowMaskShape(win);
        }
      },
      release: () => {
        if (seq === this.fullscreenMaskSeq) this.unmaskWindow(win, 'fullscreen');
      },
    };
  }

  public cancelPendingFold(): void {
    this.pendingFade = undefined;
    this.cancelMinimize?.();
    this.cancelMinimize = undefined;
    if (this.foldTimer) {
      clearTimeout(this.foldTimer);
      this.foldTimer = null;
    }
  }

  public foldToBall(win: BrowserWindow | null, reason: 'minimize' | 'close' | 'blur'): void {
    if (!win || win.isDestroyed()) return;
    if (!win.isVisible() || win.isMinimized()) return;
    if (this.foldTimer) return;

    const launcher = this.getLauncher();
    // Keep the final transparent frame until show, including across renderer throttling.
    if (this.platform === 'win32' && launcher?.enabled) {
      const id = ++this.foldSequence;
      const finish = () => {
        if (this.pendingFade?.id !== id) return;
        this.cancelPendingFold();
        if (win.isDestroyed() || !win.isVisible()) return;
        // Focus can return or a native picker can take ownership during the fade.
        if (reason === 'blur' && (win.isFocused() || !this.getLauncher()?.canAutoHide())) {
          this.getLauncher()?.beginOpening();
          win.webContents.send('vigil:window-fade', null, ++this.foldSequence);
          return;
        }
        this.maskStaleFrame(win);
        win.hide();
        this.getLauncher()?.pulse('absorb');
      };
      this.pendingFade = { id, finish };
      this.foldTimer = setTimeout(finish, 450);
      launcher.beginFolding();
      win.webContents.send('vigil:window-fade', id);
      return;
    }

    if (this.platform === 'win32' && reason !== 'minimize') {
      if (hideToLauncher(win, reason)) launcher?.pulse('absorb');
      return;
    }
    this.setPassThrough(win, false);

    const ballBounds = launcher?.enabled ? launcher.getBallBounds() : null;
    if (ballBounds) {
      const vec = computeBallVector(win.getBounds(), ballBounds);
      try {
        win.webContents.send('vigil:orb-transition', { phase: 'fold', ...vec });
      } catch {
        // ignore if webContents not ready
      }
      this.foldTimer = setTimeout(() => {
        this.foldTimer = null;
        if (win.isDestroyed()) return;
        if (finishFold(reason, win.isFocused()) === 'emerge' || (reason === 'blur' && !this.getLauncher()?.canAutoHide())) {
          win.webContents.send('vigil:orb-transition', { phase: 'emerge', ...vec });
          return;
        }
        win.hide();
        this.getLauncher()?.pulse('absorb');
      }, 110);
      return;
    }

    if (reason === 'minimize') {
      this.cancelMinimize?.();
      this.cancelMinimize = minimizeWithFallback(win);
    } else {
      win.hide();
    }
  }

  public beginReveal(win: BrowserWindow): void {
    this.getLauncher()?.beginOpening();
    const masked = this.maskedWindow === win && this.activeMaskReasons.has('fold');
    if (masked) {
      clearTimeout(this.revealTimer);
      this.revealTimer = setTimeout(() => this.reveal(win), 600);
    }
    win.webContents.send('vigil:window-fade', null, ++this.foldSequence, masked);
  }

  public showAndFocus(win: BrowserWindow, created: boolean): void {
    const interruptedFold = !!this.foldTimer;
    this.cancelPendingFold();
    const wasHidden = created || !win.isVisible() || win.isMinimized();
    if (win.isMinimized()) win.restore();
    const launcher = this.getLauncher();
    const ballBounds = launcher?.enabled ? launcher.getBallBounds() : null;
    if (this.platform !== 'win32' && (wasHidden || interruptedFold) && ballBounds && !win.webContents.isLoadingMainFrame()) {
      const vec = computeBallVector(win.getBounds(), ballBounds);
      win.webContents.send('vigil:orb-transition', { phase: 'emerge', ...vec });
    }
    if (this.platform === 'win32' && interruptedFold && !wasHidden) {
      // A fast ball click can bring an occluded window forward before hide().
      // Mask before activation, and avoid show() emitting a second fade request.
      if (!win.isFocused()) this.maskStaleFrame(win);
      this.beginReveal(win);
    } else {
      win.show();
    }
    this.focusWindow(win);
  }

  public handleWindowPainted(win: BrowserWindow | null, id: number): void {
    if (id === this.foldSequence && win?.isVisible()) this.reveal(win);
  }

  public handleWindowVisible(id: number): void {
    if (id === this.foldSequence) this.getLauncher()?.finishOpening();
  }

  public handleWindowFaded(id: number): void {
    if (this.pendingFade && this.pendingFade.id === id) this.pendingFade.finish();
  }
}
