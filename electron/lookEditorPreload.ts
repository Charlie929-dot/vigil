import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('launcherEditor', {
  read: () => ipcRenderer.invoke('launcher-editor:request', 'read'),
  preview: (look: unknown, area: unknown) => ipcRenderer.invoke('launcher-editor:request', 'preview', look, area),
  save: (looks: unknown) => ipcRenderer.invoke('launcher-editor:request', 'save', looks),
  onSwitch(listener: () => void) {
    const handle = () => listener();
    ipcRenderer.on('launcher-editor:switch', handle);
    return () => { ipcRenderer.removeListener('launcher-editor:switch', handle); };
  },
});
