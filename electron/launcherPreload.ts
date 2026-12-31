import { contextBridge, ipcRenderer } from 'electron';
import type { LauncherState } from '../src/engine/launcher';

if (process.platform === 'win32') {
  let shown = false;
  const apply = () => {
    if (location.hash !== '#/launcher' || !document.documentElement) return;
    document.documentElement.dataset.ballVisible = String(shown);
  };
  ipcRenderer.on('launcher:visible', (_event, visible: boolean) => {
    shown = visible;
    apply();
  });
  window.addEventListener('DOMContentLoaded', apply, { once: true });
}

// The isolated windows receive a small summary, never the privileged desktop bridge.
type LauncherPanelMode = 'panel' | 'radial' | null;
type LauncherSide = 'left' | 'right';
type Listener = (state: LauncherState | null, expanded: boolean, mode: LauncherPanelMode, side: LauncherSide) => void;
type PulseListener = (kind: 'absorb' | 'bloom') => void;
let latest: LauncherState | null = null;
let expanded = false;
let mode: LauncherPanelMode = null;
let side: LauncherSide = 'left';
const listeners = new Set<Listener>();
const pulseListeners = new Set<PulseListener>();
ipcRenderer.on('launcher:state', (_event, next: LauncherState | null, open: boolean, nextMode: LauncherPanelMode = null, nextSide: LauncherSide = 'left') => {
  latest = next;
  expanded = open;
  mode = open ? (nextMode ?? 'panel') : null;
  side = nextSide === 'right' ? 'right' : 'left';
  for (const listener of listeners) listener(latest, expanded, mode, side);
});
ipcRenderer.on('launcher:pulse', (_event, kind: 'absorb' | 'bloom') => {
  for (const listener of pulseListeners) listener(kind);
});
contextBridge.exposeInMainWorld('vigilLauncher', {
  send: (action: string, colors?: Record<string, string>, frame?: unknown) => ipcRenderer.send('launcher:gesture', action, colors, frame),
  subscribe(listener: Listener) {
    listeners.add(listener);
    listener(latest, expanded, mode, side);
    return () => { listeners.delete(listener); };
  },
  onPulse(listener: PulseListener) {
    pulseListeners.add(listener);
    return () => { pulseListeners.delete(listener); };
  },
  reportShape(rects: unknown) {
    ipcRenderer.send('launcher:thoughts-shape', rects);
  },
  setThoughtsHover(hovered: boolean) {
    ipcRenderer.send('launcher:thoughts-hover', Boolean(hovered));
  },
});
