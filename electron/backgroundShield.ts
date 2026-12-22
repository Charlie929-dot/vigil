import { BrowserWindow, screen } from 'electron';
import { exposedWindows, type Layer } from '../src/engine/exposedWindows';
import { createOverlay } from './overlayWindow';

export class BackgroundShield {
  private panels = new Map<number, { win: BrowserWindow; shape: string }>();

  clear() {
    for (const { win } of this.panels.values()) if (!win.isDestroyed()) win.destroy();
    this.panels.clear();
  }

  render(layers: Layer[], blocked: (layer: Layer) => boolean) {
    const own = new Set<number>();
    for (const { win } of this.panels.values()) {
      if (!win.isDestroyed()) own.add(win.getNativeWindowHandle().readUInt32LE());
    }
    const visible = layers.filter(w => !own.has(w.hwnd));
    const live = new Set<number>();
    for (const { id, bounds } of screen.getAllDisplays().slice(0, 8)) {
      live.add(id);
      const physical = screen.dipToScreenRect(null, bounds);
      const mask = exposedWindows(physical, visible, blocked);
      let panel = this.panels.get(id);
      if (!mask.length) {
        if (panel && !panel.win.isDestroyed() && panel.shape) {
          panel.win.hide();
          panel.shape = '';
        }
        continue;
      }
      const pieces = mask.map(r => {
        const dip = screen.screenToDipRect(null, r);
        return { ...dip, x: dip.x - bounds.x, y: dip.y - bounds.y };
      });
      const shape = JSON.stringify([bounds, pieces]);
      if (!panel || panel.win.isDestroyed()) {
        const win = createOverlay('shield', {
          ...bounds, focusable: false, movable: false, backgroundColor: '#253832',
          webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
        });
        panel = { win, shape: '' };
        this.panels.set(id, panel);
      }
      if (shape === panel.shape) continue;
      const { win } = panel;
      win.setBounds(bounds);
      win.setShape(pieces);
      if (!win.isVisible()) win.showInactive();
      panel.shape = shape;
    }
    for (const [id, panel] of this.panels) {
      if (live.has(id)) continue;
      panel.win.destroy();
      this.panels.delete(id);
    }
  }
}
