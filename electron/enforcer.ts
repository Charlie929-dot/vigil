import type { BrowserWindow } from 'electron';
import { collectMaskTargets, type Layer } from './backgroundShield';
import { focusMainWindow } from './windowActivation';
import {
  buildUsageSummary,
  computeShieldBounds,
  evaluatePolicyDesktop,
  normalizeProcessName,
  PROTECTED_SYSTEM_PROCS,
  runtimePolicyInput,
  type PolicyEvaluation,
  type ScreenRect,
} from './policyEval';
import { extractRegistrableHost } from './privacy';
import type {
  ForegroundWindowInfo,
  ShieldOverlayPayload,
  VisibleWindowInfo,
  WarningBannerPayload,
} from './sharedTypes';
import type { SyncEngine } from './sync';
import {
  computeWarningBounds,
  estimateWarningRestWidth,
  isValidWarningEdge,
  OverlayWindowsController,
  type EnforcerScreenLike,
  type WarningEdge,
  type WarningResizeRequest,
} from './overlayWindows';
import { getTrayAssistantStatus, getTrayQuitPolicy, type TrayQuitPolicy } from './trayQuitPolicy';
import { WatcherProcess } from './watcherProcess';

export {
  computeWarningBounds,
  estimateWarningRestWidth,
  getTrayAssistantStatus,
  getTrayQuitPolicy,
  isValidWarningEdge,
  type EnforcerScreenLike,
  type TrayQuitPolicy,
  type WarningEdge,
  type WarningResizeRequest,
};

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

export class DesktopEnforcer {
  private static readonly SAMPLE_TIMEOUT_MS = WatcherProcess.SAMPLE_TIMEOUT_MS;

  private readonly sync: SyncEngine;
  private readonly getMainWindow: () => BrowserWindow | null;
  private readonly onOpenNegotiate: (prefill: string, targetApp?: string, recordKey?: string) => void;
  private readonly onOpenEmergency: () => void;
  private readonly isBrowserConnected: (browser: string) => boolean;
  private readonly getGoalExpectationAllowances?: () => { apps: string[]; domains: string[] } | null;
  private readonly onWatcherStateChange?: () => void;
  private readonly onHostObserved?: (host: string) => void;
  private readonly onProcessObserved?: (processName: string) => void;

  private readonly watcherProcess: WatcherProcess;
  private readonly overlays: OverlayWindowsController;

  private lastObservedHost = '';
  private lastObservedProcess = '';
  private lastMaskKey = '';

  public lastForeground: ForegroundWindowInfo | null = null;
  private lastBlockedForeground: ForegroundWindowInfo | null = null;
  private lastAllowedHwnd = 0;
  private lastAllowedQuotaProcess = '';
  private lastLockedHwnd = 0;
  private lastEvaluation: PolicyEvaluation | null = null;
  private graceEndsAtMonoMs = 0;
  private tickTimer: NodeJS.Timeout | null = null;
  private tabSample: { hwnd: number; title: string; host: string; at: number } | null = null;
  private lastTickMonoNs = process.hrtime.bigint();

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
    this.getMainWindow = opts.getMainWindow;
    this.onOpenNegotiate = opts.onOpenNegotiate;
    this.onOpenEmergency = opts.onOpenEmergency;
    this.isBrowserConnected = opts.isBrowserConnected ?? (() => false);
    this.getGoalExpectationAllowances = opts.getGoalExpectationAllowances;
    this.onWatcherStateChange = opts.onWatcherStateChange;
    this.onHostObserved = opts.onHostObserved;
    this.onProcessObserved = opts.onProcessObserved;

    this.overlays = new OverlayWindowsController({
      preloadPath: opts.preloadPath,
      loadWindowRoute: opts.loadWindowRoute,
      onReady: () => this.evaluateCurrent(),
      screenApi: opts.screenApi,
    });

    this.watcherProcess = new WatcherProcess({
      nowMonoMs: () => this.nowMonoMs(),
      onForeground: (fg) => {
        if (fg.hwnd !== this.lastForeground?.hwnd || fg.title !== this.lastForeground?.title) {
          this.tabSample = null;
        }
        this.lastForeground = fg;
        this.emitObservedHost(fg.host);
        this.emitObservedProcess(fg.process);
        this.evaluateCurrent();
        this.refreshBackground();
      },
      onLayout: () => {
        this.refreshBackground();
      },
      onDown: () => {
        this.lastForeground = null;
        this.tabSample = null;
        this.lastMaskKey = '';
        this.evaluateCurrent();
      },
      onStateChange: () => {
        this.onWatcherStateChange?.();
      },
      onCrash: () => {
        this.sync.recordLocalComponentCrash?.();
      },
      onRecovered: () => {
        this.sync.recordLocalComponentRecovered?.();
      },
    });

    this.sync.on('snapshot-updated', () => {
      this.evaluateCurrent();
      this.refreshBackground();
    });
  }

  public get watcherReady(): boolean {
    return this.watcherProcess.ready;
  }

  public set watcherReady(value: boolean) {
    this.watcherProcess.ready = value;
  }

  private get layers(): Layer[] {
    return this.watcherProcess.layers;
  }

  private set layers(value: Layer[]) {
    this.watcherProcess.layers = value;
  }

  private get layoutAt(): number {
    return this.watcherProcess.layoutAt;
  }

  private set layoutAt(value: number) {
    this.watcherProcess.layoutAt = value;
  }

  protected get lastSampleMs(): number {
    return this.watcherProcess.lastSampleMs;
  }

  protected set lastSampleMs(value: number) {
    this.watcherProcess.lastSampleMs = value;
  }

  protected get shieldWindow(): BrowserWindow | null {
    return this.overlays.shieldWindow;
  }

  protected set shieldWindow(win: BrowserWindow | null) {
    this.overlays.shieldWindow = win;
  }

  protected get shieldReady(): boolean {
    return this.overlays.shieldReady;
  }

  protected set shieldReady(value: boolean) {
    this.overlays.shieldReady = value;
  }

  protected get warningWindow(): BrowserWindow | null {
    return this.overlays.warningWindow;
  }

  protected set warningWindow(win: BrowserWindow | null) {
    this.overlays.warningWindow = win;
  }

  protected get warningReady(): boolean {
    return this.overlays.warningReady;
  }

  protected set warningReady(value: boolean) {
    this.overlays.warningReady = value;
  }

  private createOverlayWindow(kind: 'shield' | 'warning'): void {
    this.overlays.ensureWindow(kind);
  }

  private nowMonoMs(): number {
    return Number(process.hrtime.bigint() / 1_000_000n);
  }

  public hasWatcherBinary(): boolean {
    return this.watcherProcess.hasBinary();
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
    if (!this.isShieldActive() || this.overlays.getShieldWebContentsId() !== sender ||
        !this.sync.getSnapshot()?.agentBrain?.localGuardian) return '';
    return this.overlays.getLastShieldProcess();
  }

  public isOverlaySender(webContentsId: number): boolean {
    return this.overlays.isOverlaySender(webContentsId);
  }

  public isWarningSender(webContentsId: number): boolean {
    return this.overlays.isWarningSender(webContentsId);
  }

  public isShieldActive(): boolean {
    return this.overlays.isShieldActive();
  }

  public restartWatcher(): boolean {
    this.lastForeground = null;
    this.tabSample = null;
    this.lastMaskKey = '';
    return this.watcherProcess.restart();
  }

  public start(): void {
    if (this.tickTimer) return;
    this.watcherProcess.start();
    this.lastTickMonoNs = process.hrtime.bigint();
    this.tickTimer = setInterval(() => this.onSecondTick(), 1000);
  }

  private sendWatcherCommand(obj: unknown): boolean {
    return this.watcherProcess.sendCommand(obj);
  }

  public async listVisibleWindows(): Promise<VisibleWindowInfo[]> {
    return this.watcherProcess.listVisibleWindows();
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
    this.overlays.hideShield();
  }

  private hideWarning(): void {
    this.overlays.hideWarning();
  }

  private presentShield(bounds: ScreenRect, payload: ShieldOverlayPayload): boolean {
    this.createOverlayWindow('shield');
    return this.overlays.presentShield(bounds, payload, false);
  }

  private presentWarning(payload: WarningBannerPayload): void {
    this.createOverlayWindow('warning');
    this.overlays.presentWarning(payload, this.lastForeground?.rect, false);
  }

  public resizeWarning(dims: WarningResizeRequest): ScreenRect | null {
    return this.overlays.resizeWarning(dims, this.lastForeground?.rect);
  }

  public setDnd(enabled: boolean): void {
    this.overlays.setDnd(enabled);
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
      this.nowMonoMs() - this.layoutAt <= DesktopEnforcer.SAMPLE_TIMEOUT_MS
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
      const shieldHwnd = this.overlays.getShieldHwnd();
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
      const wasShielding = this.isShieldActive();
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
      this.isShieldActive() && this.lastBlockedForeground?.process === effectiveFg.process,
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
      if (!this.overlays.hasShieldWindow()) this.createOverlayWindow('shield');
      if (!this.overlays.isWarningReady()) {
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
        if (this.overlays.isWarningReady()) {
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
    const scr = this.overlays.getScreen();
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

    if (this.watcherProcess.markStaleIfTimedOut(this.nowMonoMs())) {
      this.lastForeground = null;
      this.tabSample = null;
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
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    this.overlays.destroyAll();
    this.lastForeground = null;
    this.tabSample = null;
    this.lastMaskKey = '';
    this.watcherProcess.stop();
  }
}

declare global {
  namespace Electron {
    interface App {
      isQuitting?: boolean;
    }
  }
}
