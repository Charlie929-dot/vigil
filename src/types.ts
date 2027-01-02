import type { AttachmentAPI } from './goalAttachments';
import type { ThemePackSnapshot } from './engine/themePack';
export type RuleMode = 'whitelist' | 'blacklist';

export type ConnectionMode = 'unconfigured' | 'local' | 'remote';

export interface AppGroup {
  id: string;
  label: string;
  apps: string[];
  start: string; // HH:mm
  end: string;   // HH:mm
  minutes: number; // 0..1440
  usedMinutes: number;
  color: string;
}

export interface GroupGrant {
  id: string;
  groupId: string;
  extraMinutes: number;
  allowOutsideHours: boolean;
  issuedAt: number;
  expiresAt?: number;
  token?: string;
  usedSeconds?: number;
  configDigest: string;
  signature: string;
}

export interface TempGrant {
  id: string;
  kind: 'domain' | 'app';
  targets: string[];
  expiresAt: number; // epoch ms
  bypassCurfew?: boolean;
  token: string;
  signature: string;
}

export interface BonusGrant {
  id: string;
  extraMinutes: number;
  reason: string;
  issuedAt: number;
  usedSeconds?: number;
  token: string;
  signature: string;
}

export interface GoalExpectationCredential {
  id: string;
  goalId: string;
  apps: string[];
  domains: string[];
  token: string;
  signature: string;
}

export interface UsageScopeChip {
  label: string;
  value?: string;
  tone?: 'grant' | 'study' | 'grace' | 'group' | 'warn';
}

export interface UsageSummaryModel {
  mode: 'normal' | 'curfew' | 'emergency' | 'grace';
  label: string;
  curfew?: string;
  remainingSeconds: number;
  usedSeconds: number;
  baseMinutes: number;
  earnedMinutes: number;
  earnedBy?: string;
  scopes: UsageScopeChip[];
  tasks: string[];
}

export interface CurfewConfig {
  enabled: boolean;
  weekdayStart: string; // HH:mm
  weekendStart: string; // HH:mm
  end: string;          // HH:mm
}

export interface PolicyConfig {
  presetName: string;
  agentName: string;
  mode: RuleMode;
  patterns: string[];
  allowed: string[];
  blockedApps?: string[];
  allowedTitles: string[];
  allowedDomains: string[];
  assistantDomains?: string[];
  blockedDomains: string[];
  allowedFrameDomains: string[];
  dailyLimitMinutes: number;
  legacyUsedMinutes: number;
  graceMinutes: number;
  gracePerDay: number;
  graceUsedToday: number;
  warnSeconds: number;
  alertMinutes: number;
  curfew: CurfewConfig;
  appGroups: AppGroup[];
  title: string;
  message: string;
  tasks?: string[];
}

export type DecisionVerdict = 'ALLOW' | 'GRACE' | 'SHIELD' | 'CURFEW';

export interface DecisionTraceStep {
  layer: string;
  label: string;
  status: 'pass' | 'hit' | 'block' | 'skip';
  detail: string;
}

export interface PolicyProbeInput {
  processName: string;
  url?: string;
  isSubFrame?: boolean;
  browserConnected?: boolean;
  windowTitle?: string;
  minuteOfDay: number;
  dayOfWeek: number;
  graceActive?: boolean;
  emergencyActive?: boolean;
  emergencyTarget?: string;
  curfewPass?: boolean;
  offline?: boolean;
  activeGrant?: GroupGrant | null;
  bonusGrant?: BonusGrant | null;
  tempGrants?: TempGrant[];
  goalExpectationAllowances?: { apps: string[]; domains: string[] };
  nowMs?: number;
  policyDigest?: string;
}

export interface PolicyEvaluation {
  verdict: DecisionVerdict;
  headline: string;
  reason: string;
  matchedRule: string;
  groupId?: string;
  remainingMinutes?: number;
  effectiveCapMinutes?: number;
  chargesQuota: boolean;
  chargeGrantId?: string;
  steps: DecisionTraceStep[];
}

export interface GoalNoteAttachment {
  offsets?: number[];
  id: string;
  name: string;
  kind: 'file' | 'folder' | 'url' | 'screenshot';
}

export interface GoalCollabNote {
  id: string;
  at: number;
  actor: string;
  actorId?: string;
  text: string;
  attachments?: GoalNoteAttachment[];
}

export interface GoalAttachmentSummary {
  id: string;
  name: string;
  kind: 'file' | 'folder' | 'url' | 'screenshot';
  revision: string;
  url?: string;
}

export type GoalPlaybookStyle = 'balanced' | 'proactive' | 'minimal';

export interface GoalPlaybook {
  style: GoalPlaybookStyle;
  custom: string;
  updatedAt?: number;
}

export interface OfflineGoalConflict {
  id: string;
  requestId: string;
  action: string;
  goalId: string;
  goalName?: string;
  actor: string;
  actorId?: string;
  at: number;
  queuedAt?: number;
  baseRevision?: number;
  currentRevision?: number;
  summary: string;
  collabNote?: string;
}

export type TreeMode = 'goal' | 'task';

export interface TaskProgressRecord {
  id: string;
  clientRequestId?: string;
  nodeId: string;
  at: number;
  localDate: string; // YYYY-MM-DD local calendar day at recording time
  units: number; // >= 0 (0 = pure completion/cap; 1..100 = progress units)
  kind: 'progress' | 'complete';
  note?: string;
  unitNotes?: Record<number, string>;
  attachments?: GoalNoteAttachment[];
  undoneAt?: number;
}

export interface FocusTask {
  ordered?: boolean;
  folded?: boolean;
  backlog?: boolean;
  linked?: boolean;
  missingTime?: boolean;
  abandoned?: { reason: string; at: number };
  plannedDay?: string; // Local calendar day without a time or reminder
  plan?: number | 'pending' | 'none' | 'unscheduled';
  planEnd?:number;
  completedOccurrences?: number[];
  repeatRule?: { days: number[]; weeks: number };
  repeatUntil?: number;
  repeatLimit?: number | string;
  repeat?: 'daily' | 'weekly' | 'monthly' | 'yearly' | 'lunar' | 'none';
  note?: string;
  collabNotes?: GoalCollabNote[];
  remind?: number | number[];
  undo?: string[];
  ownerId?: string;
  expectedApps?: string[];
  expectedDomains?: string[];
  targetUnits?: number;
  autoCompleted?: boolean;
  remindersPaused?: boolean;
  id: string;
  name: string;
  done: boolean;
  parentId?: string;
  createdAt: number;
}

export type AutoPauseReason = 'offTarget' | 'device';

export interface FocusExpectationRequest {
  processes: string[];
  domains: string[];
  goalIds?: string[];
}

export interface FocusPresenceCurrent {
  process?: string;
  host?: string;
}

export type FocusPresenceState =
  | 'inactive'
  | 'match'
  | 'neutral'
  | 'offTargetPending'
  | 'offTargetPaused'
  | 'devicePaused'
  | 'unavailable';

export interface FocusPresenceEvent {
  kind: 'state' | 'pause' | 'resume';
  at: number;
  token: number;
  systemPaused: boolean;
  state?: FocusPresenceState;
  reason?: AutoPauseReason;
  detail?: 'app' | 'browser' | 'browser-unknown';
  pendingSince?: number;
  current?: FocusPresenceCurrent;
}

export interface FocusPresenceSnapshot {
  token: number;
  at: number;
  systemPaused: boolean;
  state: FocusPresenceState;
  reason?: AutoPauseReason;
  detail?: 'app' | 'browser' | 'browser-unknown';
  pendingSince?: number;
  current?: FocusPresenceCurrent;
}

export interface FocusSessionRecord {
  id: string;
  date: string; // YYYY-MM-DD
  minutes: number;
  taskName: string;
  completedAt: number;
  goalIds?: string[];
}

export type EmergencyPhase = 'idle' | 'waiting' | 'approved' | 'auto_released' | 'denied';

export interface DisciplineStatus {
  at: number;
  offline: boolean;
  target: string;
  minutes: number;
  pending: number;
}
export interface EmergencyMachineAck {
  peerId: string;
  peerName?: string;
  ackedAt: number;
  requestId: string;
  startedAt: number;
}
export interface EmergencyState {
  selfGranted?: boolean;
  target?: string;
  receivedAt?: number;
  phase: EmergencyPhase;
  requestId: string;
  startedAt: number;
  waitEndsAt: number;
  releaseEndsAt: number;
  reason: string;
  decidedBy?: 'guardian' | 'timeout' | 'user';
  machineAcks?: EmergencyMachineAck[];
}

export type ProposalAction =
  | {
      type: 'group_grant';
      groupId: string;
      extraMinutes: number;
      allowOutsideHours: boolean;
    }
  | {
      type: 'edit_group';
      groupId: string;
      before: { minutes: number; start: string; end: string };
      after: { minutes: number; start: string; end: string };
      previewDigest: string;
    }
  | {
      type: 'allow_domain';
      domain: string;
    }
  | {
      type: 'allow_app';
      processName: string;
    }
  | {
      type: 'set_curfew';
      enabled: boolean;
      weekdayStart: string;
      weekendStart: string;
      end: string;
    }
  | {
      type: 'temp_grant';
      kind: 'domain' | 'app';
      targets: string[];
      minutes: number;
      bypassCurfew?: boolean;
    }
  | {
      type: 'bonus_grant';
      extraMinutes: number;
      reason?: string;
    }
  | {
      type: 'set_tasks';
      tasks: string[];
    }
  | {
      type: 'revoke_grant';
      scope?: string;
      grantId?: string;
    };

export interface GuardianProposal {
  id: string;
  title: string;
  summary: string;
  action: ProposalAction;
  signature: string;
  digest: string;
  status: 'pending' | 'applied' | 'dismissed' | 'expired';
  createdAt?: number;
  expiresAt?: number;
  applicable?: boolean;
  inapplicableReason?: string;
}

export interface GuardianMessage {
  id: string;
  role: 'user' | 'guardian' | 'activity';
  text: string;
  timestamp: number;
  replyTo?: string;
  proactive?: boolean;
  systemNotice?: boolean;
  receipt?: 'sending' | 'sent' | 'queued' | 'delivered' | 'seen' | 'signed';
  proposal?: GuardianProposal;
}

export interface SendChatOptions {
  messageId?: string;
  retryMessageId?: string;
}

export interface AuditEntry {
  id: string;
  timestamp: number;
  kind: 'sign' | 'grant' | 'group_edit' | 'emergency' | 'tamper' | 'recovery' | 'security' | 'focus';
  title: string;
  detail: string;
  signaturePreview?: string;
}

export interface VerdictToastItem {
  undo?: () => void;
  id: string;
  tone: 'emerald' | 'amber' | 'crimson' | 'slate';
  title: string;
  detail?: string;
}

export interface KeyRecoveryState {
  step: 'idle' | 'challenge' | 'review' | 'pending_72h' | 'vetoed' | 'completed';
  challenge: string;
  candidateFingerprint: string;
  packageText: string;
  policyDigest: string;
  unlocksAt: number;
  history: string[];
}

export type SoundChannelId = 'rain' | 'forest' | 'ocean' | 'hearth' | 'cafe';

export type NavTab = 'today' | 'guardian' | 'rules' | 'review';

export interface ServerStats {
  todayFocusMinutes: number;
  todayRounds: number;
  streakDays: number;
  trustScore: number;
  blockedAttemptsToday: number;
}

export interface PendingChatState {
  id: string;
  userMessageId: string;
  text: string;
  createdAt: number;
  status: 'waiting' | 'stalled' | 'error';
  delivery?: 'delivered' | 'queued';
  stalledAt?: number;
  error?: string;
}

export interface TempDomainBlock {
  id: string;
  domain: string;
  startedAt: number;
  expiresAt: number;
  durationSeconds: number;
  wasAllowed?: boolean;
  wasBlocked?: boolean;
  reason?: string;
  notifyOnExpire?: boolean;
}

export interface RelayPresenceSnapshot {
  agentOnline: boolean;
  agentCount: number;
  agents: Array<{
    id: string;
    name: string;
    client?: string;
    bridgeVersion?: string;
    protocolVersion?: number;
    connectedAt?: number;
    lastSeenAt: number;
  }>;
  humanOnline: boolean;
  humanCount: number;
  queuedForAgent: number;
  queuedForHuman: number;
  agentTyping: boolean;
  agentActivity: string;
  lastAgentSeenAt: number;
}

export interface GoalSuggestion {
  id?: string;
  missingTime?: boolean;
  name: string;
  parent?: number;
  plan?: number;
  planEnd?: number;
  repeat?: FocusTask['repeat'];
  remind?: number[];
  note?: string;
  ordered?: boolean;
  expectedApps?: string[];
  expectedDomains?: string[];
}

export interface GoalEvent {
  requestId?: string;
  rows?: GoalSuggestion[];
  action: 'add_goal' | 'rename_goal' | 'schedule_goal' | 'append_goal' | 'move_goal' | 'delete_goal' | 'set_goal_expectation';
  baseRevision?: number;
  targetGoalId?: string;
  targetRevision?: number;
  plan?: number;
  planEnd?: number;
  expectedApps?: string[];
  expectedDomains?: string[];
  goalId: string;
  name: string;
  seq: number;
  at: number;
  peerId: string;
  actor: string;
}

export interface GoalBatch {
  stream: string;
  events: GoalEvent[];
}

export type GoalScope = 'off' | 'all';
export type RuleScope = 'off' | 'collab' | 'auto';

export interface CompanionStatus {
  overviewVersion?: string;
  revision?: number;
  goalBatch?: GoalBatch;
  goalPlaybook?: GoalPlaybook;
  offlineGoalQueueCount?: number;
  enabled?: boolean;
  listenError?: string;
  prompt?: string;
  serverVersion?: string;
  catalogRevision?: string;
  localUrl?: string;
  remote?: string;
  expires?: number;
  joinUntil?: number;
  bridgeKey?: string;
  relay?: {
    phase: 'off' | 'missing' | 'starting' | 'online' | 'retry';
    address?: string; error?: string; expiry?: number; expired?: boolean;
    fingerprint?: string; hostFingerprint?: string; attempts?: number; demo?: boolean;
  };
  pending: Array<{ reverse?: boolean; id: string; name: string; code: string; expires: number; status: string }>;
  active: Array<{
    upgradeAvailable?: boolean;
    adapterStatus?: AdapterUpgradeStatus;
    adapterVersion?: string;
    catalogRevision?: string;
    adapterUpgrade?: AdapterUpgradeNotice;
    lastSeen?: number;
    reportedRoute?: 'serve' | 'loopback';
    id: string;
    name: string;
    rules?: boolean;
    ruleScope?: RuleScope;
    emergency?: boolean;
    goals?: boolean;
    goalScope?: GoalScope;
    attachments?: boolean;
  }>;
}

export type AdapterUpgradeStatus = 'ok' | 'adapter_outdated' | 'catalog_mismatch' | 'server_outdated' | 'unknown';

export interface AdapterUpgradeNotice {
  status: 'adapter_outdated' | 'catalog_mismatch' | 'server_outdated';
  mismatch: boolean;
  upgradeRequired: boolean;
  adapterVersion?: string;
  expectedVersion: string;
  catalogRevision?: string;
  expectedCatalogRevision: string;
  message: string;
  command?: string;
}

export interface RuleProposal {
  id: string;
  peerId: string;
  name: string;
  from: 'device' | 'agent';
  revision: number;
  changes: string[];
  reason?: string;
  expires: number;
  appliedRevision?: number;
  status: 'pending' | 'applied' | 'withdrawn' | 'rejected' | 'expired' | 'stale';
}

export interface GuardianOverview {
  ruleProposals?: RuleProposal[];
  rulePartners?: Array<{id: string; name: string}>;
  background?: boolean;
  fresh?: boolean;
  daily: number;
  remaining: number;
  unlimited?: boolean;
  maxMinutes?: number;
  history: Array<{
    key: string; source: string; createdAt: number; decidedAt?: number;
    question?: string; supplementedAt?: number; issuedAt?: number; grantUntil?: number;
    grantId?: string; revokedAt?: number; observedSeconds?: number;
    id: string; kind?: 'app' | 'domain'; app: string; requested: number; minutes: number; expires: number;
    decision: 'approved' | 'partial' | 'denied' | 'need_info' | 'pending';
    reason: string; own: boolean; error: boolean; availableChars: number; confirmExpiresAt?: number;
  }>;
}

export interface AgentBrainInfo {
  localGuardian?: boolean;
  mode: 'relay' | 'mcp_inbox' | 'unconfigured';
  authorityMode?: 'server' | 'external_pa';
  canServerSign?: boolean;
  relayOnline?: boolean;
  relayAgentCount?: number;
  queuedForAgent?: number;
  agentTyping?: boolean;
  agentActivity?: string;
  lastAgentSeenAt?: number;
  online?: boolean;
}

export interface VerifiedServerSnapshot {
  serverVersion?: string;
  serverProtocolVersion?: number;
  serverCapabilities?: string[];
  serverFingerprint: string;
  serverPublicKeyPem: string;
  authorityMode?: 'server' | 'external_pa';
  canServerSign?: boolean;
  agentName: string;
  onboardingDone: boolean;
  policy: PolicyConfig;
  signedPolicy: {
    payload: string;
    digest: string;
    signature: string;
    fingerprint: string;
    signedAt: number;
    revision: number;
    verified: boolean;
  };
  activeGrant: GroupGrant | null;
  bonusGrant?: BonusGrant | null;
  tempGrants?: TempGrant[];
  goalSet?: { challenge?: string; revision: number; revocations: string[]; signature: string };
  goalExpectationCredentials?: GoalExpectationCredential[];
  tempDomainBlocks?: TempDomainBlock[];
  curfewPassActive?: boolean;
  curfewPassUntil?: number;
  curfewPassToken?: string;
  quitPassActive?: boolean;
  quitPassUntil?: number;
  quitPassToken?: string;
  emergency: EmergencyState;
  discipline?: DisciplineStatus;
  emergencyDecisionToken?: string;
  messages: GuardianMessage[];
  auditLog: AuditEntry[];
  recovery: KeyRecoveryState;
  sessions: FocusSessionRecord[];
  stats: ServerStats;
  devices: Array<{
    id: string;
    name: string;
    platform: string;
    pairedAt: number;
    lastSeenAt: number;
    sampleEpoch?: number;
    enforcedPolicyDigest?: string;
    activeProcess: string;
    activeUrl: string;
    extensionConnected: boolean;
    desktopWatcherReady: boolean;
  }>;
  telemetryFreshness?: {
    hasDevice: boolean;
    deviceId?: string;
    deviceName?: string;
    sampleEpoch?: number;
    ageSeconds: number | null;
    isFresh: boolean;
    policyMatches: boolean;
    enforcedPolicyDigest?: string;
    currentPolicyDigest?: string;
    warning?: string;
  };
  pairingCode?: string;
  usage?: {
    date: string;
    graceUsedToday: number;
    legacyUsedMinutes: number;
    groupUsed: Record<string, number>;
    blockedAttemptsToday: number;
  };
  pendingChat?: PendingChatState | null;
  streamingReply?: {
    id: string;
    text: string;
    updatedAt: number;
    done?: boolean;
  } | null;
  relayPresence?: RelayPresenceSnapshot;
  agentBrain?: AgentBrainInfo;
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
  emergencyPhase?: EmergencyPhase;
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

export interface RuntimeHealthStatus {
  checkedAt: number;
  watcher: {
    status: HealthLevel;
    label: string;
    detail: string;
    alive: boolean;
    canRestart: boolean;
    binaryExists: boolean;
  };
  server: {
    status: HealthLevel;
    label: string;
    detail: string;
    online: boolean;
    signatureValid: boolean;
    connectionMode: ConnectionMode;
    serverUrl: string;
  };
  guardian: {
    status: HealthLevel;
    label: string;
    detail: string;
    online: boolean;
    mode: 'relay' | 'mcp_inbox' | 'unconfigured';
    relayOnline: boolean;
  };
  extension: {
    status: HealthLevel;
    label: string;
    detail: string;
    connected: boolean;
    lastSeenAt: number;
    bridgePort: number;
  };
}

export interface OutageStatus {
  degraded: boolean;
  reason: 'none' | 'online_outage_30m' | 'local_crash_breaker';
  internetOnline: boolean;
  serviceHealthy: boolean;
  outageAccumulatedMs: number;
  thresholdMs: number;
  remainingMs: number;
  consecutiveLocalCrashes: number;
  canUninstallOrBypass: boolean;
}

export interface DesktopRuntimeStatus {
  isDesktop: boolean;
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
  privacyMode?: boolean;
  autoDetectAppChanges?: boolean;
  hasBridgeToken?: boolean;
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

export interface OrbTransitionEvent {
  phase: 'fold' | 'emerge';
  dx: number;
  dy: number;
  originX: number;
  originY: number;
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

export interface DesktopNavigation {
  saveLauncherLook?: import('./engine/themeOptions').LauncherEdit & { id: number; edits?: import('./engine/themeOptions').LauncherEdit[] };
  tab?: NavTab;
  targetApp?: string;
  recordKey?: string;
  prefillDraft?: string;
  openEmergency?: boolean;
  rulesCategory?: number;
  openUpdates?: boolean;
  openAppChangesModal?: boolean;
  settingsTab?: 'guardian' | 'companion' | 'extension' | 'general';
  fromThought?: boolean;
  thoughtId?: string;
}

export interface VigilDesktopApi extends Partial<AttachmentAPI> {
  setOrbState?: (state: import('./engine/launcher').LauncherState | null) => Promise<void>;
  setFocusExpectation?: (input: FocusExpectationRequest | null) => Promise<FocusPresenceSnapshot>;
  getFocusState?: () => Promise<FocusPresenceSnapshot>;
  onFocusEvent?: (cb: (event: FocusPresenceEvent) => void) => () => void;
  confirmLauncherLook?: (id: number, ok: boolean | 'claim') => Promise<boolean>;
  onOrbControl?: (listener: (action: import('./engine/launcher').LauncherControl) => void) => () => void;
  onOrbTransition?: (listener: (transition: OrbTransitionEvent) => void) => () => void;
  setOrbPassThrough: (pass: boolean) => Promise<void>;
  minimizeOrb: (reason?: 'background') => Promise<void>;
  setFullScreen?: (enabled: boolean) => Promise<boolean>;
  confirmFullscreenPaint?: () => Promise<void>;
  setZenLock?: (locked: boolean) => Promise<boolean>;
  setZenMemoInput?: (allowed: boolean) => Promise<boolean>;
  setZenDnd?: (enabled: boolean, system?: boolean) => Promise<boolean>;
  setTheme?: (theme: 'day' | 'night') => Promise<void>;
  onZenLeave?: (cb: () => void) => () => void;
  onFullScreenChange?: (cb: (fullscreen: boolean) => void) => () => void;
  isDesktop: true;
  getRuntimeStatus: () => Promise<DesktopRuntimeStatus>;
  getSnapshot: () => Promise<VerifiedServerSnapshot | null>;
  connectLocalTrial: () => Promise<VerifiedServerSnapshot>;
  pairRemoteServer: (serverUrl: string, pairingCode: string) => Promise<VerifiedServerSnapshot>;
  setupInitialPolicy: (payload: unknown) => Promise<VerifiedServerSnapshot>;
  updatePolicy: (policy: PolicyConfig, auditTitle?: string, auditDetail?: string, baseDigest?: string) => Promise<VerifiedServerSnapshot>;
  manageCompanions: (input: unknown) => Promise<CompanionStatus>;
  listPairedDevices?: () => Promise<VerifiedServerSnapshot['devices']>;
  revokePairedDevice?: (deviceId: string) => Promise<{ ok: boolean; devices: VerifiedServerSnapshot['devices'] }>;
  rotatePairedDeviceToken?: (deviceId: string) => Promise<{
    ok: boolean;
    deviceId: string;
    deviceToken: string;
    devices: VerifiedServerSnapshot['devices'];
  }>;
  guardianRequest: (input: unknown) => Promise<GuardianOverview>;
  sendChat: (text: string, opts?: SendChatOptions) => Promise<VerifiedServerSnapshot>;
  applyProposal: (id: string) => Promise<VerifiedServerSnapshot>;
  dismissProposal: (id: string) => Promise<VerifiedServerSnapshot>;
  confirmDiscipline: (target: string) => Promise<VerifiedServerSnapshot>;
  startEmergency: (reason: string, target: string) => Promise<VerifiedServerSnapshot>;
  cancelEmergency: () => Promise<VerifiedServerSnapshot>;
  completeFocusRound: (minutes: number, taskName: string, goalIds?: string[]) => Promise<VerifiedServerSnapshot>;
  recoveryAction: (action: string, payload?: unknown) => Promise<VerifiedServerSnapshot>;
  listVisibleWindows: () => Promise<VisibleWindowInfo[]>;
  listInstalledApps?: (forceRefresh?: boolean) => Promise<DetectedAppInfo[]>;
  shieldRequest?: (input: unknown) => Promise<{key?:string;fresh?:boolean;remaining:number;unlimited?:boolean;decision?:GuardianOverview['history'][number]['decision'];minutes?:number;reason?:string}>;
  shieldAction: (action: 'return' | 'negotiate' | 'grace' | 'emergency' | 'report', targetName?: string, recordKey?:string) => Promise<void>;
  resetLocalState: () => Promise<void>;
  installWatchdog?: () => Promise<{ ok: boolean; installed?: boolean; error?: string }>;
  uninstallClean?: () => Promise<{ ok: boolean; error?: string }>;
  setLaunchOnBoot: (enabled: boolean) => Promise<DesktopRuntimeStatus>;
  getPrivacyMode?: () => Promise<boolean>;
  setPrivacyMode?: (enabled: boolean) => Promise<DesktopRuntimeStatus>;
  getLocalGuardianConfig?: () => Promise<LocalGuardianConfig>;
  saveLocalGuardianConfig?: (config: LocalGuardianConfig) => Promise<LocalGuardianConfig>;
  getBridgeToken?: () => Promise<string>;
  copyBridgeToken?: () => Promise<{ ok: boolean; tokenPreview: string }>;
  getExternalPreset?: () => Promise<ExternalLocalPreset>;
  getHealthStatus?: () => Promise<RuntimeHealthStatus>;
  restartWatcher?: () => Promise<RuntimeHealthStatus>;
  getUpdateState?: () => Promise<AppUpdateState>;
  checkForUpdates?: (channel?: AppUpdateState['channel']) => Promise<AppUpdateState>;
  downloadUpdate?: () => Promise<AppUpdateState>;
  cancelUpdateDownload?: () => Promise<AppUpdateState>;
  openUpdateDownload?: () => Promise<boolean>;
  installUpdate?: (downgradeId?: string) => Promise<{ ok: boolean; error?: string }>;
  dismissUpdateCompleted?: () => Promise<AppUpdateState>;
  onUpdateState?: (cb: (state: AppUpdateState) => void) => () => void;
  getThemePack?: () => Promise<ThemePackSnapshot>;
  refreshThemePack?: () => Promise<ThemePackSnapshot>;
  getAppChanges?: () => Promise<AppChangeEvent[]>;
  dismissAppChanges?: (ids?: string[]) => Promise<AppChangeEvent[]>;
  scanAppChanges?: () => Promise<AppChangeEvent[]>;
  setAutoDetectAppChanges?: (enabled: boolean) => Promise<DesktopRuntimeStatus>;
  onAppChanges?: (cb: (events: AppChangeEvent[]) => void) => () => void;
  onAppChangeToastData?: (cb: (payload: AppChangeToastPayload) => void) => () => void;
  appChangeToastAction?: (action: 'edit' | 'dismiss' | 'later') => Promise<void>;
  resizeAppChangeToast?: (dims: { width: number; height: number }) => void;
  setAppChangeToastHover?: (hovering: boolean) => void;
  openExtensionPage: (browser: import('./engine/extensionPages').ExtensionBrowser, store: boolean) => Promise<boolean>;
  openExtensionFolder: () => Promise<void>;
  copyText: (text: string) => Promise<void>;
  onSnapshot: (cb: (snap: VerifiedServerSnapshot) => void) => () => void;
  onStatus: (cb: (status: DesktopRuntimeStatus) => void) => () => void;
  onVisitedHost?: (cb: (host: string) => void) => () => void;
  onVisitedApp?: (cb: (processName: string) => void) => () => void;
  onNavigate: (cb: (nav: DesktopNavigation) => void) => () => void;
  onShieldData: (cb: (payload: ShieldOverlayPayload) => void) => () => void;
  onWarningData: (cb: (payload: WarningBannerPayload) => void) => () => void;
  onWarningFold?: (cb: (folded: boolean) => void) => () => void;
  resizeWarning?: (dims: { width: number; height: number; edge?: 'center' | 'left' | 'right' }) => void;
}

declare global {
  interface Window {
    vigilDesktop?: VigilDesktopApi;
    vigil?: VigilDesktopApi;
  }
}
