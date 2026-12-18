import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('quitPrompt', {
  read: () => ipcRenderer.invoke('quit:info'),
  choose: (index: number) => ipcRenderer.send('quit:choose', index),
});
