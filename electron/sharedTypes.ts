import type { CurfewConfig, UsageSummaryModel } from '../src/types';
import type { OutageStatus } from './outageGuard';

export type ConnectionMode = 'unconfigured' | 'local' | 'remote';
export interface LocalGuardianConfig {
  enabled: boolean;
  dailyMinutes: number;
  backgroundService: boolean;
  companionEnabled: boolean;
  companionPort: number;
  tailscaleServeUrl?: string;
}

export interface ExternalLocalPreset {
  available: boolean;
  source: string;
  name: string;
  assistantDomains: string[];
  allowedDomains: string[];
  blockedDomains: string[];
  allowedApps: string[];
  blockedApps: string[];
  agentApps: string[];
  dailyLimitMinutes?: number;
  curfew?: Partial<CurfewConfig>;
}

export type HealthLevel = 'ok' | 'warn' | 'error';

export interface HealthCheckItem {
  status: HealthLevel;
  label: string;
  detail: string;
}

export interface RuntimeHealthStatus {
  checkedAt: number;
  watcher: HealthCheckItem & {
    alive: boolean;
    canRestart: boolean;
    binaryExists: boolean;
  };
  server: HealthCheckItem & {
    online: boolean;
    signatureValid: boolean;
    connectionMode: ConnectionMode;
    serverUrl: string;
  };
  guardian: HealthCheckItem & {
    online: boolean;
    mode: 'relay' | 'mcp_inbox' | 'unconfigured';
    relayOnline: boolean;
  };
  extension: HealthCheckItem & {
    connected: boolean;
    lastSeenAt: number;
    bridgePort: number;
  };
}

export interface DesktopSettings {
  connectionMode: ConnectionMode;
  serverUrl: string;
  deviceId: string;
  deviceToken: string;
  serverPublicKeyPem: string;
  serverFingerprint: string;
  launchOnBoot: boolean;
  onboardingDone: boolean;
  privacyMode: boolean;
  autoDetectAppChanges?: boolean;
}

export interface WindowRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ForegroundWindowInfo {
  hwnd: number;
  pid: number;
  process: string;
  title: string;
  host?: string;
  rect: WindowRect;
  minimized: boolean;
}

export interface VisibleWindowInfo {
  hwnd: number;
  pid: number;
  process: string;
  title: string;
}

export type DetectedAppSource = 'running' | 'installed' | 'system';

export interface DetectedAppInfo {
  process: string;
  label: string;
  title?: string;
  source: DetectedAppSource;
  path?: string;
  sources?: DetectedAppSource[];
}

export interface ShieldOverlayPayload {
  presentation?: number;
  verdict: 'SHIELD' | 'CURFEW';
  targetName: string;
  processName: string;
  headline: string;
  reason: string;
  matchedRule: string;
  agentName: string;
  agentMessage: string;
  agentOnline?: boolean;
  agentStatusText?: string;
  agentOfflineSinceMs?: number;
  serverOnline?: boolean;
  emergencyPhase?: 'idle' | 'waiting' | 'approved' | 'auto_released' | 'denied';
  emergencyWaitEndsAt?: number;
  disciplineOffline?: boolean;
  localGuardian?: boolean;
  graceRemaining: number;
  graceMinutes: number;
  curfewEnd: string;
  usage?: UsageSummaryModel;
  isPreview?: boolean;
}

export interface WarningBannerPayload {
  kind: 'warning' | 'grace';
  targetName: string;
  secondsLeft: number;
  detail: string;
}

export interface DesktopRuntimeStatus {
  isDesktop: true;
  connectionMode: ConnectionMode;
  serverUrl: string;
  paired: boolean;
  serverOnline: boolean;
  relayConnected: boolean;
  agentOnline: boolean;
  agentTyping: boolean;
  agentActivity: string;
  lastAgentSeenAt?: number;
  authorityMode: 'server' | 'external_pa';
  dpapiProtected: boolean;
  signatureValid: boolean;
  watcherReady: boolean;
  extensionConnected: boolean;
  launchOnBoot: boolean;
  privacyMode: boolean;
  autoDetectAppChanges?: boolean;
  hasBridgeToken: boolean;
  usageDays?: Record<string, Record<string, number>>;
  activeProcess: string;
  activeWindowTitle: string;
  extensionPath: string;
  firefoxZip?: string;
  firefoxVersion?: string;
  localPairingCode?: string;
  localAdminToken?: string;
  watchdogInstalled?: boolean;
  outageStatus?: OutageStatus;
  lastError?: string;
}

export type AppUpdatePhase =
  | 'idle'
  | 'checking'
  | 'up_to_date'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'ready'
  | 'installing'
  | 'error';

export interface AppUpdateCompleted {
  fromVersion: string;
  toVersion: string;
  releaseNotes?: string;
  releaseUrl?: string;
  channel?: 'stable' | 'nightly';
  installedAt?: number;
}

export interface AppUpdateState {
  downgradeId?: string;
  channel?: 'stable' | 'nightly';
  phase: AppUpdatePhase;
  currentVersion: string;
  latestVersion?: string;
  releaseNotes?: string;
  releaseUrl?: string;
  assetName?: string;
  isPortable: boolean;
  percent?: number;
  receivedBytes?: number;
  totalBytes?: number;
  bytesPerSecond?: number;
  retrying?: boolean;
  retryAttempt?: number;
  maxRetries?: number;
  canRetryDownload?: boolean;
  verifiedSha256?: string;
  checkedAt?: number;
  error?: string;
  justUpdated?: AppUpdateCompleted;
}

export type AppChangeKind = 'installed' | 'uninstalled';

export interface AppChangeEvent {
  id: string;
  kind: AppChangeKind;
  process: string;
  label: string;
  source: DetectedAppSource;
  path?: string;
  detectedAt: number;
}

export interface AppChangeToastPayload {
  events: AppChangeEvent[];
  matchedRuleSummary: Record<string, string[]>;
  detectedAt: number;
}
