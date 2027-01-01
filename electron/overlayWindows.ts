import { app, BrowserWindow, screen } from 'electron';
import { captionInset, contentBounds, placeWarning, warningLineHeight, windowBounds } from '../src/engine/overlayLayout';
import { createOverlay } from './overlayWindow';
import { normalizeProcessName, type ScreenRect } from './policyEval';
import { isAllowedAppUrl } from './securityHelpers';
import type { ShieldOverlayPayload, WarningBannerPayload } from './sharedTypes';

const DEFAULT_WARNING_WIDTH = 440;
const DEFAULT_WARNING_HEIGHT = 56;
const MAX_WARNING_REST_WIDTH = 580;

export type WarningEdge = 'center' | 'left' | 'right';

export interface WarningResizeRequest {
  width: number;
  height: number;
  edge?: WarningEdge;
}

export interface EnforcerScreenLike {
  getCursorScreenPoint?: () => { x: number; y: number };
  getPrimaryDisplay: () => { workArea: ScreenRect };
  getDisplayMatching: (rect: ScreenRect) => { workArea: ScreenRect };
  screenToDipRect: (window: BrowserWindow | null, rect: ScreenRect) => ScreenRect;
}

export function isValidWarningEdge(value: unknown): value is WarningEdge {
  return value === 'center' || value === 'left' || value === 'right';
}

export function estimateWarningRestWidth(payload: WarningBannerPayload, workAreaWidth: number): number {
  const text = `${payload.targetName || ''} · ${payload.detail || ''}`;
  let px = 132;
  for (const ch of text) {
    px += ch.charCodeAt(0) > 0x7f ? 13.5 : 7.8;
  }
  const safeWorkWidth = Number.isFinite(workAreaWidth) && workAreaWidth > 0 ? workAreaWidth : 1280;
  const maxRest = Math.min(MAX_WARNING_REST_WIDTH, Math.max(260, Math.floor(safeWorkWidth - 32)));
  const minRest = Math.min(300, maxRest);
  return Math.round(Math.min(maxRest, Math.max(minRest, px)));
}

export function computeWarningBounds(opts: {
  workArea: ScreenRect;
  width: number;
  height: number;
  edge?: WarningEdge;
  marginX?: number;
  marginTop?: number;
  marginBottom?: number;
}): ScreenRect {
  const { workArea } = opts;
  const marginX = opts.marginX ?? 16;
  const marginTop = opts.marginTop ?? 0;
  const marginBottom = opts.marginBottom ?? 16;

  const safeAreaW = Math.max(240, Math.floor(workArea.width));
  const safeAreaH = Math.max(80, Math.floor(workArea.height));
  const maxW = Math.max(220, safeAreaW - marginX * 2);
  const maxH = Math.max(48, safeAreaH - marginTop - marginBottom);
  const minW = Math.min(260, maxW);
  const minH = Math.min(48, maxH);

  const rawW = Number.isFinite(opts.width) && opts.width > 0 ? opts.width : DEFAULT_WARNING_WIDTH;
  const rawH = Number.isFinite(opts.height) && opts.height > 0 ? opts.height : DEFAULT_WARNING_HEIGHT;

  const width = Math.round(Math.min(maxW, Math.max(minW, rawW)));
  const height = Math.round(Math.min(maxH, Math.max(minH, rawH)));

  const edge: WarningEdge = isValidWarningEdge(opts.edge) ? opts.edge : 'center';
  let desiredX: number;
  if (edge === 'left') {
    desiredX = workArea.x + marginX;
  } else if (edge === 'right') {
    desiredX = workArea.x + safeAreaW - width - marginX;
  } else {
    desiredX = workArea.x + Math.round((safeAreaW - width) / 2);
  }

  const minX = workArea.x;
  const maxX = workArea.x + Math.max(0, safeAreaW - width);
  const x = Math.round(Math.max(minX, Math.min(maxX, desiredX)));

  const minY = workArea.y;
  const maxY = workArea.y + Math.max(0, safeAreaH - height);
  const y = Math.round(Math.max(minY, Math.min(maxY, workArea.y + marginTop)));

  return { x, y, width, height };
}

function readHwndNumber(win: BrowserWindow | null): number {
  if (!win || win.isDestroyed()) return 0;
  try {
    const buf = win.getNativeWindowHandle();
    if (buf.length >= 8) {
      return Number(buf.readBigInt64LE(0));
    }
    return buf.readInt32LE(0);
  } catch {
    return 0;
  }
}

export interface OverlayWindowsOptions {
  preloadPath: string;
  loadWindowRoute: (win: BrowserWindow, hashRoute: string) => void;
  onReady: () => void;
  screenApi?: EnforcerScreenLike;
}

/**
 * Manages the Shield and Warning overlay BrowserWindows, navigation guards,
 * bounds clamping, and cursor-avoidance fold/shrink animation.
 */
export class OverlayWindowsController {
  private readonly preloadPath: string;
  private readonly loadWindowRoute: (win: BrowserWindow, hashRoute: string) => void;
  private readonly onReady: () => void;
  private readonly screenApi?: EnforcerScreenLike;

  public shieldWindow: BrowserWindow | null = null;
  public warningWindow: BrowserWindow | null = null;
  public shieldReady = false;
  public warningReady = false;
  private warningIgnoringMouse = false;
  private zenDnd = false;

  private lastShieldPayloadKey = '';
  private lastShieldBounds: ScreenRect | null = null;
  private shieldPresentation = 0;
  private lastShieldProcess = '';

  private lastWarningPayloadKey = '';
  private lastWarningBounds: ScreenRect | null = null;
  private warningEdge: WarningEdge = 'center';
  private warningRequestedSize: { width: number; height: number } | null = null;
  private warningHome: { area: ScreenRect; home: ScreenRect } | null = null;
  private warningFolded = false;
  private lastWarningFoldedSent: boolean | null = null;
  private warningTimer: ReturnType<typeof setInterval> | null = null;
  private warningShrinkTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: OverlayWindowsOptions) {
    this.preloadPath = opts.preloadPath;
    this.loadWindowRoute = opts.loadWindowRoute;
    this.onReady = opts.onReady;
    this.screenApi = opts.screenApi;
  }

  public getScreen(): EnforcerScreenLike {
    return this.screenApi ?? screen;
  }

  public isWarningReady(): boolean {
    return this.warningReady;
  }

  public hasShieldWindow(): boolean {
    return Boolean(this.shieldWindow && !this.shieldWindow.isDestroyed());
  }

  public getShieldHwnd(): number {
    return readHwndNumber(this.shieldWindow);
  }

  public getShieldWebContentsId(): number | undefined {
    return this.shieldWindow && !this.shieldWindow.isDestroyed() ? this.shieldWindow.webContents.id : undefined;
  }

  public getLastShieldProcess(): string {
    return this.lastShieldProcess;
  }

  public isOverlaySender(webContentsId: number): boolean {
    if (this.shieldWindow && !this.shieldWindow.isDestroyed() && this.shieldWindow.webContents.id === webContentsId) {
      return true;
    }
    if (this.warningWindow && !this.warningWindow.isDestroyed() && this.warningWindow.webContents.id === webContentsId) {
      return true;
    }
    return false;
  }

  public isWarningSender(webContentsId: number): boolean {
    return Boolean(
      this.warningWindow && !this.warningWindow.isDestroyed() && this.warningWindow.webContents.id === webContentsId,
    );
  }

  public isShieldActive(): boolean {
    return Boolean(this.shieldWindow && !this.shieldWindow.isDestroyed() && this.shieldWindow.isVisible());
  }

  private attachOverlayNavigationGuards(win: BrowserWindow): void {
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e, targetUrl) => {
      if (isAllowedAppUrl(targetUrl, {
        isPackaged: app.isPackaged,
        devUrl: process.env.VIGIL_DEV_URL,
        appPath: app.getAppPath(),
      })) return;
      e.preventDefault();
    });
  }

  public ensureWindow(kind: 'shield' | 'warning'): void {
    if (kind === 'shield' && (!this.shieldWindow || this.shieldWindow.isDestroyed())) {
      this.shieldReady = false;
      this.shieldWindow = createOverlay('shield', {
        closable: false,
        movable: false,
        webPreferences: {
          preload: this.preloadPath,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
        },
      });
      this.attachOverlayNavigationGuards(this.shieldWindow);
      this.shieldWindow.setAlwaysOnTop(true, 'screen-saver');
      this.shieldWindow.on('close', (e) => {
        if (!app.isQuitting) {
          e.preventDefault();
        }
      });
      this.shieldWindow.once('ready-to-show', () => {
        this.shieldReady = true;
        this.onReady();
      });
      this.loadWindowRoute(this.shieldWindow, '#/shield');
    }

    if (kind === 'warning' && (!this.warningWindow || this.warningWindow.isDestroyed())) {
      this.warningReady = false;
      this.warningIgnoringMouse = false;
      this.warningWindow = createOverlay('warning', {
        width: DEFAULT_WARNING_WIDTH,
        height: DEFAULT_WARNING_HEIGHT + captionInset,
        focusable: false,
        movable: false,
        webPreferences: {
          preload: this.preloadPath,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
        },
      });
      this.attachOverlayNavigationGuards(this.warningWindow);
      this.warningWindow.setAlwaysOnTop(true, 'screen-saver');
      this.warningWindow.on('close', (e) => {
        if (!app.isQuitting) {
          e.preventDefault();
          this.hideWarning();
        }
      });
      this.warningWindow.once('ready-to-show', () => {
        this.warningReady = true;
        this.onReady();
      });
      this.loadWindowRoute(this.warningWindow, '#/warning');
    }
  }

  public hideShield(): void {
    this.lastShieldBounds = null;
    this.lastShieldPayloadKey = '';
    this.lastShieldProcess = '';
    if (this.shieldWindow && !this.shieldWindow.isDestroyed() && this.shieldWindow.isVisible()) {
      this.shieldWindow.hide();
    }
  }

  public presentShield(bounds: ScreenRect, payload: ShieldOverlayPayload, ensure = true): boolean {
    if (ensure) this.ensureWindow('shield');
    if (!this.shieldReady || !this.shieldWindow || this.shieldWindow.isDestroyed()) return false;

    const rounded: ScreenRect = {
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.max(320, Math.round(bounds.width)),
      height: Math.max(240, Math.round(bounds.height)),
    };

    const wasVisible = this.shieldWindow.isVisible();
    const prevProcess = wasVisible ? this.lastShieldProcess : '';
    const boundsChanged =
      !wasVisible ||
      !this.lastShieldBounds ||
      this.lastShieldBounds.x !== rounded.x ||
      this.lastShieldBounds.y !== rounded.y ||
      this.lastShieldBounds.width !== rounded.width ||
      this.lastShieldBounds.height !== rounded.height;

    if (boundsChanged) {
      // Enable resize briefly so Windows Electron honors exact workArea / window bounds
      this.shieldWindow.setResizable(true);
      this.shieldWindow.setBounds(rounded);
      this.shieldWindow.setResizable(false);
      this.lastShieldBounds = rounded;
    }

    const payloadKey = JSON.stringify(payload);
    if (!wasVisible || payloadKey !== this.lastShieldPayloadKey) {
      if (!wasVisible) this.shieldPresentation++;
      this.shieldWindow.webContents.send('shield:data', { ...payload, presentation: this.shieldPresentation });
      this.lastShieldPayloadKey = payloadKey;
    }

    if (!wasVisible) {
      this.shieldWindow.show();
    }

    const isNowVisible = !this.shieldWindow.isDestroyed() && this.shieldWindow.isVisible();
    if (!isNowVisible) {
      return false;
    }

    const normalizedNext = normalizeProcessName(payload.processName) || payload.processName;
    const normalizedPrev = normalizeProcessName(prevProcess) || prevProcess;
    this.lastShieldProcess = normalizedNext;
    return !wasVisible || normalizedPrev !== normalizedNext;
  }

  private clearWarningShrinkTimer(): void {
    if (this.warningShrinkTimer) clearTimeout(this.warningShrinkTimer);
    this.warningShrinkTimer = null;
  }

  private setWarningIgnoreMouse(ignore: boolean): void {
    const win = this.warningWindow;
    // A redundant reset can strip WS_EX_LAYERED on Windows and expose a white
    // backing bitmap. Never reset on show or on every cursor poll.
    if (!win || win.isDestroyed() || this.warningIgnoringMouse === ignore) return;
    win.setIgnoreMouseEvents(ignore);
    this.warningIgnoringMouse = ignore;
    if (!ignore && process.platform === 'win32') win.webContents.invalidate();
  }

  private sendWarningFold(folded: boolean, force = false): void {
    if (!this.warningWindow || this.warningWindow.isDestroyed()) return;
    if (!force && this.lastWarningFoldedSent === folded) return;
    this.lastWarningFoldedSent = folded;
    this.warningWindow.webContents.send('warning:fold', folded);
  }

  private stopWarningTracking(): void {
    if (this.warningTimer) clearInterval(this.warningTimer);
    this.warningTimer = null;
    this.clearWarningShrinkTimer();
    this.warningHome = null;
    this.warningFolded = false;
    this.lastWarningFoldedSent = null;
    this.setWarningIgnoreMouse(false);
  }

  private getWarningWorkArea(fgRect?: ScreenRect): ScreenRect {
    const scr = this.getScreen();
    if (fgRect) {
      const safeRect = {
        x: fgRect.x,
        y: fgRect.y,
        width: Math.max(100, fgRect.width),
        height: Math.max(100, fgRect.height),
      };
      return scr.getDisplayMatching(scr.screenToDipRect(null, safeRect)).workArea;
    }
    if (this.warningWindow && !this.warningWindow.isDestroyed()) {
      try {
        return scr.getDisplayMatching(contentBounds(this.warningWindow.getBounds())).workArea;
      } catch {
        // fallback to primary display
      }
    }
    return scr.getPrimaryDisplay().workArea;
  }

  private applyWarningBounds(target: ScreenRect, force = false): void {
    if (!this.warningWindow || this.warningWindow.isDestroyed()) return;
    const boundsChanged =
      force ||
      !this.lastWarningBounds ||
      this.lastWarningBounds.x !== target.x ||
      this.lastWarningBounds.y !== target.y ||
      this.lastWarningBounds.width !== target.width ||
      this.lastWarningBounds.height !== target.height;
    if (!boundsChanged) return;

    if (typeof this.warningWindow.setFocusable === 'function') {
      this.warningWindow.setFocusable(false);
    }
    if (typeof this.warningWindow.setResizable === 'function') {
      this.warningWindow.setResizable(true);
      this.warningWindow.setBounds(windowBounds(target));
      this.warningWindow.setResizable(false);
    } else {
      this.warningWindow.setBounds(windowBounds(target));
    }
    this.lastWarningBounds = target;
  }

  private positionWarning(area: ScreenRect, home: ScreenRect, force = false): ScreenRect {
    this.warningHome = { area, home };
    const cursor = this.getScreen().getCursorScreenPoint?.();
    let placed = home;
    let nextFolded = false;
    if (cursor && this.warningEdge === 'center') {
      placed = placeWarning(area, home, cursor, this.warningFolded, home.height > DEFAULT_WARNING_HEIGHT);
      nextFolded = placed.height === warningLineHeight;
    }
    const wasFolded = this.warningFolded;
    this.warningFolded = nextFolded;

    if (nextFolded) {
      if (force) {
        this.clearWarningShrinkTimer();
        this.setWarningIgnoreMouse(false);
        this.sendWarningFold(true, true);
        this.applyWarningBounds(placed, true);
        return placed;
      }
      if (!wasFolded) {
        // Keep full window height during the 220ms slide-up while passing clicks through immediately.
        this.applyWarningBounds(home, false);
        this.setWarningIgnoreMouse(true);
        this.sendWarningFold(true);
        this.clearWarningShrinkTimer();
        this.warningShrinkTimer = setTimeout(() => {
          this.warningShrinkTimer = null;
          if (!this.warningWindow || this.warningWindow.isDestroyed() || !this.warningWindow.isVisible()) {
            return;
          }
          if (!this.warningFolded || !this.warningHome) return;
          const latest = this.warningHome;
          this.applyWarningBounds({ ...latest.home, y: latest.area.y, height: warningLineHeight });
          this.setWarningIgnoreMouse(false);
        }, 240);
        return home;
      }
      if (this.warningShrinkTimer) {
        this.applyWarningBounds(home, false);
        return home;
      }
      this.applyWarningBounds(placed, false);
      return placed;
    }

    this.clearWarningShrinkTimer();
    this.setWarningIgnoreMouse(false);
    this.applyWarningBounds(home, force);
    this.sendWarningFold(false, force);
    return home;
  }

  public hideWarning(): void {
    this.stopWarningTracking();
    this.lastWarningBounds = null;
    this.lastWarningPayloadKey = '';
    this.warningRequestedSize = null;
    if (this.warningWindow && !this.warningWindow.isDestroyed() && this.warningWindow.isVisible()) {
      this.warningWindow.hide();
    }
  }

  public resizeWarning(dims: WarningResizeRequest, fgRect?: ScreenRect): ScreenRect | null {
    if (!dims || typeof dims !== 'object') return null;
    if (isValidWarningEdge(dims.edge)) {
      this.warningEdge = dims.edge;
    }
    const width = Number(dims.width);
    const height = Number(dims.height);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return null;
    }
    this.warningRequestedSize = { width, height };
    if (!this.warningWindow || this.warningWindow.isDestroyed()) return null;

    const area = this.getWarningWorkArea(fgRect);
    const target = computeWarningBounds({
      workArea: area,
      width,
      height,
      edge: this.warningEdge,
    });
    return this.positionWarning(area, target);
  }

  public setDnd(enabled: boolean): void {
    this.zenDnd = Boolean(enabled);
    if (this.zenDnd) {
      this.hideWarning();
    }
  }

  public presentWarning(payload: WarningBannerPayload, fgRect?: ScreenRect, ensure = true): void {
    if (this.zenDnd) {
      this.hideWarning();
      return;
    }
    if (ensure) this.ensureWindow('warning');
    if (!this.warningReady || !this.warningWindow || this.warningWindow.isDestroyed()) return;
    const area = this.getWarningWorkArea(fgRect);
    const desiredWidth = this.warningRequestedSize?.width ?? estimateWarningRestWidth(payload, area.width);
    const desiredHeight = this.warningRequestedSize?.height ?? DEFAULT_WARNING_HEIGHT;
    const target = computeWarningBounds({
      workArea: area,
      width: desiredWidth,
      height: desiredHeight,
      edge: this.warningEdge,
    });
    const wasVisible = this.warningWindow.isVisible();
    this.positionWarning(area, target, !wasVisible);
    if (!this.warningTimer && this.getScreen().getCursorScreenPoint) {
      this.warningTimer = setInterval(() => {
        if (!this.warningWindow || this.warningWindow.isDestroyed() || !this.warningWindow.isVisible()) {
          this.stopWarningTracking();
          return;
        }
        if (this.warningHome) this.positionWarning(this.warningHome.area, this.warningHome.home);
      }, 60);
    }
    const key = JSON.stringify(payload);
    if (!wasVisible || key !== this.lastWarningPayloadKey) {
      this.warningWindow.webContents.send('warning:data', payload);
      this.lastWarningPayloadKey = key;
    }
    if (!wasVisible) {
      this.warningWindow.showInactive();
    }
  }

  public destroyAll(): void {
    if (this.shieldWindow && !this.shieldWindow.isDestroyed?.()) {
      this.shieldWindow.destroy?.();
    }
    this.shieldWindow = null;
    if (this.warningWindow && !this.warningWindow.isDestroyed?.()) {
      this.warningWindow.destroy?.();
    }
    this.stopWarningTracking();
    this.warningWindow = null;
  }
}
