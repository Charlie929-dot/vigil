import path from 'node:path';
import { BrowserWindow, ipcMain, screen, type Point } from 'electron';

import { ballSize, fit, panelBounds, snapToEdge } from './launcherLayout';
import { createOverlay } from './overlayWindow';
import { contentBounds, windowBounds } from '../src/engine/overlayLayout';
import { launcherControls, launcherSummary, launcherTabs, type LauncherState, type LauncherTab } from '../src/engine/launcher';

function createSurface(content: Electron.Rectangle) {
  const bounds = windowBounds(content);
  const win = createOverlay('launcher', {
    ...bounds,
    minWidth: bounds.width, minHeight: bounds.height, maxWidth: bounds.width, maxHeight: bounds.height,
    focusable: false,
    webPreferences: {
      sandbox: true, contextIsolation: true, nodeIntegration: false,
      partition: 'vigil-launcher',
      preload: path.join(__dirname, 'launcherPreload.js'),
    },
  });
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  return win;
}

export function createLauncher(
  load: (window: BrowserWindow, route: string) => void,
  open: (tab?: LauncherTab | 'updates') => void,
) {
  const area = screen.getPrimaryDisplay().workArea;
  const ball = createSurface({
    ...ballSize,
    x: area.x + area.width - ballSize.width - 12,
    y: area.y + Math.round((area.height - ballSize.height) / 2),
  });
  let main: BrowserWindow | undefined;
  let ready = false;
  let state: LauncherState | null = null;
  let panel: BrowserWindow | undefined;
  let panelReady = false;
  let closeTimer: NodeJS.Timeout | undefined;
  let expanded = false;
  let panelMode: 'panel' | 'radial' = 'panel';
  let panelSide: 'left' | 'right' = 'left';
  let offset: Point | undefined;
  function publish() {
    const mode = expanded ? panelMode : null;
    if (ready && !ball.isDestroyed()) ball.webContents.send('launcher:state', state, expanded, mode, panelSide);
    if (panelReady && panel && !panel.isDestroyed()) panel.webContents.send('launcher:state', state, expanded, mode, panelSide);
  }
  function collapse() {
    clearTimeout(closeTimer);
    if (!expanded) return;
    expanded = false;
    if (panel && !panel.isDestroyed()) panel.hide();
    publish();
  }
  function expand(mode: 'panel' | 'radial' = 'panel') {
    if (!state || offset) return;
    clearTimeout(closeTimer);
    if (expanded && panelMode === mode && panel && !panel.isDestroyed() && (!panelReady || panel.isVisible())) return;
    expanded = true;
    panelMode = mode;
    const anchor = contentBounds(ball.getBounds());
    const workArea = screen.getDisplayMatching(anchor).workArea;
    const bounds = panelBounds(workArea, anchor);
    panelSide = bounds.x < anchor.x ? 'left' : 'right';
    // Keep the ball fixed and the area around it click-through. Load the panel on first use.
    if (!panel || panel.isDestroyed()) {
      panelReady = false;
      panel = createSurface(bounds);
      panel.webContents.on('did-finish-load', publish);
      panel.once('ready-to-show', () => {
        panelReady = true;
        publish();
        if (expanded && panel && !panel.isDestroyed()) panel.showInactive();
      });
      load(panel, '#/launcher-panel');
    } else {
      panel.setBounds(windowBounds(bounds));
      if (panelReady) panel.showInactive();
    }
    publish();
  }
  ball.webContents.on('did-finish-load', () => {
    publish();
    if (process.platform === 'win32') ball.webContents.send('launcher:visible', ballShown);
  });
  let enabled = true;
  let blurHideSuspendCount = 0;
  let blurTimer: ReturnType<typeof setTimeout> | undefined;
  function cancelBlur() {
    clearTimeout(blurTimer);
    blurTimer = undefined;
  }
  function canAutoHide() {
    return enabled && blurHideSuspendCount === 0 && !ball.isDestroyed() &&
      main && !main.isDestroyed() && main.isVisible() && !main.isMinimized();
  }
  let opening: ReturnType<typeof setTimeout> | undefined;
  function finishOpening() {
    if (!opening) return;
    clearTimeout(opening);
    opening = undefined;
    refresh();
  }
  let ballShown = false;
  function setBallShown(shown: boolean) {
    if (ballShown === shown) return;
    ballShown = shown;
    // Re-showing a layered HWND can briefly replay its old bitmap before
    // Windows starts its own fade. Keep the small host and fade only its contents.
    if (process.platform === 'win32') ball.webContents.send('launcher:visible', shown);
    else if (!shown) ball.hide();
  }
  function showBall() {
    if (!ready || !enabled || ball.isDestroyed() || ballShown) return;
    keepOnScreen();
    setBallShown(true);
    if (!ball.isVisible()) ball.showInactive();
  }
  function refresh() {
    if (!ready || ball.isDestroyed()) return;
    if (enabled && (!main || main.isDestroyed() || !main.isVisible() || main.isMinimized())) {
      showBall();
    } else {
      collapse();
      offset = undefined;
      if (!opening || !enabled) setBallShown(false);
    }
  }

  function place(point: Point) {
    const center = { x: point.x + ballSize.width / 2, y: point.y + ballSize.height / 2 };
    const bounds = fit(screen.getDisplayNearestPoint(center).workArea, point, ballSize);
    const next = windowBounds(bounds);
    const current = ball.getBounds();
    if (current.x !== next.x || current.y !== next.y ||
        current.width !== next.width || current.height !== next.height) ball.setBounds(next);
  }
  function keepOnScreen() {
    collapse();
    if (!ball.isDestroyed()) place(contentBounds(ball.getBounds()));
  }
  screen.on('display-removed', keepOnScreen);
  screen.on('display-metrics-changed', keepOnScreen);
  ball.on('resize', () => {
    const bounds = contentBounds(ball.getBounds());
    if (bounds.width !== ballSize.width || bounds.height !== ballSize.height) place(bounds);
  });

  function onGesture(event: Electron.IpcMainEvent, action: string) {
    if (opening || !ballShown || ball.isDestroyed() || !ball.isVisible() || event.senderFrame !== event.sender.mainFrame) return;
    const fromBall = event.sender === ball.webContents;
    if (!fromBall && (!expanded || !panel || panel.isDestroyed() || event.sender !== panel.webContents)) return;
    if (action === 'enter') {
      clearTimeout(closeTimer);
    } else if (action === 'leave') {
      clearTimeout(closeTimer);
      closeTimer = setTimeout(collapse, 420);
    } else if (action === 'close') {
      collapse();
    } else if (action === 'open') {
      offset = undefined;
      collapse();
      open();
    } else if (fromBall) {
      // Desktop coordinates keep the drag origin stable as the window moves.
      const cursor = screen.getCursorScreenPoint();
      if (action === 'expand') expand('panel');
      if (action === 'radial') expand('radial');
      if (action === 'drag-start') {
        const bounds = contentBounds(ball.getBounds());
        offset = { x: cursor.x - bounds.x, y: cursor.y - bounds.y };
      } else if (action === 'move' && offset) {
        collapse();
        place({ x: cursor.x - offset.x, y: cursor.y - offset.y });
      } else if (action === 'end') {
        offset = undefined;
        if (!ball.isDestroyed()) {
          const current = contentBounds(ball.getBounds());
          const area = screen.getDisplayMatching(current).workArea;
          const snapped = snapToEdge(area, current);
          if (snapped.x !== current.x || snapped.y !== current.y) {
            ball.setBounds(windowBounds(snapped));
          }
        }
      }
    } else if (state && main && !main.isDestroyed()) {
      const tab = launcherTabs.find(t => t === action);
      if (action === 'updates' && state.update && !state.modal) {
        collapse();
        open('updates');
      } else if (tab && !state.modal) {
        collapse();
        open(tab);
      } else if (launcherControls.some(c => c === action)) {
        main.webContents.send('vigil:orb-control', action);
      }
    }
  }
  ipcMain.on('launcher:gesture', onGesture);
  ball.once('ready-to-show', () => {
    ready = true;
    publish();
    refresh();
  });
  load(ball, '#/launcher');

  return {
    beginFolding() {
      clearTimeout(opening);
      opening = undefined;
      showBall();
    },
    beginOpening() {
      if (opening || !ballShown || !enabled || ball.isDestroyed() || !ball.isVisible()) return;
      opening = setTimeout(finishOpening, 650);
    },
    finishOpening,
    setState(next: LauncherState | null) {
      state = launcherSummary(next);
      if (!state) collapse();
      publish();
    },
    get enabled() { return enabled; },
    canAutoHide,
    dismissBackground(fold: () => void) {
      if (!main || !canAutoHide() || state?.modal) return;
      cancelBlur();
      fold();
    },
    setEnabled(value: boolean) {
      cancelBlur();
      enabled = value;
      refresh();
    },
    getBallBounds(): Electron.Rectangle | null {
      if (ball.isDestroyed()) return null;
      return contentBounds(ball.getBounds());
    },
    pulse(kind: 'absorb' | 'bloom') {
      if (ready && !ball.isDestroyed()) {
        ball.webContents.send('launcher:pulse', kind);
      }
    },
    suspendBlurHide() {
      cancelBlur();
      blurHideSuspendCount += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        blurHideSuspendCount = Math.max(0, blurHideSuspendCount - 1);
      };
    },
    follow(window: BrowserWindow, onAutoFold?: () => void) {
      cancelBlur();
      main = window;
      window.webContents.on('did-start-loading', () => {
        state = null;
        collapse();
        publish();
      });
      const reset = () => {
        cancelBlur();
        refresh();
      };
      const checkBlur = () => {
        if (main !== window || blurTimer || !canAutoHide()) return;
        blurTimer = setTimeout(() => {
          blurTimer = undefined;
          if (main !== window || !canAutoHide() || window.isFocused()) return;
          if (onAutoFold) onAutoFold();
          else window.hide();
        }, 150);
      };
      window.on('focus', reset);
      window.on('blur', checkBlur);
      // The transparent host and its web contents can lose focus separately.
      // Recheck native focus before hiding, even for a renderer blur.
      if (process.platform === 'win32') window.webContents.on('blur', checkBlur);
      window.on('hide', () => {
        clearTimeout(opening);
        opening = undefined;
        reset();
      });
      window.on('minimize', reset);
      window.on('restore', refresh);
      window.on('show', refresh);
      window.on('closed', reset);
      refresh();
    },
    dispose() {
      clearTimeout(opening);
      opening = undefined;
      cancelBlur();
      main = undefined;
      screen.off('display-removed', keepOnScreen);
      screen.off('display-metrics-changed', keepOnScreen);
      ipcMain.off('launcher:gesture', onGesture);
      collapse();
      if (panel && !panel.isDestroyed()) panel.destroy();
      if (!ball.isDestroyed()) ball.destroy();
    },
  };
}
