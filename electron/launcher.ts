import { createLookEditor } from './lookEditor';
import path from 'node:path';
import { BrowserWindow, ipcMain, screen, type Point } from 'electron';

import { ballSize, fit, panelBounds, snapToEdge } from './launcherLayout';
import { createOverlay } from './overlayWindow';
import { focusMainWindow } from './windowActivation';
import { contentBounds, windowBounds } from '../src/engine/overlayLayout';
import { pickedLauncherArea, launcherControls, launcherSummary, launcherTabs, type LauncherState } from '../src/engine/launcher';
import { ballSide, clampThoughtShapeRects, thoughtBounds, thoughtWindowSize } from '../src/engine/thoughtLayout';
import { thoughtNavigation } from '../src/engine/thoughts';
import type { DesktopNavigation } from '../src/types';

const MAX_THOUGHT_RECTS = 6;

function createSurface(kind: 'launcher' | 'thoughts', content: Electron.Rectangle) {
  const bounds = windowBounds(content);
  const win = createOverlay(kind, {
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
  openMain: (nav?: DesktopNavigation) => void,
  isFullscreen: () => boolean = () => false,
) {
  const area = screen.getPrimaryDisplay().workArea;
  const ball = createSurface('launcher', {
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
  // Thought bubbles live in a separate transparent overlay only while the
  // main window is hidden and the ball is the sole visible surface.
  let thoughtWindow: BrowserWindow | undefined;
  let thoughtsLoaded = false;
  let thoughtsReady = false;
  let thoughtRects: Electron.Rectangle[] = [];

  function ballContentBounds(): Electron.Rectangle | null {
    if (ball.isDestroyed()) return null;
    try {
      return contentBounds(ball.getBounds());
    } catch {
      return null;
    }
  }

  function workAreaFor(bounds: Electron.Rectangle): Electron.Rectangle {
    const point = { x: Math.round(bounds.x + bounds.width / 2), y: Math.round(bounds.y + bounds.height / 2) };
    const display = typeof screen.getDisplayMatching === 'function'
      ? screen.getDisplayMatching(bounds)
      : screen.getDisplayNearestPoint(point);
    return display?.workArea ?? screen.getPrimaryDisplay().workArea;
  }

  function currentBallSide(): 'left' | 'right' {
    const anchor = ballContentBounds();
    if (!anchor) return panelSide;
    return ballSide(workAreaFor(anchor), anchor);
  }

  function ballOnly(): boolean {
    return enabled && ballShown && (!main || main.isDestroyed() || !main.isVisible() || main.isMinimized());
  }

  const editor = createLookEditor(load, () => main, () => state, () => {
    publish();
    syncThoughtWindow();
  });
  function publish() {
    const mode = expanded ? panelMode : null;
    const side = currentBallSide();
    const live = state && editor.area ? { ...state, ...editor.drafts } : state;
    const payload = live && ballOnly() ? live : live ? { ...live, thoughts: undefined } : null;
    if (ready && !ball.isDestroyed()) ball.webContents.send('launcher:state', payload, expanded, mode, side);
    if (panelReady && panel && !panel.isDestroyed()) panel.webContents.send('launcher:state', payload, expanded, mode, side);
    if (thoughtsLoaded && thoughtWindow && !thoughtWindow.isDestroyed()) {
      const anchor = ballContentBounds();
      const thoughtsBelow = anchor && thoughtBounds(workAreaFor(anchor), anchor).below;
      thoughtWindow.webContents.send('launcher:state', payload && { ...payload, thoughtsBelow }, expanded, mode, side);
    }
  }
  function collapse() {
    clearTimeout(closeTimer);
    if (!expanded) return;
    expanded = false;
    if (panel && !panel.isDestroyed()) panel.hide();
    publish();
    syncThoughtWindow();
  }
  function expand(mode: 'panel' | 'radial' = 'panel') {
    if (!state || offset) return;
    clearTimeout(closeTimer);
    if (expanded && panelMode === mode && panel && !panel.isDestroyed() && (!panelReady || panel.isVisible())) return;
    expanded = true;
    panelMode = mode;
    const anchor = ballContentBounds();
    if (!anchor) {
      expanded = false;
      return;
    }
    const workArea = workAreaFor(anchor);
    const bounds = panelBounds(workArea, anchor);
    panelSide = bounds.x < anchor.x ? 'left' : 'right';
    // Keep the ball fixed and the area around it click-through. Load the panel on first use.
    if (!panel || panel.isDestroyed()) {
      panelReady = false;
      panel = createSurface('launcher', bounds);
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
    syncThoughtWindow();
  }
  ball.webContents.on('did-finish-load', () => {
    publish();
    if (process.platform === 'win32') ball.webContents.send('launcher:visible', ballShown);
  });
  let enabled = true;
  let blurHideSuspendCount = 0;
  let blurTimer: ReturnType<typeof setTimeout> | undefined;
  let activationTimer: ReturnType<typeof setTimeout> | undefined;
  function cancelFocusTimers() {
    clearTimeout(activationTimer);
    activationTimer = undefined;
    clearTimeout(blurTimer);
    blurTimer = undefined;
  }
  function open(nav?: DesktopNavigation) {
    cancelFocusTimers();
    openMain(nav);
    const win = main;
    // Windows can defer activation during restore. Retry before the 150ms
    // blur check, without replaying navigation or stealing focus after a switch.
    if (process.platform !== 'win32' || !win || win.isDestroyed() || win.isFocused() || !win.isEnabled()) return;
    activationTimer = setTimeout(() => {
      activationTimer = undefined;
      if (main !== win || !canManageFocus() || win.isFocused()) return;
      focusMainWindow(win);
    }, 80);
  }
  // A native file picker disables its owner while taking focus. Keep it visible behind the picker.
  function canManageFocus() {
    return enabled && blurHideSuspendCount === 0 && !ball.isDestroyed() &&
      main && !main.isDestroyed() && main.isEnabled() && main.isVisible() && !main.isMinimized();
  }
  function canAutoHide() {
    return !isFullscreen() && canManageFocus();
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
    if (!shown) editor.close();
    if (ballShown === shown) return;
    ballShown = shown;
    // Re-showing a layered HWND can briefly replay its old bitmap before
    // Windows starts its own fade. Keep the small host and fade only its contents.
    if (process.platform === 'win32') ball.webContents.send('launcher:visible', shown);
    else if (!shown) ball.hide();
    if (!shown && thoughtWindow && !thoughtWindow.isDestroyed() && thoughtWindow.isVisible()) thoughtWindow.hide();
  }
  function showBall() {
    if (!ready || !enabled || ball.isDestroyed() || ballShown) return;
    keepOnScreen();
    setBallShown(true);
    if (!ball.isVisible()) ball.showInactive();
  }

  function ensureThoughtWindow(): BrowserWindow {
    if (thoughtWindow && !thoughtWindow.isDestroyed()) return thoughtWindow;
    thoughtsLoaded = false;
    thoughtsReady = false;
    thoughtRects = [];
    const win = createSurface('thoughts', {
      x: 0, y: 0, width: thoughtWindowSize.width, height: thoughtWindowSize.height,
    });
    thoughtWindow = win;
    win.webContents.on('did-finish-load', () => {
      if (thoughtWindow !== win) return;
      thoughtsLoaded = true;
      publish();
      syncThoughtWindow();
    });
    win.once('ready-to-show', () => {
      if (thoughtWindow !== win) return;
      thoughtsReady = true;
      positionThoughtWindow();
      syncThoughtWindow();
    });
    win.on('closed', () => {
      if (thoughtWindow !== win) return;
      thoughtWindow = undefined;
      thoughtsLoaded = false;
      thoughtsReady = false;
      thoughtRects = [];
    });
    load(win, '#/launcher-thoughts');
    return win;
  }

  function ensureThoughtsIfNeeded() {
    if (!ready || !enabled || expanded || !state?.thoughts?.length) return;
    if (!ballOnly()) return;
    ensureThoughtWindow();
  }

  function positionThoughtWindow() {
    if (!thoughtWindow || thoughtWindow.isDestroyed()) return;
    const anchor = ballContentBounds();
    if (!anchor) return;
    const bounds = thoughtBounds(workAreaFor(anchor), anchor);
    const frame = windowBounds(bounds);
    const current = typeof thoughtWindow.getBounds === 'function' ? thoughtWindow.getBounds() : undefined;
    if (current && current.x === frame.x && current.y === frame.y &&
        current.width === frame.width && current.height === frame.height) return;
    thoughtWindow.setBounds(frame);
  }

  function syncThoughtWindow() {
    if (!thoughtWindow || thoughtWindow.isDestroyed() || !thoughtsReady) return;
    const visible = ballOnly() && !editor.area && !expanded && thoughtRects.length > 0 && !!state?.thoughts?.length;
    if (visible) {
      positionThoughtWindow();
      if (process.platform !== 'win32') {
        try { thoughtWindow.setIgnoreMouseEvents(true, { forward: true }); } catch { /* ignore */ }
      }
      if (!thoughtWindow.isVisible()) thoughtWindow.showInactive();
    } else if (thoughtWindow.isVisible()) {
      thoughtWindow.hide();
    }
  }

  function refresh() {
    if (!ready || ball.isDestroyed()) return;
    if (enabled && (!main || main.isDestroyed() || !main.isVisible() || main.isMinimized())) {
      showBall();
      ensureThoughtsIfNeeded();
    } else {
      collapse();
      offset = undefined;
      if (!opening || !enabled) setBallShown(false);
      thoughtRects = [];
      if (thoughtWindow && !thoughtWindow.isDestroyed() && thoughtWindow.isVisible()) thoughtWindow.hide();
    }
    publish();
    syncThoughtWindow();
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

  function onGesture(event: Electron.IpcMainEvent, action: string, colors?: unknown, frame?: unknown) {
    if (opening || !ballShown || ball.isDestroyed() || !ball.isVisible() || event.senderFrame !== event.sender.mainFrame) return;
    const fromBall = event.sender === ball.webContents;
    const fromThoughts = Boolean(thoughtWindow && !thoughtWindow.isDestroyed() && event.sender === thoughtWindow.webContents);
    const fromPanel = Boolean(expanded && panel && !panel.isDestroyed() && event.sender === panel.webContents);
    if (!fromBall && !fromThoughts && !fromPanel) return;
    if (fromThoughts) {
      if (typeof action !== 'string' || !ballOnly() || expanded || !thoughtWindow?.isVisible()) return;
      const thought = state?.thoughts?.find(item => action === 'thought:' + item.id || action === 'dismiss:' + item.id);
      if (!thought || !state || state.modal) return;
      if (action === 'dismiss:' + thought.id) {
        if (main && !main.isDestroyed()) main.webContents.send('vigil:navigate', { thoughtId: thought.id });
        return;
      }
      if (action !== 'thought:' + thought.id) return;
      offset = undefined;
      collapse();
      if (thoughtWindow && !thoughtWindow.isDestroyed() && thoughtWindow.isVisible()) thoughtWindow.hide();
      open({ ...thoughtNavigation(thought.action), thoughtId: thought.id });
      return;
    }
    const picked = pickedLauncherArea(action, fromBall);
    if (picked && state?.picking && (fromBall || (fromPanel && panelMode === 'panel' && panel?.isVisible()))) {
      offset = undefined;
      clearTimeout(closeTimer);
      if (fromBall) collapse();
      const anchor = (fromBall ? ball : panel)?.getBounds();
      if (anchor) editor.open(picked, anchor, colors, frame);
      syncThoughtWindow();
      return;
    }
    if (action === 'enter') {
      clearTimeout(closeTimer);
    } else if (action === 'leave') {
      clearTimeout(closeTimer);
      // Moving into the editor must not fold away the panel part being edited.
      if (!editor.area || editor.area === 'ball') closeTimer = setTimeout(collapse, 420);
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
        if (thoughtWindow && !thoughtWindow.isDestroyed() && thoughtWindow.isVisible()) thoughtWindow.hide();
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
        publish();
        syncThoughtWindow();
      }
    } else if (state && main && !main.isDestroyed()) {
      const tab = launcherTabs.find(t => t === action);
      if (action === 'updates' && state.update && !state.modal) {
        collapse();
        open({ openUpdates: true });
      } else if (tab && !state.modal) {
        collapse();
        open({ tab });
      } else if (launcherControls.some(c => c === action)) {
        main.webContents.send('vigil:orb-control', action);
      }
    }
  }

  function onThoughtsShape(event: Electron.IpcMainEvent, raw: unknown) {
    if (!thoughtWindow || thoughtWindow.isDestroyed() || event.sender !== thoughtWindow.webContents) return;
    if (event.senderFrame !== event.sender.mainFrame) return;
    thoughtRects = clampThoughtShapeRects(
      raw,
      thoughtWindowSize.width,
      thoughtWindowSize.height,
      MAX_THOUGHT_RECTS,
    );
    if (process.platform === 'win32' && thoughtRects.length > 0) {
      try { thoughtWindow.setShape(thoughtRects); } catch { /* ignore invalid native shape */ }
    }
    syncThoughtWindow();
  }

  function onThoughtsHover(event: Electron.IpcMainEvent, hovered: boolean) {
    if (!thoughtWindow || thoughtWindow.isDestroyed() || event.sender !== thoughtWindow.webContents) return;
    if (event.senderFrame !== event.sender.mainFrame) return;
    if (process.platform !== 'win32') {
      try { thoughtWindow.setIgnoreMouseEvents(!hovered, { forward: true }); } catch { /* ignore */ }
    }
  }

  ipcMain.on('launcher:gesture', onGesture);
  ipcMain.on('launcher:thoughts-shape', onThoughtsShape);
  ipcMain.on('launcher:thoughts-hover', onThoughtsHover);
  ball.once('ready-to-show', () => {
    ready = true;
    publish();
    refresh();
  });
  load(ball, '#/launcher');

  return {
    beginFolding() {
      cancelFocusTimers();
      clearTimeout(opening);
      opening = undefined;
      showBall();
    },
    beginOpening() {
      if (opening || !ballShown || !enabled || ball.isDestroyed() || !ball.isVisible()) return;
      opening = setTimeout(finishOpening, 650);
    },
    finishOpening,
    confirmLook: editor.confirm,
    setState(next: LauncherState | null) {
      state = launcherSummary(next);
      if (!state?.picking) editor.close();
      if (!state) {
        thoughtRects = [];
        collapse();
      } else {
        ensureThoughtsIfNeeded();
      }
      publish();
      syncThoughtWindow();
    },
    get enabled() { return enabled; },
    canAutoHide,
    dismissBackground(fold: () => void) {
      if (!main || !canAutoHide() || state?.modal) return;
      cancelFocusTimers();
      fold();
    },
    setEnabled(value: boolean) {
      cancelFocusTimers();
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
      cancelFocusTimers();
      blurHideSuspendCount += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        blurHideSuspendCount = Math.max(0, blurHideSuspendCount - 1);
      };
    },
    follow(window: BrowserWindow, onAutoFold?: () => void) {
      cancelFocusTimers();
      main = window;
      window.webContents.on('did-start-loading', () => {
        state = null;
        editor.close();
        thoughtRects = [];
        collapse();
        publish();
        syncThoughtWindow();
      });
      const reset = () => {
        cancelFocusTimers();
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
      editor.dispose();
      clearTimeout(opening);
      opening = undefined;
      cancelFocusTimers();
      main = undefined;
      screen.off('display-removed', keepOnScreen);
      screen.off('display-metrics-changed', keepOnScreen);
      ipcMain.off('launcher:gesture', onGesture);
      ipcMain.off('launcher:thoughts-shape', onThoughtsShape);
      ipcMain.off('launcher:thoughts-hover', onThoughtsHover);
      collapse();
      if (thoughtWindow && !thoughtWindow.isDestroyed()) thoughtWindow.destroy();
      thoughtWindow = undefined;
      thoughtsLoaded = false;
      thoughtsReady = false;
      thoughtRects = [];
      if (panel && !panel.isDestroyed()) panel.destroy();
      if (!ball.isDestroyed()) ball.destroy();
    },
  };
}
