import { DEFAULT_BROWSER_BRIDGE_PORT } from '../server/limits.js';
import { createWindowsDnd } from './windowsDnd';
import { openExtensionPage } from './extensionPages';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { guardianStatus } from '../server/status';
import path from 'node:path';
import { GoalAttachments } from './goalAttachments';
import type { AttachmentRequest } from '../src/goalAttachments';
import { globalShortcut, net, powerMonitor, app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, session, shell, Tray } from 'electron';
import { isAllowedAppUrl as isAllowedAppUrlFor, resolveSafeDevUrl } from './securityHelpers';
import { AppChangeMonitor, summarizeMatchedRules } from './appChangeMonitor';
import { AppChangeToastWindow } from './appChangeToastWindow';
import { BrowserBridgeServer } from './browserBridge';
import { DesktopEnforcer, getTrayAssistantStatus, getTrayQuitPolicy, type WarningResizeRequest } from './enforcer';
import { FocusMonitor } from './focusMonitor';
import { listInstalledApps } from './installedApps';
import { LocalServerManager, validateLocalGuardianConfig } from './localServer';
import { createLauncher } from './launcher';
import { computeBallVector, finishFold, hideToLauncher, minimizeWithFallback } from './launcherLayout';
import { createOverlay } from './overlayWindow';
import { ExtensionDisconnectMonitor, probeInternetConnectivity } from './outageGuard';
import { guardianEligible } from '../server/policy';
import { activeGoalAllowanceFor, createFocusClassifier } from './focusClassifier';
import {
  isCurfewActiveAt,
  normalizeProcessName,
  RECOGNIZED_BROWSERS,
} from './policyEval';
import type { DesktopNavigation } from '../src/types';
import type { AppUpdateState, DesktopRuntimeStatus, LocalGuardianConfig, RuntimeHealthStatus } from './sharedTypes';
import { type SendChatOptions, SyncEngine } from './sync';
import { AppUpdater } from './updater';
import { ThemePackManager } from './themePack';
import {
  getWatchdogRunnerPath,
  isWatchdogTaskCurrent,
  queryWatchdogTask,
  shouldPromptWatchdogAutoInstall,
  type WatchdogTaskQueryStatus,
} from './watchdogTask';
import { createWindowFullscreen, shouldBlockLockedInput } from './windowFullscreen';
import { focusMainWindow } from './windowActivation';

// GPU composition can expose a Windows backing bitmap behind transparent
// pixels during activation changes. Select layered windows before app ready.
if (process.platform === 'win32') app.commandLine.appendSwitch('disable-gpu-compositing');

const desktopName = app.isPackaged ? 'VIGIL' : 'VIGIL 开发版';
const devCheckout = app.isPackaged ? '' : createHash('sha256').update(app.getAppPath()).digest('hex').slice(0, 16);
if (devCheckout) {
  // Electron scopes its single-instance lock to userData. Keep each checkout independent.
  const profile = path.join(app.getPath('appData'), 'VIGIL-dev', devCheckout);
  fs.mkdirSync(profile, { recursive: true });
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  console.log('[VIGIL] Development checkout', app.getAppPath(), 'profile', profile);
}
const hasLock = app.requestSingleInstanceLock();
if (!hasLock) {
  app.quit();
}

let mainWindow: BrowserWindow | null = null;
let passingMouse = false;

// On a software-composited Windows window even a redundant reset can remove
// WS_EX_LAYERED until the next paint. Never change it in the show path.
function setMainPassThrough(win: BrowserWindow, pass: boolean) {
  if (passingMouse === pass || win.isDestroyed() || (pass && !win.isVisible())) return;
  win.setIgnoreMouseEvents(pass, { forward: true });
  passingMouse = pass;
}
// An occluded HWND or a layered fullscreen resize can retain a stale desktop bitmap
// from the previous bounds/opacity. Keep it out of view until a fresh frame lands.
type WindowMaskReason = 'fold' | 'fullscreen';
let maskedWindow: BrowserWindow | undefined;
const activeMaskReasons = new Set<WindowMaskReason>();
let revealTimer: NodeJS.Timeout | undefined;
let fullscreenRevealTimer: NodeJS.Timeout | undefined;
let fullscreenMaskSeq = 0;

function applyWindowMaskShape(win: BrowserWindow) {
  if (!win.isDestroyed()) win.setShape([{ x: 0, y: 0, width: 1, height: 1 }]);
}

function maskMainWindow(win: BrowserWindow, reason: WindowMaskReason) {
  if (maskedWindow && maskedWindow !== win) {
    activeMaskReasons.clear();
    clearTimeout(revealTimer);
    clearTimeout(fullscreenRevealTimer);
  }
  if (reason === 'fold') clearTimeout(revealTimer);
  else clearTimeout(fullscreenRevealTimer);
  maskedWindow = win;
  activeMaskReasons.add(reason);
  applyWindowMaskShape(win);
}

function unmaskMainWindow(win: BrowserWindow, reason: WindowMaskReason) {
  if (maskedWindow !== win) return;
  if (reason === 'fold') clearTimeout(revealTimer);
  else clearTimeout(fullscreenRevealTimer);
  activeMaskReasons.delete(reason);
  if (activeMaskReasons.size > 0) return;
  maskedWindow = undefined;
  if (!win.isDestroyed()) win.setShape([]);
}

function clearMainWindowMasks(win: BrowserWindow) {
  if (maskedWindow !== win) return;
  clearTimeout(revealTimer);
  clearTimeout(fullscreenRevealTimer);
  activeMaskReasons.clear();
  maskedWindow = undefined;
  if (!win.isDestroyed()) win.setShape([]);
}

function maskStaleFrame(win: BrowserWindow) {
  maskMainWindow(win, 'fold');
}

function revealMain(win: BrowserWindow) {
  unmaskMainWindow(win, 'fold');
}

function maskFullscreenTransition(win: BrowserWindow) {
  if (process.platform !== 'win32' || win.isDestroyed() || !win.isVisible() || win.isMinimized()) {
    return undefined;
  }
  const seq = ++fullscreenMaskSeq;
  maskMainWindow(win, 'fullscreen');
  fullscreenRevealTimer = setTimeout(() => {
    if (seq === fullscreenMaskSeq) unmaskMainWindow(win, 'fullscreen');
  }, 450);
  return {
    reapply: () => {
      if (seq === fullscreenMaskSeq && maskedWindow === win && activeMaskReasons.has('fullscreen')) {
        applyWindowMaskShape(win);
      }
    },
    release: () => {
      if (seq === fullscreenMaskSeq) unmaskMainWindow(win, 'fullscreen');
    },
  };
}

let launcher: ReturnType<typeof createLauncher> | undefined;
const mainFullscreen = createWindowFullscreen(
  () => mainWindow,
  () => launcher?.suspendBlurHide(),
  globalShortcut,
  () => { void windowsDnd(false); },
  maskFullscreenTransition,
);

let foldSequence = 0;
let pendingFade: { id: number; finish: () => void } | undefined;
let foldTimer: NodeJS.Timeout | null = null;
let cancelMinimize: (() => void) | undefined;
let tray: Tray | null = null;
let lastTrayStateKey = '';
let pendingNavigation: DesktopNavigation | null = null;
let trayQuitPromptInFlight = false;


// Local pairing persists the server URL, so keep it stable across dev restarts.
const localServer = new LocalServerManager(devCheckout ? 30000 + parseInt(devCheckout.slice(0, 8), 16) % 10000 : undefined);
let sync!: SyncEngine;
let relay: { start(url:string,key:string):void; stop(message?:string):void; check(url:string,key:string):void; status():unknown } | undefined;
let relayGeneration = 0;
function stopRelay() {
  ++relayGeneration;
  relay?.stop();
}
async function desktopCompanions(input: unknown) {
  const action = (input as {action?:string})?.action;
  const local = () => sync.getSettings().connectionMode === 'local' && !app.isQuitting;
  if (action === 'relay_stop') stopRelay();
  if (!local()) {
    stopRelay();
    if (action?.startsWith('relay_')) throw Error('中继只能用于本机守护服务');
    return sync.manageCompanions(input);
  }
  if (!relay) {
    const base = app.isPackaged ? process.resourcesPath : app.getAppPath();
    relay = require(path.join(base, 'server', 'desktop-relay.mjs')).desktopRelay();
  }
  const starting = action === 'relay_start';
  const generation = starting ? ++relayGeneration : relayGeneration;
  const result = await sync.manageCompanions(starting ? {action:'verify_local'} :
    action === 'relay_stop' || action === 'relay_refresh' ? {action:'list'} : input);
  if (generation !== relayGeneration || !local()) return result;
  relay!.check(result.localUrl, result.bridgeKey);
  if (starting) {
    if (!await localServer.isHealthy() || !local() || generation !== relayGeneration ||
        result.localUrl !== 'http://127.0.0.1:' + localServer.readLocalGuardianConfig().companionPort)
      throw Error('无法确认本机专用入口');
    relay!.start(result.localUrl, result.bridgeKey);
  }
  return { ...result, relay: relay!.status() };
}
let enforcer!: DesktopEnforcer;
let browserBridge!: BrowserBridgeServer;
let updater!: AppUpdater;
let themePack!: ThemePackManager;
let focusMonitor: FocusMonitor | undefined;
let appChangeMonitor: AppChangeMonitor | null = null;
let appChangeToastWindow: AppChangeToastWindow | null = null;
let zenDndActive = false;

const windowsDnd = createWindowsDnd();
function setDesktopZenDnd(enabled: boolean, system = false) {
  zenDndActive = enabled;
  enforcer?.setDnd(enabled);
  if (enabled) {
    appChangeToastWindow?.hide();
  }
  return windowsDnd(process.platform === 'win32' && enabled && system && mainFullscreen.isLocked());
}

// Own window processes are neutral for focus verification: VIGIL main process plus every
// BrowserWindow renderer (main, launcher ball/panel, shield, warning, app-change toast).
const ownPids = new Set<number>([process.pid]);
const ownWindowPids = new Map<number, number>();

function dropOwnPid(pid: number): void {
  if (pid === process.pid) return;
  for (const value of ownWindowPids.values()) {
    if (value === pid) return;
  }
  ownPids.delete(pid);
}

function trackOwnWindow(win: BrowserWindow | null | undefined): void {
  if (!win) return;
  const wc = win.webContents;
  const wcId = wc.id;
  const remember = () => {
    if (win.isDestroyed() || wc.isDestroyed()) return;
    try {
      const pid = wc.getOSProcessId();
      if (pid > 0) {
        const previous = ownWindowPids.get(wcId);
        ownWindowPids.set(wcId, pid);
        ownPids.add(pid);
        if (previous !== undefined && previous !== pid) dropOwnPid(previous);
      }
    } catch {
      // Renderer process is not assigned yet or already gone.
    }
  };
  const forget = () => {
    const previous = ownWindowPids.get(wcId);
    ownWindowPids.delete(wcId);
    if (previous !== undefined) dropOwnPid(previous);
  };
  remember();
  wc.on('dom-ready', remember);
  wc.on('did-finish-load', remember);
  wc.on('did-start-navigation', (_event, _url, _isInPlace, isMainFrame) => {
    if (isMainFrame) remember();
  });
  wc.once('destroyed', forget);
}

app.on('browser-window-created', (_event, win) => {
  trackOwnWindow(win);
});

function readFocusForeground(): {
  watcherReady: boolean;
  process: string;
  host: string | null;
  self: boolean;
  title: string;
} {
  const fg = enforcer.lastForeground;
  const pid = fg?.pid;
  const host = enforcer.getActiveHost();
  return {
    watcherReady: enforcer.watcherReady,
    process: fg?.process || '',
    host: host || null,
    self: Boolean(fg && (pid === process.pid || (typeof pid === 'number' && ownPids.has(pid)))),
    title: enforcer.lastForeground?.title || '',
  };
}

function activeGoalAllowance(): { apps: string[]; domains: string[] } | null {
  return activeGoalAllowanceFor(sync.getSnapshot(), focusMonitor?.getGoalIds() ?? []);
}

const classifyFocusForeground = createFocusClassifier({
  getSnapshot: () => sync.getSnapshot(),
  getGoalIds: () => focusMonitor?.getGoalIds() ?? [],
  serverOnline: () => sync.serverOnline,
  isGraceActive: () => enforcer.isGraceActive(),
  isBrowserConnected: (proc) => browserBridge?.isBrowserConnected?.(proc) ?? false,
  isOutageDegraded: () => sync.isOutageDegraded?.(),
  isAssistantContactVerified: () => sync.isAssistantContactVerified?.(),
});
const extDisconnectMonitor = new ExtensionDisconnectMonitor();
import { UsageHistory } from './usageHistory';
const usageHistory = new UsageHistory();
let usageTimer: NodeJS.Timeout | undefined;
let guardMonitorTimer: NodeJS.Timeout | null = null;
let lastOutageDegraded = false;
let watchdogInstalled = false;
let watchdogTaskStatus: WatchdogTaskQueryStatus = 'unknown';
let watchdogAutoPrompted = false;
let watchdogRepairInFlight = false;

function ensureWatchdogAutoInstalled(): void {
  if (!app.isPackaged || process.platform !== 'win32') return;
  if (!shouldPromptWatchdogAutoInstall({
    isPackaged: app.isPackaged,
    platform: process.platform,
    protectedByAuthority: sync.isProtectedByAuthority(),
    alreadyPrompted: watchdogAutoPrompted,
    taskStatus: watchdogTaskStatus,
  })) return;
  watchdogAutoPrompted = true;
  void dialog.showMessageBox({
    message: '是否为当前用户启用防强杀看门狗？',
    detail: '将创建 Windows 计划任务，在意外退出后重新启动 VIGIL。也可以稍后从托盘菜单启用。',
    buttons: ['稍后', '启用'], defaultId: 0, cancelId: 0,
  }).then(({ response }) => {
    if (response === 1 && !app.isQuitting && sync.isProtectedByAuthority() && !watchdogInstalled) {
      void installWatchdog().then(result => {
        if (!result.ok) dialog.showErrorBox('看门狗安装失败', result.error || '请检查计划任务权限');
      });
    }
  });
}

async function refreshWatchdogStatus(allowRepair = true): Promise<boolean> {
  if (!app.isPackaged || process.platform !== 'win32') return false;
  const result = await queryWatchdogTask('VIGIL-Watchdog');
  watchdogTaskStatus = result.status;
  const next = result.status === 'installed';
  if (result.status === 'installed' && allowRepair && !watchdogRepairInFlight) {
    try {
      const sourcePath = getAssetPath('scripts', 'watchdog-runner.ps1');
      const current = isWatchdogTaskCurrent(result.xml, {
        runnerPath: getWatchdogRunnerPath(),
        runnerSource: fs.readFileSync(sourcePath, 'utf8'),
        exePath: process.execPath,
        userDataDir: app.getPath('userData'),
      });
      if (!current) {
        watchdogRepairInFlight = true;
        void installWatchdog().finally(() => {
          watchdogRepairInFlight = false;
        });
      }
    } catch {
      // ignore malformed task XML or missing bundled script
    }
  }
  if (next !== watchdogInstalled) {
    watchdogInstalled = next;
    broadcastStatus();
  }
  return next;
}

async function installWatchdog(): Promise<{ ok: boolean; installed?: boolean; error?: string }> {
  if (!app.isPackaged) return { ok: false, error: '开发版不接管已安装应用的看门狗' };
  if (process.platform !== 'win32') {
    return { ok: false, error: '防强杀看门狗仅支持 Windows' };
  }
  const scriptPath = getAssetPath('scripts', 'install-watchdog.ps1');
  if (!fs.existsSync(scriptPath)) {
    return { ok: false, error: `未找到看门狗安装脚本：${scriptPath}` };
  }
  const exePath = process.execPath;
  const userDataDir = app.getPath('userData');
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-ExePath', exePath, '-UserDataDir', userDataDir];
  return new Promise((resolve) => {
    execFile('powershell.exe', args, { windowsHide: true, timeout: 30000 }, async (err) => {
      const installed = await refreshWatchdogStatus(false);
      if (!err && installed) {
        resolve({ ok: true, installed: true });
      } else {
        resolve({
          ok: false,
          installed: false,
          error: err ? '安装未完成，请检查当前用户计划任务权限' : '未能确认看门狗任务已注册',
        });
      }
    });
  });
}

function getAuthorizedQuitFlagPath(): string {
  return path.join(app.getPath('userData'), 'authorized-quit.flag');
}

function writeAuthorizedQuitMarker(reason: string): void {
  try {
    const flagPath = getAuthorizedQuitFlagPath();
    fs.mkdirSync(path.dirname(flagPath), { recursive: true });
    fs.writeFileSync(flagPath, JSON.stringify({ ts: Date.now(), reason }), 'utf8');
  } catch {
    // best-effort marker for watchdog
  }
}

function clearAuthorizedQuitMarker(): void {
  try {
    const flagPath = getAuthorizedQuitFlagPath();
    if (fs.existsSync(flagPath)) fs.unlinkSync(flagPath);
  } catch {
    // ignore
  }
}

function checkAndReportWatchdogRespawn(): void {
  const candidates = [
    path.join(app.getPath('userData'), 'watchdog-respawn.flag'),
    path.join(process.env.ProgramData || 'C:\\ProgramData', 'Vigil', 'watchdog-respawn.flag'),
  ];
  for (const flagPath of candidates) {
    try {
      if (!fs.existsSync(flagPath)) continue;
      const raw = fs.readFileSync(flagPath, 'utf8').trim();
      try {
        fs.unlinkSync(flagPath);
      } catch {
        // ProgramData flag may be SYSTEM-owned; watchdog clears it on next clean start
      }
      void sync.sendSecurityAlert({
        kind: 'desktop_killed',
        text: `检测到 VIGIL 桌面端被异常终止，已由系统看门狗自动重新拉起${raw ? `（${raw.slice(0, 80)}）` : ''}`,
        reason: 'watchdog_respawn',
        authorized: false,
      });
      break;
    } catch {
      // ignore
    }
  }
}

function launchCleanUninstall(): { ok: boolean; error?: string } {
  if (sync.isProtectedByAuthority() && sync.isAssistantContactVerified() && !sync.hasActiveQuitPass() && !sync.isOutageDegraded()) {
    return {
      ok: false,
      error: '当前守护正常运行中，一键彻底卸载需先获得数字家长签署的退出令（quit1:...），或等待外部助手未连通/服务异常降级',
    };
  }
  const scriptPath = getAssetPath('scripts', 'uninstall-vigil.ps1');
  if (!fs.existsSync(scriptPath)) {
    return { ok: false, error: `未找到卸载脚本：${scriptPath}` };
  }
  writeAuthorizedQuitMarker('clean_uninstall');
  try {
    const psArgs = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-UserDataDir', app.getPath('userData')];
    const child = spawn('powershell.exe', psArgs, { detached: true, windowsHide: true, stdio: 'ignore' });
    child.once('error', err => dialog.showErrorBox('卸载启动失败', err.message));
    child.unref();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function isAllowedAppUrl(rawUrl: string): boolean {
  return isAllowedAppUrlFor(rawUrl, {
    isPackaged: app.isPackaged,
    devUrl: process.env.VIGIL_DEV_URL,
    appPath: app.getAppPath(),
  });
}

function assertIpcSender(
  event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
  allowOverlay = false,
): void {
  const senderId = event.sender?.id;
  const fromMain = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents.id === senderId);
  const fromOverlay = Boolean(
    allowOverlay && (enforcer?.isOverlaySender(senderId) || appChangeToastWindow?.isSender(senderId)),
  );
  if (!fromMain && !fromOverlay) {
    throw new Error('Unauthorized IPC sender');
  }
  const senderFrame = event.senderFrame;
  const mainFrame = event.sender?.mainFrame;
  if (!senderFrame || !mainFrame || senderFrame !== mainFrame) {
    throw new Error('Unauthorized IPC frame');
  }
  const frameUrl = senderFrame.url;
  if (!frameUrl || !isAllowedAppUrl(frameUrl)) {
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

let extensionVersion: string | undefined;

function buildRuntimeStatus(): DesktopRuntimeStatus {
  const firefoxZip = getAssetPath('build', 'vigil-firefox.zip');
  const s = sync.getSettings();
  const snap = sync.getSnapshot();
  const wsConnected = sync.relayClient.connected;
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
    usageDays: privacyMode ? undefined : usageHistory.days,
    autoDetectAppChanges: sync.isAutoDetectAppChanges(),
    hasBridgeToken: Boolean(sync.getBridgeToken()),
    activeProcess: enforcer.lastForeground?.process || '',
    activeWindowTitle: privacyMode ? '' : enforcer.lastForeground?.title || '',
    extensionPath: getAssetPath('extension'),
    firefoxZip: fs.existsSync(firefoxZip) ? firefoxZip : undefined,
    firefoxVersion: extensionVersion ??= JSON.parse(fs.readFileSync(getAssetPath('extension', 'manifest.json'), 'utf8')).version,
    localPairingCode: s.connectionMode === 'local' ? snap?.pairingCode : undefined,
    localAdminToken: s.connectionMode === 'local' && !snap?.agentBrain?.localGuardian ? localServer.getAdminTokenFromDisk() : undefined,
    watchdogInstalled,
    outageStatus: sync.getOutageStatus(),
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
  const relayOnline = isLocalGuardian
    ? false
    : Boolean(
        sync.relayClient.connected
          ? sync.relayClient.agentOnline
          : probe.agentBrain?.relayOnline || snap?.relayPresence?.agentOnline,
      );

  const guardian = guardianStatus(
    { mode: rawMode, relayOnline, localGuardian: isLocalGuardian },
    { serverOnline: serverReachable },
  );

  const extConnected = browserBridge.isExtensionConnected();
  const actualBridgePort = browserBridge.getPort();
  const bridgePort = actualBridgePort || DEFAULT_BROWSER_BRIDGE_PORT;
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
      label: isLocalGuardian && serverReachable ? '本机守护服务就绪' : guardian.label,
      detail: isLocalGuardian && serverReachable
        ? '等待外部助手心跳以启用强制守护'
        : guardian.label,
      online: guardian.online,
      mode: guardian.mode,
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

function cancelPendingFold(): void {
  pendingFade = undefined;
  cancelMinimize?.();
  cancelMinimize = undefined;
  if (foldTimer) {
    clearTimeout(foldTimer);
    foldTimer = null;
  }
}

function foldMainToBall(reason: 'minimize' | 'close' | 'blur'): void {
  const win = mainWindow;
  if (!win || win.isDestroyed()) return;
  if (!win.isVisible() || win.isMinimized()) return;

  if (foldTimer) return;
  // Keep the final transparent frame until show, including across renderer throttling.
  if (process.platform === 'win32' && launcher?.enabled) {
    const id = ++foldSequence;
    const finish = () => {
      if (pendingFade?.id !== id) return;
      cancelPendingFold();
      if (win.isDestroyed() || !win.isVisible()) return;
      // Focus can return or a native picker can take ownership during the fade.
      if (reason === 'blur' && (win.isFocused() || !launcher?.canAutoHide())) {
        launcher?.beginOpening();
        win.webContents.send('vigil:window-fade', null, ++foldSequence);
        return;
      }
      maskStaleFrame(win);
      win.hide();
      launcher?.pulse('absorb');
    };
    pendingFade = { id, finish };
    foldTimer = setTimeout(finish, 450);
    launcher.beginFolding();
    win.webContents.send('vigil:window-fade', id);
    return;
  }
  if (process.platform === 'win32' && reason !== 'minimize') {
    if (hideToLauncher(win, reason)) launcher?.pulse('absorb');
    return;
  }
  setMainPassThrough(win, false);

  const ballBounds = launcher?.enabled ? launcher.getBallBounds() : null;
  if (ballBounds) {
    const vec = computeBallVector(win.getBounds(), ballBounds);
    try {
      win.webContents.send('vigil:orb-transition', { phase: 'fold', ...vec });
    } catch {
      // ignore if webContents not ready
    }
    foldTimer = setTimeout(() => {
      foldTimer = null;
      if (win.isDestroyed()) return;
      if (finishFold(reason, win.isFocused()) === 'emerge' || (reason === 'blur' && !launcher?.canAutoHide())) {
        win.webContents.send('vigil:orb-transition', { phase: 'emerge', ...vec });
        return;
      }
      win.hide();
      launcher?.pulse('absorb');
    }, 110);
    return;
  }

  if (reason === 'minimize') {
    cancelMinimize?.();
    cancelMinimize = minimizeWithFallback(win);
  } else {
    win.hide();
  }
}

function beginMainReveal(win: BrowserWindow) {
  launcher?.beginOpening();
  const masked = maskedWindow === win && activeMaskReasons.has('fold');
  if (masked) {
    clearTimeout(revealTimer);
    revealTimer = setTimeout(() => revealMain(win), 600);
  }
  win.webContents.send('vigil:window-fade', null, ++foldSequence, masked);
}

function showAndFocusMain(nav?: DesktopNavigation): void {
  const interruptedFold = !!foldTimer;
  cancelPendingFold();
  const created = !mainWindow || mainWindow.isDestroyed();
  if (created) {
    createMainWindow();
  }
  if (!mainWindow) return;
  const wasHidden = created || !mainWindow.isVisible() || mainWindow.isMinimized();
  if (mainWindow.isMinimized()) mainWindow.restore();
  const ballBounds = launcher?.enabled ? launcher.getBallBounds() : null;
  if (process.platform !== 'win32' && (wasHidden || interruptedFold) && ballBounds && !mainWindow.webContents.isLoadingMainFrame()) {
    const vec = computeBallVector(mainWindow.getBounds(), ballBounds);
    mainWindow.webContents.send('vigil:orb-transition', { phase: 'emerge', ...vec });
  }
  if (process.platform === 'win32' && interruptedFold && !wasHidden) {
    // A fast ball click can bring an occluded window forward before hide().
    // Mask before activation, and avoid show() emitting a second fade request.
    if (!mainWindow.isFocused()) maskStaleFrame(mainWindow);
    beginMainReveal(mainWindow);
  } else {
    mainWindow.show();
  }
  focusMainWindow(mainWindow);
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
  mainFullscreen.reset();

  mainWindow = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 920,
    minHeight: 620,
    show: false,
    minimizable: true,
    autoHideMenuBar: true,
    frame: false,
    // Keep Windows from animating a native frame over the orb transition.
    thickFrame: false,
    transparent: true,
    hasShadow: false,
    backgroundColor: '#00000000',
    icon: iconPath,
    title: `${desktopName} · 本地优先专注守护器`,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Countdowns, plan reminders and launcher thoughts must keep ticking while folded to the ball.
      backgroundThrottling: false,
    },
  });

  if (process.platform === 'win32') {
    const win = mainWindow;
    win.removeMenu();
    win.on('show', () => beginMainReveal(win));
    win.on('page-title-updated', event => event.preventDefault());
  }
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

  // A new document (reload/navigation) must re-register its focus expectation; stale page state
  // from the previous document cannot keep driving focus verification.
  const clearFocusExpectation = () => {
    focusMonitor?.clear();
    mainFullscreen.setMemoInput(false);
    mainFullscreen.setLock(false);
    if (mainWindow && !mainWindow.isDestroyed()) unmaskMainWindow(mainWindow, 'fullscreen');
    setDesktopZenDnd(false);
  };
  const onMainFrameNavigation = (
    _event: Electron.Event,
    _url: string,
    isInPlace: boolean,
    isMainFrame: boolean,
  ) => {
    if (isMainFrame && !isInPlace) clearFocusExpectation();
  };
  const mainWebContents = mainWindow.webContents;
  mainWebContents.on('did-start-navigation', onMainFrameNavigation);
  mainWebContents.on('render-process-gone', clearFocusExpectation);
  mainWebContents.on('before-input-event', (event, input) => {
    if (mainFullscreen.isLocked() && shouldBlockLockedInput(input, mainFullscreen.isMemoInputAllowed())) {
      event.preventDefault();
    }
  });
  mainWebContents.once('destroyed', () => {
    mainWebContents.removeListener('did-start-navigation', onMainFrameNavigation);
    mainWebContents.removeListener('render-process-gone', clearFocusExpectation);
    clearFocusExpectation();
  });

  mainWindow.webContents.on('did-finish-load', () => {
    if (!app.isPackaged) console.log('[VIGIL] Loaded', mainWindow?.webContents.getURL());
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

  const readyWindow = mainWindow;
  const leaveZen = () => {
    if (mainWindow !== readyWindow || readyWindow.isDestroyed() || mainFullscreen.isLocked()) return;
    // Windows loses the normal bounds if fullscreen is cleared while minimized.
    if (readyWindow.isMinimized()) return;
    if (mainFullscreen.isActive() && !mainFullscreen.set(false)) {
      readyWindow.webContents.send('vigil:zen-leave');
    }
  };
  passingMouse = false;
  readyWindow.on('restore', leaveZen);
  readyWindow.on('hide', () => {
    leaveZen();
    if (mainWindow === readyWindow) setMainPassThrough(readyWindow, false);
  });
  readyWindow.once('closed', () => {
    clearMainWindowMasks(readyWindow);
    if (mainWindow === readyWindow) cancelPendingFold();
  });
  readyWindow.on('enter-full-screen', () => {
    mainFullscreen.sync(true);
    if (!readyWindow.isDestroyed()) readyWindow.webContents.send('vigil:fullscreen', true);
  });
  readyWindow.on('leave-full-screen', () => {
    mainFullscreen.sync(false);
    if (!readyWindow.isDestroyed()) readyWindow.webContents.send('vigil:fullscreen', false);
  });
  readyWindow.on('focus', mainFullscreen.cancelLeave);
  readyWindow.once('closed', mainFullscreen.cancelLeave);
  readyWindow.on('blur', () => {
    mainFullscreen.onBlur(() => {
      if (!BrowserWindow.getFocusedWindow()) leaveZen();
    });
  });

  mainWindow.on('close', (e) => {
    if (!app.isQuitting) {
      e.preventDefault();
      if (mainFullscreen.isLocked()) return;
      foldMainToBall('close');
    }
  });

  loadWindowRoute(mainWindow, '');
  launcher ??= createLauncher(loadWindowRoute, nav => showAndFocusMain(nav), mainFullscreen.isActive);
  launcher.follow(mainWindow, () => foldMainToBall('blur'));
}

function computeTraySummary(): { statusLine: string; tooltip: string; key: string } {
  const settings = sync.getSettings();
  const snap = sync.getSnapshot();
  const now = new Date();
  const nowMs = now.getTime();
  const agentName = snap?.agentName || snap?.policy?.agentName || 'VIGIL';
  const em = snap?.emergency;

  let statusLine: string;
  const outage = sync.getOutageStatus();
  if (outage.degraded) {
    statusLine = '服务异常已自动降级 · 可退出或卸载';
  } else if (snap?.onboardingDone && !sync.isAssistantContactVerified()) {
    statusLine = '外部助手未连通 · 仅自律模式';
  } else if (em && (em.phase === 'approved' || em.phase === 'auto_released') && em.releaseEndsAt > nowMs) {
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
  } else {
    statusLine = getTrayAssistantStatus(sync, agentName);
  }

  const updateTag = updater?.getState();
  const updateKey = updateTag ? `${updateTag.phase}:${updateTag.latestVersion || ''}` : '';
  return {
    statusLine,
    tooltip: `${desktopName} · ${statusLine}`,
    key: `${statusLine}|boot:${settings.launchOnBoot ? 1 : 0}|deg:${outage.degraded ? 1 : 0}|wd:${watchdogInstalled ? 1 : 0}|upd:${updateKey}`,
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
      label: '查看申请记录',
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
    ...(app.isPackaged && process.platform === 'win32'
      ? [
          watchdogInstalled
            ? {
                label: '防强杀看门狗 · 已保护（2s 自动拉起）',
                enabled: false,
              }
            : {
                label: '启用防强杀看门狗（当前用户）',
                click: () => {
                  void installWatchdog().then((res) => {
                    if (!res.ok) {
                      void dialog.showMessageBox({
                        type: 'warning',
                        title: '防强杀看门狗未启用',
                        message: res.error || '请检查当前用户计划任务权限',
                      });
                    }
                  });
                },
              },
        ]
      : []),
    { type: 'separator' },
    ...(sync.isOutageDegraded()
      ? [
          {
            label: '服务异常 · 一键彻底卸载 VIGIL',
            click: () => {
              const res = launchCleanUninstall();
              if (res.ok) {
                app.isQuitting = true;
                app.quit();
              } else {
                void dialog.showMessageBox({
                  type: 'error',
                  title: '无法启动卸载',
                  message: res.error || '无法执行一键彻底卸载',
                });
              }
            },
          },
        ]
      : []),
    {
      label:
        updater?.getState().phase === 'available' || updater?.getState().phase === 'ready'
          ? `发现新版本 v${updater.getState().latestVersion} · 点击更新`
          : '检查应用更新',
      click: () => {
        showAndFocusMain({ openUpdates: true });
        const phase = updater?.getState().phase;
        if (phase !== 'available' && phase !== 'ready') void updater?.checkForUpdates();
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

interface QuitPromptOptions extends Electron.MessageBoxOptions {
  requireSignature?: boolean;
  canDirectQuitRequest?: boolean;
  contextLabel?: string;
  tokenPlaceholder?: string;
  onVerifyToken?: (token: string) => { ok: boolean; error?: string };
  onRequestQuit?: (reason: string) => Promise<{ ok: boolean; decision?: string; error?: string; reason?: string }>;
}

// Only one prompt can be active. Closing it always takes the safe default.
function showQuitPrompt(options: QuitPromptOptions): Promise<{ response: number; verifiedQuit?: boolean }> {
  const prompt = createOverlay('quit', {
    width: 500, height: options.requireSignature ? 580 : 480,
    webPreferences: {
      preload: path.join(__dirname, 'quitPreload.js'),
      sandbox: true, contextIsolation: true, nodeIntegration: false,
    },
  });
  prompt.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  prompt.webContents.on('will-navigate', event => event.preventDefault());
  return new Promise(resolve => {
    let response = 0;
    let verifiedQuit = false;
    let failed = false;
    const fallback = () => {
      if (prompt.isDestroyed()) return;
      failed = true;
      prompt.destroy();
    };
    ipcMain.handle('quit:info', event => {
      if (event.sender !== prompt.webContents) throw new Error('Unauthorized prompt');
      return {
        title: options.title,
        message: options.message,
        detail: options.detail,
        buttons: options.buttons,
        requireSignature: Boolean(options.requireSignature),
        canDirectQuitRequest: Boolean(options.canDirectQuitRequest),
        contextLabel: options.contextLabel || '',
        tokenPlaceholder: options.tokenPlaceholder || '',
      };
    });
    ipcMain.handle('quit:verify-token', (event, rawToken: string) => {
      if (event.sender !== prompt.webContents) throw new Error('Unauthorized prompt');
      if (!options.onVerifyToken) return { ok: false, error: '当前不支持签名验证' };
      const res = options.onVerifyToken(String(rawToken || ''));
      if (res.ok) {
        verifiedQuit = true;
        response = -1;
        setTimeout(() => {
          if (!prompt.isDestroyed()) prompt.close();
        }, 60);
      }
      return res;
    });
    ipcMain.handle('quit:request', async (event, rawReason: string) => {
      if (event.sender !== prompt.webContents) throw new Error('Unauthorized prompt');
      if (!options.onRequestQuit) return { ok: false, error: '当前模式请通过对话向数字家长申请退出令' };
      const res = await options.onRequestQuit(String(rawReason || ''));
      if (res.ok) {
        verifiedQuit = true;
        response = -1;
        setTimeout(() => {
          if (!prompt.isDestroyed()) prompt.close();
        }, 120);
      }
      return res;
    });
    ipcMain.handle('quit:copy-text', (event, rawText: string) => {
      if (event.sender !== prompt.webContents) throw new Error('Unauthorized prompt');
      clipboard.writeText(String(rawText || ''));
    });
    ipcMain.handle('quit:read-clipboard', (event) => {
      if (event.sender !== prompt.webContents) throw new Error('Unauthorized prompt');
      const text = clipboard.readText().trim();
      return text.startsWith('quit1:') ? text : '';
    });
    function choose(event: Electron.IpcMainEvent, index: number) {
      if (event.sender !== prompt.webContents || !Number.isInteger(index) ||
          index < 0 || index >= (options.buttons?.length ?? 0)) return;
      response = index;
      prompt.close();
    }
    ipcMain.on('quit:choose', choose);

    // Auto-complete quit the instant the external Digital Parent issues a signed quit pass via MCP/server,
    // so the user never has to copy a quit1:... token back into VIGIL.
    let autoPollTimer: NodeJS.Timeout | null = null;
    const checkAutoApproved = () => {
      if (verifiedQuit || prompt.isDestroyed()) return;
      if (sync.hasActiveQuitPass()) {
        verifiedQuit = true;
        response = -1;
        try {
          prompt.webContents.send('quit:approved');
        } catch {
          // ignore
        }
        setTimeout(() => {
          if (!prompt.isDestroyed()) prompt.close();
        }, 450);
      }
    };
    if (options.requireSignature) {
      sync.on('snapshot-updated', checkAutoApproved);
      autoPollTimer = setInterval(() => {
        if (verifiedQuit || prompt.isDestroyed()) return;
        void sync.refreshState().then(() => checkAutoApproved()).catch(() => {});
      }, 2500);
      autoPollTimer.unref?.();
    }

    prompt.once('closed', () => {
      if (autoPollTimer) {
        clearInterval(autoPollTimer);
        autoPollTimer = null;
      }
      if (options.requireSignature) {
        sync.off('snapshot-updated', checkAutoApproved);
      }
      ipcMain.removeHandler('quit:info');
      ipcMain.removeHandler('quit:verify-token');
      ipcMain.removeHandler('quit:request');
      ipcMain.removeHandler('quit:copy-text');
      ipcMain.removeHandler('quit:read-clipboard');
      ipcMain.off('quit:choose', choose);
      if (failed && !app.isQuitting) {
        if (options.requireSignature) {
          resolve({ response: 0, verifiedQuit: false });
        } else {
          void dialog.showMessageBox(options).then(r => resolve({ response: r.response }), () => resolve({ response: 0 }));
        }
      } else {
        resolve({ response, verifiedQuit });
      }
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
    outageDegraded: sync.isOutageDegraded(),
    assistantUnavailable: !sync.isAssistantContactVerified(),
    protectedByAuthority: sync.isProtectedByAuthority(),
  });

  if (policy.allowImmediateQuit) {
    writeAuthorizedQuitMarker(policy.reason === 'assistant_unavailable' ? 'assistant_unavailable' : 'not_onboarded');
    app.isQuitting = true;
    app.quit();
    return;
  }

  const contextLabel = policy.outageDegraded
    ? '服务异常自动降级'
    : policy.inCurfew
      ? '夜间宵禁时段'
      : policy.shieldActive
        ? '专注遮罩生效中'
        : policy.emergencyActive
          ? '应急放行时段'
          : '常规守护时段';

  trayQuitPromptInFlight = true;
  try {
    if (policy.outageDegraded) {
      const choice = await showQuitPrompt({
        type: 'warning',
        title: 'VIGIL 服务异常自动降级',
        message: policy.headline,
        detail: policy.detail,
        buttons: ['继续等待服务恢复', '仅退出 VIGIL', '一键彻底卸载 VIGIL'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      });
      if (choice.response === 1) {
        await sync.sendSecurityAlert({
          kind: 'desktop_quit',
          text: `因服务/数字家长持续异常自动降级，用户退出了 VIGIL 桌面端`,
          reason: policy.reason,
          inCurfew: policy.inCurfew,
          shieldActive: policy.shieldActive,
          authorized: true,
        });
        writeAuthorizedQuitMarker('outage_degraded');
        app.isQuitting = true;
        app.quit();
      } else if (choice.response === 2) {
        const res = launchCleanUninstall();
        if (res.ok) {
          app.isQuitting = true;
          app.quit();
        } else {
          void dialog.showMessageBox({
            type: 'error',
            title: '无法启动卸载',
            message: res.error || '无法执行一键彻底卸载',
          });
        }
      }
      return;
    }

    if (policy.hasSignedQuitPass) {
      const confirm = await showQuitPrompt({
        type: 'info',
        title: 'VIGIL 退出授权确认',
        message: policy.headline,
        detail: policy.detail,
        buttons: ['继续守护（取消）', '确认退出（已获数字家长签署）'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      });
      if (confirm.response !== 1) return;

      await sync.sendSecurityAlert({
        kind: 'desktop_quit',
        text: `用户使用数字家长签署的退出令退出了 VIGIL 桌面端（${contextLabel}）`,
        reason: policy.reason,
        inCurfew: policy.inCurfew,
        shieldActive: policy.shieldActive,
        authorized: true,
      });
      writeAuthorizedQuitMarker('signed_quit_pass');
      app.isQuitting = true;
      app.quit();
      return;
    }

    // Notify Digital Parent immediately about the unauthorized quit attempt (HTTP + WS fallback)
    if (policy.notifyParentOnQuit) {
      void sync.sendSecurityAlert({
        kind: 'desktop_quit_attempt',
        text: `用户尝试从系统托盘退出 VIGIL 桌面端，因缺少数字家长签名已被拦截（${contextLabel}）`,
        reason: policy.reason,
        inCurfew: policy.inCurfew,
        shieldActive: policy.shieldActive,
        authorized: false,
      });
    }

    const isLocalGuardian = Boolean(snap?.agentBrain?.localGuardian);
    const result = await showQuitPrompt({
      type: 'warning',
      title: 'VIGIL 签名退出保护',
      message: policy.headline,
      detail: isLocalGuardian
        ? '填写退出理由提交申请：内部私人老师会先核对当前表现，没问题会直接签发退出令并退出；若内部劝阻，会把表现报告交给外部数字家长做最终决定。'
        : policy.detail,
      buttons: isLocalGuardian ? ['继续守护（取消）'] : ['继续守护（取消）', '向数字家长申请退出令'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      requireSignature: true,
      canDirectQuitRequest: isLocalGuardian,
      contextLabel,
      tokenPlaceholder: '粘贴数字家长签署的 quit1:... 退出令',
      onVerifyToken: (token) => sync.verifyQuitToken(token),
      onRequestQuit: isLocalGuardian
        ? async (rawReason: string) => {
            const cleanReason = String(rawReason || '').trim();
            if (!cleanReason) return { ok: false, error: '请填写退出理由（例如：测试结束，需要退出托盘）' };
            try {
              const res = await sync.guardianRequest({ action: 'request_quit', reason: cleanReason });
              const verdict = res?.result || res;
              if (verdict?.decision === 'approved' && verdict?.token) {
                const check = sync.verifyQuitToken(verdict.token);
                if (check.ok) {
                  return { ok: true, decision: 'approved', reason: verdict.reason || '已批准退出' };
                }
                return { ok: false, error: check.error };
              }
              if (verdict?.canConfirm) {
                return {
                  ok: false,
                  decision: 'pending',
                  reason: `内部给出劝阻意见：${verdict.reason || '当前不建议退出'}。如需继续，请让外部数字家长核对表现报告后确认执行（confirm，申请编号：${verdict.id}）。`,
                };
              }
              return {
                ok: false,
                decision: verdict?.decision || 'denied',
                error: verdict?.reason || '退出申请未通过',
              };
            } catch (err) {
              return {
                ok: false,
                error: err instanceof Error ? err.message : '提交退出申请失败，请稍后重试',
              };
            }
          }
        : undefined,
    });

    if (result.verifiedQuit) {
      await sync.sendSecurityAlert({
        kind: 'desktop_quit',
        text: `用户已验证数字家长签署的退出令并退出 VIGIL 桌面端（${contextLabel}）`,
        reason: 'signed_quit_pass',
        inCurfew: policy.inCurfew,
        shieldActive: policy.shieldActive,
        authorized: true,
      });
      writeAuthorizedQuitMarker('signed_quit_pass');
      app.isQuitting = true;
      app.quit();
      return;
    }

    if (result.response === 1) {
      showAndFocusMain({
        tab: 'guardian',
        prefillDraft: `我需要临时退出 VIGIL 桌面端（当前：${contextLabel}），原因是：____。请审批并签发退出令（quit1）。`,
      });
    }
  } finally {
    trayQuitPromptInFlight = false;
  }
}

function setAutoLaunch(enabled: boolean): boolean {
  if (!enabled && sync.isProtectedByAuthority() && sync.isAssistantContactVerified() && !sync.hasActiveQuitPass()) {
    void sync.sendSecurityAlert({
      kind: 'security_alert',
      text: '用户尝试在守护期间关闭「开机自动守护」，因缺少数字家长签名已被拦截',
      reason: 'auto_launch_disable_blocked',
      authorized: false,
    });
    updateTrayMenu(true);
    broadcastStatus();
    return false;
  }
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
  return true;
}

function createTray(): void {
  const trayIcon = nativeImage.createFromPath(getAssetPath('build', 'tray.png'));
  tray = new Tray(trayIcon);
  tray.setToolTip(`${desktopName} · 本地优先专注守护中`);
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
  handleAuthorized('vigil:window-painted', (_event, id: number) => {
    if (id === foldSequence && mainWindow?.isVisible()) revealMain(mainWindow);
  });
  handleAuthorized('vigil:window-visible', (_event, id: number) => {
    if (id === foldSequence) launcher?.finishOpening();
  });
  handleAuthorized('vigil:window-faded', (_event, id: number) => {
    if (pendingFade && pendingFade.id === id) pendingFade.finish();
  });
  handleAuthorized('vigil:confirm-launcher-look', (_e, id: number, ok: boolean | 'claim') => launcher?.confirmLook(id, ok));
  handleAuthorized('vigil:orb-state', (_e, state) => launcher?.setState(state));
  handleAuthorized('vigil:orb-pass', (_event, pass: boolean) => {
    if (mainWindow) setMainPassThrough(mainWindow, pass === true);
  });
  handleAuthorized('vigil:orb-minimize', (_event, reason?: unknown) => {
    if (mainFullscreen.isLocked()) return;
    if (reason === 'background') return launcher?.dismissBackground(() => foldMainToBall('minimize'));
    foldMainToBall('minimize');
  });
  handleAuthorized('vigil:set-fullscreen', (_event, enabled: unknown) => mainFullscreen.set(enabled));
  handleAuthorized('vigil:fullscreen-painted', () => {
    if (mainWindow && !mainWindow.isDestroyed()) unmaskMainWindow(mainWindow, 'fullscreen');
  });
  handleAuthorized('vigil:set-zen-lock', (_event, locked: unknown) => mainFullscreen.setLock(locked));
  handleAuthorized('vigil:set-zen-memo-input', (_event, allowed: unknown) => mainFullscreen.setMemoInput(allowed));
  handleAuthorized('vigil:set-zen-dnd', (_event, enabled: unknown, system: unknown) => setDesktopZenDnd(enabled === true, system === true));
  handleAuthorized('vigil:set-theme', (_event, theme: unknown) => {
    browserBridge?.setTheme(theme === 'night' ? 'night' : 'day');
  });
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
    stopRelay();
    const snap = await sync.pairWithServer('remote', serverUrl, pairingCode);
    broadcastStatus();
    return snap;
  });
  handleAuthorized('vigil:setup-initial-policy', async (_e, payload) => {
    const snap = await sync.setupInitialPolicy(payload);
    enforcer.evaluateCurrent();
    broadcastStatus();
    ensureWatchdogAutoInstalled();
    return snap;
  });
  handleAuthorized('vigil:update-policy', async (_e, { policy, auditTitle, auditDetail, baseDigest }) => {
    const snap = await sync.updatePolicy(policy, auditTitle, auditDetail, baseDigest);
    enforcer.evaluateCurrent();
    return snap;
  });
  handleAuthorized('vigil:companions', (_e, input: unknown) => desktopCompanions(input));
  const attachments = new GoalAttachments(path.join(app.getPath('userData'), 'goal-attachments'), {
    reveal: target => shell.showItemInFolder(target),
    authorize: async attachment => (await sync.manageCompanions({
      action: 'assistant_check', id: attachment.id, peerId: attachment.actor, lease: attachment.lease, attachment,
    }) as { confirmed?: boolean }).confirmed === true,
    open: async (target, link) => {
      if (link) return shell.openExternal(target);
      if (await shell.openPath(target)) throw Error('无法打开资料，请检查默认应用');
    },
  });
  const confirmFolder = async (name: string) => (await confirmGuardianChange({
    type: 'warning', message: '关联文件夹“' + name + '”？',
    detail: '关联范围包括所有子目录和未来新增的文件。获得资料权限的助手也能读取这些文件。',
    buttons: ['取消', '关联文件夹'], defaultId: 0, cancelId: 0,
  })).response === 1;
  handleAuthorized('vigil:drop-goal-attachment', (_e, goalId: string, file: string) =>
    attachments.addPath(goalId, file, confirmFolder));
  handleAuthorized('vigil:goal-attachments', async (event, input: AttachmentRequest) => {
    if (input.action === 'pickFile' || input.action === 'pickFolder') {
      if (input.actor !== undefined) throw Error('仅限本机选择资料');
      const win = mainWindow;
      if (!win || win.isDestroyed() || !win.isVisible()) throw Error('请打开 VIGIL 后选择资料');
      const resume = launcher?.suspendBlurHide();
      let picked: Electron.OpenDialogReturnValue;
      try {
        picked = await dialog.showOpenDialog(win, {
          properties: input.action === 'pickFile' ? ['openFile', 'multiSelections'] : ['openDirectory'],
        });
      } finally {
        resume?.();
      }
      if (picked.canceled || !picked.filePaths.length) return {};
      assertIpcSender(event, false);
      if (picked.filePaths.length === 1) {
        return attachments.addPath(input.goalId, picked.filePaths[0], confirmFolder);
      }
      const added = [];
      let lastError: unknown;
      for (const filePath of picked.filePaths) {
        try {
          const res = await attachments.addPath(input.goalId, filePath, confirmFolder);
          if (res.item) added.push(res.item);
        } catch (err) {
          lastError = err;
        }
      }
      if (!added.length && lastError) throw lastError;
      return { items: added, item: added.at(-1) };
    }
    if (input.action === 'screenshot' && !input.data) {
      if (input.actor !== undefined) throw Error('仅限本机添加截图');
      const img = clipboard.readImage();
      if (img.isEmpty()) return {};
      const png = img.toPNG();
      if (!png.length) return {};
      if (png.length > 16 * 1024 * 1024) throw Error('截图超过 16 MiB');
      return attachments.request({ ...input, data: png.toString('base64') });
    }
    return attachments.request(input);
  });
  app.once('before-quit', () => attachments.clearUploads());
  handleAuthorized('vigil:devices-list', () => sync.listPairedDevices());
  handleAuthorized('vigil:devices-revoke', (_e, input: { deviceId?: unknown }) =>
    sync.revokePairedDevice(String(input?.deviceId || '')));
  handleAuthorized('vigil:devices-rotate', (_e, input: { deviceId?: unknown }) =>
    sync.rotatePairedDeviceToken(String(input?.deviceId || '')));
  handleAuthorized('vigil:guardian', (_e, input: unknown) => sync.guardianRequest(input));
  handleAuthorized('vigil:get-local-guardian-config', () => localServer.readLocalGuardianConfig());
  handleAuthorized('vigil:save-local-guardian-config', async (_e, config: LocalGuardianConfig) => {
    const next = validateLocalGuardianConfig(config);
    const device = sync.getSettings();
    if (device.connectionMode === 'unconfigured' && !device.deviceToken) await sync.connectLocalTrial();
    sync.requireGuardianService();
    stopRelay();
    const saved = await localServer.saveLocalGuardianConfig(next);
    const state = await sync.refreshState();
    if (!state || Boolean(state.agentBrain?.localGuardian) !== saved.enabled)
      throw new Error('配置已写入，未能确认守护服务已切换');
    enforcer.evaluateCurrent();
    broadcastStatus();
    return saved;
  });
  handleAuthorized('vigil:send-chat', (_e, text: string, opts?: SendChatOptions) =>
    sync.sendChat(text, opts),
  );
  handleAuthorized('vigil:apply-proposal', async (_e, id: string) => {
    const snap = await sync.applyProposal(id);
    enforcer.evaluateCurrent();
    return snap;
  });
  handleAuthorized('vigil:dismiss-proposal', (_e, id: string) => sync.dismissProposal(id));
  handleAuthorized('vigil:confirm-discipline', (_e, target: string) => {
    const snap = sync.confirmDiscipline(target);
    enforcer.evaluateCurrent();
    return snap;
  });
  handleAuthorized('vigil:start-emergency', async (_e, reason: string, target: string) => {
    const snap = await sync.startEmergency(reason, target);
    enforcer.evaluateCurrent();
    return snap;
  });
  handleAuthorized('vigil:cancel-emergency', async () => {
    const snap = await sync.cancelEmergency();
    enforcer.evaluateCurrent();
    return snap;
  });
  handleAuthorized('vigil:complete-focus', (_e, { minutes, taskName, goalIds }) =>
    sync.completeFocusRound(minutes, taskName, goalIds),
  );
  handleAuthorized('vigil:recovery-action', (_e, { action, payload }) =>
    sync.recoveryAction(action, payload),
  );
  handleAuthorized('vigil:list-windows', () => enforcer.listVisibleWindows());
  handleAuthorized('vigil:list-installed-apps', (_e, forceRefresh?: boolean) =>
    listInstalledApps({ forceRefresh: Boolean(forceRefresh) }),
  );
  handleAuthorized('vigil:shield-request', async (event, input: { action?: string; app?: string; id?: string; minutes?: number; reason?: string }) => {
    const app = enforcer.shieldApplication(event.sender.id);
    const policy = sync.getSnapshot()?.policy;
    if (!app || event.senderFrame !== event.sender.mainFrame || !policy || !guardianEligible(policy, app) ||
        sync.getSettings().connectionMode !== 'local' || input?.app !== app ||
        !['submit', 'overview'].includes(input.action || '')) throw new Error('当前窗口不可申请');
    const overview = input.action === 'overview';
    const result = await sync.guardianRequest(overview ? { action: 'overview' } :
      { action: 'submit', app, id: input.id, minutes: input.minutes, reason: input.reason });
    const row = overview ? undefined : result.history.find((r: { id: string; own: boolean; app: string }) =>
      r.own && r.id === input.id && r.app === app);
    return { key: row?.key, fresh: result.fresh, remaining: result.remaining, unlimited: result.unlimited, decision: row?.decision, minutes: row?.minutes, reason: row?.reason };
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
    stopRelay();
    await sync.resetToCleanInitial();
    enforcer.hideShield();
    broadcastStatus();
    return { ok: true };
  });
  handleAuthorized('vigil:install-watchdog', () => installWatchdog());
  handleAuthorized('vigil:uninstall-clean', () => {
    const res = launchCleanUninstall();
    if (!res.ok) throw new Error(res.error || '无法执行一键彻底卸载');
    app.isQuitting = true;
    app.quit();
    return res;
  });
  handleAuthorized('vigil:set-launch-on-boot', (_e, enabled: boolean) => {
    if (!setAutoLaunch(enabled)) {
      throw new Error('守护期间关闭「开机自动守护」需先获得数字家长签署的退出令（quit1:...）');
    }
    return buildRuntimeStatus();
  });
  handleAuthorized('vigil:open-extension-page', (_event, id: unknown, store: unknown) => {
    if (typeof store !== 'boolean') return false;
    if (!store && (id === 'chrome' || id === 'edge')) {
      return browserBridge.requestExtensionManager(id === 'edge' ? 'msedge' : 'chrome');
    }
    return openExtensionPage(id, store);
  });
  handleAuthorized('vigil:open-extension-folder', async () => {
    await shell.openPath(getAssetPath('extension'));
  });
  handleAuthorized(
    'vigil:copy-text',
    (_e, text: string) => {
      clipboard.writeText(text);
    },
    { allowOverlay: true },
  );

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

  // P1.3: Privacy Protection Mode
  handleAuthorized('vigil:set-focus-expectation', (_e, input: unknown) => {
    if (!focusMonitor) throw new Error('专注检测尚未就绪');
    const snapshot = focusMonitor.setExpectation(input);
    enforcer?.evaluateCurrent();
    return snapshot;
  });
  handleAuthorized('vigil:get-focus-state', () => {
    if (!focusMonitor) throw new Error('专注检测尚未就绪');
    return focusMonitor.getState();
  });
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

  // In-app GitHub Releases updater (SHA-256 verified, no quit token needed)
  handleAuthorized('vigil:update-get-state', () => updater.getState());
  handleAuthorized('vigil:update-check', (_event, channel) => updater.checkForUpdates(channel));
  handleAuthorized('vigil:update-download', () => updater.downloadUpdate());
  handleAuthorized('vigil:update-cancel', () => updater.cancelDownload());
  handleAuthorized('vigil:update-open-download', async () => {
    const url = updater.getBrowserDownloadUrl();
    if (!url) return false;
    await shell.openExternal(url);
    return true;
  });
  handleAuthorized('vigil:update-install', (_event, downgradeId) => updater.installDownloadedUpdate(downgradeId));
  handleAuthorized('vigil:update-dismiss-completed', () => updater.dismissJustUpdated());
  handleAuthorized('vigil:theme-pack-get', () => themePack.getSnapshot());
  handleAuthorized('vigil:theme-pack-refresh', () => themePack.refresh());

  // App installation/uninstallation change detection
  handleAuthorized('vigil:get-app-changes', () => appChangeMonitor?.getPendingEvents() ?? []);
  handleAuthorized('vigil:dismiss-app-changes', (_e, ids?: string[]) => {
    const remaining = appChangeMonitor?.dismissEvents(ids) ?? [];
    if (remaining.length === 0) appChangeToastWindow?.hide();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('vigil:app-changes', remaining);
    }
    return remaining;
  });
  handleAuthorized('vigil:scan-app-changes', async () => {
    const pending = (await appChangeMonitor?.scanNow()) ?? [];
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('vigil:app-changes', pending);
    }
    return pending;
  });
  handleAuthorized('vigil:set-auto-detect-apps', (_e, enabled: boolean) => {
    const next = sync.setAutoDetectAppChanges(Boolean(enabled));
    appChangeMonitor?.setEnabled(next);
    if (!next) appChangeToastWindow?.hide();
    broadcastStatus();
    return buildRuntimeStatus();
  });
  handleAuthorized(
    'vigil:app-change-toast-action',
    (_e, payload: { action?: 'edit' | 'dismiss' | 'later' }) => {
      const action = payload?.action;
      if (action === 'edit') {
        appChangeToastWindow?.hide();
        showAndFocusMain({ tab: 'rules', rulesCategory: 1, openAppChangesModal: true });
      } else if (action === 'dismiss') {
        const remaining = appChangeMonitor?.dismissEvents() ?? [];
        appChangeToastWindow?.hide();
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('vigil:app-changes', remaining);
        }
      } else {
        appChangeToastWindow?.hide();
      }
    },
    { allowOverlay: true },
  );
  ipcMain.on('app-change-toast:resize', (event, dims: { width?: number; height?: number }) => {
    try {
      if (!appChangeToastWindow?.isSender(event.sender?.id)) return;
      const frameUrl = event.senderFrame?.url || event.sender?.getURL() || '';
      if (frameUrl && !isAllowedAppUrl(frameUrl)) return;
      appChangeToastWindow.resize(Number(dims?.width), Number(dims?.height));
    } catch {
      // ignore malformed resize
    }
  });
  ipcMain.on('app-change-toast:hover', (event, hovering: boolean) => {
    try {
      if (!appChangeToastWindow?.isSender(event.sender?.id)) return;
      const frameUrl = event.senderFrame?.url || event.sender?.getURL() || '';
      if (frameUrl && !isAllowedAppUrl(frameUrl)) return;
      appChangeToastWindow.setHover(Boolean(hovering));
    } catch {
      // ignore
    }
  });
}

if (hasLock) {
  app.on('second-instance', () => {
    showAndFocusMain();
  });

  app.whenReady().then(async () => {
    session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    session.defaultSession.setPermissionCheckHandler(() => false);
    app.setAppUserModelId(app.isPackaged ? 'com.vigil.guardian' : 'com.vigil.guardian.dev');
    sync = new SyncEngine(localServer);
    updater = new AppUpdater({
      onStateChange: (next: AppUpdateState) => {
        updateTrayMenu(true);
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('vigil:update-state', next);
        }
      },
      onBeforeInstallQuit: () => {
        writeAuthorizedQuitMarker('in_app_update');
      },
    });
    updater.pruneStaleDownloads();
    themePack = new ThemePackManager({
      cacheDir: path.join(app.getPath('userData'), 'theme-pack'),
      isPackaged: app.isPackaged,
      envUrl: process.env.VIGIL_THEME_PACK_URL,
    });

    const overlayPreloadPath = path.join(__dirname, 'overlayPreload.js');
    enforcer = new DesktopEnforcer({
      sync,
      preloadPath: overlayPreloadPath,
      getMainWindow: () => mainWindow,
      loadWindowRoute,
      onOpenNegotiate: (prefill, targetApp, recordKey) => showAndFocusMain({ tab: 'guardian', targetApp, recordKey, prefillDraft: prefill }),
      onOpenEmergency: () => showAndFocusMain({ tab: 'guardian', openEmergency: true }),
      isBrowserConnected: browser => browserBridge?.isBrowserConnected(browser) ?? false,
      getGoalExpectationAllowances: activeGoalAllowance,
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
      getGoalExpectationAllowances: activeGoalAllowance,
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

    // A sync can emit both events synchronously. Publish the final status once.
    let statusQueued = false;
    const publishSyncStatus = () => {
      if (statusQueued) return;
      statusQueued = true;
      queueMicrotask(() => {
        statusQueued = false;
        if (!app.isQuitting) broadcastStatus();
      });
    };
    sync.on('snapshot-updated', (snap) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('vigil:snapshot', snap);
      }
      const remainingAppChanges = appChangeMonitor?.pruneResolved(snap?.policy) ?? null;
      if (remainingAppChanges) {
        if (remainingAppChanges.length === 0) appChangeToastWindow?.hide();
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('vigil:app-changes', remainingAppChanges);
        }
      }
      publishSyncStatus();
    });

    sync.on('status-changed', publishSyncStatus);

    registerIpc();
    createMainWindow();
    createTray();

    focusMonitor = new FocusMonitor({
      readForeground: readFocusForeground,
      isPrivacy: () => sync.isPrivacyMode(),
      classify: classifyFocusForeground,
      onChange: (events) => {
        if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) return;
        for (const event of events) {
          mainWindow.webContents.send('vigil:focus-event', event);
        }
      },
    });

    // Lock/suspend and unlock/resume can interleave; stay paused until both are released.
    let locked = false;
    let suspended = false;
    const syncSystemPaused = () => {
      focusMonitor?.setSystemPaused(locked || suspended);
    };
    const onLockScreen = () => {
      locked = true;
      syncSystemPaused();
    };
    const onUnlockScreen = () => {
      locked = false;
      syncSystemPaused();
    };
    const onSuspend = () => {
      suspended = true;
      syncSystemPaused();
    };
    const onResume = () => {
      suspended = false;
      syncSystemPaused();
    };
    powerMonitor.on('lock-screen', onLockScreen);
    powerMonitor.on('unlock-screen', onUnlockScreen);
    powerMonitor.on('suspend', onSuspend);
    powerMonitor.on('resume', onResume);
    app.once('will-quit', () => {
      powerMonitor.off('lock-screen', onLockScreen);
      powerMonitor.off('unlock-screen', onUnlockScreen);
      powerMonitor.off('suspend', onSuspend);
      powerMonitor.off('resume', onResume);
    });

    enforcer.start();
    if (process.platform === 'win32') {
      appChangeToastWindow = new AppChangeToastWindow(overlayPreloadPath, loadWindowRoute);
      appChangeMonitor = new AppChangeMonitor({
        userDataDir: app.getPath('userData'),
        enabled: sync.isAutoDetectAppChanges(),
        getPolicy: () => sync.getSnapshot()?.policy,
        onChange: (_newEvents, allPending) => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('vigil:app-changes', allPending);
          }
          if (allPending.length === 0) appChangeToastWindow?.hide();
          const mainVisibleAndFocused = Boolean(
            mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && mainWindow.isFocused() && !mainWindow.isMinimized(),
          );
          if (!zenDndActive && !mainVisibleAndFocused && allPending.length > 0) {
            const matchedRuleSummary = summarizeMatchedRules(
              sync.getSnapshot()?.policy,
              allPending.map((e) => e.process),
            );
            appChangeToastWindow?.show({
              events: allPending,
              matchedRuleSummary,
              detectedAt: Date.now(),
            });
          }
        },
      });
      appChangeMonitor.start();
    }
    clearAuthorizedQuitMarker();
    await Promise.all([browserBridge.start(), sync.initialize(), refreshWatchdogStatus()]);
    usageHistory.load(path.join(app.getPath('userData'), 'foreground-usage.json'));
    let wasOnline = net.isOnline();
    let ticks = 0;
    usageTimer = setInterval(() => {
      const active = enforcer.watcherReady && !sync.isPrivacyMode()
        && powerMonitor.getSystemIdleState(60) === 'active';
      usageHistory.sample(active ? enforcer.lastForeground?.process : undefined, Date.now());
      focusMonitor?.tick(Date.now());
      const online = net.isOnline();
      if (online && !wasOnline) updater.checkOnRecovery();
      wasOnline = online;
      if (++ticks % 5 === 0) broadcastStatus();
      if (ticks % 30 === 0) usageHistory.save();
    }, 1000);
    if (app.isPackaged) checkAndReportWatchdogRespawn();
    ensureWatchdogAutoInstalled();
    broadcastStatus();

    if (!app.isQuitting && (app.isPackaged || process.env.VIGIL_UPDATE_URL)) {
      updater.startAutoChecks();
      powerMonitor.on('resume', updater.checkOnRecovery);
    }

    // Periodic 15s monitor: (1) Online-only 30m service/agent outage auto-degrade + auto-recovery
    // (2) Browser extension disconnect > 60s alert to Digital Parent
    guardMonitorTimer = setInterval(() => {
      void (async () => {
        try {
          const snap = sync.getSnapshot();
          const onboarded = Boolean(snap?.onboardingDone || sync.trustStore.data.onboardingDone);
          const healthy = sync.isServiceHealthy();
          const internetOnline = onboarded && !healthy ? await probeInternetConnectivity() : true;
          const outage = sync.updateOutageGuard(internetOnline);
          if (outage.degraded !== lastOutageDegraded) {
            lastOutageDegraded = outage.degraded;
            enforcer.evaluateCurrent();
            broadcastStatus();
          }

          const fgProc = normalizeProcessName(enforcer.lastForeground?.process || '');
          const browserForeground = Boolean(fgProc && RECOGNIZED_BROWSERS.has(fgProc));
          const extCheck = extDisconnectMonitor.tick({
            onboardingDone: onboarded,
            browserForeground,
            browserName: fgProc,
            extensionConnected: browserBridge.isExtensionConnected(),
          });
          if (extCheck.shouldAlert) {
            void sync.sendSecurityAlert({
              kind: 'extension_disconnected',
              text: `浏览器（${extCheck.browserName}）前台使用已超 ${extCheck.disconnectedSeconds} 秒但 VIGIL 扩展未连接，疑似扩展被禁用或卸载`,
              reason: 'extension_disconnected',
              authorized: false,
            });
          }
        } catch {
          // keep monitor loop resilient
        }
      })();
    }, 15_000);
    guardMonitorTimer.unref?.();
  });

  app.on('window-all-closed', () => {
    // Keep alive in system tray on Windows
  });

  let quitCleanupStarted = false;
  let quitCleanupDone = false;

  app.once('will-quit', () => { void windowsDnd(false); });
  app.on('before-quit', (e) => {
    app.isQuitting = true;
    if (quitCleanupDone) return;
    e.preventDefault();
    if (quitCleanupStarted) return;
    quitCleanupStarted = true;
    stopRelay();
    if (updater) powerMonitor.off('resume', updater.checkOnRecovery);
    updater?.stopAutoChecks();
    clearInterval(usageTimer);
    usageHistory.save();
    if (guardMonitorTimer) {
      clearInterval(guardMonitorTimer);
      guardMonitorTimer = null;
    }
    launcher?.dispose();
    appChangeMonitor?.stop();
    appChangeToastWindow?.destroy();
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
