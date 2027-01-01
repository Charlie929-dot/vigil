import { validPhoto } from '../src/engine/controlPhoto';
import { BrowserWindow, ipcMain, screen } from 'electron';
import path from 'node:path';
import { colorFields, launcherAreas, palettes, shapes, validLauncherStyle, type LauncherArea, type LauncherEdit, type Look } from '../src/engine/themeOptions';
import type { LauncherState } from '../src/engine/launcher';

function checked(area: LauncherArea, input: unknown): Look | undefined {
  if (input === undefined) return;
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(k => !['palette', 'shape', 'custom', 'photo'].includes(k))) throw Error('Invalid look');
  const { palette, shape, custom, photo } = input as Look;
  if (palette !== undefined && (typeof palette !== 'string' || !Object.hasOwn(palettes, palette))) throw Error('Invalid palette');
  if (shape !== undefined && (typeof shape !== 'string' || !Object.hasOwn(shapes, shape))) throw Error('Invalid shape');
  if (custom !== undefined && !validLauncherStyle(area, custom)) throw Error('Invalid style');
  if (photo !== undefined && !validPhoto(photo)) throw Error('Invalid background');
  return { palette, shape, custom, photo };
}

type Drafts = Partial<Record<LauncherArea, Look | undefined>>;

export function createLookEditor(load: (win: BrowserWindow, route: string) => void,
  owner: () => BrowserWindow | undefined, current: () => LauncherState | null, publish: () => void) {
  let win: BrowserWindow | undefined;
  let area: LauncherArea | undefined;
  let drafts: Drafts = {};
  let colors: Record<string, string> = {};
  let frame: { width: number; height: number; radius: string } | undefined;
  let serial = 0;
  let pending: { id: number; claim: () => boolean; finish: (ok: boolean) => void } | undefined;
  const opened = (key: unknown): key is LauncherArea => typeof key === 'string' && Object.hasOwn(launcherAreas, key) && Object.hasOwn(drafts, key);
  function close() {
    const old = win;
    win = undefined;
    area = undefined;
    drafts = {};
    pending?.finish(false);
    if (old && !old.isDestroyed()) old.destroy();
    if (old) publish();
  }
  function sample(input?: unknown, bounds?: unknown) {
    frame = undefined;
    if (bounds && typeof bounds === 'object') {
      const { width, height, radius } = bounds as Record<string, unknown>;
      if (typeof width === 'number' && width > 0 && width <= 2000 && typeof height === 'number' && height > 0 && height <= 2000 &&
          typeof radius === 'string' && /^\d{1,4}(?:\.\d{1,8})?(?:px|%)$/.test(radius)) frame = { width, height, radius };
    }
    colors = {};
    if (input && typeof input === 'object') {
      for (const key of Object.keys(colorFields)) {
        const value = (input as Record<string, unknown>)[key];
        if (typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value)) colors[key] = value;
      }
    }
  }
  function placement(anchor: Electron.Rectangle) {
    const work = screen.getDisplayMatching(anchor).workArea;
    const width = Math.min(370, work.width), height = Math.min(490, work.height);
    const right = anchor.x + anchor.width + 12;
    const x = right + width <= work.x + work.width ? right : Math.max(work.x, anchor.x - width - 12);
    const y = Math.max(work.y, Math.min(work.y + work.height - height, Math.round(anchor.y + (anchor.height - height) / 2)));
    return { x, y, width, height };
  }
  ipcMain.handle('launcher-editor:request', (event, action, input: unknown, key?: unknown) => {
    const state = current();
    if (!win || win.isDestroyed() || event.sender !== win.webContents || event.senderFrame !== event.sender.mainFrame ||
        !area || !state?.picking || pending) return false;
    if (action === 'read') {
      const { palette, shape, ball, panel, panelButton, panelDial, night } = state;
      return { area, night, colors, frame, prefs: { orbit: { palette, shape }, ball, panel, panelButton, panelDial, ...drafts } };
    }
    if (action === 'preview') {
      const target = key ?? area;
      if (!opened(target)) return false;
      drafts = { ...drafts, [target]: checked(target, input) };
      publish();
      return true;
    }
    if (action !== 'save' || !input || typeof input !== 'object' || Array.isArray(input)) return false;
    const next: Drafts = { ...drafts };
    for (const [target, look] of Object.entries(input)) {
      if (!opened(target)) return false;
      next[target] = checked(target, look);
    }
    drafts = next;
    publish();
    const main = owner();
    if (!main || main.isDestroyed()) return false;
    const id = ++serial;
    const edits: LauncherEdit[] = Object.entries(drafts).map(([target, look]) => ({ area: target as LauncherArea, look }));
    return new Promise<boolean>(resolve => {
      const timer = setTimeout(() => pending?.finish(false), 5000);
      let claimed = false;
      pending = { id, claim() {
        if (claimed) return false;
        claimed = true;
        clearTimeout(timer);
        return true;
      }, finish(ok) { clearTimeout(timer); pending = undefined; resolve(ok); } };
      main.webContents.send('vigil:navigate', { saveLauncherLook: { area, look: drafts[area!], edits, id } });
    });
  });
  return {
    /** Every part opened in this editor session with its unsaved look, for live preview. */
    get drafts(): Drafts { return drafts; },
    get area() { return area; },
    close,
    confirm(id: number, ok: boolean | 'claim') {
      if (!pending || pending.id !== id) return false;
      if (ok === 'claim') return pending.claim();
      pending.finish(ok === true);
      return true;
    },
    open(next: LauncherArea, anchor: Electron.Rectangle, colorSample?: unknown, bounds?: unknown) {
      if (pending) return;
      sample(colorSample, bounds);
      area = next;
      if (!Object.hasOwn(drafts, next)) drafts = { ...drafts, [next]: current()?.[next] };
      if (win && !win.isDestroyed()) {
        win.setBounds(placement(anchor));
        win.webContents.send('launcher-editor:switch');
        publish();
        return;
      }
      const editor = new BrowserWindow({ ...placement(anchor), show: false, frame: false, transparent: true,
        resizable: false, skipTaskbar: true, alwaysOnTop: true, thickFrame: false,
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false,
          partition: 'vigil-launcher', preload: path.join(__dirname, 'lookEditorPreload.js') } });
      win = editor;
      editor.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      editor.webContents.on('will-navigate', e => e.preventDefault());
      const cleanup = () => { if (win === editor) close(); };
      editor.on('closed', cleanup);
      editor.webContents.once('render-process-gone', cleanup);
      editor.webContents.once('did-fail-load', cleanup);
      // Attached like the in-window toolbox: the launcher keeps working and focus stays where the user left it.
      editor.once('ready-to-show', () => { if (win === editor) editor.showInactive(); });
      load(editor, '#/launcher-editor');
    },
    dispose() { ipcMain.removeHandler('launcher-editor:request'); close(); },
  };
}
