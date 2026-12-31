import { updateSimulatedGoalCredential } from './devSimCredentials';
import { pairingPermissions, goalPermissionChange, rulePermissionChange, previewUpgradePrompt } from './companionView';
import { guardianStatus } from '../../server/status';
import { VIGIL_VERSION } from '../../server/version.mjs';
import { CATALOG_REVISION, evaluateAdapterVersion } from '../../server/assistant-discovery.mjs';
import {
  DEFAULT_BROWSER_BRIDGE_PORT,
  GUARDIAN_DAILY_UNLIMITED,
  GUARDIAN_TEMP_MAX_MINUTES,
} from '../../server/limits.js';
export type DemoAdapterVersionMode = 'matched' | 'version_outdated' | 'catalog_mismatch' | 'server_outdated' | 'unknown';
import type {
  AgentBrainInfo,
  AppChangeEvent,
  CompanionStatus,
  DesktopRuntimeStatus,
  DetectedAppInfo,
  FocusExpectationRequest,
  FocusPresenceEvent,
  FocusPresenceSnapshot,
  GuardianMessage,
  GuardianOverview,
  LocalGuardianConfig,
  RuntimeHealthStatus,
  TempGrant,
  VerifiedServerSnapshot,
  VisibleWindowInfo,
} from '../types';
import { createClientMessageId } from './chatHelpers';
import type { VigilClient } from './client';
import { devDesktopBridge } from './devDesktopBridge';
import { ruleChanges } from './ruleChanges';
import { inTour } from './tourFrame';
import {
  clone, code6, defaultCompanion, isRecord, mergeSnapshot, parseAppChanges, parseCompanionPatch,
  parseDeskPatch, parseInstalledApps, parseRuntimePatch, parseSnapshotPatch, parseTasks,
  parseWindows, recomputeStats, RUNTIME_BOOL_KEYS, type DevSimInjection, type DevSnapshotPatch,
  type SimCompanion,
} from './devSimSchema';
import {
  buildPresetInjection, countTasks, defaultDesk, DEFAULT_INSTALLED_APPS,
  DEFAULT_LOCAL_GUARDIAN, DEFAULT_RUNTIME_OVERRIDES, DEFAULT_WINDOWS, type DevPresetId, type SimDesk,
} from './devSimPresets';
import {
  hasFocusExpectationTargets, SimulatedFocusMonitor, type SimulatedForeground,
} from './simulatedFocus';
import {
  GLOBAL_EMERGENCY_TARGET,
  PROTECTED_SYSTEM_PROCS,
  RECOGNIZED_BROWSERS,
  evaluatePolicy,
  extractHostname,
  normalizeProcessName,
} from './policy';
import { sanitizeFocusExpectation } from './focusExpectation';
import { resolveGoalExpectationAllowances } from './goalExpectationAllowances';

export { DEV_PRESETS, buildPresetInjection, DEV_PRESET_EXPECTATION_GOAL_ID } from './devSimPresets';
export type { DevPresetId } from './devSimPresets';
export type { DevSimInjection, DevSnapshotPatch, SimCompanion } from './devSimSchema';
export { mergeSnapshot as _mergeSnapshotForTest } from './devSimSchema';

const STORAGE_KEY = 'vigil-dev-desktop-sim-v1';
const DEV_BRIDGE_TOKEN = 'VIGIL-DEV-SIM-TOKEN-NOT-A-CREDENTIAL';

interface PersistedSim {
  runtimeOverrides?: Partial<DesktopRuntimeStatus>;
  windows?: VisibleWindowInfo[];
  installedApps?: DetectedAppInfo[];
  appChanges?: AppChangeEvent[];
  companion?: SimCompanion;
  desk?: GuardianOverview;
  localGuardian?: LocalGuardianConfig;
}

export interface DevSimController {
  base: VigilClient;
  getRuntimeStatus(): Promise<DesktopRuntimeStatus>;
  getSnapshot(): Promise<VerifiedServerSnapshot | null>;
  replaceSnapshot(snapshot: VerifiedServerSnapshot): VerifiedServerSnapshot;
}


export class DevSimStore {
  private runtimeOverrides: Partial<DesktopRuntimeStatus> = { ...DEFAULT_RUNTIME_OVERRIDES };
  private windows: VisibleWindowInfo[] = clone(DEFAULT_WINDOWS);
  private installedApps: DetectedAppInfo[] = clone(DEFAULT_INSTALLED_APPS);
  private appChanges: AppChangeEvent[] = [];
  private companion: SimCompanion = defaultCompanion();
  private desk: SimDesk = defaultDesk();
  private localGuardian: LocalGuardianConfig = clone(DEFAULT_LOCAL_GUARDIAN);
  private controller: DevSimController | null = null;
  private revision = 0;
  private listeners = new Set<() => void>();
  private runtimeListeners = new Set<() => void>();
  private appChangeListeners = new Set<(events: AppChangeEvent[]) => void>();
  private simulatedForeground: Required<SimulatedForeground> = { process: 'code', host: null, self: false };
  private focusListeners = new Set<(event: FocusPresenceEvent) => void>();
  private focusRegistered = false;
  private registeredGoalIds: string[] = [];
  private focusInterval: number | null = null;
  private basePrivacyMode = false;
  private resetEpoch = 0;
  private focusMonitor: SimulatedFocusMonitor;
  private latestSnapshot: VerifiedServerSnapshot | null = null;
  private readonly now: () => number;

  constructor(options?: { now?: () => number }) {
    this.now = options?.now ?? Date.now;
    this.focusMonitor = this.createFocusMonitor();
    this.load();
  }

  getResetEpoch = (): number => this.resetEpoch;

  setBasePrivacyMode(privacy: boolean): void {
    this.basePrivacyMode = Boolean(privacy);
  }

  getEffectivePrivacyMode(): boolean {
    const override = this.runtimeOverrides.privacyMode;
    return typeof override === 'boolean' ? override : this.basePrivacyMode;
  }

  async refreshBasePrivacy(base: VigilClient): Promise<void> {
    if (typeof base?.getPrivacyMode !== 'function') return;
    try {
      const enabled = await base.getPrivacyMode();
      if (this.controller?.base === base) this.basePrivacyMode = Boolean(enabled);
    } catch {
      // Keep the last known base privacy flag when the base client cannot answer.
    }
  }

  setLatestSnapshot(snapshot: VerifiedServerSnapshot | null): void {
    this.latestSnapshot = snapshot;
  }

  private createFocusMonitor(): SimulatedFocusMonitor {
    return new SimulatedFocusMonitor({
      readForeground: () => ({
        // Runtime overrides are read at sample time so the injection panel toggles take effect.
        watcherReady: this.runtimeOverrides.watcherReady === true,
        process: this.simulatedForeground.process,
        host: this.simulatedForeground.host,
        self: this.simulatedForeground.self,
      }),
      isPrivacy: () => this.getEffectivePrivacyMode(),
      classify: (input) => {
        const proc = normalizeProcessName(input.process);
        if (!input.watcherReady || !proc || proc === 'unknown') return { kind: 'unavailable' };
        if (input.self || PROTECTED_SYSTEM_PROCS.has(proc)) return { kind: 'neutral' };
        const snapshot = this.latestSnapshot;
        if (!snapshot || !snapshot.onboardingDone || !snapshot.policy) return { kind: 'unavailable' };
        const nowMs = this.now();
        const date = new Date(nowMs);
        const emergencyActive = Boolean(
          snapshot.emergency
          && snapshot.emergency.releaseEndsAt > nowMs
          && (snapshot.emergency.phase === 'approved' || snapshot.emergency.phase === 'auto_released'),
        );
        const host = typeof input.host === 'string' ? extractHostname(input.host) : null;
        const resolved = resolveGoalExpectationAllowances(snapshot, this.registeredGoalIds);
        if (resolved.tooLarge) return { kind: 'unavailable' };
        const { verdict } = evaluatePolicy(snapshot.policy, {
          minuteOfDay: date.getHours() * 60 + date.getMinutes(),
          dayOfWeek: date.getDay(),
          nowMs,
          curfewPass: Boolean(snapshot.curfewPassActive && (snapshot.curfewPassUntil || 0) > nowMs),
          emergencyActive,
          emergencyTarget: emergencyActive
            ? (snapshot.emergency.selfGranted ? snapshot.emergency.target : GLOBAL_EMERGENCY_TARGET)
            : undefined,
          graceActive: false,
          activeGrant: snapshot.activeGrant,
          bonusGrant: snapshot.bonusGrant ?? null,
          tempGrants: snapshot.tempGrants ?? [],
          ...(resolved.active
            ? { goalExpectationAllowances: { apps: resolved.apps, domains: resolved.domains } }
            : {}),
          processName: proc,
          url: host ?? undefined,
          browserConnected: true,
        });
        if (verdict === 'ALLOW') return { kind: 'match' };
        if (RECOGNIZED_BROWSERS.has(proc)) {
          return { kind: 'offTarget', reason: host ? 'browser' : 'browser-unknown' };
        }
        return { kind: 'offTarget', reason: 'app' };
      },
      onChange: (events) => {
        for (const event of events) {
          for (const listener of this.focusListeners) listener(event);
        }
      },
      now: () => this.now(),
    });
  }

  private stopFocusTicker(): void {
    if (this.focusInterval === null) return;
    if (typeof window !== 'undefined') window.clearInterval(this.focusInterval);
    this.focusInterval = null;
  }

  private syncFocusTicker(): void {
    const shouldRun = this.focusRegistered
      && this.focusListeners.size > 0
      && typeof window !== 'undefined'
      && typeof window.setInterval === 'function';
    if (!shouldRun) {
      this.stopFocusTicker();
      return;
    }
    if (this.focusInterval === null) {
      this.focusInterval = window.setInterval(() => this.tickFocus(), 1000);
    }
  }

  private hostListeners = new Set<(host: string) => void>();

  onVisitedHost(listener: (host: string) => void) {
    if (!(this.runtimeOverrides.privacyMode ?? this.basePrivacyMode)) {
      for (const host of ['docs.python.org', 'github.com', 'bilibili.com', 'chatgpt.com']) listener(host);
    }
    this.hostListeners.add(listener);
    return () => { this.hostListeners.delete(listener); };
  }

  setSimulatedForeground(next: SimulatedForeground, at?: number): void {
    this.simulatedForeground = {
      process: typeof next?.process === 'string' ? next.process : '',
      host: typeof next?.host === 'string' ? next.host : null,
      self: Boolean(next?.self),
    };
    if (this.simulatedForeground.host && !this.runtimeOverrides.privacyMode && !this.basePrivacyMode) {
      for (const listener of this.hostListeners) listener(this.simulatedForeground.host);
    }
    this.focusMonitor.tick(at ?? this.now());
    this.notifyRuntime();
  }

  setSimulatedSystemPaused(paused: boolean, at?: number): void {
    this.focusMonitor.setSystemPaused(Boolean(paused), at ?? this.now());
  }

  setFocusExpectation(input: FocusExpectationRequest | null, at?: number): FocusPresenceSnapshot {
    const sanitized = sanitizeFocusExpectation(input);
    this.registeredGoalIds = sanitized?.goalIds ?? [];
    const snapshot = this.focusMonitor.setExpectation(sanitized, at ?? this.now());
    this.focusRegistered = hasFocusExpectationTargets(sanitized);
    this.syncFocusTicker();
    return snapshot;
  }

  tickFocus(at?: number): void {
    this.focusMonitor.tick(at ?? this.now());
  }

  getFocusState(at?: number): FocusPresenceSnapshot {
    return this.focusMonitor.getState(at ?? this.now());
  }

  onFocusEvent(listener: (event: FocusPresenceEvent) => void): () => void {
    const wasEmpty = this.focusListeners.size === 0;
    this.focusListeners.add(listener);
    if (wasEmpty && this.focusRegistered) {
      // Catch up on time elapsed while nobody was subscribed, then resume the ticker.
      this.focusMonitor.tick(this.now());
    }
    this.syncFocusTicker();
    return () => {
      if (!this.focusListeners.delete(listener)) return;
      if (this.focusListeners.size === 0) this.stopFocusTicker();
    };
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getRevision = (): number => this.revision;

  private touch(): void {
    this.revision++;
    this.save();
    for (const listener of this.listeners) listener();
  }

  attach(controller: DevSimController): void {
    this.controller = controller;
    void this.refreshBasePrivacy(controller.base);
    void this.currentSnapshot().catch(() => {});
    this.revision++;
    for (const listener of this.listeners) listener();
  }

  private requireController(): DevSimController {
    if (!this.controller) throw new Error('演示模拟器尚未连接当前页面，请稍后重试');
    return this.controller;
  }

  onRuntimeChange(listener: () => void): () => void {
    this.runtimeListeners.add(listener);
    return () => this.runtimeListeners.delete(listener);
  }

  private notifyRuntime(): void {
    for (const listener of this.runtimeListeners) listener();
  }

  mergeRuntime(runtime: DesktopRuntimeStatus): DesktopRuntimeStatus {
    // The base runtime owns persisted privacy mode; remember it so clearing overrides does not unmask names.
    if (typeof runtime?.privacyMode === 'boolean') this.basePrivacyMode = runtime.privacyMode;
    const merged = { ...runtime, ...this.runtimeOverrides };
    if (merged.privacyMode) return { ...merged, usageDays: undefined };
    const usageDays: NonNullable<DesktopRuntimeStatus['usageDays']> = {};
    for (let i = 0; i < 7; i++) {
      const day = new Date(this.now());
      day.setDate(day.getDate() - i);
      usageDays[day.toLocaleDateString('sv-SE')] = this.simulatedForeground.process === 'explorer'
        ? {} : { Code: 4520 + i * 80, Chrome: 2180, WeChat: 780,
          Bilibili: this.simulatedForeground.process === 'bilibili' ? 6120 : 360 };
    }
    return { ...merged, usageDays: merged.usageDays ?? usageDays };
  }

  getRuntimeOverrides(): Partial<DesktopRuntimeStatus> {
    return { ...this.runtimeOverrides };
  }

  setRuntimeOverrides(next: Partial<DesktopRuntimeStatus>): void {
    this.runtimeOverrides = { ...next };
    this.touch();
    this.notifyRuntime();
  }

  patchRuntime(patch: Record<string, unknown>): void {
    const next = { ...this.runtimeOverrides } as Record<string, unknown>;
    for (const [key, value] of Object.entries(patch)) {
      if (value === null || value === undefined) delete next[key];
      else next[key] = value;
    }
    this.runtimeOverrides = next as Partial<DesktopRuntimeStatus>;
    this.touch();
    this.notifyRuntime();
  }

  resetRuntime(): void {
    this.runtimeOverrides = { ...DEFAULT_RUNTIME_OVERRIDES };
    this.touch();
    this.notifyRuntime();
  }

  async currentRuntime(): Promise<DesktopRuntimeStatus> {
    return this.requireController().getRuntimeStatus();
  }

  async currentSnapshot(): Promise<VerifiedServerSnapshot | null> {
    const snapshot = await this.requireController().getSnapshot();
    if (snapshot) this.latestSnapshot = snapshot;
    return snapshot;
  }

  getWindows(): VisibleWindowInfo[] {
    return clone(this.windows);
  }

  getInstalledApps(): DetectedAppInfo[] {
    return clone(this.installedApps);
  }

  getAppChanges(): AppChangeEvent[] {
    return clone(this.appChanges);
  }

  getBridgeToken(): string {
    return DEV_BRIDGE_TOKEN;
  }

  getDeskSnapshot(): GuardianOverview {
    return this.deskView();
  }

  getCompanionSnapshot(): CompanionStatus {
    return this.companionView();
  }

  private deskView(): GuardianOverview {
    const partners = this.companion.active.filter((peer) => peer.rules).map((peer) => ({ id: peer.id, name: peer.name }));
    const unlimited = this.desk.data.unlimited === true || this.desk.data.daily === GUARDIAN_DAILY_UNLIMITED;
    return {
      ...clone(this.desk.data),
      unlimited,
      maxMinutes: GUARDIAN_TEMP_MAX_MINUTES,
      remaining: unlimited ? GUARDIAN_TEMP_MAX_MINUTES : this.desk.data.remaining,
      rulePartners: partners,
    };
  }

  private devices: VerifiedServerSnapshot['devices'] = [];

  injectDevices() {
    const previous = this.devices;
    const now = this.now();
    this.devices = ['Windows Desktop', 'Travel Laptop'].map((name, index) => ({
      id: 'dev-device-' + index, name, platform: 'win32', pairedAt: now - (index + 1) * 86400000,
      lastSeenAt: now - (index ? 7200000 : 40000), activeUrl: '', activeProcess: index ? '' : 'code.exe',
      extensionConnected: !index, desktopWatcherReady: !index,
    }));
    this.touch();
    return () => { this.devices = previous; this.touch(); };
  }

  listDevices() { return clone(this.devices); }

  changeDevice(id: string, revoke: boolean) {
    const device = this.devices.find(row => row.id === id);
    if (!device) throw Error('设备不存在或已撤销');
    if (revoke) this.devices = this.devices.filter(row => row.id !== id);
    else device.lastSeenAt = this.now();
    this.touch();
    return { ok: true, devices: this.listDevices() };
  }

  private presence: 'online' | 'offline_5m' | 'never_seen' = 'online';
  private adapterVersionMode: DemoAdapterVersionMode = 'matched';

  getPresence() { return this.presence; }

  setPresence(value: typeof this.presence) {
    this.presence = value;
    this.patchRuntime({ agentOnline: value === 'online' });
  }

  getAdapterVersionMode(): DemoAdapterVersionMode { return this.adapterVersionMode; }

  setAdapterVersionMode(mode: DemoAdapterVersionMode) {
    this.adapterVersionMode = mode;
    this.touch();
  }

  private simulatedAdapterReport() {
    switch (this.adapterVersionMode) {
      case 'version_outdated':
        return { adapterVersion: '2.10.0', catalogRevision: '2.10.0/0000cafe' };
      case 'catalog_mismatch':
        return { adapterVersion: VIGIL_VERSION, catalogRevision: `${VIGIL_VERSION}/0000cafe` };
      case 'server_outdated':
        return { adapterVersion: '99.0.0', catalogRevision: '99.0.0/0000cafe' };
      case 'unknown':
        return {};
      case 'matched':
      default:
        return { adapterVersion: VIGIL_VERSION, catalogRevision: CATALOG_REVISION };
    }
  }

  canWriteGoals(id: string) {
    return this.presence === 'online' && this.companion.enabled &&
      this.companion.active.some(peer => peer.id === id && peer.goalScope === 'all' && peer.goals);
  }

  addStudyPeer() {
    if (!this.companion.active.some(peer => peer.id === 'study')) {
      this.companion.active.push({
        id: 'study', name: '学习助手', goals: true, goalScope: 'all', reportedRoute: 'loopback',
      });
      this.touch();
    }
    return this.manageCompanions({ action: 'list' });
  }

  async setGoalCredential(id: string, clear: boolean) {
    const snapshot = await this.requireController().getSnapshot();
    if (!snapshot) throw Error('请先完成引导');
    const goalExpectationCredentials = updateSimulatedGoalCredential(
      snapshot.goalExpectationCredentials ?? [], id, clear ? [] : ['code'], clear ? [] : ['mooc.example'],
    );
    await this.applySnapshotPatch({ goalExpectationCredentials });
    return goalExpectationCredentials;
  }

  private companionView(): CompanionStatus {
    const now = Date.now();
    const versionEval = evaluateAdapterVersion(this.simulatedAdapterReport());
    const versionFields: Pick<
      CompanionStatus['active'][number],
      'upgradeAvailable' | 'adapterStatus' | 'adapterVersion' | 'catalogRevision' | 'adapterUpgrade'
    > = {
      ...(versionEval.upgradeAvailable !== undefined ? { upgradeAvailable: versionEval.upgradeAvailable } : {}),
      ...(versionEval.status !== 'unknown'
        ? { adapterStatus: versionEval.status as CompanionStatus['active'][number]['adapterStatus'] }
        : {}),
      ...(versionEval.adapterVersion ? { adapterVersion: versionEval.adapterVersion } : {}),
      ...(versionEval.catalogRevision ? { catalogRevision: versionEval.catalogRevision } : {}),
      ...(versionEval.notice
        ? { adapterUpgrade: versionEval.notice as CompanionStatus['active'][number]['adapterUpgrade'] }
        : {}),
    };
    const status: CompanionStatus = {
      enabled: this.companion.enabled,
      serverVersion: VIGIL_VERSION,
      catalogRevision: CATALOG_REVISION,
      localUrl: this.companion.localUrl,
      relay: { ...this.companion.relay },
      active: clone(this.companion.active).map(peer => ({
        ...peer,
        ...versionFields,
        lastSeen: this.presence === 'online' ? now : this.presence === 'offline_5m' ? now - 300000 : undefined,
      })),
      pending: clone(this.companion.pending),
      goalPlaybook: this.companion.goalPlaybook ? { ...this.companion.goalPlaybook } : { style: 'balanced', custom: '' },
    };
    if (this.companion.remote) status.remote = this.companion.remote;
    if (this.companion.joinUntil && this.companion.joinUntil > Date.now()) status.joinUntil = this.companion.joinUntil;
    const inviteExpires = this.companion.pending
      .filter((item) => !item.reverse && item.expires > now)
      .reduce((latest, item) => Math.max(latest, item.expires), 0);
    if (inviteExpires > now) status.expires = inviteExpires;
    if (this.companion.goalBatch) status.goalBatch = clone(this.companion.goalBatch);
    return status;
  }

  private load(): void {
    try {
      if (inTour || typeof localStorage === 'undefined') return;
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as PersistedSim;
      if (!isRecord(parsed)) return;
      if (isRecord(parsed.runtimeOverrides)) {
        const merged = { ...DEFAULT_RUNTIME_OVERRIDES };
        for (const key of RUNTIME_BOOL_KEYS) {
          const value = (parsed.runtimeOverrides as Record<string, unknown>)[key];
          if (typeof value === 'boolean') (merged as Record<string, unknown>)[key] = value;
        }
        const mode = parsed.runtimeOverrides.connectionMode;
        if (mode === 'local' || mode === 'remote' || mode === 'unconfigured') {
          merged.connectionMode = mode;
        }
        this.runtimeOverrides = merged;
      }
      if (Array.isArray(parsed.windows)) this.windows = parseWindows(parsed.windows);
      if (Array.isArray(parsed.installedApps)) this.installedApps = parseInstalledApps(parsed.installedApps);
      if (Array.isArray(parsed.appChanges)) this.appChanges = parseAppChanges(parsed.appChanges, Date.now());
      if (isRecord(parsed.companion)) this.companion = { ...defaultCompanion(), ...parsed.companion };
      if (isRecord(parsed.desk)) {
        this.desk = defaultDesk();
        this.desk.data = { ...this.desk.data, ...parsed.desk };
      }
      if (isRecord(parsed.localGuardian)) this.localGuardian = { ...this.localGuardian, ...parsed.localGuardian };
    } catch {
      // Ignore corrupt development fixtures and fall back to defaults.
    }
  }

  private save(): void {
    try {
      if (inTour || typeof localStorage === 'undefined') return;
      const payload: PersistedSim = {
        runtimeOverrides: this.runtimeOverrides,
        windows: this.windows,
        installedApps: this.installedApps,
        appChanges: this.appChanges,
        companion: this.companion,
        desk: this.desk.data,
        localGuardian: this.localGuardian,
      };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // Fixtures still live in memory for the current session.
    }
  }

  private clearSimulatedCredentials(): void {
    const snapshot = this.latestSnapshot;
    if (!snapshot?.goalExpectationCredentials?.length) return;
    const next = clone(snapshot);
    next.goalExpectationCredentials = [];
    if (this.controller) {
      try {
        this.latestSnapshot = this.controller.replaceSnapshot(next);
        return;
      } catch {
        // The base preview may already be resetting; clear the in-memory copy below.
      }
    }
    this.latestSnapshot = next;
  }

  reset(): void {
    this.devices = [];
    this.presence = 'online';
    this.runtimeOverrides = { ...DEFAULT_RUNTIME_OVERRIDES };
    this.windows = clone(DEFAULT_WINDOWS);
    this.installedApps = clone(DEFAULT_INSTALLED_APPS);
    this.appChanges = [];
    this.companion = defaultCompanion();
    this.desk = defaultDesk();
    this.localGuardian = clone(DEFAULT_LOCAL_GUARDIAN);
    this.focusRegistered = false;
    this.registeredGoalIds = [];
    this.stopFocusTicker();
    this.simulatedForeground = { process: 'code', host: null, self: false };
    this.clearSimulatedCredentials();
    this.focusMonitor = this.createFocusMonitor();
    this.resetEpoch += 1;
    this.revision++;
    for (const listener of this.listeners) listener();
    try {
      if (!inTour && typeof localStorage !== 'undefined') localStorage.removeItem(STORAGE_KEY);
    } catch {
      // ignore
    }
    this.notifyRuntime();
  }

  async applySnapshotPatch(patch: DevSnapshotPatch): Promise<VerifiedServerSnapshot> {
    const controller = this.requireController();
    let snapshot = await controller.getSnapshot();
    if (snapshot) this.latestSnapshot = snapshot;
    if (!snapshot) {
      snapshot = await controller.base.connectLocalTrial();
    }
    const next = mergeSnapshot(snapshot, patch, Date.now());
    next.onboardingDone = patch.onboardingDone === false ? false : true;
    const saved = controller.replaceSnapshot(next);
    this.latestSnapshot = saved;
    return saved;
  }

  async applyInjection(input: unknown): Promise<string> {
    return this.runInjection(input, false);
  }

  async applyPreset(id: DevPresetId): Promise<string> {
    if (id === 'fresh') {
      this.reset();
      devDesktopBridge?.emitCommand({ type: 'reset-fresh' });
      return '已恢复首次使用状态';
    }
    const doc = buildPresetInjection(id, Date.now());
    const summary = await this.runInjection(doc, true);
    if (id === 'workday') this.injectDevices();
    if (id === 'assistant' || id === 'workday') {
      const snapshot = await this.requireController().getSnapshot();
      if (snapshot) this.latestSnapshot = snapshot;
      const groups = snapshot?.policy.appGroups.map((group) => (
        group.id === 'video' ? { ...group, minutes: 20 } : group
      ));
      if (groups) this.desk.patches.set('dev-rule-proposal', { appGroups: groups });
    }
    return summary;
  }

  private async runInjection(input: unknown, replace: boolean): Promise<string> {
    if (!isRecord(input)) throw new Error('注入数据必须是一个 JSON 对象');
    const allowed = new Set(['theme', 'runtime', 'snapshot', 'tasks', 'windows', 'installedApps', 'appChanges', 'companion', 'desk', 'enterApp']);
    for (const key of Object.keys(input)) {
      if (!allowed.has(key)) throw new Error(`不支持的注入字段：${key}`);
    }
    const doc = input as DevSimInjection;
    const parts: string[] = [];

    let theme: 'day' | 'night' | undefined;
    if (doc.theme !== undefined) {
      if (doc.theme !== 'day' && doc.theme !== 'night') throw new Error('theme 只能是 day 或 night');
      theme = doc.theme;
    }
    const runtimePatch = doc.runtime !== undefined ? parseRuntimePatch(doc.runtime) : undefined;
    const windows = doc.windows !== undefined ? parseWindows(doc.windows) : undefined;
    const installedApps = doc.installedApps !== undefined ? parseInstalledApps(doc.installedApps) : undefined;
    const appChanges = doc.appChanges !== undefined ? parseAppChanges(doc.appChanges, Date.now()) : undefined;
    const companionPatch = doc.companion !== undefined ? parseCompanionPatch(doc.companion) : undefined;
    let deskPatch = doc.desk !== undefined ? parseDeskPatch(doc.desk) : undefined;
    const tasks = doc.tasks !== undefined ? parseTasks(doc.tasks) : undefined;
    if (tasks && countTasks(tasks) > 3000) throw Error('目标总数不能超过 3000');
    const snapshotPatch = doc.snapshot !== undefined ? parseSnapshotPatch(doc.snapshot) : undefined;
    let preparedSnapshot: VerifiedServerSnapshot | null = null;
    if (snapshotPatch) {
      const controller = this.requireController();
      let baseSnapshot = await controller.getSnapshot();
      if (baseSnapshot) this.latestSnapshot = baseSnapshot;
      if (!baseSnapshot) baseSnapshot = await controller.base.connectLocalTrial();
      preparedSnapshot = mergeSnapshot(baseSnapshot, snapshotPatch, Date.now());
      preparedSnapshot.onboardingDone = snapshotPatch.onboardingDone === false ? false : true;
      preparedSnapshot = controller.replaceSnapshot(preparedSnapshot);
      this.latestSnapshot = preparedSnapshot;
    }
    if (replace && deskPatch?.ruleProposals?.length) {
      let revision = preparedSnapshot?.signedPolicy.revision;
      if (revision === undefined) revision = (await this.requireController().getSnapshot())?.signedPolicy.revision;
      deskPatch = {
        ...deskPatch,
        ruleProposals: deskPatch.ruleProposals.map((row) => (
          row.status === 'pending' && row.from === 'agent' && revision !== undefined
            ? { ...row, revision }
            : row
        )),
      };
    }

    if (companionPatch) {
      this.companion = replace
        ? { ...defaultCompanion(), ...companionPatch }
        : { ...this.companion, ...companionPatch };
      parts.push('助手状态');
    }
    if (deskPatch) {
      if (replace) {
        this.desk = defaultDesk();
        this.desk.data = { ...this.desk.data, ...deskPatch };
      } else {
        this.desk.data = { ...this.desk.data, ...deskPatch };
      }
      if (deskPatch.daily !== undefined) this.localGuardian.dailyMinutes = deskPatch.daily;
      if (deskPatch.unlimited !== undefined) {
        this.desk.data.unlimited = deskPatch.unlimited;
        if (deskPatch.unlimited) this.desk.data.daily = GUARDIAN_DAILY_UNLIMITED;
      }
      parts.push('审批数据');
    }
    if (windows) {
      this.windows = windows;
      parts.push(`窗口 ${windows.length} 个`);
    }
    if (installedApps) {
      this.installedApps = installedApps;
      parts.push(`应用 ${installedApps.length} 个`);
    }
    if (appChanges) {
      this.appChanges = appChanges;
      devDesktopBridge?.emitAppChanges(clone(appChanges));
      parts.push(`应用变动 ${appChanges.length} 条`);
    }
    if (runtimePatch) {
      if (replace) {
        const next = { ...DEFAULT_RUNTIME_OVERRIDES } as Record<string, unknown>;
        for (const [key, value] of Object.entries(runtimePatch)) {
          if (value !== null) next[key] = value;
        }
        this.runtimeOverrides = next as Partial<DesktopRuntimeStatus>;
      } else {
        const next = { ...this.runtimeOverrides } as Record<string, unknown>;
        for (const [key, value] of Object.entries(runtimePatch)) {
          if (value === null) delete next[key];
          else next[key] = value;
        }
        this.runtimeOverrides = next as Partial<DesktopRuntimeStatus>;
      }
      parts.push('运行时');
    }
    if (preparedSnapshot) {
      if (preparedSnapshot.onboardingDone) {
        devDesktopBridge?.emitCommand({ type: 'enter-app' });
      }
      parts.push('页面快照');
    }
    if (theme) {
      devDesktopBridge?.emitCommand({ type: 'theme', theme });
      parts.push(theme === 'night' ? '夜间主题' : '日间主题');
    }
    if (tasks) {
      await devDesktopBridge?.writeGoals(tasks);
      parts.push(`${countTasks(tasks)} 项目标`);
    }
    if (doc.enterApp !== false && !snapshotPatch && (tasks || theme)) {
      devDesktopBridge?.emitCommand({ type: 'enter-app' });
    }
    this.touch();
    if (runtimePatch || replace) this.notifyRuntime();
    const summary = parts.length ? parts.join('、') : '没有变更';
    devDesktopBridge?.emitCommand({ type: 'feedback', message: summary });
    return `已应用：${summary}`;
  }

  async exportInjection(isNight: boolean): Promise<DevSimInjection> {
    const snapshot = await this.currentSnapshot();
    if (!snapshot) throw new Error('当前还没有可读取的页面快照');
    return {
      theme: isNight ? 'night' : 'day',
      runtime: this.getRuntimeOverrides() as Record<string, unknown>,
      windows: this.getWindows(),
      installedApps: this.getInstalledApps(),
      appChanges: this.getAppChanges(),
      companion: clone(this.companion),
      desk: this.deskView(),
      snapshot: {
        agentName: snapshot.agentName,
        onboardingDone: snapshot.onboardingDone,
        policy: snapshot.policy,
        sessions: snapshot.sessions,
        messages: snapshot.messages,
        auditLog: snapshot.auditLog,
        emergency: snapshot.emergency,
        agentBrain: snapshot.agentBrain,
        activeGrant: snapshot.activeGrant,
        bonusGrant: snapshot.bonusGrant ?? null,
        tempGrants: snapshot.tempGrants ?? [],
        goalExpectationCredentials: clone(snapshot.goalExpectationCredentials ?? []),
        pendingChat: snapshot.pendingChat ?? null,
        streamingReply: snapshot.streamingReply ?? null,
      },
    };
  }

  // ---- Companion fixture (external assistant pairing / permissions / relay) ----

  async manageCompanions(input: unknown): Promise<CompanionStatus> {
    const cmd = isRecord(input) ? input : {};
    const action = typeof cmd.action === 'string' ? cmd.action : 'list';
    const id = typeof cmd.id === 'string' ? cmd.id : '';
    const now = Date.now();
    const refresh = () => {
      this.companion.pending = this.companion.pending.filter((item) => item.expires > now);
      if (this.companion.joinUntil && this.companion.joinUntil <= now) {
        this.companion.joinUntil = undefined;
        this.companion.pending = this.companion.pending.filter((item) => !item.reverse);
      }
      return this.companionView();
    };
    let prompt: string | undefined;
    switch (action) {
      case 'list':
      case 'goal_snapshot':
        return refresh();
      case 'set_goal_playbook': {
        const style = cmd.style === 'proactive' || cmd.style === 'minimal' ? cmd.style : 'balanced';
        const custom = typeof cmd.custom === 'string' ? cmd.custom.trim().slice(0, 1000) : '';
        this.companion.goalPlaybook = { style, custom, updatedAt: now };
        this.touch();
        return refresh();
      }
      case 'invite': {
        const name = typeof cmd.name === 'string' && cmd.name.trim() ? cmd.name.trim().slice(0, 48) : '学习助手';
        const expires = now + 180000;
        const invite = { id: `invite-${now}`, name, code: code6(), expires, status: 'pending' };
        this.companion.pending = [invite];
        prompt = cmd.transport === 'mcp'
          ? `模拟 MCP 配置（仅开发演示，不能连接真实助手）：${this.companion.localUrl}/mcp，配对码 ${invite.code}`
          : `模拟 HTTP 接入提示词（仅开发演示，不能连接真实助手）：向 ${this.companion.localUrl}/api/companion/pair 发送配对请求，助手名 ${name}，配对码 ${invite.code}`;
        this.touch();
        return { ...refresh(), prompt, expires };
      }
      case 'open_join': {
        this.companion.joinUntil = now + 180000;
        this.companion.pending = [
          ...this.companion.pending.filter((item) => !item.reverse),
          { id: `join-${now}`, name: '远端示例助手', code: code6(), expires: this.companion.joinUntil, status: 'pending', reverse: true },
        ];
        this.touch();
        return refresh();
      }
      case 'close_join':
        this.companion.joinUntil = undefined;
        this.companion.pending = this.companion.pending.filter((item) => !item.reverse);
        this.touch();
        return refresh();
      case 'approve': {
        const pending = this.companion.pending.find((item) => item.id === id);
        if (!pending || pending.expires <= now) throw new Error('配对邀请已失效或不存在');
        this.companion.pending = this.companion.pending.filter((item) => item.id !== id);
        this.companion.active = [
          ...this.companion.active,
          {
            id: pending.id,
            name: pending.name,
            ...pairingPermissions(pending.reverse, cmd),
            lastSeen: now,
            reportedRoute: 'loopback',
          },
        ];
        this.touch();
        return refresh();
      }
      case 'reject':
        this.companion.pending = this.companion.pending.filter((item) => item.id !== id);
        this.touch();
        return refresh();
      case 'revoke': {
        this.companion.active = this.companion.active.filter((item) => item.id !== id);
        for (const row of this.desk.data.ruleProposals ?? []) {
          if (row.peerId === id && row.status === 'pending') row.status = 'stale';
        }
        this.touch();
        return refresh();
      }
      case 'upgrade_prompt':
        return { ...refresh(), prompt: previewUpgradePrompt(this.companion.active.find(item => item.id === id)) };
      case 'enable_attachments':
      case 'disable_attachments':
      case 'enable_all_goals':
      case 'disable_goals':
      case 'enable_emergency':
      case 'disable_emergency':
      case 'enable_auto_rules':
      case 'enable_rules':
      case 'disable_rules': {
        const peer = this.companion.active.find((item) => item.id === id);
        if (!peer) throw new Error('未找到已配对助手');
        Object.assign(peer, goalPermissionChange(action));
        if (action.endsWith('_attachments')) peer.attachments = peer.goalScope === 'all' && action === 'enable_attachments';
        if (action === 'enable_emergency' || action === 'disable_emergency') peer.emergency = action === 'enable_emergency';
        Object.assign(peer, rulePermissionChange(action));
        if (action === 'disable_rules') {
          for (const row of this.desk.data.ruleProposals ?? []) {
            if (row.peerId === peer.id && row.status === 'pending') row.status = 'stale';
          }
        }
        this.touch();
        return refresh();
      }
      case 'verify_local':
      case 'verify':
        return refresh();
      case 'relay_start':
        this.companion.relay.phase = 'online';
        this.touch();
        return refresh();
      case 'relay_stop':
        this.companion.relay.phase = 'off';
        this.touch();
        return refresh();
      case 'relay_demo':
        this.companion.relay.phase = this.companion.relay.phase === 'online' ? 'retry' : 'online';
        this.companion.relay.attempts = 1;
        this.touch();
        return refresh();
      case 'relay_refresh':
        if (this.companion.relay.phase === 'retry') this.companion.relay.phase = 'online';
        this.touch();
        return refresh();
      case 'ack_goals':
        this.companion.goalBatch = undefined;
        this.touch();
        return refresh();
      default:
        return refresh();
    }
  }

  // ---- Guardian request overview fixture (local guardian / requests desk) ----

  async shieldRequest(input: unknown) {
    if (!isRecord(input) || (input.action !== 'overview' && input.action !== 'submit')) {
      throw Error('不支持的快捷申请');
    }
    const desk = await this.guardianRequest(input);
    const row = input.action === 'submit' ? desk.history.find(item => item.id === input.id) : undefined;
    return {
      fresh: true, remaining: desk.remaining, unlimited: desk.unlimited,
      key: row?.key, decision: row?.decision, minutes: row?.minutes, reason: row?.reason,
    };
  }

  async guardianRequest(input: unknown): Promise<GuardianOverview> {
    const controller = this.requireController();
    const cmd = isRecord(input) ? input : {};
    const action = typeof cmd.action === 'string' ? cmd.action : 'overview';
    const now = Date.now();
    if (action === 'overview' || action === 'query' || action === 'rules') return this.deskView();
    if (action === 'request_quit') {
      return { ...this.deskView(), result: { decision: 'denied', reason: '退出请求未获批准' } } as GuardianOverview;
    }
    if (action === 'propose_rules') {
      const snapshot = await controller.getSnapshot();
      if (snapshot) this.latestSnapshot = snapshot;
      if (!snapshot) throw new Error('请先完成初始设置');
      if (cmd.baseDigest !== snapshot.signedPolicy.digest) throw new Error('规则版本已变化，请刷新后重试');
      const patch = isRecord(cmd.patch) ? (cmd.patch as Partial<VerifiedServerSnapshot['policy']>) : {};
      const peer = this.companion.active.find((item) => item.id === cmd.peerId && item.rules);
      if (!peer) throw new Error('请先为已配对助手开启规则协作');
      const id = `dev-proposal-${now}`;
      const nextPolicy = { ...snapshot.policy, ...patch };
      this.desk.patches.set(id, patch);
      this.desk.data.ruleProposals = [
        {
          id, peerId: peer.id, name: peer.name, from: 'device', revision: snapshot.signedPolicy.revision,
          changes: ruleChanges(snapshot.policy, nextPolicy), expires: now + 900000, status: 'pending',
        },
        ...(this.desk.data.ruleProposals ?? []).filter((row) => row.status === 'pending'),
      ];
      this.touch();
      return this.deskView();
    }
    if (action === 'approve_rules' || action === 'dismiss_rules') {
      const row = (this.desk.data.ruleProposals ?? []).find((item) => item.id === cmd.id);
      if (!row || row.status !== 'pending') throw new Error('提案已失效');
      if (action === 'approve_rules' && row.from === 'agent') {
        const snapshot = await controller.getSnapshot();
        if (snapshot) this.latestSnapshot = snapshot;
        if (!snapshot) throw new Error('请先完成初始设置');
        if (row.revision !== snapshot.signedPolicy.revision) throw new Error('原规则已更新，提案失效');
        const patch = this.desk.patches.get(row.id);
        const nextPolicy = patch ? { ...snapshot.policy, ...patch } : snapshot.policy;
        const next = clone(snapshot);
        next.policy = nextPolicy;
        next.signedPolicy.revision = snapshot.signedPolicy.revision + 1;
        next.signedPolicy.digest = `dev-${next.signedPolicy.revision}`;
        next.auditLog.unshift({
          id: `dev-audit-${now}`, timestamp: now, kind: 'sign',
          title: '已应用规则协作提案', detail: row.changes.join('、'),
        });
        recomputeStats(next, now);
        const saved = controller.replaceSnapshot(next);
        this.latestSnapshot = saved;
        row.status = 'applied';
        row.appliedRevision = next.signedPolicy.revision;
      } else {
        row.status = row.from === 'device' ? 'withdrawn' : 'rejected';
      }
      this.touch();
      return this.deskView();
    }
    if (action === 'submit' || action === 'supplement') {
      const id = typeof cmd.id === 'string' && cmd.id ? cmd.id : createClientMessageId();
      const reason = typeof cmd.reason === 'string' ? cmd.reason.trim() : '';
      let row = this.desk.data.history.find((item) => item.id === id);
      if (id && row && action === 'submit') return this.deskView();
      const unlimited = this.desk.data.unlimited === true || this.desk.data.daily === GUARDIAN_DAILY_UNLIMITED;
      const quota = () => unlimited ? GUARDIAN_TEMP_MAX_MINUTES : Math.max(0, this.desk.data.remaining);
      const spend = (minutes: number) => {
        if (!unlimited) this.desk.data.remaining = Math.max(0, this.desk.data.remaining - minutes);
      };
      if (action === 'supplement') {
        if (!row) throw new Error('未找到原申请');
        if (row.decision !== 'need_info') return this.deskView();
        if (reason.length < 4) {
          row.question = '请补充更具体的用途（至少 4 个字）';
          row.expires = now + 900000;
          this.touch();
          return this.deskView();
        }
        const requested = row.requested;
        const minutes = Math.min(requested, quota());
        spend(minutes);
        row.supplementedAt = now;
        row.decidedAt = now;
        row.reason = minutes > 0 ? (minutes < requested ? '按今日剩余额度部分批准' : '按今日剩余额度批准') : '今日额度已用完';
        row.decision = minutes > 0 ? (minutes < requested ? 'partial' : 'approved') : 'denied';
        row.minutes = minutes;
        row.question = row.question ?? '';
        if (minutes > 0) await this.issueTempGrant(controller, row, minutes, now);
        this.touch();
        return this.deskView();
      }
      const requestedRaw = Number(cmd.minutes);
      const requested = Number.isFinite(requestedRaw)
        ? Math.max(1, Math.min(GUARDIAN_TEMP_MAX_MINUTES, Math.round(requestedRaw)))
        : 15;
      const domain = typeof cmd.domain === 'string' && cmd.domain.trim() ? cmd.domain.trim() : '';
      const app = typeof cmd.app === 'string' && cmd.app.trim() ? cmd.app.trim() : domain ? 'example.org' : 'example-app';
      const needInfo = reason.length < 4;
      const target = domain || app;
      row = {
        key: `dev-${id}`,
        source: '本设备',
        id,
        kind: domain ? 'domain' : 'app',
        app: target,
        requested,
        minutes: 0,
        createdAt: now,
        expires: now + 900000,
        decision: 'need_info',
        question: '需要完成哪项具体任务？',
        decidedAt: now,
        availableChars: Math.max(0, 200 - reason.length),
        reason: needInfo ? '请补充具体用途' : '按今日剩余额度批准',
        own: true,
        error: false,
      };
      if (!needInfo) {
        const minutes = Math.min(requested, quota());
        spend(minutes);
        row.minutes = minutes;
        row.decision = minutes > 0 ? (minutes < requested ? 'partial' : 'approved') : 'denied';
        row.reason = minutes > 0 ? row.reason : '今日额度已用完';
        if (minutes > 0) await this.issueTempGrant(controller, row, minutes, now);
      } else {
        row.confirmExpiresAt = now + 900000;
      }
      this.desk.data.history = [row, ...this.desk.data.history].slice(0, 200);
      this.touch();
      return this.deskView();
    }
    return this.deskView();
  }

  private async issueTempGrant(
    controller: DevSimController,
    row: GuardianOverview['history'][number],
    minutes: number,
    now: number,
  ): Promise<void> {
    const snapshot = await controller.getSnapshot();
    if (snapshot) this.latestSnapshot = snapshot;
    if (!snapshot) return;
    const grantId = `dev-grant-${row.id}`;
    row.grantId = grantId;
    row.issuedAt = now;
    row.grantUntil = now + minutes * 60000;
    const grant: TempGrant = {
      id: grantId,
      kind: row.kind ?? 'app',
      targets: [row.app],
      expiresAt: row.grantUntil,
      token: '',
      signature: '',
    };
    const next = clone(snapshot);
    next.tempGrants = [...(next.tempGrants ?? []).filter((item) => item.expiresAt > now), grant];
    const saved = controller.replaceSnapshot(next);
    this.latestSnapshot = saved;
  }

  async sendChat(
    text: string,
    opts: { messageId?: string; retryMessageId?: string } | undefined,
    base: VigilClient,
  ): Promise<VerifiedServerSnapshot> {
    const rawRuntime = await base.getRuntimeStatus();
    if (rawRuntime.connectionMode === 'remote') throw Error('请切换到本机守护服务');
    const controller = this.requireController();
    const snapshot = await controller.getSnapshot();
    if (snapshot) this.latestSnapshot = snapshot;
    if (!snapshot) throw new Error('请先完成初始设置');
    const now = Date.now();
    const userMessage: GuardianMessage = {
      id: opts?.messageId || createClientMessageId(),
      role: 'user',
      text,
      timestamp: now,
      receipt: 'delivered',
    };
    const next = clone(snapshot);
    if (!next.messages.some((item) => item.id === userMessage.id)) next.messages.push(userMessage);
    const saved = controller.replaceSnapshot(next);
    this.latestSnapshot = saved;
    globalThis.setTimeout(() => {
      void (async () => {
        try {
          const latest = await controller.getSnapshot();
          if (!latest) return;
          const reply = clone(latest);
          const short = text.trim().slice(0, 60);
          reply.messages.push({
            id: `dev-reply-${Date.now()}`,
            role: 'guardian',
            text: `收到「${short}」。我会结合当前计划处理。`,
            timestamp: Date.now(),
            receipt: 'seen',
          });
          const savedReply = controller.replaceSnapshot(reply);
          this.latestSnapshot = savedReply;
        } catch {
          // Ignore late simulated replies after reset.
        }
      })();
    }, 450);
    return clone(next);
  }

  async confirmDiscipline(base: VigilClient, target = ''): Promise<VerifiedServerSnapshot> {
    if (base.confirmDiscipline) return base.confirmDiscipline(target);
    const controller = this.requireController();
    const snapshot = await controller.getSnapshot();
    if (snapshot) this.latestSnapshot = snapshot;
    if (!snapshot) throw new Error('请先完成初始设置');
    const next = clone(snapshot);
    if (next.discipline) {
      next.discipline = { ...next.discipline, pending: Math.max(0, next.discipline.pending - 1), at: Date.now() };
    }
    const saved = controller.replaceSnapshot(next);
    this.latestSnapshot = saved;
    return saved;
  }

  getLocalGuardianConfig(): LocalGuardianConfig {
    return clone(this.localGuardian);
  }

  async saveLocalGuardianConfig(config: LocalGuardianConfig): Promise<LocalGuardianConfig> {
    const controller = this.requireController();
    const snapshot = await controller.getSnapshot();
    if (snapshot) this.latestSnapshot = snapshot;
    const safe: LocalGuardianConfig = {
      ...clone(DEFAULT_LOCAL_GUARDIAN),
      ...clone(config),
    };
    this.localGuardian = safe;
    if (snapshot) {
      const next = clone(snapshot);
      const brain: AgentBrainInfo = {
        ...(next.agentBrain ?? { mode: 'mcp_inbox' }),
        localGuardian: safe.enabled,
      };
      if (safe.enabled) {
        brain.mode = brain.mode === 'unconfigured' ? 'mcp_inbox' : brain.mode;
      }
      next.agentBrain = brain;
      const saved = controller.replaceSnapshot(next);
      this.latestSnapshot = saved;
    }
    this.desk.data.daily = GUARDIAN_DAILY_UNLIMITED;
    this.desk.data.unlimited = true;
    this.desk.data.remaining = GUARDIAN_TEMP_MAX_MINUTES;
    this.desk.data.maxMinutes = GUARDIAN_TEMP_MAX_MINUTES;
    this.touch();
    return clone(safe);
  }

  async getHealthStatus(): Promise<RuntimeHealthStatus> {
    const controller = this.requireController();
    const runtime = await controller.getRuntimeStatus();
    const snapshot = await controller.getSnapshot();
    const status = guardianStatus(snapshot?.agentBrain, runtime, false);
    return {
      checkedAt: Date.now(),
      watcher: {
        status: runtime.watcherReady ? 'ok' : 'warn',
        label: runtime.watcherReady ? '运行中' : '未就绪',
        detail: '窗口监视器',
        alive: runtime.watcherReady,
        canRestart: true,
        binaryExists: runtime.watcherReady,
      },
      server: {
        status: runtime.serverOnline && runtime.signatureValid ? 'ok' : 'error',
        label: !runtime.signatureValid ? '验签异常' : runtime.serverOnline ? '在线 · 验签正常' : '离线',
        detail: runtime.serverUrl,
        online: runtime.serverOnline,
        signatureValid: runtime.signatureValid,
        connectionMode: runtime.connectionMode,
        serverUrl: runtime.serverUrl,
      },
      guardian: {
        status: status.online ? 'ok' : 'warn',
        label: status.label,
        detail: snapshot?.agentName || '',
        online: status.online,
        mode: status.mode,
        relayOnline: status.relayOnline,
      },
      extension: {
        status: runtime.extensionConnected ? 'ok' : 'warn',
        label: runtime.extensionConnected ? '已连接' : '未连接',
        detail: '浏览器扩展',
        connected: runtime.extensionConnected,
        lastSeenAt: runtime.extensionConnected ? Date.now() : 0,
        bridgePort: DEFAULT_BROWSER_BRIDGE_PORT,
      },
    };
  }

  async restartWatcher(): Promise<RuntimeHealthStatus> {
    this.patchRuntime({ watcherReady: true });
    return this.getHealthStatus();
  }

  setAppChanges(events: AppChangeEvent[]): void {
    this.appChanges = clone(events);
    this.touch();
    for (const listener of this.appChangeListeners) listener(clone(events));
  }

  onAppChanges(listener: (events: AppChangeEvent[]) => void): () => void {
    this.appChangeListeners.add(listener);
    return () => this.appChangeListeners.delete(listener);
  }

  dismissAppChanges(ids?: string[]): AppChangeEvent[] {
    const remaining = ids?.length
      ? this.appChanges.filter((item) => !ids.includes(item.id))
      : [];
    this.appChanges = remaining;
    this.touch();
    for (const listener of this.appChangeListeners) listener(clone(remaining));
    return clone(remaining);
  }
}

export const devSim = new DevSimStore();

export function createDevSimClient(base: VigilClient, sim: DevSimStore = devSim): VigilClient {
  let detach: (() => void) | undefined;
  const statusCallbacks = new Set<(status: DesktopRuntimeStatus) => void>();
  const pushStatus = () => {
    void (async () => {
      try {
        const raw = await base.getRuntimeStatus();
        const merged = sim.mergeRuntime(raw);
        for (const cb of statusCallbacks) cb(merged);
      } catch {
        // Keep the previous status if the base client is between resets.
      }
    })();
  };

  const controller: DevSimController = {
    base,
    getRuntimeStatus: async () => sim.mergeRuntime(await base.getRuntimeStatus()),
    getSnapshot: async () => {
      const snapshot = await base.getSnapshot();
      if (snapshot) sim.setLatestSnapshot(snapshot);
      return snapshot;
    },
    replaceSnapshot: (snapshot) => {
      if (!base.devReplaceSnapshot) throw new Error('当前页面不支持注入演示快照');
      const next = base.devReplaceSnapshot(snapshot);
      sim.setLatestSnapshot(next);
      return next;
    },
  };
  sim.attach(controller);

  return {
    isDesktop: true,
    subscribe(handlers) {
      if (!statusCallbacks.size) detach = sim.onRuntimeChange(pushStatus);
      statusCallbacks.add(handlers.onStatus);
      const unsub = base.subscribe({
        onSnapshot: (snapshot) => {
          sim.setLatestSnapshot(snapshot);
          handlers.onSnapshot(snapshot);
        },
        onStatus: (status) => handlers.onStatus(sim.mergeRuntime(status)),
      });
      return () => {
        statusCallbacks.delete(handlers.onStatus);
        if (!statusCallbacks.size) detach?.();
        unsub();
      };
    },
    getRuntimeStatus: async () => sim.mergeRuntime(await base.getRuntimeStatus()),
    getSnapshot: () => controller.getSnapshot(),
    connectLocalTrial: () => base.connectLocalTrial(),
    pairRemoteServer: (url, code) => base.pairRemoteServer(url, code),
    setupInitialPolicy: (payload) => base.setupInitialPolicy(payload),
    updatePolicy: (policy, title, detail, digest) => base.updatePolicy(policy, title, detail, digest),
    listPairedDevices: async () => sim.listDevices(),
    revokePairedDevice: async id => sim.changeDevice(id, true),
    rotatePairedDeviceToken: async id => ({
      ...sim.changeDevice(id, false), deviceId: id, deviceToken: 'dev-' + crypto.randomUUID(),
    }),
    manageCompanions: (input) => sim.manageCompanions(input),
    guardianRequest: (input) => sim.guardianRequest(input),
    sendChat: (text, opts) => sim.sendChat(text, opts, base),
    applyProposal: (id) => base.applyProposal(id),
    dismissProposal: (id) => base.dismissProposal(id),
    confirmDiscipline: (target) => sim.confirmDiscipline(base, target),
    simulateEmergency: base.simulateEmergency ? (d) => base.simulateEmergency!(d) : undefined,
    startEmergency: (reason, target) => base.startEmergency(reason, target),
    cancelEmergency: () => base.cancelEmergency(),
    completeFocusRound: (minutes, taskName) => base.completeFocusRound(minutes, taskName),
    setFocusExpectation: async (input) => sim.setFocusExpectation(input),
    getFocusState: async () => sim.getFocusState(),
    onFocusEvent: (cb) => sim.onFocusEvent(cb),
    recoveryAction: (action, payload) => base.recoveryAction(action, payload),
    listVisibleWindows: async () => sim.getWindows(),
    listInstalledApps: async () => sim.getInstalledApps(),
    resetLocalState: async () => {
      await base.resetLocalState();
      sim.reset();
      sim.setLatestSnapshot(null);
      await sim.refreshBasePrivacy(base);
    },
    setLaunchOnBoot: async (enabled) => {
      await base.setLaunchOnBoot(enabled);
      sim.patchRuntime({ launchOnBoot: enabled });
      return sim.mergeRuntime(await base.getRuntimeStatus());
    },
    getPrivacyMode: async () => {
      const basePrivacy = await base.getPrivacyMode();
      sim.setBasePrivacyMode(basePrivacy);
      const override = sim.getRuntimeOverrides().privacyMode;
      return override ?? basePrivacy;
    },
    setPrivacyMode: async (enabled) => {
      await base.setPrivacyMode(enabled);
      sim.setBasePrivacyMode(Boolean(enabled));
      sim.patchRuntime({ privacyMode: enabled });
      return sim.mergeRuntime(await base.getRuntimeStatus());
    },
    getAppChanges: async () => sim.getAppChanges(),
    dismissAppChanges: async (ids) => sim.dismissAppChanges(ids),
    scanAppChanges: async () => {
      const now = Date.now();
      const events: AppChangeEvent[] = [
        { id: `dev-scan-${now}`, kind: 'installed', process: 'figma', label: 'Figma', source: 'installed', detectedAt: now },
      ];
      sim.setAppChanges([...sim.getAppChanges(), ...events]);
      return events;
    },
    setAutoDetectAppChanges: async (enabled) => {
      sim.patchRuntime({ autoDetectAppChanges: enabled });
      if (enabled) {
        const now = Date.now();
        const events: AppChangeEvent[] = [
          { id: `dev-auto-${now}`, kind: 'installed', process: 'steam', label: 'Steam', source: 'installed', detectedAt: now },
        ];
        sim.setAppChanges(events);
      }
      return sim.mergeRuntime(await base.getRuntimeStatus());
    },
    onVisitedHost: cb => {
      return sim.onVisitedHost(cb);
    },
    onAppChanges: (cb) => sim.onAppChanges(cb),
    getLocalGuardianConfig: async () => sim.getLocalGuardianConfig(),
    saveLocalGuardianConfig: (config) => sim.saveLocalGuardianConfig(config),
    getBridgeToken: async () => sim.getBridgeToken(),
    copyBridgeToken: async () => {
      const token = sim.getBridgeToken();
      await base.copyText(token);
      return { ok: true, tokenPreview: `${token.slice(0, 11)}…${token.slice(-4)}` };
    },
    getExternalPreset: () => base.getExternalPreset(),
    getHealthStatus: () => sim.getHealthStatus(),
    restartWatcher: () => sim.restartWatcher(),
    openExtensionFolder: async () => {
      devDesktopBridge?.emitCommand({
        type: 'feedback', message: '已收到打开扩展目录请求',
      });
    },
    copyText: (text) => base.copyText(text),
    devReplaceSnapshot: (snapshot) => controller.replaceSnapshot(snapshot),
  };
}
