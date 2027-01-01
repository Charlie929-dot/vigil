import { contextBridge, ipcRenderer } from 'electron';
import type {
  IpcEventChannel,
  IpcEventMap,
  IpcInvokeChannel,
  IpcInvokeMap,
  IpcSendChannel,
  IpcSendMap,
  ShieldRequestInput,
} from './ipcContract';

// Least-privilege preload for SHIELD, WARNING, and APP-CHANGE-TOAST overlay windows only.
function bufferedChannel<K extends IpcEventChannel>(channel: K) {
  let latest: IpcEventMap[K] | undefined;
  const listeners = new Set<(...args: IpcEventMap[K]) => void>();
  ipcRenderer.on(channel, (_event, ...args: unknown[]) => {
    const typed = args as IpcEventMap[K];
    latest = typed;
    for (const cb of listeners) cb(...typed);
  });
  return (cb: (...args: IpcEventMap[K]) => void) => {
    listeners.add(cb);
    if (latest !== undefined) cb(...latest);
    return () => {
      listeners.delete(cb);
    };
  };
}

async function invokeClean<K extends IpcInvokeChannel>(
  channel: K,
  ...args: IpcInvokeMap[K]['args']
): Promise<IpcInvokeMap[K]['result']> {
  try {
    return await ipcRenderer.invoke(channel, ...args);
  } catch (err) {
    const message = err instanceof Error ? err.message : '守护服务未响应，请重试';
    throw new Error(message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, ''));
  }
}

function sendTyped<K extends IpcSendChannel>(channel: K, ...args: IpcSendMap[K]): void {
  ipcRenderer.send(channel, ...args);
}

const overlayApi = {
  isDesktop: true as const,
  shieldRequest: (input: ShieldRequestInput) => invokeClean('vigil:shield-request', input),
  shieldAction: (
    action: 'return' | 'negotiate' | 'grace' | 'emergency' | 'report',
    targetName?: string,
    recordKey?: string,
  ): Promise<void> => invokeClean('vigil:shield-action', { action, targetName, recordKey }),
  resizeWarning: (dims: { width: number; height: number; edge?: 'center' | 'left' | 'right' }): void => {
    sendTyped('warning:resize', dims);
  },
  copyText: (text: string): Promise<void> => invokeClean('vigil:copy-text', text),
  onShieldData: bufferedChannel('shield:data'),
  onWarningData: bufferedChannel('warning:data'),
  onWarningFold: bufferedChannel('warning:fold'),
  onAppChangeToastData: bufferedChannel('app-change-toast:data'),
  appChangeToastAction: (action: 'edit' | 'dismiss' | 'later'): Promise<void> =>
    invokeClean('vigil:app-change-toast-action', { action }),
  resizeAppChangeToast: (dims: { width: number; height: number }): void => {
    sendTyped('app-change-toast:resize', dims);
  },
  setAppChangeToastHover: (hovering: boolean): void => {
    sendTyped('app-change-toast:hover', hovering);
  },
};

contextBridge.exposeInMainWorld('vigilDesktop', overlayApi);
contextBridge.exposeInMainWorld('vigil', overlayApi);
