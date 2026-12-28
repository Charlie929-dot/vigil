import { BrowserWindow, type BrowserWindowConstructorOptions } from 'electron';
import { contentBounds } from '../src/engine/overlayLayout';

type Overlay = 'launcher' | 'thoughts' | 'warning' | 'quit' | 'shield' | 'app-change';

export function createOverlay(kind: Overlay, options: BrowserWindowConstructorOptions) {
  const win = new BrowserWindow({
    title: '', frame: false, thickFrame: false, hasShadow: false, roundedCorners: false,
    autoHideMenuBar: true, show: false, skipTaskbar: true, alwaysOnTop: true,
    minimizable: false, maximizable: false, fullscreenable: false, resizable: false,
    transparent: kind !== 'shield',
    backgroundColor: kind === 'shield' ? '#F6F3EC' : '#00000000',
    ...options,
  });
  win.on('page-title-updated', event => event.preventDefault());
  if (process.platform === 'win32') {
    win.removeMenu();
    // The shield must cover the entire target, including its title bar.
    // The thoughts window manages its own per-bubble shape from renderer hit rects.
    if (kind !== 'shield' && kind !== 'thoughts') {
      const updateShape = () => {
        const [width, height] = win.getContentSize();
        const region = contentBounds({ x: 0, y: 0, width, height });
        if (width > 0 && region.height > 0) win.setShape([region]);
      };
      win.once('ready-to-show', updateShape);
      win.on('resize', updateShape);
    }
  }
  return win;
}
