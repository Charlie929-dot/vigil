import { BrowserWindow, screen } from 'electron';
import { windowBounds } from '../src/engine/overlayLayout';
import { createOverlay } from './overlayWindow';
import type { AppChangeToastPayload } from './sharedTypes';

const DEFAULT_WIDTH = 372;
const DEFAULT_HEIGHT = 156;
const MARGIN = 16;
const AUTO_HIDE_MS = 12_000;

export class AppChangeToastWindow {
  private win: BrowserWindow | null = null;
  private ready = false;
  private pendingPayload: AppChangeToastPayload | null = null;
  private width = DEFAULT_WIDTH;
  private height = DEFAULT_HEIGHT;
  private hideTimer: NodeJS.Timeout | null = null;
  private hovering = false;

  constructor(
    private preloadPath: string,
    private loadWindowRoute: (win: BrowserWindow, route: string) => void,
  ) {}

  private ensureWindow(): BrowserWindow {
    if (this.win && !this.win.isDestroyed()) return this.win;
    this.ready = false;
    const target = this.computeBottomRightBounds(this.width, this.height);
    const win = createOverlay('app-change', {
      ...windowBounds(target),
      focusable: false,
      webPreferences: {
        preload: this.preloadPath,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e) => e.preventDefault());
    win.once('ready-to-show', () => {
      this.ready = true;
      if (this.pendingPayload && !win.isDestroyed()) {
        win.webContents.send('app-change-toast:data', this.pendingPayload);
        this.applyBounds(this.width, this.height);
        win.showInactive();
        this.scheduleAutoHide();
      }
    });
    win.on('closed', () => {
      this.win = null;
      this.ready = false;
      this.clearHideTimer();
    });
    this.win = win;
    this.loadWindowRoute(win, '#/app-change-toast');
    return win;
  }

  private computeBottomRightBounds(width: number, height: number) {
    const area = screen.getPrimaryDisplay().workArea;
    const w = Math.round(Math.max(280, Math.min(440, width)));
    const h = Math.round(Math.max(104, Math.min(360, height)));
    return {
      x: area.x + Math.max(0, area.width - w - MARGIN),
      y: area.y + Math.max(0, area.height - h - MARGIN),
      width: w,
      height: h,
    };
  }

  private applyBounds(width: number, height: number): void {
    this.width = width;
    this.height = height;
    if (!this.win || this.win.isDestroyed()) return;
    const target = this.computeBottomRightBounds(width, height);
    this.win.setResizable(true);
    this.win.setBounds(windowBounds(target));
    this.win.setResizable(false);
  }

  private clearHideTimer(): void {
    if (this.hideTimer) {
      clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }
  }

  private scheduleAutoHide(): void {
    this.clearHideTimer();
    if (this.hovering) return;
    this.hideTimer = setTimeout(() => {
      this.hideTimer = null;
      this.hide();
    }, AUTO_HIDE_MS);
    this.hideTimer.unref?.();
  }

  public show(payload: AppChangeToastPayload): void {
    this.pendingPayload = payload;
    this.hovering = false;
    const win = this.ensureWindow();
    if (!this.ready || win.isDestroyed()) return;
    win.webContents.send('app-change-toast:data', payload);
    this.applyBounds(this.width, this.height);
    if (!win.isVisible()) {
      win.showInactive();
    } else {
      win.moveTop();
    }
    this.scheduleAutoHide();
  }

  public resize(width: number, height: number): void {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return;
    this.applyBounds(width, height);
  }

  public setHover(hovering: boolean): void {
    this.hovering = Boolean(hovering);
    if (this.hovering) {
      this.clearHideTimer();
    } else if (this.win && !this.win.isDestroyed() && this.win.isVisible()) {
      this.scheduleAutoHide();
    }
  }

  public hide(): void {
    this.clearHideTimer();
    this.pendingPayload = null;
    if (this.win && !this.win.isDestroyed() && this.win.isVisible()) {
      this.win.hide();
    }
  }

  public isSender(senderId: number | undefined): boolean {
    return Boolean(senderId && this.win && !this.win.isDestroyed() && this.win.webContents.id === senderId);
  }

  public destroy(): void {
    this.clearHideTimer();
    this.pendingPayload = null;
    if (this.win && !this.win.isDestroyed()) {
      this.win.destroy();
    }
    this.win = null;
    this.ready = false;
  }
}
