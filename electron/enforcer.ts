import { DEFAULT_CRASH_BREAKER_COUNT, DEFAULT_CRASH_WINDOW_MS } from './outageGuard';
import { collectMaskTargets, type Layer } from './backgroundShield';
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { app, BrowserWindow, screen } from 'electron';
import { createOverlay } from './overlayWindow';
import { focusMainWindow } from './windowActivation';
import { captionInset, contentBounds, windowBounds, placeWarning, warningLineHeight } from '../src/engine/overlayLayout';
import {
  buildUsageSummary,
  computeShieldBounds,
  evaluatePolicyDesktop,
  isCurfewActiveAt,
  normalizeProcessName,
  PROTECTED_SYSTEM_PROCS,
  runtimePolicyInput,
  type PolicyEvaluation,
  type ScreenRect,
} from './policyEval';
import { extractRegistrableHost } from './privacy';
import { isAllowedAppUrl } from './securityHelpers';
import type {
  ForegroundWindowInfo,
  ShieldOverlayPayload,
  VisibleWindowInfo,
  WarningBannerPayload,
} from './sharedTypes';
import type { SyncEngine, VerifiedServerSnapshot } from './sync';

const SAFE_SHELL_PROCS = new Set([
  ...PROTECTED_SYSTEM_PROCS,
  'control',
  'mmc',
  'msiexec',
  'vigilwinwatcher',
  'vigil',
  'electron',
]);

const ANTI_FARM_WINDOW_MS = 5 * 60_000;
const SHORT_WARN_SECONDS = 3;
const DISMISS_COOLDOWN_MS = 2200;
const DEFAULT_WARNING_WIDTH = 440;
const DEFAULT_WARNING_HEIGHT = 56;
const MAX_WARNING_REST_WIDTH = 580;

export type WarningEdge = 'center' | 'left' | 'right';

export interface WarningResizeRequest {
  width: number;
  height: number;
  edge?: WarningEdge;
}

export interface TrayQuitPolicy {
  allowImmediateQuit: boolean;
  requireSignature: boolean;
  hasSignedQuitPass: boolean;
  outageDegraded: boolean;
  quitPassUntil: number;
  requireConfirm: boolean;
  requireDoubleConfirm: boolean;
  notifyParentOnQuit: boolean;
  inCurfew: boolean;
  shieldActive: boolean;
  emergencyActive: boolean;
  reason:
    | 'not_onboarded'
    | 'assistant_unavailable'
    | 'signed_quit_pass'
    | 'service_outage_degraded'
    | 'emergency_active'
    | 'curfew'
    | 'shield_active'
    | 'guarding';
  headline: string;
  detail: string;
}

export function isValidWarningEdge(value: unknown): value is WarningEdge {
  return value === 'center' || value === 'left' || value === 'right';
}

export function estimateWarningRestWidth(payload: WarningBannerPayload, workAreaWidth: number): number {
  const text = `${payload.targetName || ''} · ${payload.detail || ''}`;
  let px = 132;
  for (const ch of text) {
    px += ch.charCodeAt(0) > 0x7f ? 13.5 : 7.8;
  }
  const safeWorkWidth = Number.isFinite(workAreaWidth) && workAreaWidth > 0 ? workAreaWidth : 1280;
  const maxRest = Math.min(MAX_WARNING_REST_WIDTH, Math.max(260, Math.floor(safeWorkWidth - 32)));
  const minRest = Math.min(300, maxRest);
  return Math.round(Math.min(maxRest, Math.max(minRest, px)));
}

export function computeWarningBounds(opts: {
  workArea: ScreenRect;
  width: number;
  height: number;
  edge?: WarningEdge;
  marginX?: number;
  marginTop?: number;
  marginBottom?: number;
}): ScreenRect {
  const { workArea } = opts;
  const marginX = opts.marginX ?? 16;
  const marginTop = opts.marginTop ?? 0;
  const marginBottom = opts.marginBottom ?? 16;

  const safeAreaW = Math.max(240, Math.floor(workArea.width));
  const safeAreaH = Math.max(80, Math.floor(workArea.height));
  const maxW = Math.max(220, safeAreaW - marginX * 2);
  const maxH = Math.max(48, safeAreaH - marginTop - marginBottom);
  const minW = Math.min(260, maxW);
  const minH = Math.min(48, maxH);

  const rawW = Number.isFinite(opts.width) && opts.width > 0 ? opts.width : DEFAULT_WARNING_WIDTH;
  const rawH = Number.isFinite(opts.height) && opts.height > 0 ? opts.height : DEFAULT_WARNING_HEIGHT;

  const width = Math.round(Math.min(maxW, Math.max(minW, rawW)));
  const height = Math.round(Math.min(maxH, Math.max(minH, rawH)));

  const edge: WarningEdge = isValidWarningEdge(opts.edge) ? opts.edge : 'center';
  let desiredX: number;
  if (edge === 'left') {
    desiredX = workArea.x + marginX;
  } else if (edge === 'right') {
    desiredX = workArea.x + safeAreaW - width - marginX;
  } else {
    desiredX = workArea.x + Math.round((safeAreaW - width) / 2);
  }

  const minX = workArea.x;
  const maxX = workArea.x + Math.max(0, safeAreaW - width);
  const x = Math.round(Math.max(minX, Math.min(maxX, desiredX)));

  const minY = workArea.y;
  const maxY = workArea.y + Math.max(0, safeAreaH - height);
  const y = Math.round(Math.max(minY, Math.min(maxY, workArea.y + marginTop)));

  return { x, y, width, height };
}

export function getTrayAssistantStatus(sync: SyncEngine, agentName: string): string {
  const snap = sync.getSnapshot();
  const brain = snap?.agentBrain;
  // Local Guardian uses signed heartbeats even in mcp_inbox mode.
  if (brain?.localGuardian) return `${agentName} · 外部助手`;
  if (
    (brain?.mode === 'relay' || brain?.mode === 'mcp_inbox') &&
    !sync.relayClient.agentOnline && !snap?.relayPresence?.agentOnline
  ) return '外部助手离线 · 仅自律模式';
  return `${agentName} · 守护运行中`;
}

export function getTrayQuitPolicy(
  snap: VerifiedServerSnapshot | null | undefined,
  nowMs = Date.now(),
  opts?: {
    shieldActive?: boolean;
    outageDegraded?: boolean;
    assistantUnavailable?: boolean;
    protectedByAuthority?: boolean;
  },
): TrayQuitPolicy {
  const shieldActive = Boolean(opts?.shieldActive);
  const outageDegraded = Boolean(opts?.outageDegraded);
  const assistantUnavailable = Boolean(opts?.assistantUnavailable);
  if (!snap || !snap.onboardingDone) {
    if (opts?.protectedByAuthority) {
      // Authority/onboarding is known from the vault, but no verified snapshot is available
      // (locked vault, startup race or first refresh failure): fail closed instead of quitting.
      return {
        allowImmediateQuit: false,
        requireSignature: true,
        hasSignedQuitPass: false,
        outageDegraded: false,
        quitPassUntil: 0,
        requireConfirm: true,
        requireDoubleConfirm: false,
        notifyParentOnQuit: true,
        inCurfew: false,
        shieldActive: false,
        emergencyActive: false,
        reason: 'guarding',
        headline: '退出 VIGIL 需要数字家长签署退出令',
        detail: '本地守护状态尚未就绪，退出仍需数字家长签发的退出令（quit1:...）。',
      };
    }
    return {
      allowImmediateQuit: true,
      requireSignature: false,
      hasSignedQuitPass: false,
      outageDegraded: false,
      quitPassUntil: 0,
      requireConfirm: false,
      requireDoubleConfirm: false,
      notifyParentOnQuit: false,
      inCurfew: false,
      shieldActive: false,
      emergencyActive: false,
      reason: 'not_onboarded',
      headline: '',
      detail: '',
    };
  }

  const agentName = snap.agentName || snap.policy?.agentName || '数字家长';
  const quitPassUntil = Number(snap.quitPassUntil || 0);
  const hasSignedQuitPass = Boolean(snap.quitPassActive && quitPassUntil > nowMs);

  const em = snap.emergency;
  const emergencyActive = Boolean(
    em && (em.phase === 'approved' || em.phase === 'auto_released') && em.releaseEndsAt > nowMs,
  );
  const now = new Date(nowMs);
  const curfewPassActive = Boolean(snap.curfewPassActive && (snap.curfewPassUntil || 0) > nowMs);
  const inCurfew = Boolean(
    snap.policy?.curfew?.enabled &&
      !curfewPassActive &&
      isCurfewActiveAt(snap.policy.curfew, now.getHours() * 60 + now.getMinutes(), now.getDay()),
  );

  if (assistantUnavailable) {
    return {
      allowImmediateQuit: true,
      requireSignature: false,
      hasSignedQuitPass,
      outageDegraded: false,
      quitPassUntil,
      requireConfirm: false,
      requireDoubleConfirm: false,
      notifyParentOnQuit: false,
      inCurfew: false,
      shieldActive: false,
      emergencyActive: false,
      reason: 'assistant_unavailable',
      headline: '外部助手未连通 · 仅自律模式',
      detail: '当前无法确认外部助手可达，VIGIL 不会强制拦截应用或网站，也不阻止退出。恢复连接并收到有效助手心跳后会自动恢复强制守护。',
    };
  }

  if (outageDegraded) {
    return {
      allowImmediateQuit: false,
      requireSignature: false,
      hasSignedQuitPass,
      outageDegraded: true,
      quitPassUntil,
      requireConfirm: true,
      requireDoubleConfirm: false,
      notifyParentOnQuit: true,
      inCurfew,
      shieldActive,
      emergencyActive,
      reason: 'service_outage_degraded',
      headline: '检测到服务或数字家长持续异常，已自动降级',
      detail: '网络正常但守护服务/数字家长持续无法联系（或本地核心组件异常熔断）。你可以直接退出 VIGIL 或使用「一键彻底卸载」；若服务恢复正常，守护将自动恢复。',
    };
  }

  if (hasSignedQuitPass) {
    const leftMin = Math.max(1, Math.ceil((quitPassUntil - nowMs) / 60_000));
    return {
      allowImmediateQuit: false,
      requireSignature: false,
      hasSignedQuitPass: true,
      outageDegraded: false,
      quitPassUntil,
      requireConfirm: true,
      requireDoubleConfirm: false,
      notifyParentOnQuit: true,
      inCurfew,
      shieldActive,
      emergencyActive,
      reason: 'signed_quit_pass',
      headline: `已获得「${agentName}」签署的退出授权令`,
      detail: `退出令剩余有效约 ${leftMin} 分钟。确认退出后将停止本机桌面守护，并向「${agentName}」发送退出通知。`,
    };
  }

  if (inCurfew) {
    return {
      allowImmediateQuit: false,
      requireSignature: true,
      hasSignedQuitPass: false,
      outageDegraded: false,
      quitPassUntil: 0,
      requireConfirm: true,
      requireDoubleConfirm: true,
      notifyParentOnQuit: true,
      inCurfew: true,
      shieldActive,
      emergencyActive,
      reason: 'curfew',
      headline: `夜间宵禁守护中（至 ${snap.policy.curfew.end}），退出需数字家长签署`,
      detail: `与规则修改、临时放行一致，退出托盘需要「${agentName}」签发的退出令（quit1:...）。本次退出尝试已通知数字家长。`,
    };
  }

  if (shieldActive) {
    return {
      allowImmediateQuit: false,
      requireSignature: true,
      hasSignedQuitPass: false,
      outageDegraded: false,
      quitPassUntil: 0,
      requireConfirm: true,
      requireDoubleConfirm: true,
      notifyParentOnQuit: true,
      inCurfew: false,
      shieldActive: true,
      emergencyActive,
      reason: 'shield_active',
      headline: '专注遮罩生效中，退出需数字家长签署',
      detail: `为防止绕过专注遮罩，退出托盘需要「${agentName}」签发的退出令（quit1:...）。本次退出尝试已通知数字家长。`,
    };
  }

  if (emergencyActive) {
    return {
      allowImmediateQuit: false,
      requireSignature: true,
      hasSignedQuitPass: false,
      outageDegraded: false,
      quitPassUntil: 0,
      requireConfirm: true,
      requireDoubleConfirm: false,
      notifyParentOnQuit: true,
      inCurfew: false,
      shieldActive: false,
      emergencyActive: true,
      reason: 'emergency_active',
      headline: '应急放行仅限临时使用，退出守护仍需签署',
      detail: `60 秒应急放行不会解除退出保护。如需关闭 VIGIL，请向「${agentName}」申请签发退出令（quit1:...）。本次尝试已通知数字家长。`,
    };
  }

  return {
    allowImmediateQuit: false,
    requireSignature: true,
    hasSignedQuitPass: false,
    outageDegraded: false,
    quitPassUntil: 0,
    requireConfirm: true,
    requireDoubleConfirm: false,
    notifyParentOnQuit: true,
    inCurfew: false,
    shieldActive: false,
    emergencyActive: false,
    reason: 'guarding',
    headline: '退出 VIGIL 需要数字家长签署退出令',
    detail: `与所有需要签署的权限一样，从托盘退出需「${agentName}」签发退出令（quit1:...）并校验通过。请向数字家长申请或在下方粘贴已签署的退出令。`,
  };
}

function readHwndNumber(win: BrowserWindow | null): number {
  if (!win || win.isDestroyed()) return 0;
  try {
    const buf = win.getNativeWindowHandle();
    if (buf.length >= 8) {
      return Number(buf.readBigInt64LE(0));
    }
    return buf.readInt32LE(0);
  } catch {
    return 0;
  }
}

export interface EnforcerScreenLike {
  getCursorScreenPoint?: () => { x: number; y: number };
  getPrimaryDisplay: () => { workArea: ScreenRect };
  getDisplayMatching: (rect: ScreenRect) => { workArea: ScreenRect };
  screenToDipRect: (window: BrowserWindow | null, rect: ScreenRect) => ScreenRect;
}

export class DesktopEnforcer {
  private static readonly SAMPLE_TIMEOUT_MS = 3500;
  private sync: SyncEngine;
  private getMainWindow: () => BrowserWindow | null;
  private onOpenNegotiate: (prefill: string, targetApp?: string, recordKey?: string) => void;
  private onOpenEmergency: () => void;
  private isBrowserConnected: (browser: string) => boolean;
  private getGoalExpectationAllowances?: () => { apps: string[]; domains: string[] } | null;
  private onWatcherStateChange?: () => void;
  private onHostObserved?: (host: string) => void;
  private onProcessObserved?: (processName: string) => void;
  private lastObservedHost = '';
  private lastObservedProcess = '';
  private loadWindowRoute: (win: BrowserWindow, hashRoute: string) => void;
  private screenApi?: EnforcerScreenLike;

  private watcher: ChildProcessByStdio<Writable, Readable, null> | null = null;
  private watcherRl: readline.Interface | null = null;
  private watcherGeneration = 0;
  private respawnTimer: NodeJS.Timeout | null = null;
  private layers: Layer[] = [];
  private layoutAt = 0;
  private lastMaskKey = '';

  private shieldWindow: BrowserWindow | null = null;
  private warningWindow: BrowserWindow | null = null;
  private warningIgnoringMouse = false;
  private preloadPath: string;

  public watcherReady = false;
  public lastForeground: ForegroundWindowInfo | null = null;
  private lastBlockedForeground: ForegroundWindowInfo | null = null;
  private lastAllowedHwnd = 0;
  private lastAllowedQuotaProcess = '';
  private lastLockedHwnd = 0;
  private lastEvaluation: PolicyEvaluation | null = null;
  private graceEndsAtMonoMs = 0;
  private lastShieldPayloadKey = '';
  private lastShieldBounds: ScreenRect | null = null;
  private shieldPresentation = 0;
  private lastShieldProcess = '';
  private lastWarningPayloadKey = '';
  private lastWarningBounds: ScreenRect | null = null;
  private warningEdge: WarningEdge = 'center';
  private warningRequestedSize: { width: number; height: number } | null = null;
  private tickTimer: NodeJS.Timeout | null = null;
  private lastSampleMs = 0;
  private watcherFailures = 0;
  private healthySince: number | null = null;
  private tabSample: { hwnd: number; title: string; host: string; at: number } | null = null;
  private shieldReady = false;
  private warningReady = false;
  private zenDnd = false;
  private lastTickMonoNs = process.hrtime.bigint();
  private pendingWindowsResolvers: Array<(list: VisibleWindowInfo[]) => void> = [];

  // Graceful pre-shield warning countdown + anti-farming tracker (absorbed from AgentLock v7 design)
  private activePreWarn: {
    process: string;
    endsAtMonoMs: number;
  } | null = null;
  private recentBlockedByProc = new Map<string, number>();
  // Short dismiss cooldown (inspired by Hush AppGuardService) prevents shield re-flash while
  // Windows asynchronously finishes minimizing the blocked target and shifting focus.
  private dismissCooldownByProc = new Map<string, number>();

  constructor(opts: {
    sync: SyncEngine;
    preloadPath: string;
    getMainWindow: () => BrowserWindow | null;
    loadWindowRoute: (win: BrowserWindow, hashRoute: string) => void;
    onOpenNegotiate: (prefill: string, targetApp?: string, recordKey?: string) => void;
    onOpenEmergency: () => void;
    isBrowserConnected?: (browser: string) => boolean;
    getGoalExpectationAllowances?: () => { apps: string[]; domains: string[] } | null;
    onWatcherStateChange?: () => void;
    onHostObserved?: (host: string) => void;
    onProcessObserved?: (processName: string) => void;
    screenApi?: EnforcerScreenLike;
  }) {
    this.sync = opts.sync;
    this.preloadPath = opts.preloadPath;
    this.getMainWindow = opts.getMainWindow;
    this.loadWindowRoute = opts.loadWindowRoute;
    this.onOpenNegotiate = opts.onOpenNegotiate;
    this.onOpenEmergency = opts.onOpenEmergency;
    this.isBrowserConnected = opts.isBrowserConnected ?? (() => false);
    this.getGoalExpectationAllowances = opts.getGoalExpectationAllowances;
    this.onWatcherStateChange = opts.onWatcherStateChange;
    this.onHostObserved = opts.onHostObserved;
    this.onProcessObserved = opts.onProcessObserved;
    this.screenApi = opts.screenApi;

    this.sync.on('snapshot-updated', () => {
      this.evaluateCurrent();
      this.refreshBackground();
    });
  }

  private nowMonoMs(): number {
    return Number(process.hrtime.bigint() / 1_000_000n);
  }

  private getWatcherExePath(): string {
    if (app.isPackaged) {
      return path.join(process.resourcesPath, 'dist-native', 'VigilWinWatcher.exe');
    }
    return path.join(app.getAppPath(), 'dist-native', 'VigilWinWatcher.exe');
  }

  public hasWatcherBinary(): boolean {
    try {
      return fs.existsSync(this.getWatcherExePath());
    } catch {
      return false;
    }
  }

  public getActiveHost(): string {
    const fg = this.lastForeground;
    if (!fg) return '';
    if (fg.host) return fg.host;
    const tab = this.tabSample;
    if (tab && tab.hwnd === fg.hwnd && tab.title === fg.title && this.nowMonoMs() - tab.at < 4500) {
      return tab.host;
    }
    return '';
  }

  public shieldApplication(sender: number) {
    if (!this.isShieldActive() || this.shieldWindow?.webContents.id !== sender ||
        !this.sync.getSnapshot()?.agentBrain?.localGuardian) return '';
    return this.lastShieldProcess;
  }

  public isOverlaySender(webContentsId: number): boolean {
    if (this.shieldWindow && !this.shieldWindow.isDestroyed() && this.shieldWindow.webContents.id === webContentsId) {
      return true;
    }
    if (this.warningWindow && !this.warningWindow.isDestroyed() && this.warningWindow.webContents.id === webContentsId) {
      return true;
    }
    return false;
  }

  public isWarningSender(webContentsId: number): boolean {
    return Boolean(
      this.warningWindow && !this.warningWindow.isDestroyed() && this.warningWindow.webContents.id === webContentsId,
    );
  }

  public isShieldActive(): boolean {
    return Boolean(this.shieldWindow && !this.shieldWindow.isDestroyed() && this.shieldWindow.isVisible());
  }

  private resolvePendingWindows(list: VisibleWindowInfo[]): void {
    if (this.pendingWindowsResolvers.length === 0) return;
    const resolvers = this.pendingWindowsResolvers.splice(0);
    for (const r of resolvers) {
      try {
        r(list);
      } catch {
        // ignore
      }
    }
  }

  private cleanupWatcherHandles(): void {
    this.watcherReady = false;
    this.lastForeground = null;
    this.tabSample = null;
    this.healthySince = null;
    this.layers = [];
    this.layoutAt = 0;
    this.lastMaskKey = '';
    if (this.watcherRl) {
      try {
        this.watcherRl.close();
      } catch {
        // ignore
      }
      this.watcherRl = null;
    }
    if (this.watcher) {
      const child = this.watcher;
      this.watcher = null;
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
      if (!child.killed) {
        try {
          child.kill();
        } catch {
          // ignore
        }
      }
    }
    this.resolvePendingWindows([]);
  }

  public restartWatcher(): boolean {
    this.watcherGeneration += 1;
    if (this.respawnTimer) {
      clearTimeout(this.respawnTimer);
      this.respawnTimer = null;
    }
    this.cleanupWatcherHandles();
    this.watcherFailures = 0;
    this.spawnWatcher();
    this.onWatcherStateChange?.();
    return this.watcherReady;
  }

  public start(): void {
    if (this.tickTimer) return;
    this.watcherFailures = 0;
    this.spawnWatcher();
    this.lastTickMonoNs = process.hrtime.bigint();

    this.tickTimer = setInterval(() => this.onSecondTick(), 1000);
  }

  private attachOverlayNavigationGuards(win: BrowserWindow): void {
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e, targetUrl) => {
      if (isAllowedAppUrl(targetUrl, {
        isPackaged: app.isPackaged,
        devUrl: process.env.VIGIL_DEV_URL,
        appPath: app.getAppPath(),
      })) return;
      e.preventDefault();
    });
  }

  private createOverlayWindow(kind: 'shield' | 'warning'): void {
    if (kind === 'shield' && (!this.shieldWindow || this.shieldWindow.isDestroyed())) {
      this.shieldReady = false;
      this.shieldWindow = createOverlay('shield', {
        closable: false,
        movable: false,
        webPreferences: {
          preload: this.preloadPath,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
        },
      });
      this.attachOverlayNavigationGuards(this.shieldWindow);
      this.shieldWindow.setAlwaysOnTop(true, 'screen-saver');
      this.shieldWindow.on('close', (e) => {
        if (!app.isQuitting) {
          e.preventDefault();
        }
      });
      this.shieldWindow.once('ready-to-show', () => {
        this.shieldReady = true;
        this.evaluateCurrent();
      });
      this.loadWindowRoute(this.shieldWindow, '#/shield');
    }

    if (kind === 'warning' && (!this.warningWindow || this.warningWindow.isDestroyed())) {
      this.warningReady = false;
      this.warningIgnoringMouse = false;
      this.warningWindow = createOverlay('warning', {
        width: DEFAULT_WARNING_WIDTH,
        height: DEFAULT_WARNING_HEIGHT + captionInset,
        focusable: false,
        movable: false,
        webPreferences: {
          preload: this.preloadPath,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
        },
      });
      this.attachOverlayNavigationGuards(this.warningWindow);
      this.warningWindow.setAlwaysOnTop(true, 'screen-saver');
      this.warningWindow.on('close', (e) => {
        if (!app.isQuitting) {
          e.preventDefault();
          this.hideWarning();
        }
      });
      this.warningWindow.once('ready-to-show', () => {
        this.warningReady = true;
        this.evaluateCurrent();
      });
      this.loadWindowRoute(this.warningWindow, '#/warning');
    }
  }

  private spawnWatcher(): void {
    const exe = this.getWatcherExePath();
    if (!fs.existsSync(exe)) {
      this.watcherReady = false;
      this.onWatcherStateChange?.();
      return;
    }

    const gen = ++this.watcherGeneration;
    let exited = false;
    const child = spawn(exe, [], {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    this.watcher = child;
    this.watcherReady = false;

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.watcherRl = rl;

    const handleDown = () => {
      if (exited || gen !== this.watcherGeneration) return;
      exited = true;
      try {
        rl.close();
      } catch {
        // ignore
      }
      if (this.watcherRl === rl) this.watcherRl = null;
      if (this.watcher === child) this.watcher = null;
      this.resolvePendingWindows([]);
      this.lastForeground = null;
      this.tabSample = null;
      this.watcherReady = false;
      this.layers = [];
      this.layoutAt = 0;
      this.lastMaskKey = '';
      if (!app.isQuitting) {
        this.sync.recordLocalComponentCrash?.();
      }
      this.evaluateCurrent();
      this.onWatcherStateChange?.();
      // A short-lived process can emit a valid sample before crashing.
      if (!app.isQuitting && gen === this.watcherGeneration &&
          ++this.watcherFailures < DEFAULT_CRASH_BREAKER_COUNT) {
        this.respawnTimer = setTimeout(() => {
          this.respawnTimer = null;
          if (!app.isQuitting && gen === this.watcherGeneration) this.spawnWatcher();
        }, 2500);
      }
    };

    rl.on('line', (line) => {
      if (exited || gen !== this.watcherGeneration) return;
      try {
        const msg = JSON.parse(line);
        if (msg.type === 'foreground') {
          if (!Number.isSafeInteger(msg.hwnd) || !Number.isSafeInteger(msg.pid) ||
              typeof msg.process !== 'string' || typeof msg.title !== 'string' ||
              typeof msg.minimized !== 'boolean' || !(msg.host === null || typeof msg.host === 'string') ||
              ![msg.rect?.x, msg.rect?.y, msg.rect?.width, msg.rect?.height].every(Number.isFinite)) return;
          const now = this.nowMonoMs();
          if (!this.watcherReady || now - this.lastSampleMs > DesktopEnforcer.SAMPLE_TIMEOUT_MS) this.healthySince = now;
          this.lastSampleMs = now;
          if (this.healthySince !== null && now - this.healthySince >= DEFAULT_CRASH_WINDOW_MS) {
            this.watcherFailures = 0;
            this.healthySince = null;
          }
          if (msg.hwnd !== this.lastForeground?.hwnd || msg.title !== this.lastForeground?.title) {
            this.tabSample = null;
          }
          this.lastForeground = msg as ForegroundWindowInfo;
          if (!this.watcherReady) {
            this.watcherReady = true;
            this.sync.recordLocalComponentRecovered?.();
            this.onWatcherStateChange?.();
          }
          this.emitObservedHost(this.lastForeground.host);
          this.emitObservedProcess(this.lastForeground.process);
          this.evaluateCurrent();
          this.refreshBackground();
        } else if (msg.type === 'layout' && Array.isArray(msg.windows)) {
          this.layers = msg.windows.slice(0, 128);
          this.layoutAt = this.nowMonoMs();
          this.refreshBackground();
        } else if (msg.type === 'windows') {
          this.resolvePendingWindows((msg.windows || []) as VisibleWindowInfo[]);
        }
      } catch {
        // ignore malformed lines
      }
    });

    child.on('error', () => {
      try {
        if (!child.killed) child.kill();
      } catch {
        // ignore
      }
      handleDown();
    });
    child.stdin.on('error', () => { /* closed watcher pipe */ });
    child.on('close', handleDown);
  }

  private sendWatcherCommand(obj: unknown): boolean {
    if (!this.watcher || this.watcher.killed || !this.watcher.stdin.writable) return false;
    try {
      this.watcher.stdin.write(`${JSON.stringify(obj)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  public async listVisibleWindows(): Promise<VisibleWindowInfo[]> {
    if (!this.watcher || !this.watcherReady) return [];
    return new Promise((resolve) => {
      const resolver = (list: VisibleWindowInfo[]) => {
        clearTimeout(timer);
        resolve(list);
      };
      const timer = setTimeout(() => {
        const idx = this.pendingWindowsResolvers.indexOf(resolver);
        if (idx >= 0) this.pendingWindowsResolvers.splice(idx, 1);
        resolve([]);
      }, 1500);
      const shouldSend = this.pendingWindowsResolvers.length === 0;
      this.pendingWindowsResolvers.push(resolver);
      if (shouldSend) {
        this.sendWatcherCommand({ cmd: 'list_windows' });
      }
    });
  }

  public isGraceActive(): boolean {
    return this.graceEndsAtMonoMs > this.nowMonoMs();
  }

  public markDismissed(processName: string, cooldownMs = DISMISS_COOLDOWN_MS): void {
    const clean = normalizeProcessName(processName);
    if (!clean) return;
    this.dismissCooldownByProc.set(clean, this.nowMonoMs() + Math.max(0, cooldownMs));
  }

  public isDismissCooldownActive(processName: string): boolean {
    const clean = normalizeProcessName(processName);
    if (!clean) return false;
    const until = this.dismissCooldownByProc.get(clean);
    if (!until) return false;
    if (this.nowMonoMs() < until) return true;
    this.dismissCooldownByProc.delete(clean);
    return false;
  }

  private dismissBlockedTarget(processHint?: string): number {
    const lockedHwnd = this.lastLockedHwnd;
    const targetProc = this.lastBlockedForeground?.process || processHint || '';
    this.lastBlockedForeground = null;
    this.lastLockedHwnd = 0;
    this.activePreWarn = null;
    this.hideShield();
    this.hideWarning();
    if (targetProc) {
      this.markDismissed(targetProc);
    }
    if (lockedHwnd) {
      this.sendWatcherCommand({ cmd: 'minimize', hwnd: lockedHwnd });
    }
    return lockedHwnd;
  }

  public activateGrace(endsAtEpochMs: number): void {
    const durationMs = Math.max(0, endsAtEpochMs - Date.now());
    this.graceEndsAtMonoMs = durationMs > 0 ? this.nowMonoMs() + durationMs : 0;
    this.activePreWarn = null;
    this.hideShield();
    this.evaluateCurrent();
  }

  public hideShield(): void {
    this.lastShieldBounds = null;
    this.lastShieldPayloadKey = '';
    this.lastShieldProcess = '';
    if (this.shieldWindow && !this.shieldWindow.isDestroyed() && this.shieldWindow.isVisible()) {
      this.shieldWindow.hide();
    }
  }

  private warningHome: { area: ScreenRect; home: ScreenRect } | null = null;
  private warningFolded = false;
  private lastWarningFoldedSent: boolean | null = null;
  private warningTimer: ReturnType<typeof setInterval> | null = null;
  private warningShrinkTimer: ReturnType<typeof setTimeout> | null = null;

  private clearWarningShrinkTimer(): void {
    if (this.warningShrinkTimer) clearTimeout(this.warningShrinkTimer);
    this.warningShrinkTimer = null;
  }

  private setWarningIgnoreMouse(ignore: boolean): void {
    const win = this.warningWindow;
    // A redundant reset can strip WS_EX_LAYERED on Windows and expose a white
    // backing bitmap. Never reset on show or on every cursor poll.
    if (!win || win.isDestroyed() || this.warningIgnoringMouse === ignore) return;
    win.setIgnoreMouseEvents(ignore);
    this.warningIgnoringMouse = ignore;
    if (!ignore && process.platform === 'win32') win.webContents.invalidate();
  }

  private sendWarningFold(folded: boolean, force = false): void {
    if (!this.warningWindow || this.warningWindow.isDestroyed()) return;
    if (!force && this.lastWarningFoldedSent === folded) return;
    this.lastWarningFoldedSent = folded;
    this.warningWindow.webContents.send('warning:fold', folded);
  }

  private stopWarningTracking(): void {
    if (this.warningTimer) clearInterval(this.warningTimer);
    this.warningTimer = null;
    this.clearWarningShrinkTimer();
    this.warningHome = null;
    this.warningFolded = false;
    this.lastWarningFoldedSent = null;
    this.setWarningIgnoreMouse(false);
  }

  private positionWarning(area: ScreenRect, home: ScreenRect, force = false): ScreenRect {
    this.warningHome = { area, home };
    const cursor = this.getScreen().getCursorScreenPoint?.();
    let placed = home;
    let nextFolded = false;
    if (cursor && this.warningEdge === 'center') {
      placed = placeWarning(area, home, cursor, this.warningFolded, home.height > DEFAULT_WARNING_HEIGHT);
      nextFolded = placed.height === warningLineHeight;
    }
    const wasFolded = this.warningFolded;
    this.warningFolded = nextFolded;

    if (nextFolded) {
      if (force) {
        this.clearWarningShrinkTimer();
        this.setWarningIgnoreMouse(false);
        this.sendWarningFold(true, true);
        this.applyWarningBounds(placed, true);
        return placed;
      }
      if (!wasFolded) {
        // Keep full window height during the 220ms slide-up while passing clicks through immediately.
        this.applyWarningBounds(home, false);
        this.setWarningIgnoreMouse(true);
        this.sendWarningFold(true);
        this.clearWarningShrinkTimer();
        this.warningShrinkTimer = setTimeout(() => {
          this.warningShrinkTimer = null;
          if (!this.warningWindow || this.warningWindow.isDestroyed() || !this.warningWindow.isVisible()) {
            return;
          }
          if (!this.warningFolded || !this.warningHome) return;
          const latest = this.warningHome;
          this.applyWarningBounds({ ...latest.home, y: latest.area.y, height: warningLineHeight });
          this.setWarningIgnoreMouse(false);
        }, 240);
        return home;
      }
      if (this.warningShrinkTimer) {
        this.applyWarningBounds(home, false);
        return home;
      }
      this.applyWarningBounds(placed, false);
      return placed;
    }

    this.clearWarningShrinkTimer();
    this.setWarningIgnoreMouse(false);
    this.applyWarningBounds(home, force);
    this.sendWarningFold(false, force);
    return home;
  }

  private hideWarning(): void {
    this.stopWarningTracking();
    this.lastWarningBounds = null;
    this.lastWarningPayloadKey = '';
    this.warningRequestedSize = null;
    if (this.warningWindow && !this.warningWindow.isDestroyed() && this.warningWindow.isVisible()) {
      this.warningWindow.hide();
    }
  }

  private presentShield(bounds: ScreenRect, payload: ShieldOverlayPayload): boolean {
    this.createOverlayWindow('shield');
    if (!this.shieldReady || !this.shieldWindow || this.shieldWindow.isDestroyed()) return false;

    const rounded: ScreenRect = {
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.max(320, Math.round(bounds.width)),
      height: Math.max(240, Math.round(bounds.height)),
    };

    const wasVisible = this.shieldWindow.isVisible();
    const prevProcess = wasVisible ? this.lastShieldProcess : '';
    const boundsChanged =
      !wasVisible ||
      !this.lastShieldBounds ||
      this.lastShieldBounds.x !== rounded.x ||
      this.lastShieldBounds.y !== rounded.y ||
      this.lastShieldBounds.width !== rounded.width ||
      this.lastShieldBounds.height !== rounded.height;

    if (boundsChanged) {
      // Enable resize briefly so Windows Electron honors exact workArea / window bounds
      this.shieldWindow.setResizable(true);
      this.shieldWindow.setBounds(rounded);
      this.shieldWindow.setResizable(false);
      this.lastShieldBounds = rounded;
    }

    const payloadKey = JSON.stringify(payload);
    if (!wasVisible || payloadKey !== this.lastShieldPayloadKey) {
      if (!wasVisible) this.shieldPresentation++;
      this.shieldWindow.webContents.send('shield:data', { ...payload, presentation: this.shieldPresentation });
      this.lastShieldPayloadKey = payloadKey;
    }

    if (!wasVisible) {
      this.shieldWindow.show();
    }

    const isNowVisible = !this.shieldWindow.isDestroyed() && this.shieldWindow.isVisible();
    if (!isNowVisible) {
      return false;
    }

    const normalizedNext = normalizeProcessName(payload.processName) || payload.processName;
    const normalizedPrev = normalizeProcessName(prevProcess) || prevProcess;
    this.lastShieldProcess = normalizedNext;
    return !wasVisible || normalizedPrev !== normalizedNext;
  }

  private getScreen(): EnforcerScreenLike {
    return this.screenApi ?? screen;
  }

  private getWarningWorkArea(): ScreenRect {
    const scr = this.getScreen();
    const rect = this.lastForeground?.rect;
    if (rect) {
      const safeRect = {
        x: rect.x,
        y: rect.y,
        width: Math.max(100, rect.width),
        height: Math.max(100, rect.height),
      };
      return scr.getDisplayMatching(scr.screenToDipRect(null, safeRect)).workArea;
    }
    if (this.warningWindow && !this.warningWindow.isDestroyed()) {
      try {
        return scr.getDisplayMatching(contentBounds(this.warningWindow.getBounds())).workArea;
      } catch {
        // fallback to primary display
      }
    }
    return scr.getPrimaryDisplay().workArea;
  }

  private applyWarningBounds(target: ScreenRect, force = false): void {
    if (!this.warningWindow || this.warningWindow.isDestroyed()) return;
    const boundsChanged =
      force ||
      !this.lastWarningBounds ||
      this.lastWarningBounds.x !== target.x ||
      this.lastWarningBounds.y !== target.y ||
      this.lastWarningBounds.width !== target.width ||
      this.lastWarningBounds.height !== target.height;
    if (!boundsChanged) return;

    if (typeof this.warningWindow.setFocusable === 'function') {
      this.warningWindow.setFocusable(false);
    }
    if (typeof this.warningWindow.setResizable === 'function') {
      this.warningWindow.setResizable(true);
      this.warningWindow.setBounds(windowBounds(target));
      this.warningWindow.setResizable(false);
    } else {
      this.warningWindow.setBounds(windowBounds(target));
    }
    this.lastWarningBounds = target;
  }

  public resizeWarning(dims: WarningResizeRequest): ScreenRect | null {
    if (!dims || typeof dims !== 'object') return null;
    if (isValidWarningEdge(dims.edge)) {
      this.warningEdge = dims.edge;
    }
    const width = Number(dims.width);
    const height = Number(dims.height);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return null;
    }
    this.warningRequestedSize = { width, height };
    if (!this.warningWindow || this.warningWindow.isDestroyed()) return null;

    const area = this.getWarningWorkArea();
    const target = computeWarningBounds({
      workArea: area,
      width,
      height,
      edge: this.warningEdge,
    });
    return this.positionWarning(area, target);
  }

  public setDnd(enabled: boolean): void {
    this.zenDnd = Boolean(enabled);
    if (this.zenDnd) {
      this.hideWarning();
    }
  }

  private presentWarning(payload: WarningBannerPayload): void {
    if (this.zenDnd) {
      this.hideWarning();
      return;
    }
    this.createOverlayWindow('warning');
    if (!this.warningReady || !this.warningWindow || this.warningWindow.isDestroyed()) return;
    const area = this.getWarningWorkArea();
    const desiredWidth = this.warningRequestedSize?.width ?? estimateWarningRestWidth(payload, area.width);
    const desiredHeight = this.warningRequestedSize?.height ?? DEFAULT_WARNING_HEIGHT;
    const target = computeWarningBounds({
      workArea: area,
      width: desiredWidth,
      height: desiredHeight,
      edge: this.warningEdge,
    });
    const wasVisible = this.warningWindow.isVisible();
    this.positionWarning(area, target, !wasVisible);
    if (!this.warningTimer && this.getScreen().getCursorScreenPoint) {
      this.warningTimer = setInterval(() => {
        if (!this.warningWindow || this.warningWindow.isDestroyed() || !this.warningWindow.isVisible()) {
          this.stopWarningTracking();
          return;
        }
        if (this.warningHome) this.positionWarning(this.warningHome.area, this.warningHome.home);
      }, 60);
    }
    const key = JSON.stringify(payload);
    if (!wasVisible || key !== this.lastWarningPayloadKey) {
      this.warningWindow.webContents.send('warning:data', payload);
      this.lastWarningPayloadKey = key;
    }
    if (!wasVisible) {
      this.warningWindow.showInactive();
    }
  }

  private emitObservedHost(rawHost?: string | null): void {
    const clean = String(rawHost || '').trim().toLowerCase();
    if (!clean) return;
    if (clean === this.lastObservedHost) return;
    this.lastObservedHost = clean;
    this.onHostObserved?.(clean);
  }

  private emitObservedProcess(rawProc?: string | null): void {
    const clean = normalizeProcessName(rawProc || '');
    if (!clean || clean === 'vigil' || clean === 'electron') return;
    if (clean === this.lastObservedProcess) return;
    this.lastObservedProcess = clean;
    this.onProcessObserved?.(clean);
  }

  // The extension only supplies identity. Navigation events and background tabs never spend quota.
  public recordBrowserActivity(browser: string, host: string): void {
    const fg = this.lastForeground;
    if (!fg || fg.process !== browser) return;
    this.tabSample = host ? { hwnd: fg.hwnd, title: fg.title, host, at: this.nowMonoMs() } : null;
    this.emitObservedHost(host);
    this.evaluateCurrent();
  }

  // Gate all hard enforcement on verified assistant contact. Without it VIGIL is
  // self-discipline only and must never risk locking the machine.
  private assistantContactVerified(): boolean {
    return this.sync.isAssistantContactVerified?.() ?? true;
  }

  private refreshBackground() {
    let targets: number[] = [];
    if (
      this.layers.length &&
      this.lastForeground &&
      this.nowMonoMs() - this.layoutAt <= 3500
    ) {
      const snap = this.sync.getSnapshot();
      if (snap?.onboardingDone && !this.sync.isOutageDegraded?.() && this.assistantContactVerified()) {
        const context = runtimePolicyInput(snap, this.sync.serverOnline, this.isGraceActive(), this.getGoalExpectationAllowances?.() ?? null);
        const foreground = this.lastForeground.hwnd;
        const decisions = new Map<string, boolean>();
        targets = collectMaskTargets(this.layers, w => {
          if (w.hwnd === foreground || w.pid === process.pid || !w.process ||
              SAFE_SHELL_PROCS.has(w.process) || this.isDismissCooldownActive(w.process)) return false;
          if (!decisions.has(w.process)) {
            const { verdict } = evaluatePolicyDesktop(snap.policy, { ...context, processName: w.process, browserConnected: this.isBrowserConnected(w.process) });
            decisions.set(w.process, verdict === 'SHIELD' || verdict === 'CURFEW');
          }
          return decisions.get(w.process)!;
        });
      }
    }
    const key = JSON.stringify(targets);
    if (key === this.lastMaskKey) return;
    if (this.sendWatcherCommand({ cmd: 'set_masks', hwnds: targets })) {
      this.lastMaskKey = key;
    }
  }

  public evaluateCurrent(): void {
    const fg = this.lastForeground;
    const snap = this.sync.getSnapshot();
    this.lastEvaluation = null;
    const contactVerified = this.assistantContactVerified();
    if (!fg || !snap || !snap.onboardingDone || this.sync.isOutageDegraded?.() || !contactVerified) {
      const blockedHwnd = this.lastBlockedForeground?.hwnd || this.lastLockedHwnd || 0;
      const shieldWasForeground = Boolean(fg && fg.pid === process.pid && blockedHwnd);
      this.lastBlockedForeground = null;
      this.lastLockedHwnd = 0;
      this.activePreWarn = null;
      this.hideShield();
      this.hideWarning();
      if (!contactVerified && shieldWasForeground) {
        this.sendWatcherCommand({ cmd: 'focus', hwnd: blockedHwnd });
      }
      return;
    }

    let effectiveFg = fg;
    if (fg.pid === process.pid) {
      const shieldHwnd = readHwndNumber(this.shieldWindow);
      if (shieldHwnd && fg.hwnd === shieldHwnd) {
        if (!this.lastBlockedForeground) return;
        effectiveFg = this.lastBlockedForeground;
      } else {
        this.lastBlockedForeground = null;
        this.activePreWarn = null;
        this.hideShield();
        this.hideWarning();
        return;
      }
    }

    if (effectiveFg.minimized || SAFE_SHELL_PROCS.has(normalizeProcessName(effectiveFg.process))) {
      this.lastBlockedForeground = null;
      this.activePreWarn = null;
      this.hideShield();
      this.hideWarning();
      return;
    }

    if (this.isDismissCooldownActive(effectiveFg.process)) {
      this.hideShield();
      this.hideWarning();
      return;
    }

    const tab = this.tabSample;
    const fallback = tab && tab.hwnd === effectiveFg.hwnd && tab.title === effectiveFg.title &&
      this.nowMonoMs() - tab.at < 4500 ? tab.host : undefined;
    const activeHost = effectiveFg.host || fallback || '';
    const displayTarget = activeHost || effectiveFg.process;
    const runtimeCtx = runtimePolicyInput(snap, this.sync.serverOnline, this.isGraceActive(), this.getGoalExpectationAllowances?.() ?? null);
    const evalRes = evaluatePolicyDesktop(snap.policy, {
      ...runtimeCtx,
      processName: effectiveFg.process,
      browserConnected: this.isBrowserConnected(effectiveFg.process),
      windowTitle: effectiveFg.title,
      url: activeHost || undefined,
    });

    this.lastEvaluation = evalRes;

    if (evalRes.verdict === 'ALLOW') {
      const wasShielding = Boolean(
        this.shieldWindow && !this.shieldWindow.isDestroyed() && this.shieldWindow.isVisible(),
      );
      const prevBlockedHwnd = this.lastBlockedForeground?.hwnd || 0;
      if (evalRes.matchedRule !== 'unknown') this.lastAllowedHwnd = effectiveFg.hwnd;
      this.lastAllowedQuotaProcess = evalRes.chargesQuota ? effectiveFg.process : '';
      this.lastBlockedForeground = null;
      this.activePreWarn = null;
      this.hideShield();
      if (wasShielding && prevBlockedHwnd && fg.pid === process.pid) {
        this.sendWatcherCommand({ cmd: 'focus', hwnd: prevBlockedHwnd });
      }
      if (
        evalRes.chargesQuota &&
        typeof evalRes.remainingMinutes === 'number' &&
        Math.round(evalRes.remainingMinutes * 60) <= snap.policy.warnSeconds &&
        evalRes.remainingMinutes > 0
      ) {
        this.presentWarning({
          kind: 'warning',
          targetName: displayTarget,
          secondsLeft: Math.round(evalRes.remainingMinutes * 60),
          detail: '今日剩余额度即将用完',
        });
      } else {
        this.hideWarning();
      }
      return;
    }

    if (evalRes.verdict === 'GRACE') {
      this.lastBlockedForeground = null;
      this.activePreWarn = null;
      this.hideShield();
      const leftSec = Math.max(0, Math.ceil((this.graceEndsAtMonoMs - this.nowMonoMs()) / 1000));
      this.presentWarning({
        kind: 'grace',
        targetName: displayTarget,
        secondsLeft: leftSec,
        detail: '收尾宽限中，请及时保存进度',
      });
      return;
    }

    // SHIELD: graceful non-blocking warning countdown with 5-min anti-farming
    const shieldAlreadyShowing = Boolean(
      this.shieldWindow &&
        !this.shieldWindow.isDestroyed() &&
        this.shieldWindow.isVisible() &&
        this.lastBlockedForeground?.process === effectiveFg.process,
    );
    const monoNow = this.nowMonoMs();
    // Skip the buffer only when the user was already sitting in this exact app as its quota hit 0.
    // Freshly switching into a depleted or 0-minute app still gets a 3s pre-shield buffer.
    const depleted = evalRes.matchedRule === 'shared_pool_exhausted' ||
      (evalRes.groupId && evalRes.effectiveCapMinutes && evalRes.remainingMinutes === 0 &&
        snap.policy.appGroups.some(g => g.id === evalRes.groupId && g.usedMinutes >= g.minutes));
    const isCurfew = evalRes.verdict === 'CURFEW';
    const justDepletedInPlace = Boolean(depleted && this.lastAllowedQuotaProcess === effectiveFg.process);
    if (
      (evalRes.verdict === 'SHIELD' || isCurfew) &&
      !justDepletedInPlace &&
      snap.policy.warnSeconds > 0 &&
      !shieldAlreadyShowing
    ) {
      if (!this.shieldWindow || this.shieldWindow.isDestroyed()) this.createOverlayWindow('shield');
      if (!this.warningReady) {
        this.createOverlayWindow('warning');
      }
      if (!this.activePreWarn || this.activePreWarn.process !== effectiveFg.process) {
        const lastBlockedAt = this.recentBlockedByProc.get(effectiveFg.process) || 0;
        const isRepeat = lastBlockedAt > 0 && monoNow - lastBlockedAt < ANTI_FARM_WINDOW_MS;
        const warnSecs = (isCurfew || isRepeat || depleted)
          ? Math.min(SHORT_WARN_SECONDS, snap.policy.warnSeconds)
          : snap.policy.warnSeconds;
        // Record anti-farming timestamp immediately when warning starts so Alt-Tabbing
        // before countdown hits 0 cannot reset the full warning budget indefinitely.
        this.recentBlockedByProc.set(effectiveFg.process, monoNow);
        this.activePreWarn = {
          process: effectiveFg.process,
          endsAtMonoMs: monoNow + warnSecs * 1000,
        };
      }
      const leftMs = this.activePreWarn.endsAtMonoMs - monoNow;
      if (leftMs > 0) {
        this.hideShield();
        if (this.warningReady) {
          this.presentWarning({
            kind: 'warning',
            targetName: displayTarget,
            secondsLeft: Math.ceil(leftMs / 1000),
            detail: isCurfew ? '夜间宵禁中，切回或倒计时后温和遮罩' : '切回工作窗口即可取消，倒计时后温和遮罩',
          });
        }
        return;
      }
      this.recentBlockedByProc.set(effectiveFg.process, monoNow);
    }
    this.lastAllowedQuotaProcess = '';

    // Raise SHIELD or CURFEW
    this.activePreWarn = null;
    this.hideWarning();
    this.lastBlockedForeground = effectiveFg;
    this.lastLockedHwnd = effectiveFg.hwnd;

    const rawRect = effectiveFg.rect;
    const scr = this.getScreen();
    const dipRect = scr.screenToDipRect(null, {
      x: rawRect.x,
      y: rawRect.y,
      width: Math.max(100, rawRect.width),
      height: Math.max(100, rawRect.height),
    });

    const display = scr.getDisplayMatching(dipRect);
    const targetBounds = computeShieldBounds({
      verdict: evalRes.verdict,
      windowRect: dipRect,
      workArea: display.workArea,
    });

    const graceRemaining = Math.max(0, snap.policy.gracePerDay - snap.policy.graceUsedToday);
    const localGuardian = Boolean(snap.agentBrain?.localGuardian);
    const relayOnline = Boolean(
      !localGuardian && (snap.relayPresence?.agentOnline || snap.agentBrain?.relayOnline),
    );
    const discipline = snap.discipline;
    const localGuardianOnline = Boolean(discipline && !discipline.offline);
    const agentOnline = localGuardian ? localGuardianOnline : relayOnline;
    const lastAgentSeenAt = localGuardian
      ? (discipline?.at || 0)
      : (snap.relayPresence?.lastAgentSeenAt || snap.agentBrain?.lastAgentSeenAt || 0);
    const agentStatusText =
      localGuardian
        ? (localGuardianOnline
            ? '外部助手在线 · 应急通道可用'
            : discipline
              ? '外部助手离线 · 应急通道可用'
              : '等待外部助手心跳 · 应急通道可用')
        : snap.relayPresence?.agentActivity ||
          (snap.relayPresence?.agentTyping
            ? '正在输入…'
            : relayOnline
              ? '外部助手在线'
              : !this.sync.serverOnline
                ? '服务端离线 · 仅自律模式'
                : '外部助手离线 · 仅自律模式');
    const chatTarget = activeHost ? `${effectiveFg.process} (${activeHost})` : effectiveFg.process;
    const usage = buildUsageSummary(snap.policy, {
      activeGrant: snap.activeGrant,
      bonusGrant: snap.bonusGrant || null,
      tempGrants: snap.tempGrants || [],
      emergencyActive: runtimeCtx.emergencyActive,
      graceActive: runtimeCtx.graceActive,
      curfewPass: runtimeCtx.curfewPass,
      focusGroupId: evalRes.groupId,
      policyDigest: snap.signedPolicy?.digest,
    });
    const newlyPresented = this.presentShield(targetBounds, {
      verdict: evalRes.verdict,
      targetName: chatTarget,
      processName: effectiveFg.process,
      headline: evalRes.headline,
      reason: evalRes.reason,
      matchedRule: evalRes.matchedRule,
      agentName: snap.agentName || snap.policy.agentName,
      agentMessage: snap.policy.message,
      agentOnline,
      agentStatusText,
      agentOfflineSinceMs: !agentOnline && lastAgentSeenAt > 0 ? lastAgentSeenAt : undefined,
      serverOnline: this.sync.serverOnline,
      emergencyPhase: snap.emergency?.phase || 'idle',
      emergencyWaitEndsAt: snap.emergency?.waitEndsAt || 0,
      disciplineOffline: snap.discipline?.offline,
      localGuardian: snap.agentBrain?.localGuardian,
      graceRemaining,
      graceMinutes: snap.policy.graceMinutes,
      curfewEnd: snap.policy.curfew.end,
      usage,
    });
    if (newlyPresented) {
      this.sync.recordBlockedAttempt(`app:${effectiveFg.process}`);
    }
  }

  private onSecondTick(): void {
    // Monotonic elapsed seconds (immune to system wall-clock rollback!)
    const nowNs = process.hrtime.bigint();
    const elapsedSec = Math.max(1, Math.min(5, Math.round(Number(nowNs - this.lastTickMonoNs) / 1e9)));
    this.lastTickMonoNs = nowNs;

    if (this.nowMonoMs() - this.lastSampleMs > DesktopEnforcer.SAMPLE_TIMEOUT_MS) {
      this.lastForeground = null;
      this.tabSample = null;
      if (this.watcherReady) {
        this.watcherReady = false;
        this.onWatcherStateChange?.();
      }
    }
    if (this.graceEndsAtMonoMs <= this.nowMonoMs()) this.graceEndsAtMonoMs = 0;
    // Re-evaluate even without network events (curfew, midnight, grace and warning boundaries).
    this.evaluateCurrent();
    this.refreshBackground();
    const fg = this.lastForeground;
    const result = this.lastEvaluation;
    if (!fg || fg.pid === process.pid || result?.verdict !== 'ALLOW') return;
    if (result.matchedRule.startsWith('temp_grant:')) {
      this.sync.observeTemporaryGrant(result.matchedRule.slice('temp_grant:'.length), elapsedSec);
    }
    if (!result.chargesQuota) return;
    const remSec = Math.ceil((result.remainingMinutes ?? 0) * 60);
    let seconds = Math.min(elapsedSec, remSec);
    if (result.groupId && !result.chargeGrantId) {
      const group = this.sync.getSnapshot()?.policy.appGroups.find(g => g.id === result.groupId);
      if (group && group.minutes > group.usedMinutes) {
        seconds = Math.min(seconds, Math.ceil((group.minutes - group.usedMinutes) * 60));
      }
    } else if (!result.groupId && !result.chargeGrantId) {
      const policy = this.sync.getSnapshot()?.policy;
      if (policy && policy.dailyLimitMinutes > policy.legacyUsedMinutes) {
        seconds = Math.min(seconds, Math.ceil((policy.dailyLimitMinutes - policy.legacyUsedMinutes) * 60));
      }
    }
    this.sync.recordQuotaSeconds(result.groupId, seconds, result.chargeGrantId);
    if (remSec <= seconds) this.evaluateCurrent();
  }

  public async handleShieldAction(
    action: 'return' | 'negotiate' | 'grace' | 'emergency' | 'report',
    targetName?: string,
    recordKey?: string,
  ): Promise<void> {
    if (action === 'return') {
      const lockedHwnd = this.dismissBlockedTarget();
      if (lockedHwnd) {
        if (this.lastAllowedHwnd && this.lastAllowedHwnd !== lockedHwnd) {
          this.sendWatcherCommand({ cmd: 'focus', hwnd: this.lastAllowedHwnd });
        } else {
          const main = this.getMainWindow();
          if (main && !main.isDestroyed()) {
            if (main.isMinimized()) main.restore();
            main.show();
            focusMainWindow(main);
          }
        }
      }
      return;
    }

    if (action === 'negotiate') {
      const targetApp = this.lastBlockedForeground?.process || this.lastForeground?.process;
      const rawTarget =
        targetName || this.lastBlockedForeground?.process || this.lastForeground?.process || '这个应用';
      this.dismissBlockedTarget(this.lastForeground?.process);
      if (this.sync.getSnapshot()?.agentBrain?.localGuardian) {
        this.onOpenNegotiate('', targetApp, recordKey);
        return;
      }
      const target = this.sync.isPrivacyMode()
        ? rawTarget.includes('(')
          ? rawTarget.replace(/\(([^)]+)\)/, (_m, host) => `(${extractRegistrableHost(host) || host})`)
          : rawTarget
        : rawTarget;
      this.onOpenNegotiate(`我想临时打开 ${target} 用 15 分钟，办完事就回到专注`, targetApp);
      return;
    }

    if (action === 'grace') {
      const res = await this.sync.requestGrace();
      if (res.granted && res.graceEndsAt) {
        this.activateGrace(res.graceEndsAt);
      } else {
        this.evaluateCurrent();
      }
      return;
    }

    if (action === 'emergency') {
      this.dismissBlockedTarget(this.lastForeground?.process);
      this.onOpenEmergency();
      return;
    }

    if (action === 'report') {
      const targetApp = this.lastBlockedForeground?.process || this.lastForeground?.process;
      if (this.sync.getSnapshot()?.agentBrain?.localGuardian) {
        this.dismissBlockedTarget(this.lastForeground?.process);
        this.onOpenNegotiate('', targetApp);
        return;
      }
      const clean = String(targetName || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 120);
      const msg = clean ? `【已完成】${clean}` : '【已完成】当前任务已完成';
      try {
        await this.sync.sendChat(msg);
        this.dismissBlockedTarget(this.lastForeground?.process);
        this.onOpenNegotiate('');
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err || '汇报发送失败');
        console.error('[vigil:enforcer] shield report sendChat failed:', detail);
        this.sync.lastError = detail;
        this.sync.emit('status-changed');
        this.dismissBlockedTarget(this.lastForeground?.process);
        this.onOpenNegotiate(msg);
        throw err instanceof Error ? err : new Error(detail);
      }
      return;
    }
  }

  public stop(): void {
    this.watcherGeneration += 1;
    if (this.respawnTimer) {
      clearTimeout(this.respawnTimer);
      this.respawnTimer = null;
    }
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.shieldWindow && !this.shieldWindow.isDestroyed?.()) {
      this.shieldWindow.destroy?.();
    }
    this.shieldWindow = null;
    if (this.warningWindow && !this.warningWindow.isDestroyed?.()) {
      this.warningWindow.destroy?.();
    }
    this.stopWarningTracking();
    this.warningWindow = null;
    this.cleanupWatcherHandles();
  }
}

declare global {
  namespace Electron {
    interface App {
      isQuitting?: boolean;
    }
  }
}
