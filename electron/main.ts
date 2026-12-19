import { captureWindow, decodeFrame, EvidencePreview, validateSelection, type Application } from './windowEvidence';
import { guardianStatus } from '../server/status';
import path from 'node:path';
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, shell, Tray } from 'electron';
import { BrowserBridgeServer } from './browserBridge';
import { DesktopEnforcer, getTrayQuitPolicy, type WarningResizeRequest } from './enforcer';
import { listInstalledApps } from './installedApps';
import { LocalServerManager, validateLocalGuardianConfig } from './localServer';
import { createLauncher } from './launcher';
import { guardianEligible } from '../server/policy';
import { isCurfewActiveAt } from './policyEval';
import { resolveSafeDevUrl } from './securityHelpers';
import type { DesktopRuntimeStatus, LocalGuardianConfig, RuntimeHealthStatus, SaveLlmConfigInput } from './sharedTypes';
import { type SendChatOptions, SyncEngine } from './sync';

const hasLock = app.requestSingleInstanceLock();
if (!hasLock) {
  app.quit();
}

let mainWindow: BrowserWindow | null = null;
let launcher: ReturnType<typeof createLauncher> | undefined;
let tray: Tray | null = null;
let lastTrayStateKey = '';
let pendingNavigation: { tab?: string; targetApp?: string; recordKey?: string; prefillDraft?: string; openEmergency?: boolean } | null = null;
let trayQuitPromptInFlight = false;

export { getTrayQuitPolicy } from './enforcer';

const localServer = new LocalServerManager();
let sync!: SyncEngine;
let enforcer!: DesktopEnforcer;
let browserBridge!: BrowserBridgeServer;

function isAllowedAppUrl(rawUrl: string): boolean {
  const devUrl = resolveSafeDevUrl(app.isPackaged, process.env.VIGIL_DEV_URL);
  if (devUrl) {
    try {
      return new URL(rawUrl).origin === new URL(devUrl).origin;
    } catch {
      return false;
    }
  }
  return typeof rawUrl === 'string' && rawUrl.startsWith('file://');
}

function assertIpcSender(
  event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
  allowOverlay = false,
): void {
  const senderId = event.sender?.id;
  const fromMain = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents.id === senderId);
  const fromOverlay = Boolean(allowOverlay && enforcer?.isOverlaySender(senderId));
  if (!fromMain && !fromOverlay) {
    throw new Error('Unauthorized IPC sender');
  }
  const frameUrl = event.senderFrame?.url || event.sender?.getURL() || '';
  if (frameUrl && !isAllowedAppUrl(frameUrl)) {
    throw new Error('Unauthorized IPC origin');
  }
}

function handleAuthorized<T extends any[], R>(
  channel: string,
  handler: (event: Electron.IpcMainInvokeEvent, ...args: T) => R,
  opts?: { allowOverlay?: boolean },
): void {
  ipcMain.handle(channel, (event, ...args) => {
    assertIpcSender(event, Boolean(opts?.allowOverlay));
    return handler(event, ...(args as T));
  });
}

function getAssetPath(...parts: string[]): string {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, ...parts);
  }
  return path.join(app.getAppPath(), ...parts);
}

function loadWindowRoute(win: BrowserWindow, hashRoute = ''): void {
  const devUrl = resolveSafeDevUrl(app.isPackaged, process.env.VIGIL_DEV_URL);
  if (devUrl) {
    void win.loadURL(`${devUrl}${hashRoute}`);
  } else {
    const fileUrl = path.join(app.getAppPath(), 'dist', 'index.html');
    void win.loadFile(fileUrl, { hash: hashRoute.replace(/^#/, '') });
  }
}

function isLocalLlmConfigured(): boolean {
  return sync.isLocalLlmConfigured();
}

function buildRuntimeStatus(): DesktopRuntimeStatus {
  const s = sync.getSettings();
  const snap = sync.getSnapshot();
  const wsConnected = sync.relayClient.connected;
  const llmCfg = sync.getLlmConfig();
  const privacyMode = sync.isPrivacyMode();
  return {
    isDesktop: true,
    connectionMode: s.connectionMode,
    serverUrl: s.serverUrl,
    paired: Boolean(s.deviceToken),
    serverOnline: sync.serverOnline,
    relayConnected: wsConnected,
    agentOnline: wsConnected ? sync.relayClient.agentOnline : Boolean(snap?.relayPresence?.agentOnline),
    agentTyping: wsConnected ? sync.relayClient.agentTyping : Boolean(snap?.relayPresence?.agentTyping),
    agentActivity: wsConnected ? sync.relayClient.agentActivity : snap?.relayPresence?.agentActivity || '',
    lastAgentSeenAt: snap?.relayPresence?.lastAgentSeenAt || snap?.agentBrain?.lastAgentSeenAt || 0,
    authorityMode: sync.trustStore.data.authorityMode || snap?.authorityMode || 'server',
    dpapiProtected: sync.trustStore.dpapiProtected,
    signatureValid: sync.signatureValid,
    watcherReady: enforcer.watcherReady,
    extensionConnected: browserBridge.isExtensionConnected(),
    launchOnBoot: s.launchOnBoot,
    privacyMode,
    hasBridgeToken: Boolean(sync.getBridgeToken()),
    llmConfigured: Boolean(
      s.connectionMode === 'local'
        ? snap?.agentBrain?.llmConfigured || isLocalLlmConfigured()
        : snap?.agentBrain?.llmConfigured,
    ),
    guardianTrack: llmCfg.mode,
    activeProcess: enforcer.lastForeground?.process || '',
    activeWindowTitle: privacyMode ? '' : enforcer.lastForeground?.title || '',
    extensionPath: getAssetPath('extension'),
    localPairingCode: s.connectionMode === 'local' ? snap?.pairingCode : undefined,
    localAdminToken: s.connectionMode === 'local' && !snap?.agentBrain?.localGuardian ? localServer.getAdminTokenFromDisk() : undefined,
    lastError: sync.lastError || undefined,
  };
}

async function buildHealthStatus(): Promise<RuntimeHealthStatus> {
  const s = sync.getSettings();
  const snap = sync.getSnapshot();
  const probe = await sync.probeServerHealth();
  const binaryExists = enforcer.hasWatcherBinary();
  const watcherAlive = enforcer.watcherReady;

  const serverReachable = probe.reachable;
  const signatureValid = probe.signatureValid && sync.signatureValid;

  const rawMode = probe.agentBrain?.mode || snap?.agentBrain?.mode;
  const isLocalGuardian = Boolean(probe.agentBrain?.localGuardian || snap?.agentBrain?.localGuardian);
  const preferLlm = Boolean(probe.agentBrain?.preferLlm ?? snap?.agentBrain?.preferLlm);
  const serverSuppressedRelay =
    isLocalGuardian ||
    (rawMode === 'llm' &&
      (preferLlm || probe.agentBrain?.relayOnline === false || snap?.agentBrain?.relayOnline === false));
  const relayOnline = serverSuppressedRelay
    ? false
    : Boolean(
        sync.relayClient.connected
          ? sync.relayClient.agentOnline
          : probe.agentBrain?.relayOnline || snap?.relayPresence?.agentOnline,
      );
  const serverLlmConfigured =
    probe.agentBrain && typeof probe.agentBrain.llmConfigured === 'boolean'
      ? probe.agentBrain.llmConfigured
      : Boolean(snap?.agentBrain?.llmConfigured);
  const llmConfigured = Boolean(
    isLocalGuardian
      ? serverLlmConfigured
      : s.connectionMode === 'local'
        ? serverLlmConfigured || isLocalLlmConfigured()
        : serverLlmConfigured,
  );
  const webhookConfigured = Boolean(
    !isLocalGuardian && (probe.agentBrain?.webhookConfigured || snap?.agentBrain?.webhookConfigured),
  );

  const guardian = guardianStatus(
    { mode: rawMode, relayOnline, llmConfigured, preferLlm, webhookConfigured },
    { serverOnline: serverReachable },
  );

  const extConnected = browserBridge.isExtensionConnected();
  const actualBridgePort = browserBridge.getPort();
  const bridgePort = actualBridgePort || 47821;
  const bridgeBindFailed = actualBridgePort === 0 && Boolean(browserBridge.bindError);

  return {
    checkedAt: Date.now(),
    watcher: {
      status: watcherAlive ? 'ok' : binaryExists ? 'warn' : 'error',
      label: watcherAlive ? '原生监听运行中' : binaryExists ? '原生监听未启动' : '缺少监听组件',
      detail: watcherAlive
        ? '前台窗口与浏览器地址栏守护正常'
        : binaryExists
          ? '可点击重启监听助手恢复前台窗口检测'
          : '未找到 dist-native/VigilWinWatcher.exe',
      alive: watcherAlive,
      canRestart: binaryExists,
      binaryExists,
    },
    server: {
      status:
        serverReachable && signatureValid
          ? 'ok'
          : s.connectionMode === 'unconfigured'
            ? 'warn'
            : 'error',
      label:
        serverReachable && signatureValid
          ? '服务在线 · 签名已校验'
          : serverReachable
            ? '策略签名校验异常'
            : s.connectionMode === 'unconfigured'
              ? '尚未连接服务'
              : '服务离线 · 本地规则维持',
      detail:
        serverReachable && signatureValid
          ? `${s.connectionMode === 'local' ? '本机内置服务' : '远端守护服务'} (${s.serverUrl})`
          : sync.lastError || s.serverUrl || '请在引导页或连接设置中完成配对',
      online: serverReachable,
      signatureValid,
      connectionMode: s.connectionMode,
      serverUrl: s.serverUrl,
    },
    guardian: {
      status: guardian.online ? 'ok' : 'warn',
      label: isLocalGuardian && serverReachable ? '内部审批守护就绪' : guardian.label,
      detail: isLocalGuardian && serverReachable
        ? '本机独立审批引擎运行中'
        : guardian.llmReady
          ? (snap?.agentBrain?.llmModel || sync.getLlmConfig().model)
          : guardian.label,
      online: guardian.online,
      mode: guardian.mode,
      llmConfigured,
      relayOnline,
    },
    extension: {
      status: bridgeBindFailed ? 'error' : extConnected ? 'ok' : 'warn',
      label: bridgeBindFailed
        ? '浏览器桥接端口绑定失败'
        : extConnected
          ? '浏览器扩展已连接'
          : '等待扩展连接',
      detail: bridgeBindFailed
        ? `无法监听 127.0.0.1:${bridgePort}（${browserBridge.bindError}）`
        : extConnected
          ? `127.0.0.1:${bridgePort} 网络层 DNR 守护生效中`
          : `未检测到扩展心跳，请在扩展弹窗粘贴 Bridge Token（端口 ${bridgePort}）`,
      connected: extConnected,
      lastSeenAt: browserBridge.lastExtensionSeenAt,
      bridgePort,
    },
  };
}

function broadcastStatus(): void {
  updateTrayMenu();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('vigil:status', buildRuntimeStatus());
  }
}

function showAndFocusMain(nav?: { tab?: string; targetApp?: string; recordKey?: string; prefillDraft?: string; openEmergency?: boolean }): void {
  const created = !mainWindow || mainWindow.isDestroyed();
  if (created) {
    createMainWindow();
  }
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  if (nav) {
    if (created || mainWindow.webContents.isLoadingMainFrame()) {
      pendingNavigation = nav;
    } else {
      mainWindow.webContents.send('vigil:navigate', nav);
    }
  }
}

function createMainWindow(): void {
  const iconPath = getAssetPath('build', 'icon.ico');
  const startMinimized = process.argv.includes('--minimized');

  mainWindow = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 920,
    minHeight: 620,
    show: false,
    autoHideMenuBar: true,
    frame: false,
    transparent: true,
    hasShadow: false,
    backgroundColor: '#00000000',
    icon: iconPath,
    title: 'VIGIL · 本地优先专注守护器',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (e, targetUrl) => {
    if (!isAllowedAppUrl(targetUrl)) {
      e.preventDefault();
    }
  });

  mainWindow.webContents.on('did-finish-load', () => {
    if (pendingNavigation && mainWindow && !mainWindow.isDestroyed()) {
      const nav = pendingNavigation;
      pendingNavigation = null;
      mainWindow.webContents.send('vigil:navigate', nav);
    }
  });

  mainWindow.once('ready-to-show', () => {
    if (!startMinimized) {
      mainWindow?.show();
    }
  });

  mainWindow.on('close', (e) => {
    if (!app.isQuitting) {
      e.preventDefault();
      mainWindow?.hide();
    }
  });

  loadWindowRoute(mainWindow, '');
  launcher ??= createLauncher(loadWindowRoute, tab => showAndFocusMain(tab ? { tab } : undefined));
  launcher.follow(mainWindow);
}

function computeTraySummary(): { statusLine: string; tooltip: string; key: string } {
  const settings = sync.getSettings();
  const snap = sync.getSnapshot();
  const now = new Date();
  const nowMs = now.getTime();
  const agentName = snap?.agentName || snap?.policy?.agentName || 'VIGIL';
  const em = snap?.emergency;

  let statusLine = `${agentName} · 守护运行中`;
  if (em && (em.phase === 'approved' || em.phase === 'auto_released') && em.releaseEndsAt > nowMs) {
    const leftMin = Math.max(1, Math.ceil((em.releaseEndsAt - nowMs) / 60_000));
    statusLine = `应急放行中（剩 ${leftMin} 分钟）`;
  } else if (em && em.phase === 'waiting' && em.waitEndsAt > nowMs) {
    statusLine = '应急申请 60 秒倒计时中';
  } else if (
    snap?.policy?.curfew &&
    !(snap.curfewPassActive && (snap.curfewPassUntil || 0) > nowMs) &&
    isCurfewActiveAt(snap.policy.curfew, now.getHours() * 60 + now.getMinutes(), now.getDay())
  ) {
    statusLine = `夜间宵禁守护中（至 ${snap.policy.curfew.end}）`;
  } else if (!sync.serverOnline && settings.deviceToken) {
    statusLine = '服务端离线 · 本地规则维持';
  } else if (
    snap &&
    !sync.relayClient.agentOnline &&
    !snap.relayPresence?.agentOnline &&
    !snap.agentBrain?.llmConfigured &&
    !isLocalLlmConfigured() &&
    (snap.agentBrain?.mode === 'relay' || snap.agentBrain?.mode === 'mcp_inbox')
  ) {
    statusLine = 'PA 离线 · 60s 应急通道可用';
  } else if (snap?.agentBrain?.localGuardian) {
    statusLine = `${agentName} · 内部审批守护中`;
  } else if (snap?.agentBrain?.llmConfigured || isLocalLlmConfigured()) {
    statusLine = `${agentName} · 内置 LLM 守护中`;
  }

  return {
    statusLine,
    tooltip: `VIGIL · ${statusLine}`,
    key: `${statusLine}|boot:${settings.launchOnBoot ? 1 : 0}`,
  };
}

function updateTrayMenu(force = false): void {
  if (!tray) return;
  const settings = sync.getSettings();
  const summary = computeTraySummary();
  if (!force && summary.key === lastTrayStateKey) return;
  lastTrayStateKey = summary.key;
  tray.setToolTip(summary.tooltip);
  const menu = Menu.buildFromTemplate([
    {
      label: summary.statusLine,
      enabled: false,
    },
    { type: 'separator' },
    {
      label: '打开 VIGIL 桌面端',
      click: () => showAndFocusMain(),
    },
    {
      label: '显示桌面悬浮球',
      type: 'checkbox',
      checked: launcher?.enabled,
      click: (item) => launcher?.setEnabled(item.checked),
    },
    {
      label: '向数字家长申请放行',
      click: () => showAndFocusMain({ tab: 'guardian' }),
    },
    {
      label: '紧急情况通道（60s 本地应急）',
      click: () => showAndFocusMain({ tab: 'guardian', openEmergency: true }),
    },
    { type: 'separator' },
    {
      label: '开机自动守护',
      type: 'checkbox',
      checked: settings.launchOnBoot,
      click: (item) => {
        setAutoLaunch(item.checked);
      },
    },
    { type: 'separator' },
    {
      label: '退出 VIGIL',
      click: () => {
        void handleTrayQuitClick();
      },
    },
  ]);
  tray.setContextMenu(menu);
}

// Only one prompt can be active. Closing it always takes the safe default.
function showQuitPrompt(options: Electron.MessageBoxOptions): Promise<{ response: number }> {
  const prompt = new BrowserWindow({
    width: 496, height: 480, frame: false, transparent: true, hasShadow: false,
    resizable: false, maximizable: false, skipTaskbar: true, show: false, alwaysOnTop: true,
    webPreferences: {
      preload: path.join(__dirname, 'quitPreload.js'),
      sandbox: true, contextIsolation: true, nodeIntegration: false,
    },
  });
  prompt.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  prompt.webContents.on('will-navigate', event => event.preventDefault());
  return new Promise(resolve => {
    let response = 0;
    let failed = false;
    const fallback = () => {
      if (prompt.isDestroyed()) return;
      failed = true;
      prompt.destroy();
    };
    ipcMain.handle('quit:info', event => {
      if (event.sender !== prompt.webContents) throw new Error('Unauthorized prompt');
      return { title: options.title, message: options.message, detail: options.detail, buttons: options.buttons };
    });
    function choose(event: Electron.IpcMainEvent, index: number) {
      if (event.sender !== prompt.webContents || !Number.isInteger(index) ||
          index < 0 || index >= (options.buttons?.length ?? 0)) return;
      response = index;
      prompt.close();
    }
    ipcMain.on('quit:choose', choose);
    prompt.once('closed', () => {
      ipcMain.removeHandler('quit:info');
      ipcMain.off('quit:choose', choose);
      if (failed && !app.isQuitting) void dialog.showMessageBox(options).then(resolve, () => resolve({ response: 0 }));
      else resolve({ response });
    });
    prompt.webContents.once('did-fail-load', fallback);
    prompt.webContents.once('render-process-gone', fallback);
    prompt.webContents.once('preload-error', fallback);
    prompt.once('ready-to-show', () => prompt.show());
    loadWindowRoute(prompt, '#/quit');
  });
}

async function handleTrayQuitClick(): Promise<void> {
  if (trayQuitPromptInFlight) return;
  const snap = sync.getSnapshot();
  const policy = getTrayQuitPolicy(snap, Date.now(), {
    shieldActive: enforcer.isShieldActive(),
  });

  if (policy.allowImmediateQuit) {
    app.isQuitting = true;
    app.quit();
    return;
  }

  trayQuitPromptInFlight = true;
  try {
    const first = await showQuitPrompt({
      type: 'warning',
      title: 'VIGIL 守护保护确认',
      message: policy.headline,
      detail: policy.detail,
      buttons: ['继续守护（取消）', '申请 60 秒应急放行', '确认退出（将通知数字家长）'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });

    if (first.response === 1) {
      showAndFocusMain({ tab: 'guardian', openEmergency: true });
      return;
    }
    if (first.response !== 2) {
      return;
    }

    if (policy.requireDoubleConfirm) {
      const second = await showQuitPrompt({
        type: 'warning',
        title: '再次确认退出 VIGIL',
        message: policy.inCurfew
          ? '当前正处于夜间宵禁时段，确认强行退出？'
          : '当前专注遮罩正在生效，确认强行退出？',
        detail:
          '强行退出将立即向数字家长发送异常退出通知。若确有紧急事项，建议改用「60 秒应急放行」以保留约定记录。',
        buttons: ['返回继续守护', '仍然退出并通知数字家长'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      });
      if (second.response !== 1) {
        return;
      }
    }

    if (policy.notifyParentOnQuit) {
      const alertId = `quit-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const contextLabel = policy.inCurfew
        ? '夜间宵禁时段'
        : policy.shieldActive
          ? '专注遮罩生效中'
          : '常规守护时段';
      try {
        sync.relayClient.sendAlert(
          alertId,
          `用户从系统托盘退出了 VIGIL 桌面端（${contextLabel}）`,
          {
            kind: 'desktop_quit',
            reason: policy.reason,
            inCurfew: policy.inCurfew,
            shieldActive: policy.shieldActive,
          },
        );
      } catch {
        // best-effort alert
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }

    app.isQuitting = true;
    app.quit();
  } finally {
    trayQuitPromptInFlight = false;
  }
}

function setAutoLaunch(enabled: boolean): void {
  sync.saveSettings({ launchOnBoot: enabled });
  try {
    app.setLoginItemSettings({
      openAtLogin: enabled,
      args: ['--minimized'],
    });
  } catch {
    // ignore in non-packaged environment if denied
  }
  updateTrayMenu(true);
  broadcastStatus();
}

function createTray(): void {
  const trayIcon = nativeImage.createFromPath(getAssetPath('build', 'tray.png'));
  tray = new Tray(trayIcon);
  tray.setToolTip('VIGIL · 本地优先专注守护中');
  tray.on('double-click', () => showAndFocusMain());
  updateTrayMenu(true);
}

async function confirmGuardianChange(options: Electron.MessageBoxOptions) {
  const win = mainWindow;
  if (!win || win.isDestroyed() || !win.isVisible()) throw new Error('请打开 VIGIL 后确认设置');
  const resume = launcher?.suspendBlurHide();
  try {
    return await dialog.showMessageBox(win, options);
  } finally {
    resume?.();
  }
}

function registerIpc(): void {
  handleAuthorized('vigil:orb-state', (_e, state) => launcher?.setState(state));
  handleAuthorized('vigil:orb-pass', (_event, pass: boolean) => {
    mainWindow?.setIgnoreMouseEvents(pass === true, { forward: true });
  });
  handleAuthorized('vigil:orb-minimize', () => mainWindow?.minimize());
  handleAuthorized('vigil:get-status', () => buildRuntimeStatus());
  handleAuthorized('vigil:get-snapshot', () => sync.getSnapshot());
  handleAuthorized('vigil:connect-local', async () => {
    const current = sync.getSettings();
    if (current.connectionMode === 'remote' || (current.connectionMode !== 'local' && current.deviceToken)) {
      const answer = await confirmGuardianChange({
        type: 'question', buttons: ['取消', '切换到此设备'], defaultId: 0, cancelId: 0,
        message: '切换到此设备的守护服务？',
        detail: '这将替换桌面当前的服务配对，改用此设备的规则和审批记录。原服务的数据不会删除或迁移。切换后请先核对本机规则。',
      });
      if (answer.response !== 1) throw new Error('已取消切换，原配对保持不变');
    }
    const snap = await sync.connectLocalTrial();
    broadcastStatus();
    return snap;
  });
  handleAuthorized('vigil:pair-remote', async (_e, { serverUrl, pairingCode }) => {
    const snap = await sync.pairWithServer('remote', serverUrl, pairingCode);
    broadcastStatus();
    return snap;
  });
  handleAuthorized('vigil:setup-initial-policy', async (_e, payload) => {
    const snap = await sync.setupInitialPolicy(payload);
    enforcer.evaluateCurrent();
    broadcastStatus();
    return snap;
  });
  handleAuthorized('vigil:update-policy', async (_e, { policy, auditTitle, auditDetail, baseDigest }) => {
    const snap = await sync.updatePolicy(policy, auditTitle, auditDetail, baseDigest);
    enforcer.evaluateCurrent();
    return snap;
  });
  const preview = new EvidencePreview();
  let capturing = false;
  const requireEvidenceUI = (event: Electron.IpcMainInvokeEvent) => {
    if (process.platform !== 'win32' || !mainWindow?.isVisible() || !mainWindow.isFocused() ||
        event.senderFrame !== event.sender.mainFrame || sync.getSettings().connectionMode !== 'local' ||
        sync.getSettings().serverUrl !== localServer.getServerUrl() || !sync.getSnapshot()?.agentBrain?.localGuardian) {
      throw new Error('仅限本机前台申请页');
    }
    return mainWindow;
  };
  handleAuthorized('vigil:preview-window', async (event, application: Application, hwnd: number, pid: number) => {
    const win = requireEvidenceUI(event);
    if (capturing) throw new Error('正在等待上一次截图确认');
    capturing = true;
    preview.discard();
    const resumeLauncher = launcher?.suspendBlurHide();
    try {
      const { vision, fresh, remaining } = await sync.guardianRequest({ action: 'overview' });
      if (!vision || !fresh || !remaining) throw new Error('截图未启用、证据过期或额度不足');
      const policy = sync.getSnapshot()!.policy;
      const apps = guardianEligible(policy, application.app) ? [application.app] : [];
      validateSelection(application, apps, await enforcer.listVisibleWindows(), hwnd, pid);
      requireEvidenceUI(event);
      const frame = await captureWindow(getAssetPath('dist-native', 'VigilWinWatcher.exe'), hwnd, pid, application.app);
      if (win.isDestroyed() || !win.isVisible()) throw new Error('申请页已关闭');
      const { width, height, pixels } = decodeFrame(frame);
      const png = nativeImage.createFromBitmap(pixels, { width, height }).toPNG();
      frame.fill(0);
      return preview.prepare(application, vision, png);
    } finally {
      resumeLauncher?.();
      capturing = false;
    }
  });
  handleAuthorized('vigil:discard-window', (_event, handle: string) => preview.discard(handle));
  handleAuthorized('vigil:confirm-window', async (event, handle: string) => {
    const win = requireEvidenceUI(event);
    const { application, evidence } = preview.take(handle);
    const resumeLauncher = launcher?.suspendBlurHide();
    try {
      const { response } = await dialog.showMessageBox(win, {
        type: evidence.cloud ? 'warning' : 'question',
        buttons: ['取消', evidence.cloud ? '同意上传这张截图' : '提交这张截图'], defaultId: 0, cancelId: 0,
        message: `${evidence.cloud ? '上传到云端' : '提交到本机'} · ${application.app} · ${application.minutes} 分钟`,
        detail: `${evidence.url}\n模型 ${evidence.model} · 申请编号 ${application.id}\n` +
          (evidence.cloud ? '本次预览图和申请信息将发给上述服务商，对方可能保留图片。请先确认画面不含敏感信息。'
            : '仅向此本机接口发送本次预览图和申请信息。请确认服务不会转发或记录图片。'),
      });
      if (response !== 1 || win.isDestroyed() || !win.isVisible()) throw new Error('已取消提交');
      return sync.submitWindowEvidence({ application, evidence: { ...evidence, cloudConfirmed: evidence.cloud === true } });
    } finally {
      resumeLauncher?.();
    }
  });
  handleAuthorized('vigil:companions', (_e, input: unknown) => sync.manageCompanions(input));
  handleAuthorized('vigil:guardian', (_e, input: unknown) => sync.guardianRequest(input));
  handleAuthorized('vigil:get-local-guardian-config', () => localServer.readLocalGuardianConfig());
  handleAuthorized('vigil:save-local-guardian-config', async (_e, config: LocalGuardianConfig) => {
    const next = validateLocalGuardianConfig(config);
    const device = sync.getSettings();
    if (device.connectionMode === 'unconfigured' && !device.deviceToken) await sync.connectLocalTrial();
    sync.requireGuardianService();
    const current = localServer.readLocalGuardianConfig();
    const cloudVision = next.windowEvidence.enabled && next.windowEvidence.useApprovalModel;
    if (next.inference === 'cloud' && (!current.enabled || current.inference !== 'cloud' ||
        next.url !== current.url || next.model !== current.model || config.cloudKey ||
        (cloudVision && !(current.windowEvidence.enabled && current.windowEvidence.useApprovalModel)))) {
      const confirmation = await confirmGuardianChange({
        type: 'warning', buttons: ['取消', '同意使用云端审核'], defaultId: 0, cancelId: 0,
        message: cloudVision ? '允许云端审核并按次确认上传窗口截图？' : '允许内部 Guardian 使用云端审核？',
        detail: `${next.url}\n模型 ${next.model}\n本机和外部助手提交的应用、时长、理由、用量与规则摘要、近期审批摘要会发给此服务。` +
          (cloudVision ? '附图时会在本机先预览，只有逐次确认后才上传本次截图。服务商可能保留图片。'
            : '不会向云端发送截图。') + '不会发送聊天记录或签名密钥。',
      });
      if (confirmation.response !== 1) throw new Error('已取消，原审批配置未变更');
    }
    sync.requireGuardianService();
    preview.discard();
    const saved = await localServer.saveLocalGuardianConfig(config);
    const state = await sync.refreshState();
    if (!state || Boolean(state.agentBrain?.localGuardian) !== saved.enabled)
      throw new Error('配置已写入，未能确认守护服务已切换');
    enforcer.evaluateCurrent();
    broadcastStatus();
    return saved;
  });
  handleAuthorized('vigil:probe-local-models', () => localServer.probeLocalModels());
  handleAuthorized('vigil:send-chat', (_e, text: string, opts?: SendChatOptions) =>
    sync.sendChat(text, opts),
  );
  handleAuthorized('vigil:apply-proposal', async (_e, id: string) => {
    const snap = await sync.applyProposal(id);
    enforcer.evaluateCurrent();
    return snap;
  });
  handleAuthorized('vigil:dismiss-proposal', (_e, id: string) => sync.dismissProposal(id));
  handleAuthorized('vigil:start-emergency', async (_e, reason: string) => {
    const snap = await sync.startEmergency(reason);
    enforcer.evaluateCurrent();
    return snap;
  });
  handleAuthorized('vigil:cancel-emergency', async () => {
    const snap = await sync.cancelEmergency();
    enforcer.evaluateCurrent();
    return snap;
  });
  handleAuthorized('vigil:complete-focus', (_e, { minutes, taskName }) =>
    sync.completeFocusRound(minutes, taskName),
  );
  handleAuthorized('vigil:recovery-action', (_e, { action, payload }) =>
    sync.recoveryAction(action, payload),
  );
  handleAuthorized('vigil:list-windows', () => enforcer.listVisibleWindows());
  handleAuthorized('vigil:list-installed-apps', (_e, forceRefresh?: boolean) =>
    listInstalledApps({ forceRefresh: Boolean(forceRefresh) }),
  );
  handleAuthorized('vigil:shield-request', async (event, input: Application | {action:'overview';app:string}) => {
    const app = enforcer.shieldApplication(event.sender.id);
    const policy = sync.getSnapshot()?.policy;
    if (!app || event.senderFrame !== event.sender.mainFrame || !policy || !guardianEligible(policy, app) ||
        sync.getSettings().connectionMode !== 'local' || input?.app !== app ||
        !['submit', 'overview'].includes(input.action)) throw new Error('当前窗口不可申请');
    const overview = input.action === 'overview';
    const result = await sync.guardianRequest(overview ? { action: 'overview' } :
      { action: 'submit', app, id: input.id, minutes: input.minutes, reason: input.reason });
    const row = overview ? undefined : result.history.find((r: { id: string; own: boolean; app: string }) =>
      r.own && r.id === input.id && r.app === app);
    return { key: row?.key, inference: result.inference, fresh: result.fresh, remaining: result.remaining, decision: row?.decision, minutes: row?.minutes, reason: row?.reason };
  }, { allowOverlay: true });
  handleAuthorized(
    'vigil:shield-action',
    (event, { action, targetName, recordKey }) => {
      const app = enforcer.shieldApplication(event.sender.id);
      if (action==='negotiate' && app && typeof recordKey==='string' && /^[a-f0-9-]{36}$/.test(recordKey)) {
        return enforcer.handleShieldAction('negotiate', app, recordKey);
      }
      return enforcer.handleShieldAction(action, targetName);
    },
    { allowOverlay: true },
  );
  ipcMain.on('warning:resize', (event, dims: WarningResizeRequest) => {
    try {
      const senderId = event.sender?.id;
      if (!enforcer?.isWarningSender(senderId)) return;
      const frameUrl = event.senderFrame?.url || event.sender?.getURL() || '';
      if (frameUrl && !isAllowedAppUrl(frameUrl)) return;
      enforcer.resizeWarning(dims);
    } catch {
      // ignore unauthorized or malformed resize requests
    }
  });
  handleAuthorized('vigil:reset-local-state', async () => {
    await sync.resetToCleanInitial();
    enforcer.hideShield();
    broadcastStatus();
    return { ok: true };
  });
  handleAuthorized('vigil:set-launch-on-boot', (_e, enabled: boolean) => {
    setAutoLaunch(enabled);
    return buildRuntimeStatus();
  });
  handleAuthorized('vigil:open-extension-folder', async () => {
    await shell.openPath(getAssetPath('extension'));
  });
  handleAuthorized('vigil:copy-text', (_e, text: string) => {
    clipboard.writeText(text);
  });

  // P0.1: External local preset (VIGIL_PRESET_FILE / VIGIL_ASSISTANT_DOMAINS)
  handleAuthorized('vigil:get-external-preset', () => sync.getExternalPreset());

  // P0.2: Browser Bridge handshake token
  handleAuthorized('vigil:get-bridge-token', () => sync.getBridgeToken());
  handleAuthorized('vigil:copy-bridge-token', () => {
    const token = sync.getBridgeToken();
    clipboard.writeText(token);
    return {
      ok: true,
      tokenPreview: token.length > 10 ? `${token.slice(0, 6)}…${token.slice(-4)}` : '••••',
    };
  });

  // P1.1: DPAPI-encrypted LLM configuration & live injection
  handleAuthorized('vigil:get-llm-config', () => sync.getLlmConfig());
  handleAuthorized('vigil:save-llm-config', async (_e, input: SaveLlmConfigInput) => {
    const res = await sync.saveLlmConfig(input || {});
    broadcastStatus();
    return res;
  });
  handleAuthorized(
    'vigil:test-llm-connection',
    (_e, draft?: { baseUrl?: string; apiKey?: string; model?: string }) =>
      sync.testLlmConnection(draft),
  );

  // P1.3: Privacy Protection Mode
  handleAuthorized('vigil:get-privacy-mode', () => sync.isPrivacyMode());
  handleAuthorized('vigil:set-privacy-mode', (_e, enabled: boolean) => {
    sync.setPrivacyMode(Boolean(enabled));
    broadcastStatus();
    return buildRuntimeStatus();
  });

  // P2.2: Runtime self-check & watcher restart
  handleAuthorized('vigil:get-health-status', () => buildHealthStatus());
  handleAuthorized('vigil:restart-watcher', async () => {
    enforcer.restartWatcher();
    broadcastStatus();
    return buildHealthStatus();
  });
}

if (hasLock) {
  app.on('second-instance', () => {
    showAndFocusMain();
  });

  app.whenReady().then(async () => {
    app.setAppUserModelId('com.vigil.guardian');
    sync = new SyncEngine(localServer);

    const overlayPreloadPath = path.join(__dirname, 'overlayPreload.js');
    enforcer = new DesktopEnforcer({
      sync,
      preloadPath: overlayPreloadPath,
      getMainWindow: () => mainWindow,
      loadWindowRoute,
      onOpenNegotiate: (prefill, targetApp, recordKey) => showAndFocusMain({ tab: 'guardian', targetApp, recordKey, prefillDraft: prefill }),
      onOpenEmergency: () => showAndFocusMain({ tab: 'guardian', openEmergency: true }),
      onWatcherStateChange: () => broadcastStatus(),
      onHostObserved: (host) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('vigil:visited-host', host);
        }
      },
      onProcessObserved: (processName) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('vigil:visited-app', processName);
        }
      },
    });

    browserBridge = new BrowserBridgeServer({
      sync,
      enforcer,
      bridgeToken: () => sync.getBridgeToken(),
      onFocusMain: () => showAndFocusMain(),
      onOpenNegotiate: (prefill, targetApp) => showAndFocusMain({ tab: 'guardian', targetApp, prefillDraft: prefill }),
      onOpenEmergency: () => showAndFocusMain({ tab: 'guardian', openEmergency: true }),
      onStatusChange: () => broadcastStatus(),
    });

    sync.setTelemetryProvider(() => ({
      activeProcess: enforcer.lastForeground?.process || '',
      activeUrl: enforcer.getActiveHost(),
      extensionConnected: browserBridge.isExtensionConnected(),
      desktopWatcherReady: enforcer.watcherReady,
    }));

    sync.on('snapshot-updated', (snap) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('vigil:snapshot', snap);
      }
      broadcastStatus();
    });

    sync.on('status-changed', () => broadcastStatus());

    registerIpc();
    createMainWindow();
    createTray();

    enforcer.start();
    await Promise.all([browserBridge.start(47821), sync.initialize()]);
    broadcastStatus();
  });

  app.on('window-all-closed', () => {
    // Keep alive in system tray on Windows
  });

  let quitCleanupStarted = false;
  let quitCleanupDone = false;

  app.on('before-quit', (e) => {
    app.isQuitting = true;
    if (quitCleanupDone) return;
    e.preventDefault();
    if (quitCleanupStarted) return;
    quitCleanupStarted = true;
    launcher?.dispose();
    tray?.destroy();
    tray = null;
    browserBridge?.stop();
    enforcer?.stop();
    sync?.stop();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.destroy();
    }
    mainWindow = null;
    void localServer
      .stopAsync()
      .catch(() => localServer.stop())
      .finally(() => {
        quitCleanupDone = true;
        app.exit(0);
      });
    // Guarantee full process exit on Windows even if a stray handle/socket lingers.
    setTimeout(() => app.exit(0), 3500).unref();
  });
}
