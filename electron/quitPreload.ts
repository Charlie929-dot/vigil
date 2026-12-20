import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('quitPrompt', {
  read: () => ipcRenderer.invoke('quit:info'),
  choose: (index: number) => ipcRenderer.send('quit:choose', index),
  verifyToken: (token: string) => ipcRenderer.invoke('quit:verify-token', token),
  requestQuit: (reason: string) => ipcRenderer.invoke('quit:request', reason),
  copyText: (text: string) => ipcRenderer.invoke('quit:copy-text', text),
  readClipboardText: () => ipcRenderer.invoke('quit:read-clipboard'),
  onApproved: (cb: () => void) => {
    const handler = () => cb();
    ipcRenderer.on('quit:approved', handler);
    return () => ipcRenderer.removeListener('quit:approved', handler);
  },
});
