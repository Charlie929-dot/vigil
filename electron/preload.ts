import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { AttachmentRequest } from '../src/goalAttachments';
import type {
  DesktopNavigation,
  FocusExpectationRequest,
  FocusPresenceEvent,
  FocusPresenceSnapshot,
} from '../src/types';
import type {
  AppChangeEvent,
  AppUpdateState,
  DesktopRuntimeStatus,
  DetectedAppInfo,
  ExternalLocalPreset,
  LocalGuardianConfig,
  RuntimeHealthStatus,
  ShieldOverlayPayload,
  VisibleWindowInfo,
  WarningBannerPayload,
} from './sharedTypes';
import type { SendChatOptions, VerifiedServerSnapshot } from './sync';

function subscribe<T>(channel: string, cb: (data: T) => void): () => void {
  const handler = (_event: Electron.IpcRendererEvent, payload: T) => cb(payload);
  ipcRenderer.on(channel, handler);
  return () => {
    ipcRenderer.removeListener(channel, handler);
  };
}

// Overlay IPC can precede React's first effect, including on slow first paint.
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

// Queue navigation intents that arrive before React finishes mounting.
function bufferedNavigate() {
  let pending: DesktopNavigation | undefined;
  const listeners = new Set<(data: DesktopNavigation) => void>();
  ipcRenderer.on('vigil:navigate', (_event, payload: DesktopNavigation) => {
    if (listeners.size === 0) {
      pending = payload;
      return;
    }
    for (const cb of listeners) cb(payload);
  });
  return (cb: (data: DesktopNavigation) => void) => {
    listeners.add(cb);
    if (pending) {
      const next = pending;
      pending = undefined;
      cb(next);
    }
    return () => {
      listeners.delete(cb);
    };
  };
}

const onNavigateBuffered = bufferedNavigate();

async function guardianInvoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  try {
    return await ipcRenderer.invoke(channel, ...args);
  } catch (err) {
    const message = err instanceof Error ? err.message : '守护服务未响应，请重试';
    throw new Error(message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, ''));
  }
}

const api = {
  setOrbState: (state: unknown) => ipcRenderer.invoke('vigil:orb-state', state),
  setFocusExpectation: (input: FocusExpectationRequest | null): Promise<FocusPresenceSnapshot> =>
    ipcRenderer.invoke('vigil:set-focus-expectation', input),
  getFocusState: (): Promise<FocusPresenceSnapshot> => ipcRenderer.invoke('vigil:get-focus-state'),
  onFocusEvent: (cb: (event: FocusPresenceEvent) => void) => subscribe('vigil:focus-event', cb),
  onOrbControl: (listener: (action: string) => void) => subscribe('vigil:orb-control', listener),
  onOrbTransition: (
    listener: (transition: { phase: 'fold' | 'emerge'; dx: number; dy: number; originX: number; originY: number }) => void,
  ) => subscribe('vigil:orb-transition', listener),
  setOrbPassThrough: (pass: boolean) => ipcRenderer.invoke('vigil:orb-pass', pass),
  minimizeOrb: (reason?: 'background') => ipcRenderer.invoke('vigil:orb-minimize', reason),
  setFullScreen: (enabled: boolean): Promise<boolean> => ipcRenderer.invoke('vigil:set-fullscreen', enabled),
  setZenLock: (locked: boolean): Promise<boolean> => ipcRenderer.invoke('vigil:set-zen-lock', locked),
  setZenDnd: (enabled: boolean): Promise<boolean> => ipcRenderer.invoke('vigil:set-zen-dnd', enabled),
  setTheme: (theme: 'day' | 'night'): Promise<void> => ipcRenderer.invoke('vigil:set-theme', theme),
  onFullScreenChange: (cb: (fullscreen: boolean) => void) => subscribe('vigil:fullscreen', cb),
  isDesktop: true as const,
  getRuntimeStatus: (): Promise<DesktopRuntimeStatus> => ipcRenderer.invoke('vigil:get-status'),
  getSnapshot: (): Promise<VerifiedServerSnapshot | null> => ipcRenderer.invoke('vigil:get-snapshot'),
  connectLocalTrial: (): Promise<VerifiedServerSnapshot> => guardianInvoke('vigil:connect-local'),
  pairRemoteServer: (serverUrl: string, pairingCode: string): Promise<VerifiedServerSnapshot> =>
    ipcRenderer.invoke('vigil:pair-remote', { serverUrl, pairingCode }),
  setupInitialPolicy: (payload: unknown): Promise<VerifiedServerSnapshot> =>
    ipcRenderer.invoke('vigil:setup-initial-policy', payload),
  updatePolicy: (policy: unknown, auditTitle?: string, auditDetail?: string, baseDigest?: string): Promise<VerifiedServerSnapshot> =>
    ipcRenderer.invoke('vigil:update-policy', { policy, auditTitle, auditDetail, baseDigest }),
  manageCompanions: (input: unknown) => guardianInvoke('vigil:companions', input),
  listPairedDevices: () => guardianInvoke('vigil:devices-list'),
  revokePairedDevice: (deviceId: string) => guardianInvoke('vigil:devices-revoke', { deviceId }),
  rotatePairedDeviceToken: (deviceId: string) => guardianInvoke('vigil:devices-rotate', { deviceId }),
  guardianRequest: (input: unknown) => guardianInvoke('vigil:guardian', input),
  goalAttachments: (input: AttachmentRequest) => guardianInvoke('vigil:goal-attachments', input),
  dropGoalAttachment: async (goalId: string, file: File) => {
    const filePath = webUtils.getPathForFile(file);
    if (filePath) return guardianInvoke('vigil:drop-goal-attachment', goalId, filePath);
    if (file.size > 16 * 1024 * 1024) throw new Error('单个文件不能超过 16 MiB');
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return guardianInvoke('vigil:goal-attachments', {
      goalId,
      action: 'upload',
      name: file.name || '未命名文件',
      data: btoa(binary),
    } satisfies AttachmentRequest);
  },
  getLocalGuardianConfig: (): Promise<LocalGuardianConfig> =>
    guardianInvoke('vigil:get-local-guardian-config'),
  saveLocalGuardianConfig: (config: LocalGuardianConfig): Promise<LocalGuardianConfig> =>
    guardianInvoke('vigil:save-local-guardian-config', config),
  sendChat: (text: string, opts?: SendChatOptions): Promise<VerifiedServerSnapshot> =>
    ipcRenderer.invoke('vigil:send-chat', text, opts),
  applyProposal: (id: string): Promise<VerifiedServerSnapshot> =>
    ipcRenderer.invoke('vigil:apply-proposal', id),
  dismissProposal: (id: string): Promise<VerifiedServerSnapshot> =>
    ipcRenderer.invoke('vigil:dismiss-proposal', id),
  confirmDiscipline: (target: string) => ipcRenderer.invoke('vigil:confirm-discipline',target),
  startEmergency: (reason: string, target: string): Promise<VerifiedServerSnapshot> =>
    ipcRenderer.invoke('vigil:start-emergency', reason, target),
  cancelEmergency: (): Promise<VerifiedServerSnapshot> => ipcRenderer.invoke('vigil:cancel-emergency'),
  completeFocusRound: (minutes: number, taskName: string): Promise<VerifiedServerSnapshot> =>
    ipcRenderer.invoke('vigil:complete-focus', { minutes, taskName }),
  recoveryAction: (action: string, payload?: unknown): Promise<VerifiedServerSnapshot> =>
    ipcRenderer.invoke('vigil:recovery-action', { action, payload }),
  listVisibleWindows: (): Promise<VisibleWindowInfo[]> => ipcRenderer.invoke('vigil:list-windows'),
  listInstalledApps: (forceRefresh?: boolean): Promise<DetectedAppInfo[]> =>
    ipcRenderer.invoke('vigil:list-installed-apps', forceRefresh),
  shieldAction: (
    action: 'return' | 'negotiate' | 'grace' | 'emergency' | 'report',
    targetName?: string,
  ): Promise<void> => ipcRenderer.invoke('vigil:shield-action', { action, targetName }),
  resizeWarning: (dims: { width: number; height: number; edge?: 'center' | 'left' | 'right' }): void => {
    ipcRenderer.send('warning:resize', dims);
  },
  resetLocalState: (): Promise<void> => ipcRenderer.invoke('vigil:reset-local-state').then(() => undefined),
  installWatchdog: (): Promise<{ ok: boolean; installed?: boolean; error?: string }> =>
    ipcRenderer.invoke('vigil:install-watchdog'),
  uninstallClean: (): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke('vigil:uninstall-clean'),
  setLaunchOnBoot: (enabled: boolean): Promise<DesktopRuntimeStatus> =>
    ipcRenderer.invoke('vigil:set-launch-on-boot', enabled),
  openExtensionPage: (id: string, store: boolean): Promise<boolean> => ipcRenderer.invoke('vigil:open-extension-page', id, store),
  openExtensionFolder: (): Promise<void> => ipcRenderer.invoke('vigil:open-extension-folder'),
  copyText: (text: string): Promise<void> => ipcRenderer.invoke('vigil:copy-text', text),

  // P0.1: External local preset
  getExternalPreset: (): Promise<ExternalLocalPreset> => ipcRenderer.invoke('vigil:get-external-preset'),

  // P0.2: Browser bridge handshake token
  getBridgeToken: (): Promise<string> => ipcRenderer.invoke('vigil:get-bridge-token'),
  copyBridgeToken: (): Promise<{ ok: boolean; tokenPreview: string }> =>
    ipcRenderer.invoke('vigil:copy-bridge-token'),

  // P1.3: Privacy Protection Mode
  getPrivacyMode: (): Promise<boolean> => ipcRenderer.invoke('vigil:get-privacy-mode'),
  setPrivacyMode: (enabled: boolean): Promise<DesktopRuntimeStatus> =>
    ipcRenderer.invoke('vigil:set-privacy-mode', enabled),

  // P2.2: Runtime self-check & watcher restart
  getHealthStatus: (): Promise<RuntimeHealthStatus> => ipcRenderer.invoke('vigil:get-health-status'),
  restartWatcher: (): Promise<RuntimeHealthStatus> => ipcRenderer.invoke('vigil:restart-watcher'),

  // In-app GitHub Releases updater (SHA-256 verified, no quit token needed)
  getUpdateState: (): Promise<AppUpdateState> => ipcRenderer.invoke('vigil:update-get-state'),
  checkForUpdates: (channel?: AppUpdateState['channel']): Promise<AppUpdateState> => ipcRenderer.invoke('vigil:update-check', channel),
  downloadUpdate: (): Promise<AppUpdateState> => ipcRenderer.invoke('vigil:update-download'),
  cancelUpdateDownload: (): Promise<AppUpdateState> => ipcRenderer.invoke('vigil:update-cancel'),
  openUpdateDownload: (): Promise<boolean> => ipcRenderer.invoke('vigil:update-open-download'),
  installUpdate: (downgradeId?: string): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke('vigil:update-install', downgradeId),
  dismissUpdateCompleted: (): Promise<AppUpdateState> => ipcRenderer.invoke('vigil:update-dismiss-completed'),
  onUpdateState: (cb: (state: AppUpdateState) => void) => subscribe('vigil:update-state', cb),

  // App installation/uninstallation change detection
  getAppChanges: (): Promise<AppChangeEvent[]> => ipcRenderer.invoke('vigil:get-app-changes'),
  dismissAppChanges: (ids?: string[]): Promise<AppChangeEvent[]> =>
    ipcRenderer.invoke('vigil:dismiss-app-changes', ids),
  scanAppChanges: (): Promise<AppChangeEvent[]> => ipcRenderer.invoke('vigil:scan-app-changes'),
  setAutoDetectAppChanges: (enabled: boolean): Promise<DesktopRuntimeStatus> =>
    ipcRenderer.invoke('vigil:set-auto-detect-apps', enabled),
  onAppChanges: (cb: (events: AppChangeEvent[]) => void) => subscribe('vigil:app-changes', cb),

  onSnapshot: (cb: (snap: VerifiedServerSnapshot) => void) => subscribe('vigil:snapshot', cb),
  onStatus: (cb: (status: DesktopRuntimeStatus) => void) => subscribe('vigil:status', cb),
  onVisitedHost: (cb: (host: string) => void) => subscribe('vigil:visited-host', cb),
  onVisitedApp: (cb: (processName: string) => void) => subscribe('vigil:visited-app', cb),
  onNavigate: onNavigateBuffered,
  onShieldData: bufferedOverlay<ShieldOverlayPayload>('shield:data'),
  onWarningData: bufferedOverlay<WarningBannerPayload>('warning:data'),
};

if (process.isMainFrame) {
  // Animate the entire document, including portals, without changing layout.
  // A hidden window retains its last composited frame. Never reset opacity on hide.
  let fade: Animation | undefined;
  ipcRenderer.on('vigil:window-fade', (_event, id: number | null, showId?: number, masked = false) => {
    const root = document.documentElement;
    const visible = () => {
      if (showId !== undefined) void ipcRenderer.invoke('vigil:window-visible', showId);
    };
    if (!root || (id === null && !fade && !masked)) {
      visible();
      return;
    }
    const from = masked ? '0' : getComputedStyle(root).opacity;
    fade?.cancel();
    const opening = id === null;
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const duration = opening ? 180 : 145;
    const current = root.animate([{ opacity: from }, { opacity: opening ? 1 : 0 }], {
      duration: reduced && !masked ? 0 : duration,
      easing: opening ? 'ease-out' : 'ease-in-out',
      fill: 'both',
    });
    fade = current;
    if (opening && (!reduced || masked)) {
      // Hidden renderers can miss the first few frames. Advance only on paint
      // opportunities so a delayed wake cannot consume the entire transition.
      current.pause();
      let elapsed = 0;
      let previous = 0;
      const step = (now: number) => {
        if (fade !== current) return;
        const before = elapsed;
        elapsed += previous ? Math.min(24, now - previous) : 16;
        previous = now;
        current.currentTime = elapsed;
        if (before < 135 && elapsed >= 135) visible();
        if (elapsed < duration) requestAnimationFrame(step);
        else current.finish();
      };
      if (masked) {
        // Keep the animation paused at zero across two presentation opportunities.
        current.currentTime = 0;
        requestAnimationFrame(() => requestAnimationFrame(async () => {
          if (fade !== current) return;
          await ipcRenderer.invoke('vigil:window-painted', showId);
          if (fade !== current) return;
          if (reduced) {
            visible();
            current.finish();
          } else requestAnimationFrame(step);
        }));
      } else requestAnimationFrame(step);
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
        if (fade === current) void ipcRenderer.invoke('vigil:window-faded', id);
      }));
    };
  });
  contextBridge.exposeInMainWorld('vigilDesktop', api);
  contextBridge.exposeInMainWorld('vigil', api);
}
