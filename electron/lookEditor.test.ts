import { expect, it, vi } from 'vitest';
import { createLookEditor } from './lookEditor';
import type { BrowserWindow } from 'electron';
import type { LauncherState } from '../src/engine/launcher';

const ipc = vi.hoisted(() => ({ handle: vi.fn(), removeHandler: vi.fn() }));
const windows = vi.hoisted(() => [] as Array<Record<string, any>>);
vi.mock('electron', () => ({
  ipcMain: ipc,
  screen: { getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 900, height: 700 } }) },
  BrowserWindow: class {
    webContents = { mainFrame: {}, setWindowOpenHandler: vi.fn(), on: vi.fn(), once: vi.fn(), send: vi.fn() };
    on = vi.fn();
    once = vi.fn();
    show = vi.fn();
    showInactive = vi.fn();
    setBounds = vi.fn();
    isDestroyed = () => false;
    destroy = vi.fn();
    constructor() { windows.push(this as unknown as Record<string, any>); }
  },
}));

function setup(state: Partial<LauncherState> = {}) {
  ipc.handle.mockClear();
  const send = vi.fn();
  const publish = vi.fn();
  const owner = { webContents: { send }, isDestroyed: () => false } as unknown as BrowserWindow;
  let win!: BrowserWindow;
  const editor = createLookEditor(w => { win = w; }, () => owner, () => ({ picking: true, ...state } as LauncherState), publish);
  const request = (...args: unknown[]) => ipc.handle.mock.calls[0][1]({ sender: win.webContents, senderFrame: win.webContents.mainFrame }, ...args);
  return { editor, send, publish, request, win: () => win };
}

it('only forwards sampled colors and rejects late and duplicate save claims', async () => {
  vi.useFakeTimers();
  const { editor, send, request } = setup();
  try {
    editor.open('ball', { x: 0, y: 0, width: 70, height: 70 },
      { color: '#aabbcc', 'background-color': '#112233', 'border-color': 'invalid', extra: 'ignored' });
    expect(request('read').colors).toEqual({ color: '#aabbcc', 'background-color': '#112233' });
    const first = request('save', { ball: { palette: 'jade' } });
    const id = send.mock.calls[0][1].saveLauncherLook.id;
    vi.advanceTimersByTime(5001);
    expect(await first).toBe(false);
    const retry = request('save', { ball: { palette: 'plum' } });
    const next = send.mock.calls[1][1].saveLauncherLook.id;
    expect(editor.confirm(id, 'claim')).toBe(false);
    expect(editor.confirm(next, 'claim')).toBe(true);
    expect(editor.confirm(next, 'claim')).toBe(false);
    vi.advanceTimersByTime(5001);
    expect(editor.confirm(next, true)).toBe(true);
    expect(await retry).toBe(true);
  } finally {
    editor.dispose();
    vi.useRealTimers();
  }
});

it('shows without focus, switches parts in place and saves every opened part together', () => {
  const { editor, send, request, win } = setup({ panel: { palette: 'clay' } });
  try {
    editor.open('ball', { x: 0, y: 0, width: 70, height: 70 });
    const window = win() as unknown as Record<string, any>;
    window.once.mock.calls.find(([name]: [string]) => name === 'ready-to-show')[1]();
    expect(window.showInactive).toHaveBeenCalled();
    expect(window.show).not.toHaveBeenCalled();
    expect(request('preview', { palette: 'plum' }, 'ball')).toBe(true);
    expect(request('preview', { palette: 'plum' }, 'panel')).toBe(false);

    editor.open('panel', { x: 300, y: 200, width: 120, height: 180 });
    expect(windows.filter(w => w === window)).toHaveLength(1);
    expect(window.setBounds).toHaveBeenCalled();
    expect(window.webContents.send).toHaveBeenCalledWith('launcher-editor:switch');
    const read = request('read');
    expect(read.area).toBe('panel');
    expect(read.prefs.ball).toEqual({ palette: 'plum' });
    expect(read.prefs.panel).toEqual({ palette: 'clay' });
    expect(editor.drafts).toEqual({ ball: { palette: 'plum' }, panel: { palette: 'clay' } });

    expect(request('save', { panelDial: { palette: 'jade' } })).toBe(false);
    expect(send).not.toHaveBeenCalled();
    void request('save', { ball: { palette: 'plum' }, panel: undefined });
    const saved = send.mock.calls[0][1].saveLauncherLook;
    expect(saved.edits).toEqual([{ area: 'ball', look: { palette: 'plum' } }, { area: 'panel', look: undefined }]);
  } finally {
    editor.dispose();
  }
});

it('rejects invalid looks for any part', () => {
  const { editor, request } = setup();
  try {
    editor.open('ball', { x: 0, y: 0, width: 70, height: 70 });
    expect(() => request('save', { ball: { palette: 'neon' } })).toThrow();
    expect(() => request('preview', { custom: { diameter: '999px' } }, 'ball')).toThrow();
  } finally {
    editor.dispose();
  }
});
