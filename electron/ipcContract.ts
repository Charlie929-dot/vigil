import type { AttachmentRequest, AttachmentScope } from '../src/goalAttachments';
import type {
  DesktopNavigation,
  FocusExpectationRequest,
  FocusPresenceEvent,
  FocusPresenceSnapshot,
} from '../src/types';
import type { ThemePackSnapshot } from '../src/engine/themePack';
import type { LauncherState } from '../src/engine/launcher';
import type {
  AppChangeEvent,
  AppChangeToastPayload,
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
import type { WarningResizeRequest } from './enforcer';
import type { PolicyConfig } from './policyEval';
import type { SendChatOptions, VerifiedServerSnapshot } from './sync';

export type IpcScope = 'main' | 'overlay' | 'warning' | 'toast' | 'quit';

export interface QuitPromptInfo {
  title?: string;
  message: string;
  detail?: string;
  buttons?: string[];
  requireSignature: boolean;
  canDirectQuitRequest: boolean;
  contextLabel: string;
  tokenPlaceholder: string;
}

export interface ShieldActionRequest {
  action: 'return' | 'negotiate' | 'grace' | 'emergency' | 'report';
  targetName?: string;
  recordKey?: string;
}

export interface ShieldRequestInput {
  action?: string;
  app?: string;
  id?: string;
  minutes?: number;
  reason?: string;
}

export interface IpcInvokeMap {
  'vigil:window-painted': { args: [id: number]; result: void };
  'vigil:window-visible': { args: [id: number]; result: void };
  'vigil:window-faded': { args: [id: number]; result: void };
  'vigil:confirm-launcher-look': { args: [id: number, ok: boolean | 'claim']; result: unknown };
  'vigil:orb-state': { args: [state: LauncherState | null]; result: unknown };
  'vigil:orb-pass': { args: [pass: boolean]; result: void };
  'vigil:orb-minimize': { args: [reason?: 'background']; result: unknown };
  'vigil:set-fullscreen': { args: [enabled: boolean]; result: boolean };
  'vigil:fullscreen-painted': { args: []; result: void };
  'vigil:set-zen-lock': { args: [locked: boolean]; result: boolean };
  'vigil:set-zen-memo-input': { args: [allowed: boolean]; result: boolean };
  'vigil:set-zen-dnd': { args: [enabled: boolean, system?: boolean]; result: boolean };
  'vigil:set-theme': { args: [theme: 'day' | 'night']; result: void };
  'vigil:get-status': { args: []; result: DesktopRuntimeStatus };
  'vigil:get-snapshot': { args: []; result: VerifiedServerSnapshot | null };
  'vigil:connect-local': { args: []; result: VerifiedServerSnapshot };
  'vigil:pair-remote': { args: [payload: { serverUrl: string; pairingCode: string }]; result: VerifiedServerSnapshot };
  'vigil:setup-initial-policy': { args: [payload: unknown]; result: VerifiedServerSnapshot };
  'vigil:update-policy': {
    args: [payload: { policy: PolicyConfig; auditTitle?: string; auditDetail?: string; baseDigest?: string }];
    result: VerifiedServerSnapshot;
  };
  'vigil:companions': { args: [input: unknown]; result: unknown };
  'vigil:drop-goal-attachment': { args: [goalId: string, file: string, scope?: AttachmentScope]; result: unknown };
  'vigil:goal-attachments': { args: [input: AttachmentRequest]; result: unknown };
  'vigil:devices-list': { args: []; result: unknown };
  'vigil:devices-revoke': { args: [input: { deviceId: string }]; result: unknown };
  'vigil:devices-rotate': { args: [input: { deviceId: string }]; result: unknown };
  'vigil:guardian': { args: [input: unknown]; result: unknown };
  'vigil:get-local-guardian-config': { args: []; result: LocalGuardianConfig };
  'vigil:save-local-guardian-config': { args: [config: LocalGuardianConfig]; result: LocalGuardianConfig };
  'vigil:send-chat': { args: [text: string, opts?: SendChatOptions]; result: VerifiedServerSnapshot };
  'vigil:apply-proposal': { args: [id: string]; result: VerifiedServerSnapshot };
  'vigil:dismiss-proposal': { args: [id: string]; result: VerifiedServerSnapshot };
  'vigil:confirm-discipline': { args: [target: string]; result: VerifiedServerSnapshot };
  'vigil:start-emergency': { args: [reason: string, target: string]; result: VerifiedServerSnapshot };
  'vigil:cancel-emergency': { args: []; result: VerifiedServerSnapshot };
  'vigil:complete-focus': {
    args: [payload: { minutes: number; taskName: string; goalIds?: string[] }];
    result: VerifiedServerSnapshot;
  };
  'vigil:recovery-action': { args: [payload: { action: string; payload?: unknown }]; result: VerifiedServerSnapshot };
  'vigil:list-windows': { args: []; result: VisibleWindowInfo[] };
  'vigil:list-installed-apps': { args: [forceRefresh?: boolean]; result: DetectedAppInfo[] };
  'vigil:shield-request': { args: [input: ShieldRequestInput]; result: unknown };
  'vigil:shield-action': { args: [payload: ShieldActionRequest]; result: void };
  'vigil:reset-local-state': { args: []; result: { ok: boolean } };
  'vigil:install-watchdog': { args: []; result: { ok: boolean; installed?: boolean; error?: string } };
  'vigil:uninstall-clean': { args: []; result: { ok: boolean; error?: string } };
  'vigil:set-launch-on-boot': { args: [enabled: boolean]; result: DesktopRuntimeStatus };
  'vigil:open-extension-page': { args: [id: string, store: boolean]; result: boolean };
  'vigil:open-extension-folder': { args: []; result: void };
  'vigil:copy-text': { args: [text: string]; result: void };
  'vigil:get-external-preset': { args: []; result: ExternalLocalPreset };
  'vigil:get-bridge-token': { args: []; result: string };
  'vigil:copy-bridge-token': { args: []; result: { ok: boolean; tokenPreview: string } };
  'vigil:set-focus-expectation': { args: [input: FocusExpectationRequest | null]; result: FocusPresenceSnapshot };
  'vigil:get-focus-state': { args: []; result: FocusPresenceSnapshot };
  'vigil:get-privacy-mode': { args: []; result: boolean };
  'vigil:set-privacy-mode': { args: [enabled: boolean]; result: DesktopRuntimeStatus };
  'vigil:get-health-status': { args: []; result: RuntimeHealthStatus };
  'vigil:restart-watcher': { args: []; result: RuntimeHealthStatus };
  'vigil:update-get-state': { args: []; result: AppUpdateState };
  'vigil:update-check': { args: [channel?: AppUpdateState['channel']]; result: AppUpdateState };
  'vigil:update-download': { args: []; result: AppUpdateState };
  'vigil:update-cancel': { args: []; result: AppUpdateState };
  'vigil:update-open-download': { args: []; result: boolean };
  'vigil:update-install': { args: [downgradeId?: string]; result: { ok: boolean; error?: string } };
  'vigil:update-dismiss-completed': { args: []; result: AppUpdateState };
  'vigil:theme-pack-get': { args: []; result: ThemePackSnapshot };
  'vigil:theme-pack-refresh': { args: []; result: ThemePackSnapshot };
  'vigil:get-app-changes': { args: []; result: AppChangeEvent[] };
  'vigil:dismiss-app-changes': { args: [ids?: string[]]; result: AppChangeEvent[] };
  'vigil:scan-app-changes': { args: []; result: AppChangeEvent[] };
  'vigil:set-auto-detect-apps': { args: [enabled: boolean]; result: DesktopRuntimeStatus };
  'vigil:app-change-toast-action': { args: [payload: { action?: 'edit' | 'dismiss' | 'later' }]; result: void };
  'launcher-editor:request': { args: [action: string, input?: unknown, key?: unknown]; result: unknown };
  'quit:info': { args: []; result: QuitPromptInfo };
  'quit:verify-token': { args: [token: string]; result: { ok: boolean; error?: string } };
  'quit:request': { args: [reason: string]; result: { ok: boolean; error?: string; message?: string } };
  'quit:copy-text': { args: [text: string]; result: void };
  'quit:read-clipboard': { args: []; result: string };
}

export interface IpcSendMap {
  'warning:resize': [dims: WarningResizeRequest];
  'app-change-toast:resize': [dims: { width: number; height: number }];
  'app-change-toast:hover': [hovering: boolean];
  'quit:choose': [index: number];
  'launcher:gesture': [action: string, colors?: Record<string, string>, frame?: unknown];
  'launcher:thoughts-shape': [rects: unknown];
  'launcher:thoughts-hover': [hovered: boolean];
}

export interface IpcEventMap {
  'vigil:focus-event': [event: FocusPresenceEvent];
  'vigil:orb-control': [action: string];
  'vigil:orb-transition': [
    transition: { phase: 'fold' | 'emerge'; dx: number; dy: number; originX: number; originY: number },
  ];
  'vigil:zen-leave': [];
  'vigil:fullscreen': [fullscreen: boolean];
  'vigil:update-state': [state: AppUpdateState];
  'vigil:app-changes': [events: AppChangeEvent[]];
  'vigil:snapshot': [snap: VerifiedServerSnapshot];
  'vigil:status': [status: DesktopRuntimeStatus];
  'vigil:visited-host': [host: string];
  'vigil:visited-app': [processName: string];
  'vigil:navigate': [nav: DesktopNavigation];
  'vigil:window-fade': [id: number | null, showId?: number, masked?: boolean];
  'shield:data': [payload: ShieldOverlayPayload];
  'warning:data': [payload: WarningBannerPayload];
  'warning:fold': [folded: boolean];
  'app-change-toast:data': [payload: AppChangeToastPayload];
  'launcher:visible': [visible: boolean];
  'launcher:state': [
    state: LauncherState | null,
    expanded: boolean,
    mode?: 'panel' | 'radial' | null,
    side?: 'left' | 'right',
  ];
  'launcher:pulse': [kind: 'absorb' | 'bloom'];
  'launcher-editor:switch': [];
  'quit:approved': [];
}

export type IpcInvokeChannel = keyof IpcInvokeMap;
export type IpcSendChannel = keyof IpcSendMap;
export type IpcEventChannel = keyof IpcEventMap;

export interface IpcMainLike {
  handle(channel: string, listener: (event: Electron.IpcMainInvokeEvent, ...args: any[]) => any): void;
  removeHandler(channel: string): void;
  on(channel: string, listener: (event: Electron.IpcMainEvent, ...args: any[]) => void): any;
  off(channel: string, listener: (event: Electron.IpcMainEvent, ...args: any[]) => void): any;
}

export interface IpcRegistrarDeps {
  ipcMain: IpcMainLike;
  isAllowedUrl: (url: string) => boolean;
  isScopeSender: (scope: IpcScope, senderId: number) => boolean;
}

export function createIpcRegistrar(deps: IpcRegistrarDeps) {
  function assertSender(
    event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
    scope: IpcScope | readonly IpcScope[] = 'main',
  ): void {
    const senderId = event.sender?.id;
    const scopes = Array.isArray(scope) ? scope : [scope];
    if (typeof senderId !== 'number' || !scopes.some((s) => deps.isScopeSender(s, senderId))) {
      throw new Error('Unauthorized IPC sender');
    }
    const senderFrame = event.senderFrame;
    const mainFrame = event.sender?.mainFrame;
    if (!senderFrame || !mainFrame || senderFrame !== mainFrame) {
      throw new Error('Unauthorized IPC frame');
    }
    const frameUrl = senderFrame.url;
    if (!frameUrl || !deps.isAllowedUrl(frameUrl)) {
      throw new Error('Unauthorized IPC origin');
    }
  }

  function handle<K extends IpcInvokeChannel>(
    channel: K,
    handler: (
      event: Electron.IpcMainInvokeEvent,
      ...args: IpcInvokeMap[K]['args']
    ) => IpcInvokeMap[K]['result'] | Promise<IpcInvokeMap[K]['result']>,
    scope: IpcScope | readonly IpcScope[] = 'main',
  ): () => void {
    deps.ipcMain.handle(channel, (event, ...args) => {
      assertSender(event, scope);
      return handler(event, ...(args as IpcInvokeMap[K]['args']));
    });
    return () => {
      deps.ipcMain.removeHandler(channel);
    };
  }

  function on<K extends IpcSendChannel>(
    channel: K,
    handler: (event: Electron.IpcMainEvent, ...args: IpcSendMap[K]) => void,
    scope: IpcScope | readonly IpcScope[] = 'main',
  ): () => void {
    const wrapped = (event: Electron.IpcMainEvent, ...args: unknown[]) => {
      try {
        assertSender(event, scope);
        handler(event, ...(args as IpcSendMap[K]));
      } catch {
        // Fail-closed: drop unauthorized or malformed one-way IPC events silently.
      }
    };
    deps.ipcMain.on(channel, wrapped);
    return () => {
      deps.ipcMain.off(channel, wrapped);
    };
  }

  return { assertSender, handle, on };
}
