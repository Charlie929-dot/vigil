import { EventEmitter } from 'node:events';
import type { BrowserWindow } from 'electron';
import { afterEach, expect, it, vi } from 'vitest';
import { createLauncher } from './launcher';
import { launcherSummary } from '../src/engine/launcher';
import { freshTimer } from '../src/engine/focusTimer';
import type { LauncherThought } from '../src/engine/thoughts';

const ipcHandlers = new Map<string, (event: unknown, ...args: unknown[]) => void>();
const created: Array<{
  kind: string;
  win: FakeWindow;
}> = [];

class FakeWebContents extends EventEmitter {
  id: number;
  mainFrame: FakeWebContents;
  send = vi.fn();
  setWindowOpenHandler = vi.fn();
  constructor(id: number) {
    super();
    this.id = id;
    this.mainFrame = this;
  }
}

class FakeWindow extends EventEmitter {
  static nextId = 1;
  webContents = new FakeWebContents(FakeWindow.nextId++);
  bounds: { x: number; y: number; width: number; height: number };
  visible = false;
  destroyed = false;
  showInactive = vi.fn(() => { this.visible = true; });
  hide = vi.fn(() => { this.visible = false; });
  setShape = vi.fn();
  setIgnoreMouseEvents = vi.fn();
  setVisibleOnAllWorkspaces = vi.fn();
  setBounds = vi.fn((bounds: { x: number; y: number; width: number; height: number }) => {
    this.bounds = { ...bounds };
  });
  constructor(public kind: string, options: { x: number; y: number; width: number; height: number }) {
    super();
    this.bounds = { x: options.x, y: options.y, width: options.width, height: options.height };
  }
  isDestroyed() { return this.destroyed; }
  isVisible() { return this.visible; }
  getBounds() { return { ...this.bounds }; }
  destroy = vi.fn(() => {
    this.destroyed = true;
    this.visible = false;
    this.emit('closed');
  });
}

vi.mock('electron', () => ({
  screen: {
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 720 } }),
    getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 720 } }),
    getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 720 } }),
    getCursorScreenPoint: () => ({ x: 100, y: 100 }),
    on: vi.fn(),
    off: vi.fn(),
  },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn(),
    on: (channel: string, handler: (event: unknown, ...args: unknown[]) => void) => {
      ipcHandlers.set(channel, handler);
    },
    off: (channel: string) => {
      ipcHandlers.delete(channel);
    },
  },
}));

vi.mock('./overlayWindow', () => ({
  createOverlay: (kind: string, options: { x: number; y: number; width: number; height: number }) => {
    const win = new FakeWindow(kind, options);
    created.push({ kind, win });
    return win;
  },
}));

function setup() {
  created.length = 0;
  ipcHandlers.clear();
  const open = vi.fn();
  const launcher = createLauncher((win, route) => {
    if (route === '#/launcher') {
      // Keep the ball at the right edge like a freshly started desktop session.
      (win as unknown as FakeWindow).bounds = { x: 1280 - 96 - 12, y: 300, width: 96, height: 136 };
    }
  }, open);
  const ball = created[0].win;
  // Ball bounds are set after createLauncher creates the surface.
  ball.bounds = { x: 1280 - 96 - 12, y: 300, width: 96, height: 136 };

  const win = Object.assign(new EventEmitter(), {
    webContents: Object.assign(new EventEmitter(), { send: vi.fn() }),
    hide: vi.fn(() => { win.visible = false; }),
    isFocused: vi.fn(() => true),
    visible: true,
    isVisible: vi.fn(() => win.visible),
    isEnabled: () => true,
    isMinimized: vi.fn(() => false),
    isDestroyed: () => false,
    minimize: vi.fn(),
  });
  launcher.follow(win as unknown as BrowserWindow, vi.fn());
  ball.emit('ready-to-show');
  return { launcher, ball, win, open };
}

function state(thoughts?: LauncherThought[]) {
  return launcherSummary({
    status: '守护中', tone: 'normal', timer: freshTimer('focus'),
    tasks: 0, focus: 0, night: false, local: true, remaining: null, modal: false,
    ...(thoughts ? { thoughts } : {}),
  })!;
}

afterEach(() => {
  vi.restoreAllMocks();
});

it('only creates and shows the thought overlay while the main window is hidden', () => {
  const { launcher, ball, win, open } = setup();
  launcher.setState(state([{ id: 'update:1', kind: 'update', text: '发现新版本 v2.3.0', action: 'updates' }]));
  expect(created.filter((entry) => entry.kind === 'thoughts')).toHaveLength(0);

  win.visible = false;
  win.emit('hide');
  const thoughtEntries = created.filter((entry) => entry.kind === 'thoughts');
  expect(thoughtEntries).toHaveLength(1);
  const thoughts = thoughtEntries[0].win;
  expect(thoughts.visible).toBe(false);

  thoughts.webContents.emit('did-finish-load');
  expect(thoughts.webContents.send).toHaveBeenCalled();
  thoughts.emit('ready-to-show');
  const shape = ipcHandlers.get('launcher:thoughts-shape')!;
  shape({
    sender: thoughts.webContents,
    senderFrame: thoughts.webContents.mainFrame,
  }, [{ x: 10, y: 60, width: 200, height: 48 }]);
  expect(thoughts.setShape).toHaveBeenCalledWith([{ x: 10, y: 60, width: 200, height: 48 }]);
  expect(thoughts.visible).toBe(true);
  expect(thoughts.setBounds).toHaveBeenCalled();
  expect(thoughts.bounds).toMatchObject({ width: 252, y: -24 });
  expect(thoughts.bounds.y + thoughts.bounds.height).toBe(ball.bounds.y + 24 + 12);

  // A thought window click maps its id to a fixed navigation target.
  const gesture = ipcHandlers.get('launcher:gesture')!;
  const event = { sender: thoughts.webContents, senderFrame: thoughts.webContents.mainFrame };
  const pending = state([{ id: 'update:1', kind: 'update', text: '发现新版本', action: 'updates' }]);
  launcher.setState({ ...pending, modal: true });
  expect(thoughts.visible).toBe(false);
  gesture(event, 'thought:update:1');
  expect(open).not.toHaveBeenCalled();
  launcher.setState(pending);
  expect(thoughts.visible).toBe(true);
  gesture(event, 'dismiss:stale');
  expect(win.webContents.send).not.toHaveBeenCalled();
  gesture(event, 'dismiss:update:1');
  expect(win.webContents.send).toHaveBeenCalledWith('vigil:navigate', { thoughtId: 'update:1' });
  expect(open).not.toHaveBeenCalled();
  gesture({
    sender: thoughts.webContents,
    senderFrame: thoughts.webContents.mainFrame,
  }, 'thought:update:1');
  expect(open).toHaveBeenCalledWith({ openUpdates: true, fromThought: true, thoughtId: 'update:1' });
  expect(thoughts.visible).toBe(false);
  expect(ball.visible).toBe(true);

  launcher.dispose();
});

it('ignores shape and gesture messages from other windows or unknown thought ids', () => {
  const { launcher, ball, win, open } = setup();
  launcher.setState(state([{ id: 'plan:1', kind: 'plan', text: '计划时间到了', action: 'today' }]));
  win.visible = false;
  win.emit('hide');
  const thoughts = created.find((entry) => entry.kind === 'thoughts')!.win;
  thoughts.webContents.emit('did-finish-load');
  thoughts.emit('ready-to-show');

  const shape = ipcHandlers.get('launcher:thoughts-shape')!;
  shape({ sender: ball.webContents, senderFrame: ball.webContents.mainFrame }, [{ x: 0, y: 60, width: 90, height: 40 }]);
  expect(thoughts.setShape).not.toHaveBeenCalled();
  shape({ sender: thoughts.webContents, senderFrame: thoughts.webContents.mainFrame }, [
    { x: -10, y: 10, width: 9999, height: 9999 },
    { x: 'bad', y: 20, width: 10, height: 10 },
  ] as never);
  expect(thoughts.setShape).toHaveBeenCalledWith([{ x: 0, y: 24, width: 252, height: 348 }]);

  const gesture = ipcHandlers.get('launcher:gesture')!;
  gesture({ sender: thoughts.webContents, senderFrame: thoughts.webContents.mainFrame }, 'thought:missing');
  gesture({ sender: thoughts.webContents, senderFrame: thoughts.webContents.mainFrame }, 'open');
  gesture({ sender: ball.webContents, senderFrame: ball.webContents.mainFrame }, 'thought:plan:1');
  expect(open).not.toHaveBeenCalled();
  launcher.dispose();
});

it('hides the thought overlay while the quick panel is expanded and when disabled', () => {
  const { launcher, win } = setup();
  launcher.setState(state([{ id: 'plan:1', kind: 'plan', text: '计划时间到了', action: 'today' }]));
  win.visible = false;
  win.emit('hide');
  const thoughts = created.find((entry) => entry.kind === 'thoughts')!.win;
  thoughts.webContents.emit('did-finish-load');
  thoughts.emit('ready-to-show');
  const shape = ipcHandlers.get('launcher:thoughts-shape')!;
  const event = { sender: thoughts.webContents, senderFrame: thoughts.webContents.mainFrame };
  shape(event, [{ x: 10, y: 60, width: 200, height: 48 }]);
  expect(thoughts.visible).toBe(true);

  const gesture = ipcHandlers.get('launcher:gesture')!;
  gesture({
    sender: created[0].win.webContents,
    senderFrame: created[0].win.webContents.mainFrame,
  }, 'expand');
  expect(thoughts.visible).toBe(false);

  launcher.setEnabled(false);
  expect(thoughts.visible).toBe(false);
  launcher.dispose();
  expect(thoughts.destroyed).toBe(true);
  expect(ipcHandlers.has('launcher:thoughts-shape')).toBe(false);
});
