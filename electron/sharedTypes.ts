import type { CurfewConfig, UsageSummaryModel } from '../src/types';
import type { OutageStatus } from './outageGuard';

export type ConnectionMode = 'unconfigured' | 'local' | 'remote';
export type GuardianTrackMode = 'llm' | 'external_pa';
export type LlmPersona = 'gentle' | 'clear' | 'minimal';

export interface StoredLlmConfig {
  mode: GuardianTrackMode;
  provider: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  guardianName: string;
  persona: LlmPersona;
}

export interface PublicLlmConfig {
  mode: GuardianTrackMode;
  provider: string;
  baseUrl: string;
  hasApiKey: boolean;
  apiKeyMasked: string;
  model: string;
  guardianName: string;
  persona: LlmPersona;
  dpapiProtected: boolean;
}

export interface SaveLlmConfigInput {
  mode?: GuardianTrackMode;
  provider?: string;
  baseUrl?: string;
  apiKey?: string;
  clearApiKey?: boolean;
  model?: string;
  guardianName?: string;
  persona?: LlmPersona;
}

export interface LlmTestResult {
  ok: boolean;
  latencyMs: number;
  model?: string;
  replyPreview?: string;
  error?: string;
}

export interface LocalGuardianConfig {
  inference?: 'local' | 'cloud';
  cloudKey?: string; // Write only. Never returned by desktop IPC.
  hasCloudKey?: boolean;
  enabled: boolean;
  url: string;
  model: string;
  dailyMinutes: number;
  backgroundService: boolean;
  companionEnabled: boolean;
  companionPort: number;
  tailscaleServeUrl?: string;
  windowEvidence: {
    enabled: boolean;
    useApprovalModel?: boolean;
    url: string;
    model: string;
  };
}

export interface LocalModelCandidate {
  provider: string; // 'Ollama' | 'LM Studio' | 'llama.cpp'
  url: string;      // e.g. 'http://127.0.0.1:11434/v1/chat/completions'
  models: string[];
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
    mode: 'llm' | 'relay' | 'webhook' | 'mcp_inbox' | 'unconfigured';
    llmConfigured: boolean;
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
  llmConfigured: boolean;
  guardianTrack: GuardianTrackMode;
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

export interface AppUpdateState {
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
  verifiedSha256?: string;
  checkedAt?: number;
  error?: string;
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
