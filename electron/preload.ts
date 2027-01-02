import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { AttachmentRequest, AttachmentScope } from '../src/goalAttachments';
import type { FocusExpectationRequest, PolicyConfig } from '../src/types';
import type { LauncherState } from '../src/engine/launcher';
import type { AppUpdateState, LocalGuardianConfig } from './sharedTypes';
import type { SendChatOptions } from './sync';
import type {
  IpcEventChannel,
  IpcEventMap,
  IpcInvokeChannel,
  IpcInvokeMap,
  IpcSendChannel,
  IpcSendMap,
} from './ipcContract';

function subscribe<K extends IpcEventChannel>(
  channel: K,
  cb: (...args: IpcEventMap[K]) => void,
): () => void {
  const handler = (_event: Electron.IpcRendererEvent, ...args: unknown[]) =>
    cb(...(args as IpcEventMap[K]));
  ipcRenderer.on(channel, handler);
  return () => {
    ipcRenderer.removeListener(channel, handler);
  };
}

// Buffer events that can arrive before React finishes mounting.
// 'latest' replays the most recent payload to every subscriber (overlay state);
// 'once-pending' queues a single intent until the first subscriber attaches (navigation).
function bufferedChannel<K extends IpcEventChannel>(
  channel: K,
  mode: 'latest' | 'once-pending' = 'latest',
) {
  let buffered: IpcEventMap[K] | undefined;
  const listeners = new Set<(...args: IpcEventMap[K]) => void>();
  ipcRenderer.on(channel, (_event, ...args: unknown[]) => {
    const typed = args as IpcEventMap[K];
    if (mode === 'once-pending') {
      if (listeners.size === 0) {
        buffered = typed;
        return;
      }
      for (const cb of listeners) cb(...typed);
      return;
    }
    buffered = typed;
    for (const cb of listeners) cb(...typed);
  });
  return (cb: (...args: IpcEventMap[K]) => void) => {
    listeners.add(cb);
    if (buffered !== undefined) {
      const next = buffered;
      if (mode === 'once-pending') buffered = undefined;
      cb(...next);
    }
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

const onNavigateBuffered = bufferedChannel('vigil:navigate', 'once-pending');

const api = {
  setOrbState: (state: LauncherState | null) => invokeClean('vigil:orb-state', state),
  setFocusExpectation: (input: FocusExpectationRequest | null) =>
    invokeClean('vigil:set-focus-expectation', input),
  getFocusState: () => invokeClean('vigil:get-focus-state'),
  onFocusEvent: (cb: (...args: IpcEventMap['vigil:focus-event']) => void) => subscribe('vigil:focus-event', cb),
  confirmLauncherLook: (id: number, ok: boolean | 'claim') => invokeClean('vigil:confirm-launcher-look', id, ok),
  onOrbControl: (listener: (...args: IpcEventMap['vigil:orb-control']) => void) => subscribe('vigil:orb-control', listener),
  onOrbTransition: (listener: (...args: IpcEventMap['vigil:orb-transition']) => void) =>
    subscribe('vigil:orb-transition', listener),
  setOrbPassThrough: (pass: boolean) => invokeClean('vigil:orb-pass', pass),
  minimizeOrb: (reason?: 'background') => invokeClean('vigil:orb-minimize', reason),
  setFullScreen: (enabled: boolean) => invokeClean('vigil:set-fullscreen', enabled),
  confirmFullscreenPaint: () => invokeClean('vigil:fullscreen-painted'),
  setZenLock: (locked: boolean) => invokeClean('vigil:set-zen-lock', locked),
  setZenMemoInput: (allowed: boolean) => invokeClean('vigil:set-zen-memo-input', allowed),
  setZenDnd: (enabled: boolean, system = false) => invokeClean('vigil:set-zen-dnd', enabled, system),
  setTheme: (theme: 'day' | 'night') => invokeClean('vigil:set-theme', theme),
  onZenLeave: (cb: () => void) => subscribe('vigil:zen-leave', cb),
  onFullScreenChange: (cb: (fullscreen: boolean) => void) => subscribe('vigil:fullscreen', cb),
  isDesktop: true as const,
  getRuntimeStatus: () => invokeClean('vigil:get-status'),
  getSnapshot: () => invokeClean('vigil:get-snapshot'),
  connectLocalTrial: () => invokeClean('vigil:connect-local'),
  pairRemoteServer: (serverUrl: string, pairingCode: string) =>
    invokeClean('vigil:pair-remote', { serverUrl, pairingCode }),
  setupInitialPolicy: (payload: unknown) => invokeClean('vigil:setup-initial-policy', payload),
  updatePolicy: (policy: PolicyConfig, auditTitle?: string, auditDetail?: string, baseDigest?: string) =>
    invokeClean('vigil:update-policy', { policy, auditTitle, auditDetail, baseDigest }),
  manageCompanions: (input: unknown) => invokeClean('vigil:companions', input),
  listPairedDevices: () => invokeClean('vigil:devices-list'),
  revokePairedDevice: (deviceId: string) => invokeClean('vigil:devices-revoke', { deviceId }),
  rotatePairedDeviceToken: (deviceId: string) => invokeClean('vigil:devices-rotate', { deviceId }),
  guardianRequest: (input: unknown) => invokeClean('vigil:guardian', input),
  goalAttachments: (input: AttachmentRequest) => invokeClean('vigil:goal-attachments', input),
  dropGoalAttachment: async (goalId: string, file: File, scope?: AttachmentScope) => {
    const filePath = webUtils.getPathForFile(file);
    if (filePath) return invokeClean('vigil:drop-goal-attachment', goalId, filePath, scope);
    if (file.size > 16 * 1024 * 1024) throw new Error('单个文件不能超过 16 MiB');
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return invokeClean('vigil:goal-attachments', {
      goalId,
      ...(scope?.nodeId ? { nodeId: scope.nodeId } : {}),
      ...(scope?.progressId ? { progressId: scope.progressId } : {}),
      action: 'upload',
      name: file.name || '未命名文件',
      data: btoa(binary),
    } satisfies AttachmentRequest);
  },
  getLocalGuardianConfig: () => invokeClean('vigil:get-local-guardian-config'),
  saveLocalGuardianConfig: (config: LocalGuardianConfig) =>
    invokeClean('vigil:save-local-guardian-config', config),
  sendChat: (text: string, opts?: SendChatOptions) => invokeClean('vigil:send-chat', text, opts),
  applyProposal: (id: string) => invokeClean('vigil:apply-proposal', id),
  dismissProposal: (id: string) => invokeClean('vigil:dismiss-proposal', id),
  confirmDiscipline: (target: string) => invokeClean('vigil:confirm-discipline', target),
  startEmergency: (reason: string, target: string) => invokeClean('vigil:start-emergency', reason, target),
  cancelEmergency: () => invokeClean('vigil:cancel-emergency'),
  completeFocusRound: (minutes: number, taskName: string, goalIds?: string[]) =>
    invokeClean('vigil:complete-focus', { minutes, taskName, ...(goalIds?.length ? { goalIds } : {}) }),
  recoveryAction: (action: string, payload?: unknown) =>
    invokeClean('vigil:recovery-action', { action, payload }),
  listVisibleWindows: () => invokeClean('vigil:list-windows'),
  listInstalledApps: (forceRefresh?: boolean) => invokeClean('vigil:list-installed-apps', forceRefresh),
  shieldAction: (
    action: 'return' | 'negotiate' | 'grace' | 'emergency' | 'report',
    targetName?: string,
    recordKey?: string,
  ): Promise<void> => invokeClean('vigil:shield-action', { action, targetName, recordKey }),
  resizeWarning: (dims: { width: number; height: number; edge?: 'center' | 'left' | 'right' }): void => {
    sendTyped('warning:resize', dims);
  },
  resetLocalState: (): Promise<void> => invokeClean('vigil:reset-local-state').then(() => undefined),
  installWatchdog: () => invokeClean('vigil:install-watchdog'),
  uninstallClean: () => invokeClean('vigil:uninstall-clean'),
  setLaunchOnBoot: (enabled: boolean) => invokeClean('vigil:set-launch-on-boot', enabled),
  openExtensionPage: (id: string, store: boolean) => invokeClean('vigil:open-extension-page', id, store),
  openExtensionFolder: () => invokeClean('vigil:open-extension-folder'),
  copyText: (text: string) => invokeClean('vigil:copy-text', text),

  // P0.1: External local preset
  getExternalPreset: () => invokeClean('vigil:get-external-preset'),

  // P0.2: Browser bridge handshake token
  getBridgeToken: () => invokeClean('vigil:get-bridge-token'),
  copyBridgeToken: () => invokeClean('vigil:copy-bridge-token'),

  // P1.3: Privacy Protection Mode
  getPrivacyMode: () => invokeClean('vigil:get-privacy-mode'),
  setPrivacyMode: (enabled: boolean) => invokeClean('vigil:set-privacy-mode', enabled),

  // P2.2: Runtime self-check & watcher restart
  getHealthStatus: () => invokeClean('vigil:get-health-status'),
  restartWatcher: () => invokeClean('vigil:restart-watcher'),

  // In-app GitHub Releases updater (SHA-256 verified, no quit token needed)
  getUpdateState: () => invokeClean('vigil:update-get-state'),
  checkForUpdates: (channel?: AppUpdateState['channel']) => invokeClean('vigil:update-check', channel),
  downloadUpdate: () => invokeClean('vigil:update-download'),
  cancelUpdateDownload: () => invokeClean('vigil:update-cancel'),
  openUpdateDownload: () => invokeClean('vigil:update-open-download'),
  installUpdate: (downgradeId?: string) => invokeClean('vigil:update-install', downgradeId),
  dismissUpdateCompleted: () => invokeClean('vigil:update-dismiss-completed'),
  onUpdateState: (cb: (...args: IpcEventMap['vigil:update-state']) => void) => subscribe('vigil:update-state', cb),
  getThemePack: () => invokeClean('vigil:theme-pack-get'),
  refreshThemePack: () => invokeClean('vigil:theme-pack-refresh'),

  // App installation/uninstallation change detection
  getAppChanges: () => invokeClean('vigil:get-app-changes'),
  dismissAppChanges: (ids?: string[]) => invokeClean('vigil:dismiss-app-changes', ids),
  scanAppChanges: () => invokeClean('vigil:scan-app-changes'),
  setAutoDetectAppChanges: (enabled: boolean) => invokeClean('vigil:set-auto-detect-apps', enabled),
  onAppChanges: (cb: (...args: IpcEventMap['vigil:app-changes']) => void) => subscribe('vigil:app-changes', cb),

  onSnapshot: (cb: (...args: IpcEventMap['vigil:snapshot']) => void) => subscribe('vigil:snapshot', cb),
  onStatus: (cb: (...args: IpcEventMap['vigil:status']) => void) => subscribe('vigil:status', cb),
  onVisitedHost: (cb: (...args: IpcEventMap['vigil:visited-host']) => void) => subscribe('vigil:visited-host', cb),
  onVisitedApp: (cb: (...args: IpcEventMap['vigil:visited-app']) => void) => subscribe('vigil:visited-app', cb),
  onNavigate: onNavigateBuffered,
  onShieldData: bufferedChannel('shield:data'),
  onWarningData: bufferedChannel('warning:data'),
  onWarningFold: bufferedChannel('warning:fold'),
};

if (process.isMainFrame) {
  // Animate the entire document, including portals, without changing layout.
  // A hidden window retains its last composited frame. Never reset opacity on hide.
  let fade: Animation | undefined;
  subscribe('vigil:window-fade', (id, showId, masked = false) => {
    const root = document.documentElement;
    const visible = () => {
      if (showId !== undefined) void invokeClean('vigil:window-visible', showId);
    };
    if (!root || (id === null && !fade && !masked)) {
      visible();
      return;
    }
    const from = masked ? '0' : getComputedStyle(root).opacity;
    fade?.cancel();
    const opening = id === null;
    const current = root.animate([{ opacity: from }, { opacity: opening ? 1 : 0 }], {
      duration: masked ? 180 : 0,
      easing: opening ? 'ease-out' : 'ease-in-out',
      fill: 'both',
    });
    fade = current;
    if (opening && masked) {
      // Keep the window masked until the renderer confirms its first paint.
      current.pause();
      current.currentTime = 0;
      requestAnimationFrame(() => requestAnimationFrame(async () => {
        if (fade !== current) return;
        if (showId !== undefined) await invokeClean('vigil:window-painted', showId);
        if (fade !== current) return;
        visible();
        current.finish();
      }));
    } else if (opening) {
      visible();
    }
    current.onfinish = () => {
      if (fade !== current) return;
      if (opening) {
        current.cancel();
        fade = undefined;
        return;
      }
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (fade === current && id !== null) void invokeClean('vigil:window-faded', id);
      }));
    };
  });
  contextBridge.exposeInMainWorld('vigilDesktop', api);
  contextBridge.exposeInMainWorld('vigil', api);
}
