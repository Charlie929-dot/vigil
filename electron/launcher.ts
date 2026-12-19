import path from 'node:path';
import { BrowserWindow, ipcMain, screen, type Point } from 'electron';

const width = 96;
const height = 92;

export function createLauncher(
  load: (window: BrowserWindow, route: string) => void,
  open: () => void,
) {
  const area = screen.getPrimaryDisplay().workArea;
  const ball = new BrowserWindow({
    title: '', width, height,
    minWidth: width, minHeight: height, maxWidth: width, maxHeight: height,
    minimizable: false, maximizable: false, fullscreenable: false,
    x: area.x + area.width - width - 12,
    y: area.y + Math.round((area.height - height) / 2),
    frame: false, thickFrame: false, transparent: true, backgroundColor: '#00000000',
    hasShadow: false, roundedCorners: false, resizable: false,
    show: false, skipTaskbar: true, focusable: false, alwaysOnTop: true,
    webPreferences: {
      sandbox: true, contextIsolation: true, nodeIntegration: false,
      partition: 'vigil-launcher',
      preload: path.join(__dirname, 'launcherPreload.js'),
    },
  });
  ball.on('page-title-updated', event => event.preventDefault());
  ball.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  ball.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  ball.webContents.on('will-navigate', event => event.preventDefault());

  let main: BrowserWindow | undefined;
  let ready = false;
  let tone='normal';
  function sendTone(){
    if(ready && !ball.isDestroyed())ball.webContents.send('launcher:tone',tone);
  }
  ball.webContents.on('did-finish-load',sendTone);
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
      ball.hide();
    }
  }

  function place(point: Point) {
    const bounds = screen.getDisplayNearestPoint(point).workArea;
    const x = Math.round(Math.max(bounds.x, Math.min(point.x, bounds.x + bounds.width - width)));
    const y = Math.round(Math.max(bounds.y, Math.min(point.y, bounds.y + bounds.height - height)));
    const current = ball.getBounds();
    if (current.width === width && current.height === height) {
      ball.setPosition(x, y);
    } else {
      ball.setBounds({ x, y, width, height });
    }
  }
  function keepOnScreen() {
    if (!ball.isDestroyed()) place(ball.getBounds());
  }
  screen.on('display-removed', keepOnScreen);
  screen.on('display-metrics-changed', keepOnScreen);
  ball.on('resize', () => {
    const bounds = ball.getBounds();
    if (bounds.width !== width || bounds.height !== height) place(bounds);
  });

  // Use desktop coordinates so moving the window doesn't move the drag origin.
  let offset: Point | undefined;
  function onGesture(event: Electron.IpcMainEvent, action: string) {
    if (ball.isDestroyed() || event.sender !== ball.webContents || !ball.isVisible()) return;
    const cursor = screen.getCursorScreenPoint();
    if (action === 'start') {
      const bounds = ball.getBounds();
      offset = { x: cursor.x - bounds.x, y: cursor.y - bounds.y };
    } else if (action === 'move' && offset) {
      place({ x: cursor.x - offset.x, y: cursor.y - offset.y });
    } else if (action === 'open') {
      offset = undefined;
      open();
    }
  }
  ipcMain.on('launcher:gesture', onGesture);
  ball.once('ready-to-show', () => {
    ready = true;
    sendTone();
    refresh();
  });
  load(ball, '#/launcher');

  return {
    setTone(next:string){
      if(['normal','focus','attention','fault','partial','pending','low'].includes(next)){tone=next;sendTone()}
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
      if (!ball.isDestroyed()) ball.destroy();
    },
  };
}
