import { contextBridge, ipcRenderer } from 'electron';
import type { ShieldOverlayPayload, WarningBannerPayload } from './sharedTypes';

// Least-privilege preload for SHIELD and WARNING overlay windows only.
function bufferedOverlay<T>(channel: string) {
  let latest: T | undefined;
  const listeners = new Set<(data: T) => void>();
  ipcRenderer.on(channel, (_event, payload: T) => {
    latest = payload;
    for (const cb of listeners) cb(payload);
  });
  return (cb: (data: T) => void) => {
    listeners.add(cb);
    if (latest) cb(latest);
    return () => {
      listeners.delete(cb);
    };
  };
}

const overlayApi = {
  isDesktop: true as const,
  shieldRequest: (input: unknown) => ipcRenderer.invoke('vigil:shield-request', input),
  shieldAction: (
    action: 'return' | 'negotiate' | 'grace' | 'emergency' | 'report',
    targetName?: string, recordKey?:string,
  ): Promise<void> => ipcRenderer.invoke('vigil:shield-action', { action, targetName, recordKey }),
  resizeWarning: (dims: { width: number; height: number; edge?: 'center' | 'left' | 'right' }): void => {
    ipcRenderer.send('warning:resize', dims);
  },
  copyText: (text: string): Promise<void> => ipcRenderer.invoke('vigil:copy-text', text),
  onShieldData: bufferedOverlay<ShieldOverlayPayload>('shield:data'),
  onWarningData: bufferedOverlay<WarningBannerPayload>('warning:data'),
};

contextBridge.exposeInMainWorld('vigilDesktop', overlayApi);
contextBridge.exposeInMainWorld('vigil', overlayApi);
