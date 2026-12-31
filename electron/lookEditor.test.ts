import { expect, it, vi } from 'vitest';
import { createLookEditor } from './lookEditor';
import type { BrowserWindow } from 'electron';
import type { LauncherState } from '../src/engine/launcher';

const ipc = vi.hoisted(() => ({ handle: vi.fn(), removeHandler: vi.fn() }));
vi.mock('electron', () => ({
  ipcMain: ipc,
  screen: { getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 900, height: 700 } }) },
  BrowserWindow: class {
    webContents = { mainFrame: {}, setWindowOpenHandler: vi.fn(), on: vi.fn(), once: vi.fn() };
    on = vi.fn();
    once = vi.fn();
    isDestroyed = () => false;
    destroy = vi.fn();
  },
}));

it('only forwards sampled colors and rejects late and duplicate save claims', async () => {
  vi.useFakeTimers();
  const send = vi.fn();
  const owner = { webContents: { send }, isDestroyed: () => false } as unknown as BrowserWindow;
  let win!: BrowserWindow;
  const editor = createLookEditor(w => { win = w; }, () => owner, () => ({ picking: true } as LauncherState), vi.fn());
  try {
    editor.open('ball', { x: 0, y: 0, width: 70, height: 70 },
      { color: '#aabbcc', 'background-color': '#112233', 'border-color': 'invalid', extra: 'ignored' });
    const request = ipc.handle.mock.calls[0][1];
    const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
    expect(request(event, 'read').colors).toEqual({ color: '#aabbcc', 'background-color': '#112233' });
    const first = request(event, 'save', { palette: 'jade' });
    const id = send.mock.calls[0][1].saveLauncherLook.id;
    vi.advanceTimersByTime(5001);
    expect(await first).toBe(false);
    const retry = request(event, 'save', { palette: 'plum' });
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
