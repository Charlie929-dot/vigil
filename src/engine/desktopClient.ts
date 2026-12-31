import { DEFAULT_BROWSER_BRIDGE_PORT } from '../../server/limits.js';
import type { VigilDesktopApi } from '../types';
import type { VigilClient } from './client';
import { guardianStatus } from '../../server/status';

export function createDesktopClient(desktop: VigilDesktopApi, sessionKey: string): VigilClient {
  return {
    isDesktop: true,
    subscribe: ({ onSnapshot, onStatus }) => {
      const offSnapshot = desktop.onSnapshot(onSnapshot);
      const offStatus = desktop.onStatus(onStatus);
      return () => { offSnapshot(); offStatus(); };
    },
    getRuntimeStatus: () => desktop.getRuntimeStatus(),
    getSnapshot: () => desktop.getSnapshot(),
    connectLocalTrial: () => desktop.connectLocalTrial(),
    pairRemoteServer: (url, code) => desktop.pairRemoteServer(url, code),
    setupInitialPolicy: (payload) => desktop.setupInitialPolicy(payload),
    updatePolicy: (p, t, d, digest) => desktop.updatePolicy(p, t, d, digest),
    manageCompanions: input => desktop.manageCompanions(input),
    listPairedDevices: desktop.listPairedDevices
      ? () => desktop.listPairedDevices!()
      : undefined,
    revokePairedDevice: desktop.revokePairedDevice
      ? (deviceId) => desktop.revokePairedDevice!(deviceId)
      : undefined,
    rotatePairedDeviceToken: desktop.rotatePairedDeviceToken
      ? (deviceId) => desktop.rotatePairedDeviceToken!(deviceId)
      : undefined,
    guardianRequest: input => desktop.guardianRequest(input),
    sendChat: (text, opts) => desktop.sendChat(text, opts),
    applyProposal: (id) => desktop.applyProposal(id),
    dismissProposal: (id) => desktop.dismissProposal(id),
    confirmDiscipline: target => desktop.confirmDiscipline(target),
    startEmergency: (reason, target) => desktop.startEmergency(reason, target),
    cancelEmergency: () => desktop.cancelEmergency(),
    completeFocusRound: (m, task, goalIds) => desktop.completeFocusRound(m, task, goalIds),
    recoveryAction: (action, payload) => desktop.recoveryAction(action, payload),
    listVisibleWindows: () => desktop.listVisibleWindows(),
    listInstalledApps: async (forceRefresh) =>
      desktop.listInstalledApps ? desktop.listInstalledApps(forceRefresh) : [],
    resetLocalState: async () => {
      await desktop.resetLocalState();
      try {
        localStorage.removeItem(sessionKey);
        localStorage.removeItem('vigil-ui-prefs-v2');
      } catch {
        // ignore
      }
    },
    setLaunchOnBoot: (enabled) => desktop.setLaunchOnBoot(enabled),
    getPrivacyMode: async () => (desktop.getPrivacyMode ? desktop.getPrivacyMode() : false),
    setPrivacyMode: async (enabled) =>
      desktop.setPrivacyMode ? desktop.setPrivacyMode(enabled) : desktop.getRuntimeStatus(),
    setFocusExpectation: desktop.setFocusExpectation
      ? (input) => desktop.setFocusExpectation!(input)
      : undefined,
    getFocusState: desktop.getFocusState ? () => desktop.getFocusState!() : undefined,
    onFocusEvent: desktop.onFocusEvent ? (cb) => desktop.onFocusEvent!(cb) : undefined,
    getLocalGuardianConfig: async () =>
      desktop.getLocalGuardianConfig ? desktop.getLocalGuardianConfig() : null,
    saveLocalGuardianConfig: async (config) => {
      if (!desktop.saveLocalGuardianConfig) {
        throw new Error('桌面端暂不支持保存助手配置');
      }
      return desktop.saveLocalGuardianConfig(config);
    },
    onVisitedHost: desktop.onVisitedHost
      ? (cb) => desktop.onVisitedHost!(cb)
      : undefined,
    onVisitedApp: desktop.onVisitedApp
      ? (cb) => desktop.onVisitedApp!(cb)
      : undefined,
    getAppChanges: async () => (desktop.getAppChanges ? desktop.getAppChanges() : []),
    dismissAppChanges: async (ids) => (desktop.dismissAppChanges ? desktop.dismissAppChanges(ids) : []),
    scanAppChanges: async () => (desktop.scanAppChanges ? desktop.scanAppChanges() : []),
    setAutoDetectAppChanges: async (enabled) =>
      desktop.setAutoDetectAppChanges ? desktop.setAutoDetectAppChanges(enabled) : desktop.getRuntimeStatus(),
    onAppChanges: desktop.onAppChanges ? (cb) => desktop.onAppChanges!(cb) : undefined,
    getBridgeToken: async () => (desktop.getBridgeToken ? desktop.getBridgeToken() : ''),
    copyBridgeToken: async () => {
      if (desktop.copyBridgeToken) return desktop.copyBridgeToken();
      const tok = desktop.getBridgeToken ? await desktop.getBridgeToken() : '';
      if (!tok) return { ok: false, tokenPreview: '' };
      await desktop.copyText(tok);
      return { ok: true, tokenPreview: `${tok.slice(0, 6)}…${tok.slice(-4)}` };
    },
    getExternalPreset: async () => {
      if (desktop.getExternalPreset) return desktop.getExternalPreset();
      return {
        available: false,
        source: '',
        name: '',
        assistantDomains: [],
        allowedDomains: [],
        blockedDomains: [],
        allowedApps: [],
        blockedApps: [],
        agentApps: [],
      };
    },
    getHealthStatus: async () => {
      if (desktop.getHealthStatus) return desktop.getHealthStatus();
      const rt = await desktop.getRuntimeStatus();
      const guardian = guardianStatus(undefined, rt);
      return {
        checkedAt: Date.now(),
        watcher: {
          status: rt.watcherReady ? 'ok' : 'warn',
          label: rt.watcherReady ? '运行中' : '未就绪',
          detail: '',
          alive: rt.watcherReady,
          canRestart: Boolean(desktop.restartWatcher),
          binaryExists: rt.watcherReady,
        },
        server: {
          status: rt.serverOnline && rt.signatureValid ? 'ok' : 'error',
          label: !rt.signatureValid ? '验签异常' : rt.serverOnline ? '在线 · 验签正常' : '离线',
          detail: rt.serverUrl,
          online: rt.serverOnline,
          signatureValid: rt.signatureValid,
          connectionMode: rt.connectionMode,
          serverUrl: rt.serverUrl,
        },
        guardian: {
          status: guardian.online ? 'ok' : 'warn',
          label: guardian.label,
          detail: '',
          online: guardian.online,
          mode: guardian.mode,
          relayOnline: Boolean(rt.agentOnline),
        },
        extension: {
          status: rt.extensionConnected ? 'ok' : 'warn',
          label: rt.extensionConnected ? '已连接' : '未连接',
          detail: '',
          connected: rt.extensionConnected,
          lastSeenAt: 0,
          bridgePort: DEFAULT_BROWSER_BRIDGE_PORT,
        },
      };
    },
    restartWatcher: async () => {
      if (desktop.restartWatcher) return desktop.restartWatcher();
      return {
        checkedAt: Date.now(),
        watcher: { status: 'warn', label: '不支持重启', detail: '', alive: false, canRestart: false, binaryExists: false },
        server: { status: 'ok', label: '在线', detail: '', online: true, signatureValid: true, connectionMode: 'local', serverUrl: '' },
        guardian: { status: 'warn', label: '未配置', detail: '', online: false, mode: 'unconfigured', relayOnline: false },
        extension: { status: 'warn', label: '未连接', detail: '', connected: false, lastSeenAt: 0, bridgePort: DEFAULT_BROWSER_BRIDGE_PORT },
      };
    },
    openExtensionFolder: () => desktop.openExtensionFolder(),
    copyText: (text) => desktop.copyText(text),
  };
}
