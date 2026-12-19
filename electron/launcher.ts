import path from 'node:path';
import { BrowserWindow, ipcMain, screen, type Point } from 'electron';

import { ballSize, fit, panelBounds } from './launcherLayout';
import { launcherControls, launcherSummary, launcherTabs, type LauncherState, type LauncherTab } from '../src/engine/launcher';

function createSurface(bounds: Electron.Rectangle) {
  const win = new BrowserWindow({
    ...bounds, title: '',
    minWidth: bounds.width, minHeight: bounds.height, maxWidth: bounds.width, maxHeight: bounds.height,
    minimizable: false, maximizable: false, fullscreenable: false,
    frame: false, thickFrame: false, transparent: true, backgroundColor: '#00000000',
    hasShadow: false, roundedCorners: false, resizable: false,
    show: false, skipTaskbar: true, focusable: false, alwaysOnTop: true,
    webPreferences: {
      sandbox: true, contextIsolation: true, nodeIntegration: false,
      partition: 'vigil-launcher',
      preload: path.join(__dirname, 'launcherPreload.js'),
    },
  });
  win.on('page-title-updated', event => event.preventDefault());
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  return win;
}

export function createLauncher(
  load: (window: BrowserWindow, route: string) => void,
  open: (tab?: LauncherTab) => void,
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
  let offset: Point | undefined;
  function publish() {
    if (ready && !ball.isDestroyed()) ball.webContents.send('launcher:state', state, expanded);
    if (panelReady && panel && !panel.isDestroyed()) panel.webContents.send('launcher:state', state, expanded);
  }
  function collapse() {
    clearTimeout(closeTimer);
    if (!expanded) return;
    expanded = false;
    if (panel && !panel.isDestroyed()) panel.hide();
    publish();
  }
  function expand() {
    if (!state || offset || expanded) return;
    expanded = true;
    const anchor = ball.getBounds();
    const bounds = panelBounds(screen.getDisplayMatching(anchor).workArea, anchor);
    // Keep the ball fixed and the area around it click-through. Load the panel on first use.
    if (!panel || panel.isDestroyed()) {
      panelReady = false;
      panel = createSurface(bounds);
      panel.once('ready-to-show', () => {
        panelReady = true;
        publish();
        if (expanded && panel && !panel.isDestroyed()) panel.showInactive();
      });
      load(panel, '#/launcher-panel');
    } else {
      panel.setBounds(bounds);
      if (panelReady) panel.showInactive();
    }
    publish();
  }
  ball.webContents.on('did-finish-load', publish);
  let enabled = true;
  let blurHideSuspendCount = 0;
  function refresh() {
    if (!ready || ball.isDestroyed()) return;
    if (enabled && (!main || main.isDestroyed() || !main.isVisible() || main.isMinimized())) {
      if (!ball.isVisible()) {
        keepOnScreen();
        ball.showInactive();
      }
    } else {
      collapse();
      offset = undefined;
      ball.hide();
    }
  }

  function place(point: Point) {
    const center = { x: point.x + ballSize.width / 2, y: point.y + ballSize.height / 2 };
    const bounds = fit(screen.getDisplayNearestPoint(center).workArea, point, ballSize);
    ball.setBounds(bounds);
  }
  function keepOnScreen() {
    collapse();
    if (!ball.isDestroyed()) place(ball.getBounds());
  }
  screen.on('display-removed', keepOnScreen);
  screen.on('display-metrics-changed', keepOnScreen);
  ball.on('resize', () => {
    const bounds = ball.getBounds();
    if (bounds.width !== ballSize.width || bounds.height !== ballSize.height) place(bounds);
  });

  function onGesture(event: Electron.IpcMainEvent, action: string) {
    if (ball.isDestroyed() || !ball.isVisible() || event.senderFrame !== event.sender.mainFrame) return;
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
      if (action === 'expand') expand();
      if (action === 'start') {
        const bounds = ball.getBounds();
        offset = { x: cursor.x - bounds.x, y: cursor.y - bounds.y };
      } else if (action === 'move' && offset) {
        collapse();
        place({ x: cursor.x - offset.x, y: cursor.y - offset.y });
      } else if (action === 'end') {
        offset = undefined;
      }
    } else if (state && main && !main.isDestroyed()) {
      const tab = launcherTabs.find(t => t === action);
      if (tab && !state.modal) {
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
    setState(next: LauncherState | null) {
      state = launcherSummary(next);
      if (!state) collapse();
      publish();
    },
    get enabled() { return enabled; },
    setEnabled(value: boolean) {
      enabled = value;
      refresh();
    },
    suspendBlurHide() {
      blurHideSuspendCount += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        blurHideSuspendCount = Math.max(0, blurHideSuspendCount - 1);
      };
    },
    follow(window: BrowserWindow) {
      main = window;
      window.webContents.on('did-start-loading', () => {
        state = null;
        collapse();
        publish();
      });
      window.on('focus', refresh);
      window.on('blur', () => {
        // Let minimize and native focus transitions finish before folding away.
        setTimeout(() => {
          if (enabled && blurHideSuspendCount === 0 && !ball.isDestroyed() && !window.isDestroyed() &&
              window.isVisible() && !window.isFocused() && !window.isMinimized()) {
            window.hide();
          }
        }, 150);
      });
      window.on('hide', refresh);
      window.on('minimize', refresh);
      window.on('restore', refresh);
      window.on('show', refresh);
      window.on('closed', refresh);
      refresh();
    },
    dispose() {
      screen.off('display-removed', keepOnScreen);
      screen.off('display-metrics-changed', keepOnScreen);
      ipcMain.off('launcher:gesture', onGesture);
      collapse();
      if (panel && !panel.isDestroyed()) panel.destroy();
      if (!ball.isDestroyed()) ball.destroy();
    },
  };
}
