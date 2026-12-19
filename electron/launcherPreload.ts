import { contextBridge, ipcRenderer } from 'electron';
import type { LauncherState } from '../src/engine/launcher';

// The isolated windows receive a small summary, never the privileged desktop bridge.
type Listener = (state: LauncherState | null, expanded: boolean) => void;
let latest: LauncherState | null = null;
let expanded = false;
const listeners = new Set<Listener>();
ipcRenderer.on('launcher:state', (_event, next: LauncherState | null, open: boolean) => {
  latest = next;
  expanded = open;
  for (const listener of listeners) listener(latest, expanded);
});
contextBridge.exposeInMainWorld('vigilLauncher', {
  send: (action: string) => ipcRenderer.send('launcher:gesture', action),
  subscribe(listener: Listener) {
    listeners.add(listener);
    listener(latest, expanded);
    return () => { listeners.delete(listener); };
  },
});
