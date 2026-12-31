import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('launcherEditor', {
  read: () => ipcRenderer.invoke('launcher-editor:request', 'read'),
  preview: (look: unknown) => ipcRenderer.invoke('launcher-editor:request', 'preview', look),
  save: (look: unknown) => ipcRenderer.invoke('launcher-editor:request', 'save', look),
});
