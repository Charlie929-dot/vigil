import { DEFAULT_SERVER_URL } from '../server/limits.js';
import { useLook, useResetAppearance } from './components/Appearance';
import { initial as initialSkin, saveChoice } from './engine/focusMedia';
import { preferences, inTour, tourId } from './engine/tourFrame';
import { useAppUpdate } from './engine/useAppUpdate';
import { GuardianOrbit } from './components/Workbench';
import { FeatureGuide, useExploration } from './components/FeatureGuide';
import type { TourTarget } from './engine/exploration';
import { TOUR_FOCUS_EXPECT_GOAL_ID, tourLive, type TourLiveEffect } from './engine/tourLive';
import { useGuardianDesk } from './engine/guardianDesk';
import { useAutoDay, useGoalSnapshotSync, useGoals } from './engine/useGoals';
import { useAssistantDelivery } from './engine/useAssistantDelivery';
import { DesktopLauncher } from './components/DesktopLauncher';
import { LauncherThoughts } from './components/LauncherThoughts';
import { useLauncherThoughts } from './engine/useLauncherThoughts';
import { locateThought, highlightThought } from './engine/thoughtTarget';
import { type TimerThoughtNotice } from './engine/thoughts';
import { QuitPrompt } from './components/Orbit';
import { guardianStatus } from '../server/status';
import { Component, type ErrorInfo, lazy, memo, type ReactNode, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { devDesktopBridge, triggerMinimizeAction } from './engine/devDesktopBridge';
import {
  AlertTriangle,
  PackagePlus,
  ShieldCheck,
  SlidersHorizontal,
} from 'lucide-react';
import type {
  AppChangeEvent,
  AutoPauseReason,
  DesktopRuntimeStatus,
  FocusPresenceEvent,
  FocusPresenceSnapshot,
  FocusTask,
  LocalGuardianConfig,
  OrbTransitionEvent,
  PolicyConfig,
  VerdictToastItem,
  VerifiedServerSnapshot,
} from './types';
import { createVigilClient, type VigilClient } from './engine/client';
import { countActivePendingProposals, createClientMessageId } from './engine/chatHelpers';
import { soundscapeEngine } from './engine/audio';
import { buildUsageSummary, createEmptyPolicy } from './engine/policy';
import { evaluateServerCompatibility } from './engine/version';
import { OnboardingWizard } from './components/OnboardingWizard';
import { MemoRecorder, useFocusMemo } from './components/FocusMemo';
import { TodayView, QuotaDialog } from './components/TodayView';
import {
  autoPauseTimer,
  autoResumeTimer,
  changeTimer,
  clockLabel,
  freshTimer,
  hasProgress,
  loadTimerDurations,
  advanceTimer,
  deadlineTimer,
  isCountUp,
  timerDue,
  playSoftChime,
  saveTimerDurations,
  timerTotalSeconds,
  MAX_SESSION_SECONDS,
  type Timer,
  type TimerAction,
  type TimerDurations,
} from './engine/focusTimer';
import { describeGoalAllowance } from './engine/goalExpectationAllowances';
import { liveRoundMembers, resolveRoundExpectation, type ResolvedExpectation } from './engine/focusExpectation';
import { buildRoundFocusView, focusStatusFromPresence, type FocusUiStatus } from './engine/focusStatus';

import { PlanReminder } from './components/PlanReminder';
import { setZenMemoInput } from './engine/fullscreen';
import { useZenSession } from './engine/useZenSession';
import type { GoalCommand } from './components/GoalBoard';
import { appendToast, removeToast } from './engine/toasts';
import { useAnimatedClose } from './engine/useAnimatedClose';
import { useShellNavigation } from './engine/useShellNavigation';
import { unreadGoals } from './engine/goals';
import { leaveRound, roundSeconds } from './engine/roundChange';
import { creditIds, selection } from './engine/goalTree';
import {
  computeLiveGoalTotals,
  createFocusLedger,
  deriveRoundGoalIds,
  deriveRoundTaskName,
  freezeLedgerSegment,
  markLedgerFlushed,
  snapshotLiveRound,
  type ActiveFocusLedger,
} from './engine/focusLedger';
import { useSecondsLeft } from './components/TimerControls';
import { GuardianRequests } from './components/GuardianRequests';
import { GuardianChatView } from './components/GuardianChatView';
import { RulesView } from './components/RulesView';
import { ReviewView } from './components/ReviewView';
import { SettingsDrawer, type SettingsTab } from './components/SettingsDrawer';
import { EmergencyModal } from './components/EmergencyModal';
import { VerdictToast } from './components/VerdictToast';
import { NativeShieldOverlay } from './components/NativeShieldOverlay';
import { NativeWarningPill } from './components/NativeWarningPill';
import { NativeAppChangeToast } from './components/NativeAppChangeToast';
import { AppChangeModal } from './components/AppChangeModal';
import { unresolvedAppChanges } from './engine/appChangeRules';
import { UpdateModal } from './components/UpdateModal';

const AssistantTools = import.meta.env.DEV && devDesktopBridge && !inTour
  ? lazy(() => import('./components/DevAssistantPreview').then(m => ({ default: m.DevAssistantPreview })))
  : null;

const DevDesktopStage = devDesktopBridge
  ? lazy(() => import('./components/DevDesktopStage').then((m) => ({ default: m.DevDesktopStage })))
  : null;

const tourShield = {
  verdict: 'SHIELD',
  localGuardian: true,
  targetName: 'Bilibili',
  processName: 'bilibili',
  headline: 'Bilibili 今日额度已用完',
  reason: '当前处于专注守护时段。点击下方「快捷申请」即可体验真实的 4 秒呼吸缓冲。',
  matchedRule: 'group_budget',
  agentName: '外部助手',
  agentMessage: '',
  graceRemaining: 2,
  graceMinutes: 2,
  curfewEnd: '07:00',
} as const;

const INITIAL_TASKS: FocusTask[] = [];

const LOCAL_PREFS_KEY = 'vigil-ui-prefs-v2';

function loadUiPrefs(): { theme: 'day' | 'night'; tasks: FocusTask[] } {
  try {
    const raw = preferences.getItem(LOCAL_PREFS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as { theme?: 'day' | 'night'; tasks?: FocusTask[] };
      return {
        theme: parsed.theme === 'night' ? 'night' : 'day',
        tasks: Array.isArray(parsed.tasks) ? parsed.tasks : INITIAL_TASKS,
      };
    }
  } catch {
    // ignore
  }
  return { theme: 'day', tasks: INITIAL_TASKS };
}

const DEFAULT_RUNTIME: DesktopRuntimeStatus = {
  isDesktop: false,
  connectionMode: 'unconfigured',
  serverUrl: DEFAULT_SERVER_URL,
  paired: false,
  serverOnline: false,
  relayConnected: false,
  agentOnline: false,
  agentTyping: false,
  agentActivity: '',
  authorityMode: 'server',
  dpapiProtected: false,
  signatureValid: true,
  watcherReady: false,
  extensionConnected: false,
  launchOnBoot: false,
  privacyMode: false,
  hasBridgeToken: false,
  activeProcess: '',
  activeWindowTitle: '',
  extensionPath: 'extension/',
};

class AppErrorBoundary extends Component<
  { children: ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('VIGIL UI ErrorBoundary caught:', error, info);
  }

  render() {
    if (this.state.error) {
      return (
        <div className="app-shell" style={{ display: 'grid', placeItems: 'center', padding: 24 }}>
          <div className="card" style={{ maxWidth: 440, textAlign: 'center', display: 'flex', flexDirection: 'column', gap: 12 }}>
            <strong style={{ fontSize: 16 }}>界面遇到异常</strong>
            <div style={{ fontSize: 13, color: 'var(--ink-secondary)', wordBreak: 'break-word' }}>
              {this.state.error.message || '发生了未预期的渲染错误'}
            </div>
            <div style={{ display: 'flex', justifyContent: 'center', gap: 8 }}>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => this.setState({ error: null })} data-tool="command"
              >
                重试渲染
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => window.location.reload()} data-tool="command"
              >
                重新加载
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

// Load scenario data only inside the isolated renderer, never as a live-client fallback.
// Resolve the development adapter before onboarding can connect the web client.
const DevShell = import.meta.env.DEV && devDesktopBridge && !inTour ? lazy(async () => {
  const { createDevSimClient } = await import('./engine/devDesktopSim');
  const client = createDevSimClient(createVigilClient());
  return { default: () => <MainAppShell demoClient={client} /> };
}) : null;

const TourShell = inTour ? lazy(async () => {
  const { createTourClient } = await import('./engine/tourClient');
  const client = createTourClient(tourId);
  return { default: () => <MainAppShell demoClient={client} /> };
}) : null;

export function App() {
  const [hashRoute, setHashRoute] = useState(() => window.location.hash || '');

  useEffect(() => {
    const onHash = () => setHashRoute(window.location.hash || '');
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useLayoutEffect(() => {
    if (
      !hashRoute.startsWith('#/warning') &&
      !hashRoute.startsWith('#/shield') &&
      !hashRoute.startsWith('#/app-change-toast')
    ) return;
    const syncTheme = () => { document.documentElement.dataset.theme = loadUiPrefs().theme; };
    const onStorage = (event: StorageEvent) => {
      if (!event.key || event.key === LOCAL_PREFS_KEY) syncTheme();
    };
    syncTheme();
    window.addEventListener('storage', onStorage);
    document.addEventListener('visibilitychange', syncTheme);
    return () => {
      window.removeEventListener('storage', onStorage);
      document.removeEventListener('visibilitychange', syncTheme);
    };
  }, [hashRoute]);

  if (hashRoute === '#/quit') return <QuitPrompt theme={loadUiPrefs().theme}/>;
  if (hashRoute === '#/launcher-panel') return <DesktopLauncher panel/>;
  if (hashRoute === '#/launcher') return <DesktopLauncher/>;
  if (hashRoute === '#/launcher-thoughts') return <LauncherThoughts/>;

  if (hashRoute.startsWith('#/shield')) {
    return (
      <AppErrorBoundary>
        <NativeShieldOverlay />
      </AppErrorBoundary>
    );
  }
  if (hashRoute.startsWith('#/warning')) {
    return (
      <AppErrorBoundary>
        <NativeWarningPill />
      </AppErrorBoundary>
    );
  }
  if (hashRoute.startsWith('#/app-change-toast')) {
    return (
      <AppErrorBoundary>
        <NativeAppChangeToast />
      </AppErrorBoundary>
    );
  }

  const shell = TourShell ? <TourShell /> : DevShell ? <DevShell /> : <MainAppShell />;
  return (
    <AppErrorBoundary>
      <Suspense fallback={inTour ? <div role="status">正在准备演示…</div> : <div role="status" aria-live="polite" />}>
        {DevDesktopStage ? <DevDesktopStage>{shell}</DevDesktopStage> : shell}
      </Suspense>
    </AppErrorBoundary>
  );
}

const KeepAlivePane = memo(
  function KeepAlivePane({
    active,
    className,
    'data-tour': dataTour,
    children,
  }: {
    active: boolean;
    className?: string;
    'data-tour'?: string;
    children: ReactNode;
  }) {
    return (
      <div className={className ?? 'keep-alive-pane'} hidden={!active} data-tour={dataTour}>
        {children}
      </div>
    );
  },
  (prev, next) => !prev.active && !next.active,
);

function MainAppShell({ demoClient }: { demoClient?: VigilClient }) {
  const client = useMemo(() => demoClient ?? createVigilClient(), [demoClient]);
  const initialPrefs = useMemo(() => loadUiPrefs(), []);

  const [theme, setTheme] = useState<'day' | 'night'>(initialPrefs.theme);
  const goals = useGoals(initialPrefs.tasks, LOCAL_PREFS_KEY);
  const { tasks, dispatch: dispatchGoal } = goals;
  const [assistantToolsOpen, setAssistantToolsOpen] = useState(false);
  const advancePreviewTimer = useCallback(() => {
    const now = Date.now();
    setTimer(prev => {
      if (!prev.endsAt || timerDue(prev, now)) return prev;
      const jump = isCountUp(prev) ? Math.min(25 * 60000, prev.endsAt - now)
        : Math.max(0, prev.endsAt - now - 3000);
      return { ...prev, endsAt: prev.endsAt - jump,
        deadlineAt: prev.deadlineAt ? prev.deadlineAt - jump : undefined,
        activeSince: prev.activeSince === undefined ? undefined : prev.activeSince - jump };
    });
  }, []);

  const [quotaOpen, setQuotaOpen] = useState(false);
  const [celebrating, setCelebrating] = useState(false);
  const [demoExtraRounds, setDemoExtraRounds] = useState(0);
  const celebrateTimerRef = useRef<number | null>(null);
  const settingsCloseTimerRef = useRef<number | null>(null);
  const emergencyCloseTimerRef = useRef<number | null>(null);
  const shortcutsBlockedRef = useRef(false);
  const {
    tab,
    setTab,
    orbAbsorbTick,
    setOrbAbsorbTick,
    navigateTab,
  } = useShellNavigation({
    shortcutsBlockedRef,
  });
  useEffect(() => () => {
    if (celebrateTimerRef.current !== null) window.clearTimeout(celebrateTimerRef.current);
  }, []);
  const regionLook = useLook(tab);
  const workspace = useRef<HTMLElement>(null);
  const workspaceScrolledRef = useRef(false);
  useEffect(() => {
    if (!tab || !workspaceScrolledRef.current) return;
    workspaceScrolledRef.current = false;
    if (workspace.current) workspace.current.scrollTop = 0;
  }, [tab]);
  const [mountedTabs, setMountedTabs] = useState<{ today: boolean; guardian: boolean; rules: boolean; review: boolean }>({
    today: false,
    guardian: false,
    rules: false,
    review: false,
  });
  useEffect(() => {
    if (!tab) return;
    setMountedTabs((prev) => (prev[tab] ? prev : { ...prev, [tab]: true }));
  }, [tab]);
  const [draft, setDraft] = useState('');
  const [runtime, setRuntime] = useState<DesktopRuntimeStatus>(DEFAULT_RUNTIME);
  const [snapshot, setSnapshot] = useState<VerifiedServerSnapshot | null>(null);
  const [bootLoaded, setBootLoaded] = useState(false);

  const [showOnboarding, setShowOnboarding] = useState(false);
  const [onboardingStartStep, setOnboardingStartStep] = useState(1);
  const settingsModal = useAnimatedClose(settingsCloseTimerRef);
  const { open: settingsOpen, setOpen: setSettingsOpen, closing: settingsClosing, setClosing: setSettingsClosing } = settingsModal;
  const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTab>('guardian');
  const emergencyModal = useAnimatedClose(emergencyCloseTimerRef);
  const { open: emergencyOpen, setOpen: setEmergencyOpen, closing: emergencyClosing, setClosing: setEmergencyClosing } = emergencyModal;
  const [detectedAppChanges, setPendingAppChanges] = useState<AppChangeEvent[]>([]);
  const pendingAppChanges = useMemo(
    () => unresolvedAppChanges(snapshot?.policy, detectedAppChanges),
    [snapshot?.policy, detectedAppChanges],
  );
  const [appChangeModalOpen, setAppChangeModalOpen] = useState(false);
  useEffect(() => {
    if (appChangeModalOpen && pendingAppChanges.length === 0) setAppChangeModalOpen(false);
  }, [appChangeModalOpen, pendingAppChanges.length]);
  const [pendingRulesDraft, setPendingRulesDraft] = useState<{ id: string; nextPolicy: PolicyConfig } | null>(null);
  const [requestedRulesCategory, setRequestedRulesCategory] = useState<{ id: number; category: number } | null>(null);
  const [rulesModalOpen, setRulesModalOpen] = useState(false);
  const [recentVisitedHosts, setRecentVisitedHosts] = useState<string[]>([]);
  const recentHostsSimulated = !client.onVisitedHost && inTour;
  useEffect(() => {
    if (!client.onVisitedHost) {
      if (recentHostsSimulated) {
        setRecentVisitedHosts(['docs.python.org', 'github.com', 'bilibili.com', 'chatgpt.com']);
      }
      return;
    }
    return client.onVisitedHost((rawHost) => {
      const clean = String(rawHost || '').trim().toLowerCase().replace(/^www\./, '');
      if (!clean || clean.length > 253 || !clean.includes('.')) return;
      setRecentVisitedHosts((prev) =>
        prev[0] === clean ? prev : [clean, ...prev.filter((host) => host !== clean)].slice(0, 12),
      );
    });
  }, [client, recentHostsSimulated]);
  const [appChangesVersion, setAppChangesVersion] = useState(0);
  const [toasts, setToasts] = useState<VerdictToastItem[]>([]);
  const [orbMotion, setOrbMotion] = useState<OrbTransitionEvent | null>(null);
  const orbMotionTimerRef = useRef<number | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [timerThought, setTimerThought] = useState<TimerThoughtNotice | null>(null);
  const [thoughtEvent, setThoughtEvent] = useState<{ id: string; jump: boolean }>();
  const [thoughtVisited, setThoughtVisited] = useState(false);

  useEffect(() => {
    const onEvt = (evt: OrbTransitionEvent) => {
      if (orbMotionTimerRef.current !== null) {
        window.clearTimeout(orbMotionTimerRef.current);
        orbMotionTimerRef.current = null;
      }
      setOrbMotion(evt);
      orbMotionTimerRef.current = window.setTimeout(
        () => {
          orbMotionTimerRef.current = null;
          setOrbMotion((curr) => (curr === evt ? null : curr));
        },
        140,
      );
    };
    const u1 = window.vigilDesktop?.onOrbTransition?.(onEvt);
    const u2 = devDesktopBridge?.onOrbTransition(onEvt);
    return () => {
      u1?.();
      u2?.();
      if (orbMotionTimerRef.current !== null) {
        window.clearTimeout(orbMotionTimerRef.current);
        orbMotionTimerRef.current = null;
      }
    };
  }, []);

  const orbMotionClass = orbMotion ? ` orb-motion-${orbMotion.phase}` : '';

  // Lifted wall-clock Pomodoro timer state (persists across tab switches & snapshot updates)
  const [timerDurations, setTimerDurations] = useState<Required<TimerDurations>>(() => loadTimerDurations());
  const timerDurationsRef = useRef<Required<TimerDurations>>(timerDurations);
  timerDurationsRef.current = timerDurations;
  const [cycleCompleted, setCycleCompleted] = useState(0);
  const [timer, setTimer] = useState(() => {
    const initial = freshTimer('focus', timerDurationsRef.current);
    const saved = preferences.getItem('vigil.timer.lastMode');
    return saved === 'flow' || saved === 'deadline' || saved === 'short' || saved === 'long'
      ? changeTimer(initial, saved, Date.now(), timerDurationsRef.current) : initial;
  });
  const timerSecondsLeft = useSecondsLeft(timer);
  const currentTimer = useRef(timer);
  useLayoutEffect(() => { currentTimer.current = timer; }, [timer]);
  const flushLedgerRef = useRef<(opts?: {
    at?: number;
    finalize?: boolean;
    submitServer?: boolean;
    timerOverride?: Timer;
    minSeconds?: number;
    autoPauseCount?: number;
  }) => void>(() => {});
  const actOnTimer = useCallback((action: TimerAction) => {
    const now = Date.now();
    const prev = currentTimer.current;
    if (
      prev.mode === 'focus' &&
      hasProgress(prev, timerDurationsRef.current) &&
      (action === 'reset' || action === 'pomodoro' || action === 'flow' || action === 'deadline' || action === 'short' || action === 'long')
    ) {
      flushLedgerRef.current({ at: now, finalize: true, submitServer: true, timerOverride: prev });
    }
    if (['pomodoro', 'focus', 'flow', 'deadline', 'short', 'long'].includes(action))
      preferences.setItem('vigil.timer.lastMode', action);
    setTimer(cur => changeTimer(cur, action, now, timerDurationsRef.current));
  }, []);
  const handleUpdateTimerDurations = useCallback((next: TimerDurations) => {
    const saved = saveTimerDurations(next);
    setTimerDurations(saved);
    timerDurationsRef.current = saved;
    setTimer(prev => (prev.endsAt || prev.kind ? prev : freshTimer(prev.mode, saved)));
  }, []);
  const handleSetDeadline = useCallback((at: number) => {
    const now = Date.now();
    setTimer(prev => prev.kind === 'deadline' && !hasProgress(prev)
      ? deadlineTimer(at, now, prev.returnToFlow) : prev);
  }, []);
  const handleSkipTimerPhase = useCallback(() => {
    const now = Date.now();
    if (timerDue(timer, now)) return;
    if (timer.mode === 'focus' && hasProgress(timer, timerDurationsRef.current)) {
      flushLedgerRef.current({ at: now, finalize: true, submitServer: true, timerOverride: timer });
    }
    const { next, cycle } = advanceTimer(timer, cycleCompleted, timerDurationsRef.current, now, true);
    setCycleCompleted(cycle);
    setTimer(next);
  }, [timer, cycleCompleted]);
  const openSettingsAt = useCallback((nextTab: SettingsTab = 'guardian') => {
    setSettingsInitialTab(nextTab);
    settingsModal.openNow();
  }, [settingsModal.openNow]);

  const updates = useAppUpdate();
  const previewUpdateRef = useRef(updates.previewUpdate);
  previewUpdateRef.current = updates.previewUpdate;
  const simulateUpdateRef = useRef(updates.handleSimulateUpdate);
  simulateUpdateRef.current = updates.handleSimulateUpdate;
  const simulateUpdateCompletedRef = useRef(updates.handleSimulateUpdateCompleted);
  simulateUpdateCompletedRef.current = updates.handleSimulateUpdateCompleted;
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const openUpdates = useCallback(() => {
    setUpdateModalOpen(true);
  }, []);
  const updateCompleted = updates.updateState.justUpdated;
  const shownUpdateCompletedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!updateCompleted) return;
    const key = `${updateCompleted.toVersion}|${updateCompleted.installedAt ?? ''}`;
    if (shownUpdateCompletedRef.current === key) return;
    shownUpdateCompletedRef.current = key;
    setUpdateModalOpen(true);
  }, [updateCompleted]);

  useEffect(() => {
    const control = (action: import('./engine/launcher').LauncherControl) => {
      if (action === 'earlier' || action === 'later') {
        const now = Date.now();
        setTimer(prev => {
          if (!prev.deadlineAt || hasProgress(prev)) return prev;
          const at = prev.deadlineAt + (action === 'later' ? 1 : -1) * 300000;
          return at > now && at - now <= MAX_SESSION_SECONDS * 1000
            ? deadlineTimer(at, now, prev.returnToFlow) : prev;
        });
        return;
      }
      if ((action === 'flow' || action === 'pomodoro' || action === 'deadline') && hasProgress(currentTimer.current)) return;
      actOnTimer(action);
    };
    const u1 = window.vigilDesktop?.onOrbControl?.(control);
    const u2 = devDesktopBridge?.onOrbControl(control);
    const u3 = devDesktopBridge?.onNavigate((nav) => {
      if (nav.openUpdates) openUpdates();
      if (nav.simulateUpdate) {
        simulateUpdateRef.current();
      }
      if (nav.simulateUpdateRestart) {
        simulateUpdateCompletedRef.current();
      }
      if (nav.tab === 'today' || nav.tab === 'guardian' || nav.tab === 'rules' || nav.tab === 'review') {
        navigateTab(nav.tab);
      }
      if (typeof nav.rulesCategory === 'number') {
        setRequestedRulesCategory({ id: Date.now(), category: nav.rulesCategory });
      }
      if (nav.openAppChangesModal) {
        setAppChangeModalOpen(true);
      }
      if (nav.openEmergency) emergencyModal.openNow();
      if (nav.settingsTab) openSettingsAt(nav.settingsTab);
      if (nav.thoughtId) setThoughtEvent({ id: nav.thoughtId, jump: !!nav.fromThought });
      if (nav.fromThought) setThoughtVisited(true);
    });
    const u5 = devDesktopBridge?.onAppChanges((events) => {
      setPendingAppChanges(events);
      setAppChangesVersion((v) => v + 1);
    });
    const u4 = devDesktopBridge?.onDemoRound(() => {
      setDemoExtraRounds((n) => (n >= 8 ? 0 : n + 1));
      setCelebrating(true);
      if (celebrateTimerRef.current !== null) window.clearTimeout(celebrateTimerRef.current);
      celebrateTimerRef.current = window.setTimeout(() => {
        celebrateTimerRef.current = null;
        setCelebrating(false);
      }, 5000);
    });
    return () => {
      u1?.();
      u2?.();
      u3?.();
      u4?.();
      u5?.();
    };
  }, [actOnTimer, navigateTab, openUpdates, emergencyModal.openNow, openSettingsAt]);
  const lastCompletedRef = useRef<typeof timer | null>(null);
  const chosenGoals = goals.state ? selection(goals.state) : null;
  const selectedName = chosenGoals?.name ?? '自由专注';
  const [roundTasks, setRoundTasks] = useState<typeof tasks>([]);
  const roundTasksRef = useRef<typeof tasks>([]);
  const roundLiveKey = useMemo(
    () => {
      const ids = new Set(liveRoundMembers(roundTasks, tasks).map(task => task.id));
      return JSON.stringify(tasks.filter(task => ids.has(task.id))
        .map(task => [task.id, task.expectedApps, task.expectedDomains]));
    },
    [roundTasks, tasks],
  );
  const authorizedRoundKey = useMemo(() => {
    const ids = new Set(liveRoundMembers(roundTasks, tasks).map(task => task.id));
    return JSON.stringify(tasks.filter(task => ids.has(task.id) &&
      describeGoalAllowance(task, snapshot?.goalExpectationCredentials) === 'authorized').map(task => task.id));
  }, [roundTasks, tasks, snapshot?.goalExpectationCredentials]);
  const setRound = useCallback((next: typeof tasks) => {
    roundTasksRef.current = next;
    setRoundTasks(next);
  }, []);
  const [roundPrompt, setRoundPrompt] = useState(false);
  useEffect(() => {
    if (timer.endsAt) setRoundPrompt(false);
  }, [timer.endsAt]);
  const [goalCommand, setGoalCommand] = useState<GoalCommand>();
  const wasFocusing=useRef(false);
  const roundToken = useRef<symbol | null>(null);
  const ledgerRef = useRef<ActiveFocusLedger | null>(null);
  const selectedTaskNameRef = useRef(selectedName);
  const autoPauseCountRef = useRef(0);
  const prevAutoPausedRef = useRef<AutoPauseReason | undefined>(undefined);
  const focusing = timer.mode === 'focus' && hasProgress(timer, timerDurations);
  useAutoDay(goals, focusing);
  useLayoutEffect(() => {
    roundToken.current = focusing ? Symbol() : null;
    return () => { roundToken.current = null; };
  }, [focusing]);
  const focusingRef = useRef(focusing);
  focusingRef.current = focusing;
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;
  const activeRoundGoalIds = useMemo(
    () => (focusing ? new Set(creditIds(tasks, roundTasks)) : new Set<string>()),
    [focusing, tasks, roundTasks],
  );
  const liveGoalTotals = useMemo(
    () => computeLiveGoalTotals(
      goals.state?.totals,
      focusing ? ledgerRef.current : null,
      focusing ? roundSeconds(timer, Date.now()) : 0,
    ),
    [goals.state?.totals, focusing, timer, timerSecondsLeft, roundTasks],
  );
  const [roundExpected, setRoundExpected] = useState<ResolvedExpectation | null>(null);
  const roundExpectedRef = useRef<ResolvedExpectation | null>(null);
  const [focusStatus, setFocusStatus] = useState<FocusUiStatus>({ state: 'inactive' });
  // Machine token of the accepted registration; -1 while invalidated or awaiting a replacement.
  const focusTokenRef = useRef(-1);
  // Highest machine token observed for the current client epoch, used to reject old-token events.
  const focusTokenFloorRef = useRef(0);
  const focusRegistrationRef = useRef<{ key: string } | null>(null);
  const focusPendingRef = useRef<{ key: string; attempt: number; minToken: number; since: number } | null>(null);
  const focusAttemptRef = useRef(0);
  const focusOrderRef = useRef(0);
  const focusClientEpochRef = useRef(0);
  const focusIgnoreBeforeRef = useRef(0);
  const systemPausedRef = useRef(false);
  const systemPausedAtRef = useRef(0);

  // A remote rename or rollback must not relabel a running or paused round.
  useLayoutEffect(() => {
    if (!focusing||!wasFocusing.current) { selectedTaskNameRef.current = selectedName; }
    if (focusing && !wasFocusing.current) {
      const initialMembers = chosenGoals?.chosen ?? [];
      const initialIds = chosenGoals?.ids ?? [];
      ledgerRef.current = createFocusLedger(crypto.randomUUID(), Date.now(), initialIds, initialMembers);
      autoPauseCountRef.current = 0;
      prevAutoPausedRef.current = undefined;
      setRound(initialMembers);
    }
    if (!focusing && wasFocusing.current) {
      setRound([]);
      setRoundPrompt(false);
      autoPauseCountRef.current = 0;
      prevAutoPausedRef.current = undefined;
    }
    wasFocusing.current=focusing;
  }, [focusing, selectedName, goals.state]);

  // Count each auto-pause episode once; reason upgrades/downgrades stay in the same episode.
  useLayoutEffect(() => {
    const prev = prevAutoPausedRef.current;
    const curr = timer.autoPaused;
    if (curr && !prev && focusing && timer.mode === 'focus') autoPauseCountRef.current += 1;
    prevAutoPausedRef.current = curr;
  }, [timer, focusing]);

  // Fixed round snapshot: resolve only at focus start and round member changes, never on policy edits.
  // Member changes re-resolve every member from the latest stored fields by id (snapshot fallback).
  useLayoutEffect(() => {
    if (!focusing) {
      roundExpectedRef.current = null;
      setRoundExpected(null);
      return;
    }
    const next = resolveRoundExpectation(
      liveRoundMembers(roundTasksRef.current, tasksRef.current),
      tasksRef.current,
    );
    roundExpectedRef.current = next;
    setRoundExpected(next);
  }, [focusing, roundTasks, roundLiveKey]);

  const noteMachineToken = useCallback((token: unknown) => {
    if (typeof token === 'number' && Number.isFinite(token) && token > focusTokenFloorRef.current) {
      focusTokenFloorRef.current = token;
    }
  }, []);

  const applySystemSnapshot = useCallback((snap: FocusPresenceSnapshot | null | undefined) => {
    if (!snap) return;
    focusOrderRef.current += 1;
    systemPausedRef.current = snap.systemPaused === true;
    if (typeof snap.at === 'number' && Number.isFinite(snap.at)) systemPausedAtRef.current = snap.at;
    noteMachineToken(snap.token);
    if (snap.systemPaused === true) {
      const at = systemPausedAtRef.current || Date.now();
      setTimer(prev => {
        if (prev.mode !== 'focus') return prev;
        if (!prev.endsAt && !prev.autoPaused) return prev;
        return autoPauseTimer(prev, 'device', at, timerDurationsRef.current);
      });
    }
  }, [noteMachineToken]);

  const resetFocusSession = useCallback(() => {
    focusClientEpochRef.current += 1;
    focusAttemptRef.current += 1;
    focusPendingRef.current = null;
    focusRegistrationRef.current = null;
    focusTokenRef.current = -1;
    focusTokenFloorRef.current = 0;
    focusOrderRef.current += 1;
    focusIgnoreBeforeRef.current = Date.now();
    systemPausedRef.current = false;
    systemPausedAtRef.current = 0;
    roundExpectedRef.current = null;
    setRoundExpected(null);
    setFocusStatus({ state: 'inactive' });
    autoPauseCountRef.current = 0;
    prevAutoPausedRef.current = undefined;
    ledgerRef.current = null;
    setCycleCompleted(0);
    setTimerThought(null);
    setTimer(freshTimer('focus', timerDurationsRef.current));
    try {
      const result = client.setFocusExpectation?.(null);
      if (result && typeof result.catch === 'function') void result.catch(() => {});
    } catch {
      // Reset stays local if the client cannot unregister.
    }
  }, [client]);

  const handleFocusEvent = useCallback((ev: FocusPresenceEvent) => {
    if (!ev || typeof ev !== 'object') return;
    const at = typeof ev.at === 'number' && Number.isFinite(ev.at) ? ev.at : Date.now();
    if (at < focusIgnoreBeforeRef.current) return;
    const wasSystemPaused = systemPausedRef.current;
    const paused = ev.systemPaused === true;
    focusOrderRef.current += 1;
    systemPausedRef.current = paused;
    systemPausedAtRef.current = at;
    if (!focusingRef.current) return;
    const token = typeof ev.token === 'number' && Number.isFinite(ev.token) ? ev.token : -1;
    const updateStatus = () => {
      setFocusStatus(focusStatusFromPresence({
        state: ev.state,
        detail: ev.detail,
        pendingSince: ev.pendingSince,
        current: ev.current,
        systemPaused: ev.systemPaused,
      }));
    };

    if (ev.kind === 'pause' && ev.reason === 'device') {
      const active = currentTimer.current;
      if (active.mode === 'focus' && (active.endsAt || active.autoPaused)) {
        setTimer(prev => {
          if (prev.mode !== 'focus') return prev;
          if (!prev.endsAt && !prev.autoPaused) return prev;
          return autoPauseTimer(prev, 'device', at, timerDurationsRef.current);
        });
        updateStatus();
      }
      return;
    }

    let matched = token > 0 && focusTokenRef.current > 0 && token === focusTokenRef.current;
    if (matched) noteMachineToken(token);
    const pending = focusPendingRef.current;
    if (
      !matched && token > 0 && pending
      && pending.attempt === focusAttemptRef.current
      && focusTokenRef.current < 0
      && token > pending.minToken
      && token > focusTokenFloorRef.current
      && at >= pending.since
    ) {
      // The new registration's events can arrive before its invoke response resolves.
      focusTokenRef.current = token;
      focusTokenFloorRef.current = token;
      matched = true;
    }

    if (ev.kind === 'resume' && !paused) {
      if (token === 0) {
        // Release only a device hold; a token-0 resume never resumes an off-target hold.
        setTimer(prev => prev.mode === 'focus' && prev.autoPaused === 'device'
          ? autoResumeTimer(prev, at, timerDurationsRef.current)
          : prev);
        if (!focusRegistrationRef.current && !focusPendingRef.current) updateStatus();
        return;
      }
      if (matched) {
        setTimer(prev => prev.mode === 'focus'
          ? autoResumeTimer(prev, at, timerDurationsRef.current)
          : prev);
        updateStatus();
        return;
      }
      // An unmatched positive-token resume may still be an unlock racing an invalidated token;
      // it can only release a device hold, never a mismatched off-target hold.
      setTimer(prev => prev.mode === 'focus' && prev.autoPaused === 'device'
        ? autoResumeTimer(prev, at, timerDurationsRef.current)
        : prev);
      return;
    }

    if (!matched) {
      // Unlock-to-off-target that races an invalidated token: keep paused under an active
      // expectation; only release the device hold when no expectation is active or pending.
      if (!paused && wasSystemPaused && ev.kind === 'state' && ev.reason === 'offTarget') {
        const keepPaused = Boolean(roundExpectedRef.current?.active)
          || focusRegistrationRef.current !== null
          || focusPendingRef.current !== null;
        setTimer(prev => {
          if (prev.mode !== 'focus' || prev.autoPaused !== 'device') return prev;
          return keepPaused
            ? autoPauseTimer(prev, 'offTarget', at, timerDurationsRef.current)
            : autoResumeTimer(prev, at, timerDurationsRef.current);
        });
      }
      return;
    }

    if (ev.kind === 'pause') {
      if (ev.reason !== 'offTarget') return;
      setTimer(prev => prev.mode === 'focus'
        ? autoPauseTimer(prev, 'offTarget', at, timerDurationsRef.current)
        : prev);
      updateStatus();
      return;
    }
    if (ev.kind === 'state') {
      if (!paused) {
        if (ev.reason === 'offTarget') {
          setTimer(prev => prev.mode === 'focus'
            ? autoPauseTimer(prev, 'offTarget', at, timerDurationsRef.current)
            : prev);
        } else if (ev.state === 'match' || ev.state === 'neutral' || ev.state === 'unavailable') {
          // A fresh registration can surface a matching sample as a state instead of a resume.
          setTimer(prev => prev.mode === 'focus' && prev.autoPaused
            ? autoResumeTimer(prev, at, timerDurationsRef.current)
            : prev);
        }
      }
      updateStatus();
    }
  }, [noteMachineToken]);

  // Subscribe to unified focus events and read the initial system pause state.
  useEffect(() => {
    const hasListener = typeof client.onFocusEvent === 'function';
    const hasGetter = typeof client.getFocusState === 'function';
    if (!hasListener && !hasGetter) return;
    let active = true;
    const clientEpoch = focusClientEpochRef.current;
    const order = ++focusOrderRef.current;
    const off = hasListener ? client.onFocusEvent!(handleFocusEvent) : undefined;
    if (hasGetter) {
      void Promise.resolve()
        .then(() => client.getFocusState!())
        .then(snapshot => {
          if (!snapshot) return;
          if (focusClientEpochRef.current !== clientEpoch) return;
          noteMachineToken(snapshot.token);
          if (!active || focusOrderRef.current !== order) return;
          applySystemSnapshot(snapshot);
          setFocusStatus(prev => prev.state === 'unavailable' ? prev : focusStatusFromPresence(snapshot));
        })
        .catch(() => {});
    }
    return () => {
      active = false;
      off?.();
    };
  }, [client, applySystemSnapshot, handleFocusEvent, noteMachineToken]);

  // Register the round expectation while running or auto-paused; explicit branches keep
  // auto-paused registrations alive across endsAt/autoPaused toggles.
  useEffect(() => {
    const expected = roundExpectedRef.current;
    const active = Boolean(expected?.active && expected.key);
    const goalIds: string[] = focusing ? JSON.parse(authorizedRoundKey) : [];
    const key = active && expected ? JSON.stringify([expected.key, goalIds]) : '';
    const holding = !!timer.endsAt || !!timer.autoPaused;
    const wanted = focusing && active && holding;
    const focusApi = client.setFocusExpectation;
    const clientEpoch = focusClientEpochRef.current;

    if (typeof focusApi !== 'function' || typeof client.onFocusEvent !== 'function') {
      focusAttemptRef.current += 1;
      focusPendingRef.current = null;
      focusRegistrationRef.current = null;
      focusTokenRef.current = -1;
      setFocusStatus({ state: 'unavailable' });
      return;
    }

    if (!wanted) {
      const resumeOffTarget = focusing && !!expected && !expected.active
        && timer.autoPaused === 'offTarget' && !systemPausedRef.current;
      focusAttemptRef.current += 1;
      const attempt = focusAttemptRef.current;
      focusPendingRef.current = null;
      focusRegistrationRef.current = null;
      focusTokenRef.current = -1;
      const order = ++focusOrderRef.current;
      if (resumeOffTarget) {
        const at = Date.now();
        setTimer(prev => prev.mode === 'focus' && prev.autoPaused === 'offTarget'
          ? autoResumeTimer(prev, at, timerDurationsRef.current)
          : prev);
      }
      setFocusStatus(prev => prev.state === 'inactive' ? prev : { state: 'inactive' });
      try {
        const pendingNull = focusApi(null);
        if (pendingNull && typeof pendingNull.then === 'function') {
          void pendingNull.then(snapshot => {
            if (!snapshot) return;
            if (focusClientEpochRef.current !== clientEpoch) return;
            noteMachineToken(snapshot.token);
            if (focusAttemptRef.current !== attempt) return;
            if (focusOrderRef.current !== order) return;
            applySystemSnapshot(snapshot);
          }).catch(() => {});
        }
      } catch {
        // Unregistering is best-effort cleanup.
      }
      return;
    }

    if (focusRegistrationRef.current?.key === key) return;
    const pending = focusPendingRef.current;
    if (pending && pending.key === key && pending.attempt === focusAttemptRef.current) return;

    if (timer.autoPaused === 'offTarget' && !systemPausedRef.current) {
      const at = Date.now();
      setTimer(prev => prev.mode === 'focus' && prev.autoPaused === 'offTarget'
        ? autoResumeTimer(prev, at, timerDurationsRef.current)
        : prev);
    }

    focusAttemptRef.current += 1;
    const attempt = focusAttemptRef.current;
    focusRegistrationRef.current = null;
    // Invalidate the previous token immediately while the replacement is in flight.
    focusTokenRef.current = -1;
    const order = ++focusOrderRef.current;
    focusPendingRef.current = { key, attempt, minToken: focusTokenFloorRef.current, since: Date.now() };
    let request: Promise<FocusPresenceSnapshot>;
    try {
      request = focusApi({
        processes: expected!.processes,
        domains: expected!.domains,
        goalIds,
      });
    } catch {
      focusPendingRef.current = null;
      focusTokenRef.current = -1;
      setFocusStatus({ state: 'unavailable' });
      return;
    }
    void request.then(snapshot => {
      if (!snapshot) return;
      if (focusClientEpochRef.current !== clientEpoch) return;
      noteMachineToken(snapshot.token);
      if (focusAttemptRef.current !== attempt) return;
      focusPendingRef.current = null;
      if (typeof snapshot.token !== 'number' || !Number.isFinite(snapshot.token) || snapshot.token <= 0) {
        focusRegistrationRef.current = null;
        focusTokenRef.current = -1;
        setFocusStatus({ state: 'unavailable' });
        return;
      }
      focusTokenRef.current = snapshot.token;
      focusTokenFloorRef.current = Math.max(focusTokenFloorRef.current, snapshot.token);
      focusRegistrationRef.current = { key };
      // If an event arrived while this request was in flight, it already applied newer state.
      if (focusOrderRef.current !== order) return;
      applySystemSnapshot(snapshot);
      setFocusStatus(focusStatusFromPresence(snapshot));
      const present = snapshot.state === 'match' || snapshot.state === 'neutral'
        || snapshot.state === 'unavailable' || snapshot.state === 'offTargetPending';
      if (!snapshot.systemPaused && present) {
        const at = (typeof snapshot.at === 'number' && Number.isFinite(snapshot.at) ? snapshot.at : Date.now()) || Date.now();
        setTimer(prev => prev.mode === 'focus' && prev.autoPaused
          ? autoResumeTimer(prev, at, timerDurationsRef.current)
          : prev);
      }
    }).catch(() => {
      if (focusAttemptRef.current !== attempt) return;
      focusPendingRef.current = null;
      focusRegistrationRef.current = null;
      focusTokenRef.current = -1;
      setFocusStatus({ state: 'unavailable' });
    });
  }, [client, focusing, roundExpected?.key, roundExpected?.active, !!timer.endsAt, !!timer.autoPaused, noteMachineToken, roundTasks, roundLiveKey, authorizedRoundKey]);

  // Unmount / client-change cleanup.
  useEffect(() => {
    return () => {
      focusClientEpochRef.current += 1;
      focusAttemptRef.current += 1;
      focusPendingRef.current = null;
      focusRegistrationRef.current = null;
      focusTokenRef.current = -1;
      focusTokenFloorRef.current = 0;
      focusOrderRef.current += 1;
      focusIgnoreBeforeRef.current = 0;
      try {
        const result = client.setFocusExpectation?.(null);
        if (result && typeof result.catch === 'function') void result.catch(() => {});
      } catch {
        // Ignore cleanup failures while leaving the page.
      }
    };
  }, [client]);

  // System lock/suspend holds a running or off-target-paused focus round at lock time.
  useEffect(() => {
    if (!focusing || !systemPausedRef.current) return;
    const held = currentTimer.current;
    if (!held.endsAt && !held.autoPaused) return;
    if (held.autoPaused === 'device') return;
    const at = systemPausedAtRef.current || Date.now();
    setTimer(prev => {
      if (prev.mode !== 'focus') return prev;
      if (!prev.endsAt && !prev.autoPaused) return prev;
      if (prev.autoPaused === 'device') return prev;
      return autoPauseTimer(prev, 'device', at, timerDurationsRef.current);
    });
  }, [focusing, timer, focusStatus.state]);

  const closeEmergencyAnimated = useCallback(() => {
    emergencyModal.closeAnimated(() => setOrbAbsorbTick((n) => n + 1));
  }, [emergencyModal.closeAnimated, setOrbAbsorbTick]);

  const zenDndActiveRef = useRef(false);
  const pushToast = useCallback((tone: VerdictToastItem['tone'], title: string, detail?: string, undo?: () => void) => {
    if (zenDndActiveRef.current && tone !== 'crimson') return;
    const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setToasts((prev) => appendToast(prev, { id, tone, title, detail, undo }));
  }, []);
  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => removeToast(prev, id));
  }, []);

  useEffect(
    () => () => {
      soundscapeEngine.dispose();
    },
    [],
  );

  // Periodic wall-clock tick so curfew badges, timelines, and temporary grants never go stale
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const handleCompleteFocusRound = useCallback(
    async (mins: number, taskName: string, autoPauseCount = 0, goalIds?: string[]) => {
      try {
        await client.completeFocusRound(mins, taskName, goalIds);
        setCelebrating(true);
        if (celebrateTimerRef.current !== null) window.clearTimeout(celebrateTimerRef.current);
        celebrateTimerRef.current = window.setTimeout(() => {
          celebrateTimerRef.current = null;
          setCelebrating(false);
        }, 6500);
        const detail = autoPauseCount > 0
          ? `已计入「${taskName}」 · 本轮自动暂停 ${autoPauseCount} 次，偏离/锁屏时间未计入`
          : `已计入「${taskName}」`;
        pushToast('emerald', `专注完成 · +${mins} 分钟`, detail);
      } catch (err) {
        pushToast('crimson', '记录专注轮次失败', err instanceof Error ? err.message : undefined);
      }
    },
    [client, pushToast],
  );

  const flushActiveLedger = useCallback((opts: {
    at?: number;
    finalize?: boolean;
    submitServer?: boolean;
    timerOverride?: Timer;
    minSeconds?: number;
    autoPauseCount?: number;
  } = {}) => {
    const ledger = ledgerRef.current;
    if (!ledger) return;
    const activeTimer = opts.timerOverride ?? currentTimer.current;
    const at = opts.at ?? Date.now();
    const elapsed = Math.max(opts.minSeconds ?? 0, roundSeconds(activeTimer, at));
    const snap = snapshotLiveRound(ledger, elapsed);
    const hasNewSeconds = snap.seconds > ledger.flushedSeconds
      || [...snap.credits.entries()].some(([id, sec]) => sec > (ledger.flushedCredits.get(id) ?? 0));
    if (snap.seconds > 0 && (opts.finalize || hasNewSeconds)) {
      const taskName = deriveRoundTaskName(snap, tasksRef.current, ledger.memberNames, selectedTaskNameRef.current);
      const goalIds = deriveRoundGoalIds(snap);
      markLedgerFlushed(ledger, snap);
      void dispatchGoal({
        type: 'tree',
        op: 'round',
        roundId: ledger.roundId,
        startedAt: ledger.startedAt,
        inProgress: !opts.finalize,
        seconds: snap.seconds,
        ids: snap.ids,
        credits: snap.credits,
        name: taskName,
      });
      if (opts.submitServer && !ledger.serverSubmitted && snap.seconds >= 60) {
        ledger.serverSubmitted = true;
        void handleCompleteFocusRound(
          Math.max(1, Math.round(snap.seconds / 60)),
          taskName,
          opts.autoPauseCount ?? autoPauseCountRef.current,
          goalIds,
        );
      }
    }
    if (opts.finalize) {
      ledgerRef.current = null;
    }
  }, [dispatchGoal, handleCompleteFocusRound]);
  flushLedgerRef.current = flushActiveLedger;

  // Periodic real-time checkpoint every 15s while running so crashes/aborts never lose focus time.
  useEffect(() => {
    if (!focusing || !timer.endsAt) return;
    const id = window.setInterval(() => {
      flushLedgerRef.current({ finalize: false });
    }, 15_000);
    return () => window.clearInterval(id);
  }, [focusing, !!timer.endsAt]);

  // Flush immediately whenever a running focus round pauses (manually or automatically).
  const prevRunningRef = useRef(false);
  useEffect(() => {
    const running = focusing && !!timer.endsAt;
    if (prevRunningRef.current && !running && focusing) {
      flushLedgerRef.current({ finalize: false });
    }
    prevRunningRef.current = running;
  }, [focusing, !!timer.endsAt]);

  // Best-effort flush on window close/refresh.
  useEffect(() => {
    const onHide = () => {
      if (focusingRef.current) flushLedgerRef.current({ finalize: false });
    };
    window.addEventListener('pagehide', onHide);
    return () => window.removeEventListener('pagehide', onHide);
  }, []);

  // Only this window records completions, including when the countdown was started from the ball.
  useEffect(() => {
    const now = Date.now();
    if (!timerDue(timer, now) || lastCompletedRef.current === timer) return;
    lastCompletedRef.current = timer;
    const { next, cycle, focusSeconds } = advanceTimer(timer, cycleCompleted, timerDurationsRef.current, now);
    if (!timer.finished) {
      playSoftChime();
      const minutes = Math.max(1, Math.round(focusSeconds / 60));
      const text = timer.mode === 'focus'
        ? focusSeconds >= 60 ? `专注完成 · ${minutes} 分钟` : '本轮专注不足 1 分钟'
        : timer.mode === 'long'
          ? '长休结束 · 开启新一轮循环'
          : timer.kind === 'flow'
            ? '休息结束 · 准备进入心流'
            : '短休结束 · 准备回到专注';
      setTimerThought({
        id: `timer:done:${now}`,
        kind: 'timer',
        text,
        action: 'today',
      });
    }
    setCycleCompleted(cycle);
    setTimer(next);
    if (timer.mode !== 'focus') {
      pushToast('emerald', timer.kind === 'flow' ? '休息结束 · 准备进入心流' :
        timer.mode === 'long' ? '长休结束 · 开启新一轮循环' : '短休结束 · 准备回到专注');
    } else if (focusSeconds >= 60) {
      const autoPauseCount = autoPauseCountRef.current;
      flushLedgerRef.current({
        at: now,
        finalize: true,
        submitServer: true,
        timerOverride: timer,
        minSeconds: focusSeconds,
        autoPauseCount,
      });
    } else {
      flushLedgerRef.current({ at: now, finalize: true, submitServer: false, timerOverride: timer });
      pushToast('amber', '本次专注不足 1 分钟，未计入回顾');
    }
  }, [timer, timerSecondsLeft, cycleCompleted, handleCompleteFocusRound, pushToast]);

  const [tourEffect, setTourEffect] = useState<TourLiveEffect | null>(() => tourLive.get());
  useEffect(() => tourLive.subscribe(setTourEffect), []);
  const focusSeedRef = useRef(false);
  const [focusSeedPick, setFocusSeedPick] = useState<string | null>(null);
  useEffect(() => {
    if (!inTour || tourEffect !== 'focus-expect-demo' || focusSeedRef.current) return;
    focusSeedRef.current = true;
    void (async () => {
      try {
        const id = TOUR_FOCUS_EXPECT_GOAL_ID;
        if (!await dispatchGoal({ type: 'add', id, name: '复习高数' })) return;
        const edited = await dispatchGoal({
          type: 'tree', op: 'edit', ids: [id],
          patch: { expectedApps: ['code'], expectedDomains: ['mooc.example'] },
        }, true);
        if (!edited) {
          if (await dispatchGoal({ type: 'remove', id })) await dispatchGoal({ type: 'purge', id });
          return;
        }
        setFocusSeedPick(id);
      } catch {
        // The tour demo seed is best-effort; the rest of the guide still works.
      }
    })();
  }, [dispatchGoal, tourEffect]);
  useEffect(() => {
    if (!focusSeedPick) return;
    // Adding a task already makes it the selected round member; only pick if that changed.
    if (goals.state?.selected === focusSeedPick) { setFocusSeedPick(null); return; }
    void dispatchGoal({ type: 'tree', op: 'pick', id: focusSeedPick }).finally(() => setFocusSeedPick(null));
  }, [dispatchGoal, focusSeedPick, goals.state?.selected]);

  // Keep legacy tasks until their initial IndexedDB transaction commits.
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    void window.vigilDesktop?.setTheme?.(theme);
    try {
      const prefs = JSON.parse(preferences.getItem(LOCAL_PREFS_KEY) || '{}');
      preferences.setItem(LOCAL_PREFS_KEY, JSON.stringify({ ...prefs, theme }));
    } catch {
      // ignore
    }
  }, [theme]);

  const handleGuardianRequest = useMemo(
    () => (client.guardianRequest ? (input: unknown) => client.guardianRequest!(input) : undefined),
    [client],
  );
  const handleManageCompanions = useMemo(
    () => (client.manageCompanions ? (input: unknown) => client.manageCompanions!(input) : undefined),
    [client],
  );
  const handleListDevices = useMemo(
    () => (client.listPairedDevices ? () => client.listPairedDevices!() : undefined),
    [client],
  );
  const handleRevokeDevice = useMemo(
    () => (client.revokePairedDevice ? (deviceId: string) => client.revokePairedDevice!(deviceId) : undefined),
    [client],
  );
  const handleRotateDevice = useMemo(
    () => (client.rotatePairedDeviceToken ? (deviceId: string) => client.rotatePairedDeviceToken!(deviceId) : undefined),
    [client],
  );

  const desk = useGuardianDesk(snapshot?.agentBrain?.localGuardian && !showOnboarding ?
    runtime.connectionMode+'|'+runtime.serverUrl+'|'+snapshot.serverFingerprint : '', handleGuardianRequest,
    runtime.connectionMode==='local'?handleManageCompanions:undefined)
  useAssistantDelivery(goals.state && snapshot?.agentBrain?.localGuardian && !showOnboarding && runtime.connectionMode === 'local'
    ? desk.peers : undefined, handleManageCompanions, goals.runAssistant);
  useGoalSnapshotSync(handleManageCompanions,
    !!goals.state && !!snapshot?.agentBrain?.localGuardian && !showOnboarding && runtime.connectionMode === 'local', goals.state);
  const chooseRequest=desk.choose
  useEffect(() => devDesktopBridge?.onNavigate(nav => {
    if (nav.tab === 'guardian') chooseRequest(nav.targetApp, nav.recordKey);
  }), [chooseRequest]);
  useEffect(() => {
    if (tab !== 'guardian' && desk.selection.app) chooseRequest();
  }, [tab, desk.selection.app, chooseRequest]);
  // Initial load & live Electron / Web subscriptions
  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const snap = await client.getSnapshot();
        const rt = await client.getRuntimeStatus();
        if (!active) return;
        setRuntime(rt);
        setSnapshot(snap);
        setShowOnboarding(!snap || !snap.onboardingDone);
      } catch (err) {
        if (!active) return;
        setShowOnboarding(true);
        pushToast('crimson', '初始化连接失败', err instanceof Error ? err.message : undefined);
      } finally {
        if (active) setBootLoaded(true);
      }
    })();

    const unsubs = [client.subscribe({
      onSnapshot: (nextSnap) => {
        setSnapshot(nextSnap);
        setNowMs(Date.now());
      },
      onStatus: setRuntime,
    })];
    if (client.getAppChanges) {
      void client.getAppChanges().then((list) => {
        if (active && Array.isArray(list)) setPendingAppChanges(list);
      }).catch(() => {});
    }
    if (client.onAppChanges) {
      unsubs.push(
        client.onAppChanges((events) => {
          setPendingAppChanges(Array.isArray(events) ? events : []);
          setAppChangesVersion((v) => v + 1);
        }),
      );
    }

    return () => {
      active = false;
      unsubs.forEach((u) => u());
    };
  }, [client, pushToast]);

  // Page changes must not restart bootstrap reads or replace live data with a stale snapshot.
  useEffect(() => {
    return window.vigilDesktop?.onNavigate((nav) => {
      if (nav.openUpdates) openUpdates();
      if (nav.tab) navigateTab(nav.tab);
      if (nav.tab === 'guardian') {
        chooseRequest(nav.targetApp,nav.recordKey);
      }
      if (nav.prefillDraft) setDraft(nav.prefillDraft);
      if (nav.openEmergency) emergencyModal.openNow();
      if (typeof nav.rulesCategory === 'number') {
        setRequestedRulesCategory({ id: Date.now(), category: nav.rulesCategory });
      }
      if (nav.openAppChangesModal) {
        setAppChangeModalOpen(true);
      }
      if (nav.settingsTab) openSettingsAt(nav.settingsTab);
      if (nav.thoughtId) setThoughtEvent({ id: nav.thoughtId, jump: !!nav.fromThought });
      if (nav.fromThought) setThoughtVisited(true);
    });
  }, [chooseRequest, openUpdates, navigateTab, emergencyModal.openNow, openSettingsAt]);

  const refreshAll = useCallback(async () => {
    const snap = await client.getSnapshot();
    const rt = await client.getRuntimeStatus();
    setRuntime(rt);
    if (snap) setSnapshot(snap);
  }, [client]);

  const handleListWindows = useCallback(() => client.listVisibleWindows(), [client]);
  const handleListInstalledApps = useCallback(
    (forceRefresh?: boolean) => (client.listInstalledApps ? client.listInstalledApps(forceRefresh) : Promise.resolve([])),
    [client],
  );
  const handleOpenExtensionFolder = useCallback(() => client.openExtensionFolder(), [client]);
  const handleCopyText = useCallback((text: string) => client.copyText(text), [client]);
  const handleCopyBridgeToken = useCallback(async () => {
    const res = await client.copyBridgeToken().catch(() => ({ ok: false, tokenPreview: '' }));
    if (!res.ok) pushToast('crimson', '复制扩展连接令牌失败');
    return res;
  }, [client, pushToast]);
  const handleToggleLaunchOnBoot = useCallback(
    async (enabled: boolean) => {
      try {
        const nextRt = await client.setLaunchOnBoot(enabled);
        setRuntime(nextRt);
      } catch (err) {
        pushToast(
          'crimson',
          enabled ? '开启开机自动启动失败' : '关闭开机自动启动失败',
          err instanceof Error ? err.message : undefined,
        );
      }
    },
    [client, pushToast],
  );
  const handleTogglePrivacyMode = useCallback(
    async (enabled: boolean) => {
      try {
        const nextRt = await client.setPrivacyMode(enabled);
        setRuntime(nextRt);
      } catch (err) {
        pushToast(
          'crimson',
          enabled ? '开启隐私保护模式失败' : '关闭隐私保护模式失败',
          err instanceof Error ? err.message : undefined,
        );
      }
    },
    [client, pushToast],
  );
  const handleToggleAutoDetectApps = useCallback(
    async (enabled: boolean) => {
      if (!client.setAutoDetectAppChanges) return;
      try {
        const nextRt = await client.setAutoDetectAppChanges(enabled);
        setRuntime(nextRt);
      } catch (err) {
        pushToast(
          'crimson',
          enabled ? '开启应用变动自动检测失败' : '关闭应用变动自动检测失败',
          err instanceof Error ? err.message : undefined,
        );
      }
    },
    [client, pushToast],
  );
  const handleDismissAllAppChanges = useCallback(async () => {
    setPendingAppChanges([]);
    devDesktopBridge?.emitAppChanges([]);
    if (client.dismissAppChanges) {
      const remaining = await client.dismissAppChanges().catch(() => []);
      setPendingAppChanges(Array.isArray(remaining) ? remaining : []);
    }
  }, [client]);
  const connectGuardianService = useCallback(async () => {
    await client.connectLocalTrial();
    await refreshAll();
    pushToast('emerald', client.isDesktop ? '已连接此设备的守护服务' : '已进入本地预览');
  }, [client, refreshAll, pushToast]);
  const handleLoadLocalGuardianConfig = useCallback(
    () => (client.getLocalGuardianConfig ? client.getLocalGuardianConfig() : Promise.resolve(null)),
    [client],
  );
  const handleSaveLocalGuardianConfig = useCallback(
    async (cfg: LocalGuardianConfig) => {
      if (!client.saveLocalGuardianConfig) {
        throw new Error('当前客户端不支持配置外部助手');
      }
      const saved = await client.saveLocalGuardianConfig(cfg);
      await refreshAll();
      const confirmed = await client.getSnapshot();
      if (!confirmed || Boolean(confirmed.agentBrain?.localGuardian) !== saved.enabled)
        throw new Error('配置已写入，尚未确认服务切换，请检查连接并重试');
      return saved;
    },
    [client, refreshAll],
  );
  const handleGetBridgeToken = useCallback(() => client.getBridgeToken(), [client]);
  const refreshDesk=desk.refresh
  const handleRecoveryAction = useCallback(async (
    action: 'challenge' | 'inspect' | 'confirm' | 'cancel',
    payload?: unknown,
  ) => {
    const next = await client.recoveryAction(action, payload);
    if (next) setSnapshot(next);
    await refreshDesk();
  }, [client, refreshDesk]);
  const handleCloseSettings = useCallback(() => {
    settingsModal.closeAnimated(
      () => setOrbAbsorbTick((n) => n + 1),
      () => { void refreshDesk(); },
    );
  }, [settingsModal.closeAnimated, setOrbAbsorbTick, refreshDesk]);

  const guideContext = {
    localGuardian: !!snapshot?.agentBrain?.localGuardian,
    paired: !!desk.peers?.active.some(peer => peer.goals !== undefined),
    canWrite: !!desk.peers?.active.some(peer => peer.goals),
    extensionPath: runtime.extensionPath,
    hasBridgeToken: runtime.hasBridgeToken,
  };
  const { visible: launcherThoughts, consume: consumeThought, reset: resetThoughts } = useLauncherThoughts({
    enabled: bootLoaded && !showOnboarding && !!snapshot,
    runtime, snapshot, desk, tasks, goalState: goals.state,
    timer, timerNotice: timerThought, updateState: updates.updateState, appChanges: pendingAppChanges,
  });
  const [highlight, setHighlight] = useState<{ selector: string }>();
  useEffect(() => {
    if (!thoughtEvent) return;
    setThoughtEvent(undefined);
    const item = launcherThoughts.find(item => item.id === thoughtEvent.id);
    if (!item) return;
    consumeThought(item.id);
    if (!thoughtEvent.jump) return;
    const target = locateThought(item, tasks, goals.state, desk.data);
    if (target.task) {
      setGoalCommand(prev => ({ id: target.task!, mode: 'locate', seq: (prev?.seq ?? 0) + 1 }));
    }
    if (target.record) chooseRequest('', target.record);
    if (item.action === 'home') navigateTab(null);
    setHighlight({ selector: target.selector });
  }, [thoughtEvent, launcherThoughts, consumeThought, tasks, goals.state, desk.data, chooseRequest, navigateTab]);
  useEffect(() => {
    if (highlight) return highlightThought(highlight.selector);
  }, [highlight]);
  const onboarding = showOnboarding || !snapshot;
  const guide = useExploration(bootLoaded && !onboarding ? {
    updates: !updates.simulated && updates.notice === 'ready',
    goals: tasks.some(t=>!t.backlog),
    focusExpect: tasks.some(t => t.expectedApps?.length || t.expectedDomains?.length),
    flow: focusing && timer.kind === 'flow',
    deadline: focusing && timer.kind === 'deadline',
    timer: (focusing && !timer.kind) || !!snapshot.sessions.length || snapshot.stats.todayRounds > 0,
    ruleCollab: !!desk.data?.ruleProposals?.length,
    emergency: snapshot.emergency.phase !== 'idle',
    appDetect: !devDesktopBridge && pendingAppChanges.length > 0,
    privacy: !!runtime.privacyMode || theme === 'night',
    guardian: guideContext.localGuardian,
    companion: guideContext.paired,
    sync: !!goals.state?.goals.some(goal => goal.owner) || !!goals.state?.pending.length,
    extension: runtime.extensionConnected,
    requests: tab === 'guardian' && !desk.selection.app,
    quotas: quotaOpen,
    review: tab === 'review',
    thoughts: thoughtVisited,
  } : null);
  const resetGuideRef = useRef(guide.reset);
  const resetAppearance = useResetAppearance();
  resetGuideRef.current = guide.reset;
  const resetAppSession = useCallback(() => {
    for (const ref of [celebrateTimerRef, settingsCloseTimerRef, emergencyCloseTimerRef, orbMotionTimerRef]) {
      if (ref.current !== null) {
        window.clearTimeout(ref.current);
        ref.current = null;
      }
    }
    soundscapeEngine.dispose();
    const fresh = freshTimer('focus', timerDurationsRef.current);
    currentTimer.current = fresh;
    lastCompletedRef.current = null;
    ledgerRef.current = null;
    roundToken.current = null;
    wasFocusing.current = false;
    selectedTaskNameRef.current = '自由专注';
    setRound([]);
    setRoundPrompt(false);
    setTimer(fresh);
    setTimerThought(null);
    resetThoughts();
    setThoughtVisited(false);
    setCycleCompleted(0);
    resetAppearance();
    setTheme('day');
    setToasts([]);
    setCelebrating(false);
    setDemoExtraRounds(0);
    setOrbAbsorbTick(0);
    setOrbMotion(null);
    setTab(null);
    setMountedTabs({ today: false, guardian: false, rules: false, review: false });
    workspaceScrolledRef.current = false;
    setDraft('');
    setQuotaOpen(false);
    setSettingsOpen(false);
    setSettingsClosing(false);
    setSettingsInitialTab('guardian');
    setEmergencyOpen(false);
    setEmergencyClosing(false);
    setAppChangeModalOpen(false);
    setPendingAppChanges([]);
    setPendingRulesDraft(null);
    setRequestedRulesCategory(null);
    setRulesModalOpen(false);
    setRecentVisitedHosts([]);
    setAppChangesVersion((v) => v + 1);
    setSnapshot(null);
    setNowMs(Date.now());
    setOnboardingStartStep(1);
    setShowOnboarding(true);
    devDesktopBridge?.emitAppChanges([]);
    resetGuideRef.current();
  }, [resetThoughts, resetAppearance]);
  const handleNavigateTour = useCallback((target: TourTarget) => {
    if (target.view !== 'settings' && settingsOpen) {
      setSettingsClosing(false);
      setSettingsOpen(false);
    }
    if (target.view !== 'emergency' && emergencyOpen) {
      setEmergencyClosing(false);
      setEmergencyOpen(false);
    }
    if (target.view !== 'settings') void refreshDesk();
    setAppChangeModalOpen(false);
    switch (target.view) {
      case 'today':
        navigateTab('today');
        break;
      case 'rules':
        navigateTab('rules');
        if (typeof target.rulesCategory === 'number') {
          setRequestedRulesCategory({ id: Date.now(), category: target.rulesCategory });
        }
        break;
      case 'guardian':
        chooseRequest();
        navigateTab('guardian');
        break;
      case 'review':
        navigateTab('review');
        break;
      case 'orbit':
        navigateTab(null);
        break;
      case 'settings':
        openSettingsAt(target.settingsTab);
        break;
      case 'emergency':
        setEmergencyOpen(true);
        break;
    }
  }, [settingsOpen, emergencyOpen, navigateTab, openSettingsAt, refreshDesk, chooseRequest]);

  useEffect(() => {
    const bridge = devDesktopBridge;
    if (!bridge) return;
    let active = true;
    const unsubscribe = bridge.onCommand((command) => {
      if (command.type === 'assistant-tools') {
        setAssistantToolsOpen(true);
        return;
      }
      if (command.type === 'preview-update') {
        command.remember(previewUpdateRef.current(command.restart));
        return;
      }
      if (command.type === 'preview-timer') {
        actOnTimer(command.action);
        return;
      }
      if (command.type === 'advance-timer') {
        advancePreviewTimer();
        return;
      }
      if (command.type === 'emergency-decision') {
        void client.simulateEmergency?.(command.decision).catch(() =>
          bridge.emitCommand({ type: 'feedback', message: '应急投递失败' }));
        return;
      }
      if (command.type === 'toast') {
        pushToast(command.tone, command.title, command.detail);
        return;
      }
      if (command.type === 'theme') {
        setTheme(command.theme);
        return;
      }
      if (command.type === 'enter-app') {
        setShowOnboarding(false);
        setOnboardingStartStep(1);
        return;
      }
      if (command.type === 'inject-due-task' && import.meta.env.DEV) {
        void (async () => {
          const roots = new Set<string>();
          const restore = async () => {
            for (const id of roots) {
              if (!await dispatchGoal({ type: 'remove', id })) throw Error('计划已变动，请在目标列表检查');
              roots.delete(id);
            }
          };
          try {
            const { buildDevReminderTasks } = await import('./components/DevReminderPreview');
            if (!active) throw Error('预览已切换');
            const now = Date.now();
            const ids = new Map<string, string>();
            for (const task of buildDevReminderTasks(command.multiple ? 'multi' : 'single', now)) {
              const id = createClientMessageId();
              ids.set(task.id, id);
              const plan = Math.max(new Date(now).setHours(0, 0, 0, 0), typeof task.plan === 'number' ? task.plan : now);
              const planEnd = Math.min(new Date(now).setHours(23, 59, 59, 0), task.planEnd!);
              if (planEnd <= plan || !await dispatchGoal({
                type: 'add', id, name: task.name, plan, planEnd,
                parentId: task.parentId ? ids.get(task.parentId) : undefined,
              })) throw Error('写入到点目标失败');
              if (!task.parentId) roots.add(id);
              if (!active) throw Error('预览已切换');
              if (!await dispatchGoal({ type: 'tree', op: 'edit', ids: [id], patch: {
                remind: task.remind, ...(task.note ? { note: task.note } : {}),
              } })) throw Error('设置提醒失败');
              if (!active) throw Error('预览已切换');
            }
            command.done?.(restore);
            bridge.emitCommand({ type: 'feedback', message: '已添加到期计划' });
          } catch (err) {
            if (active && roots.size) await restore().catch(() => {});
            command.fail?.(err);
            if (active) bridge.emitCommand({ type: 'feedback', message: String(err) });
          }
        })();
        return;
      }
      if (command.type === 'reset-fresh') {
        void (async () => {
          try {
            resetFocusSession();
            await saveChoice(initialSkin);
            await client.resetLocalState();
            setRuntime(await client.getRuntimeStatus());
            if (!await dispatchGoal('reset')) throw new Error('清空今日目标失败');
            resetAppSession();
            pushToast('emerald', '已恢复为初始空白状态');
          } catch (err) {
            pushToast('crimson', '重置失败', err instanceof Error ? err.message : undefined);
          }
        })();
      }
    });
    return () => { active = false; unsubscribe(); };
  }, [client, dispatchGoal, pushToast, resetAppSession, resetFocusSession, advancePreviewTimer, actOnTimer]);

  const focusMemo = useFocusMemo(focusing, goals);
  const memoOpen = focusMemo.mode === 'record';
  const zenBlocked =
    memoOpen || focusMemo.panel ||
    !bootLoaded ||
    showOnboarding ||
    !snapshot ||
    quotaOpen ||
    settingsOpen ||
    appChangeModalOpen ||
    updateModalOpen ||
    rulesModalOpen ||
    guide.hubOpen ||
    (!inTour && !!guide.tour) ||
    emergencyOpen ||
    inTour;
  const zenEmergencyActive = Boolean(
    snapshot?.emergency?.target &&
      snapshot.emergency.releaseEndsAt > nowMs &&
      (snapshot.emergency.phase === 'approved' || snapshot.emergency.phase === 'auto_released'),
  );
  const zenSession = useZenSession({
    focusing: focusing && Boolean(timer.endsAt) && !timer.autoPaused,
    blocked: zenBlocked,
    emergencyActive: zenEmergencyActive,
    onBeforeAutoEnter: () => navigateTab('today'),
  });
  zenDndActiveRef.current = zenSession.zenDndActive;

  const zenMemoInputAllowed = zenSession.zenOpen && zenSession.zenLocked && (memoOpen || focusMemo.panel);
  const zenMemoInputRef = useRef(false);
  useEffect(() => {
    if (zenMemoInputAllowed) {
      zenMemoInputRef.current = true;
      void setZenMemoInput(true);
      return () => {
        zenMemoInputRef.current = false;
        void setZenMemoInput(false);
      };
    }
    if (zenMemoInputRef.current) {
      zenMemoInputRef.current = false;
      void setZenMemoInput(false);
    }
  }, [zenMemoInputAllowed]);

  const exploration = <FeatureGuide guide={guide} context={guideContext}
    copy={runtime.isDesktop ? handleCopyText : text => navigator.clipboard.writeText(text)}
    onNavigateTour={handleNavigateTour} />;

  if (!bootLoaded) {
    shortcutsBlockedRef.current = true;
    return (
      <div className="app-shell" style={{ display: 'grid', placeItems: 'center' }}>
        <div style={{ color: 'var(--ink-secondary)', fontSize: 14 }}>正在准备 VIGIL…</div>
      </div>
    );
  }

  if (showOnboarding || !snapshot) {
    shortcutsBlockedRef.current = true;
    return (
      <div className={`app-shell${orbMotionClass}`}>
        {exploration}
        <OnboardingWizard
          runtime={runtime}
          snapshot={snapshot}
          initialStep={onboardingStartStep}
          onConnectLocal={connectGuardianService}
          onCompleteOnboarding={async payload => { await client.setupInitialPolicy(payload); }}
          onFinish={(nextAction) => {
            setTab(null);
            setShowOnboarding(false);
            pushToast('emerald', '已完成初始设定');
            if (nextAction === 'companion' || nextAction === 'extension') {
              openSettingsAt(nextAction);
            }
          }}
        />
        <UpdateModal
        open={updateModalOpen}
        updates={updates}
        onClose={() => setUpdateModalOpen(false)}
      />

      {zenSession.autoEnterCountdown !== null && !zenSession.zenOpen && (
        <div className="zen-sleep-banner" role="status" aria-live="polite" data-tour="zen-sleep-banner">
          <span>
            专注休眠 · 将在 <strong>{zenSession.autoEnterCountdown}</strong> 秒后自动进入全屏专注
          </span>
          <button type="button" className="zen-sleep-cancel" onClick={zenSession.cancelAutoEnter} data-tool="command">
            暂不进入
          </button>
        </div>
      )}

      <VerdictToast toasts={zenSession.zenDndActive ? [] : toasts} onDismiss={dismissToast} />
      </div>
    );
  }

  const localGuardian = snapshot.agentBrain?.localGuardian;
  const config: PolicyConfig = snapshot.policy ?? createEmptyPolicy(snapshot.agentName);
  const emergencyActive =
    !!snapshot.emergency.target && snapshot.emergency.releaseEndsAt > nowMs &&
    (snapshot.emergency.phase === 'approved' || snapshot.emergency.phase === 'auto_released');
  const usageSummary = buildUsageSummary(config, {
    now: new Date(nowMs),
    activeGrant: snapshot.activeGrant,
    bonusGrant: snapshot.bonusGrant || null,
    tempGrants: snapshot.tempGrants || [],
    emergencyActive,
    curfewPass: Boolean(snapshot.curfewPassActive && (snapshot.curfewPassUntil || 0) > nowMs),
    localTasks: goals.calendar.pending.map((t) => t.name),
    policyDigest: snapshot.signedPolicy?.digest,
  });
  const handleReportTaskDone = async (item: string) => {
    const clean = item.trim().slice(0, 120);
    const msg = clean ? `【已完成】${clean}` : '【已完成】当前任务已完成';
    try {
      await client.sendChat(msg, { messageId: createClientMessageId() });
      navigateTab('guardian');
      pushToast('emerald', '已向助手汇报完成', clean || '当前任务已完成');
    } catch (err) {
      setDraft(msg);
      pushToast('amber', '暂未直接发送，已填入对话草稿', err instanceof Error ? err.message : undefined);
      throw err;
    }
  };
  const handleUpdateConfig = async (next: PolicyConfig, title: string, detail: string) => {
    try {
      await client.updatePolicy(next, title, detail, snapshot.signedPolicy?.digest);
      pushToast('emerald', title, detail);
    } catch (err) {
      pushToast('crimson', '更新规则失败', err instanceof Error ? err.message : undefined);
      throw err;
    }
  };
  const pendingProposalsCount = countActivePendingProposals(snapshot.messages, nowMs);
  const serverCompat = evaluateServerCompatibility(snapshot);
  const isOutdatedServer = serverCompat.isLegacyIncompatible;
  const guardian = guardianStatus(snapshot.agentBrain, runtime, isOutdatedServer);
  const { online: paConnected } = guardian;
  const needsGuardianSetup = runtime.isDesktop && !localGuardian && !paConnected &&
    !snapshot.messages.some(m => m.role === 'user') &&
    !pendingProposalsCount && runtime.authorityMode !== 'external_pa';
  const emergencyPeers = localGuardian ? desk.peers?.active.filter(peer => peer.emergency) : undefined;
  const emergencyPeerLastSeen = Math.max(0, ...(emergencyPeers ?? []).map(peer => peer.lastSeen || 0));
  const emergencyPermission = localGuardian
    ? (desk.peers ? Boolean(emergencyPeers?.length) : undefined)
    : true;
  const emergencyAgentOnline = localGuardian
    ? Boolean(snapshot.discipline && !snapshot.discipline.offline)
    : paConnected;
  const emergencyAgentSeenAt = localGuardian
    ? (snapshot.discipline?.at || emergencyPeerLastSeen || 0)
    : (snapshot.relayPresence?.lastAgentSeenAt ||
        snapshot.agentBrain?.lastAgentSeenAt ||
        runtime.lastAgentSeenAt ||
        0);
  const openCompanionFromEmergency = () => {
    setEmergencyClosing(false);
    setEmergencyOpen(false);
    openSettingsAt('companion');
  };

  function applyRoundMembers(next: FocusTask[], active: typeof timer, at: number) {
    const elapsed = roundSeconds(active, at);
    const nextIds = creditIds(tasksRef.current, next);
    if (ledgerRef.current) {
      freezeLedgerSegment(ledgerRef.current, elapsed, nextIds, next);
      flushActiveLedger({ at, finalize: false, timerOverride: active });
    }
    setRound(next);
    setRoundPrompt(!next.length);
    if (!next.length) {
      // Clearing the round is an ordinary pause. Adding a goal must not restart it.
      setTimer(prev => prev.mode === 'focus' ? changeTimer(prev, 'pause', at, timerDurationsRef.current) : prev);
    }
  }

  function canJoinRound(id: string) {
    return focusing && !timerDue(timer, Date.now()) && goals.calendar.eligible.has(id)
      && roundTasksRef.current.length < 32 && !roundTasksRef.current.some(task => task.id === id);
  }

  async function addToRound(task: FocusTask) {
    if (!canJoinRound(task.id)) return;
    applyRoundMembers([...roundTasksRef.current, task], currentTimer.current, Date.now());
    const previous = selectedTaskNameRef.current;
    selectedTaskNameRef.current = previous === '自由专注' ? task.name : (previous + '、' + task.name).slice(0, 500);
  }

  function leaveCurrentRound(task: FocusTask, action: 'complete' | 'remove' | 'reminder') {
    return leaveRound(task.id, action, () => ({
      token: roundToken.current, members: roundTasksRef.current, timer: currentTimer.current,
    }), dispatchGoal, applyRoundMembers);
  }

  const reminderPaused = emergencyOpen || quotaOpen || settingsOpen;
  const reminderSuppressed = memoOpen || appChangeModalOpen || updateModalOpen || rulesModalOpen ||
    guide.hubOpen || (!inTour && !!guide.tour);
  const orbitModal = reminderSuppressed || reminderPaused;
  const roundFocus = buildRoundFocusView({
    expected: roundExpected,
    status: focusStatus,
    privacy: !!runtime.privacyMode,
    watcherReady: Boolean(runtime.watcherReady && client.setFocusExpectation),
    timerActive: focusing,
    pausedReason: timer.autoPaused,
    now: Date.now(),
  });
  shortcutsBlockedRef.current = orbitModal || zenSession.zenLocked;
  const hasRulesOverlayTrigger = Boolean(pendingRulesDraft || requestedRulesCategory);
  const showTodayTree = mountedTabs.today || tab === 'today';
  const showGuardianTree = mountedTabs.guardian || tab === 'guardian';
  const showRulesTree = mountedTabs.rules || tab === 'rules' || hasRulesOverlayTrigger;
  const showReviewTree = mountedTabs.review || tab === 'review';
  const emergencyStrip = emergencyActive && (
    <div className="emergency-strip" role="alert">
      <div className="emergency-strip-inner">
        <div className="emergency-strip-lead">
          <span className="emergency-strip-icon" aria-hidden="true">
            <AlertTriangle size={16} strokeWidth={2.2} />
          </span>
          <span className="emergency-strip-text" title={snapshot.emergency.selfGranted ? snapshot.emergency.target : undefined}>
            {snapshot.emergency.selfGranted ? (
              <>离线自律放行生效中<span className="emergency-strip-detail"> · 仅限 {snapshot.emergency.target}</span></>
            ) : (
              <>全局应急放行生效中<span className="emergency-strip-detail"> · 全部应用与网站</span></>
            )}
          </span>
        </div>
        <button
          type="button"
          className="emergency-strip-action"
          onClick={async () => {
            try {
              await client.cancelEmergency();
              pushToast('emerald', '已恢复常规守护');
            } catch (err) {
              pushToast('crimson', '恢复守护失败', err instanceof Error ? err.message : undefined);
            }
          }} data-tool="command"
        >
          <ShieldCheck size={14} strokeWidth={2.2} aria-hidden="true" />
          <span className="emergency-action-prefix">急事办完，</span>恢复守护
        </button>
      </div>
    </div>
  );
  return (
    <div
      data-desktop={runtime.isDesktop}
      className={`app-shell vigil-shell${tab !== null ? ' is-docked' : ''}${emergencyActive ? ' has-emergency' : ''}${tab === 'guardian' ? ' is-chat-view' : ''}${orbMotionClass}`}
      onPointerDown={event => {
        // A click can arrive before the mousemove-driven native pass-through.
        // Only the bare home surface should dismiss the window.
        if (event.target !== event.currentTarget || event.button !== 0 || !event.isPrimary ||
            tab || inTour || orbitModal || document.querySelector('dialog[open], .health-popover')) return;
        triggerMinimizeAction('background');
      }} data-tool="command"
    >
      {exploration}
      {quotaOpen && <QuotaDialog config={config} runtime={runtime} nowMs={nowMs}
        activeGrant={snapshot.activeGrant} policyDigest={snapshot.signedPolicy?.digest}
        usageSummary={usageSummary} onClose={() => setQuotaOpen(false)}
        onGoRules={() => { setQuotaOpen(false); navigateTab('rules'); }}
        onAskGroupTime={(label, apps) => {
          setQuotaOpen(false);
          const appHint = apps[0] || label;
          chooseRequest(appHint);
          setDraft(`我想用 ${appHint} 放松 15 分钟`);
          navigateTab('guardian');
        }}
        onReportTaskDone={localGuardian || needsGuardianSetup ? undefined : item => { setQuotaOpen(false); return handleReportTaskDone(item); }}
      />}
      <GuardianOrbit openQuota={() => setQuotaOpen(true)} update={updates.notice} updates={updates} openUpdates={openUpdates} page={tab} go={navigateTab} explore={guide.open} needsSetup={needsGuardianSetup} local={!!localGuardian} desk={desk} runtime={runtime}
        config={config} pending={pendingProposalsCount} modal={orbitModal}
        settings={openSettingsAt} rescue={()=>setEmergencyOpen(true)} emergency={emergencyActive}
        night={theme==='night'} theme={()=>setTheme(theme==='day'?'night':'day')}
        connected={paConnected} tasks={goals.calendar.pending.length}
        focus={snapshot.stats.todayFocusMinutes}
        goalUnread={unreadGoals(goals.state).length > 0}
        goalState={goals.state}
        goalLater={goals.calendar.later}
        onLocateGoal={(id) => {
          navigateTab('today');
          setGoalCommand((prev) => ({ id, mode: 'locate', seq: (prev?.seq ?? 0) + 1 }));
        }}
        onSearchGoals={() => {
          navigateTab('today');
          setGoalCommand((prev) => ({ mode: 'search', seq: (prev?.seq ?? 0) + 1 }));
        }}
        thoughts={launcherThoughts}
        rounds={snapshot.stats.todayRounds + demoExtraRounds}
        celebrating={celebrating}
        absorbPulse={orbAbsorbTick}
        progress={timer.endsAt && !isCountUp(timer) ? Math.min(1, timerSecondsLeft / timerTotalSeconds(timer, timerDurations)) : 0}
        clock={timer.endsAt || (timer.deadlineAt && focusing) ? clockLabel(timerSecondsLeft) : ''} timer={timer} actOnTimer={actOnTimer}/>
      {tab === null && emergencyStrip}

      {pendingAppChanges.length > 0 && !appChangeModalOpen && !zenSession.zenDndActive && (
        <div className="app-change-banner" role="status" data-tour="app-change-banner">
          <div className="app-change-banner-inner">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
              <PackagePlus size={15} style={{ color: 'var(--accent)', flexShrink: 0 }} />
              <span className="app-change-banner-text">
                检测到 {pendingAppChanges.length} 项应用安装/卸载变动（
                {pendingAppChanges.slice(0, 2).map((e) => e.label).join('、')}
                {pendingAppChanges.length > 2 ? ' 等' : ''}）
              </span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                data-tour="app-change-edit-btn"
                onClick={() => setAppChangeModalOpen(true)} data-tool="command"
              >
                <SlidersHorizontal size={13} />
                编辑规则组
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  setRequestedRulesCategory({ id: Date.now(), category: 1 });
                  navigateTab('rules');
                }} data-tool="command"
              >
                前往应用管控
              </button>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => void handleDismissAllAppChanges()} data-tool="command"
              >
                忽略
              </button>
            </div>
          </div>
        </div>
      )}

      {tourEffect === 'breath-overlay' && (
        <div className="tour-real-shield-wrap" data-tour="breath-veil">
          <NativeShieldOverlay
            request={async input => {
              const result = await handleGuardianRequest!(input);
              const entry = result.history.find(row => row.id === (input as { id?: string }).id);
              return { ...entry, remaining: result.remaining, unlimited: result.unlimited, fresh: result.fresh };
            }}
            initialPayload={tourShield}
            onInAppAction={(action, key) => {
              tourLive.set(null);
              if (action === 'emergency') setEmergencyOpen(true);
              if (action === 'negotiate') { void refreshDesk(); chooseRequest(key ? '' : 'bilibili', key); navigateTab('guardian'); }
            }}
          />
        </div>
      )}

      <div className="notice-stack" inert={reminderPaused}>
        {tab !== null && emergencyStrip}
        <PlanReminder
          goals={goals}
          busy={focusing || timer.mode !== 'focus'}
          systemNotifications={settingsOpen ? 'defer' : !reminderPaused && !zenSession.zenDndActive}
          suppressed={reminderSuppressed || tourEffect === 'breath-overlay' || zenSession.zenDndActive}
          start={() => { navigateTab('today'); actOnTimer('start'); }}
          onLocate={(id) => {
            navigateTab('today');
            setGoalCommand((prev) => ({ id, mode: 'locate', seq: (prev?.seq ?? 0) + 1 }));
          }}
          onSchedule={(id) => {
            navigateTab('today');
            setGoalCommand((prev) => ({ id, mode: 'schedule', seq: (prev?.seq ?? 0) + 1 }));
          }}
          canAddToRound={canJoinRound}
          onAddToRound={addToRound}
          onComplete={task => leaveCurrentRound(task, 'reminder')}
        />
      </div>
      <main
        {...regionLook}
        ref={workspace}
        hidden={!tab}
        data-view={tab}
        className={`workspace${tab === 'guardian' ? ' is-chat-tab' : ''}${tab === 'guardian' && localGuardian && !needsGuardianSetup ? ' is-desk-tab' : ''}`}
        onScroll={(event) => {
          workspaceScrolledRef.current = event.currentTarget.scrollTop > 0;
        }}
      >
        {showTodayTree && (
          <KeepAlivePane active={tab === 'today'}>
          <TodayView
            focusMemo={focusMemo}
            isActive={tab === 'today'}
            goalPeers={desk.peers}
            goalCredentials={snapshot.goalExpectationCredentials ?? []}
            attachmentPeers={desk.peers?.active.filter(p => p.attachments && p.goalScope === 'all').map(p => p.name)}
            config={localGuardian ? {...config, agentName:'外部助手'} : config}
            runtime={runtime}
            nowMs={nowMs}
            emergency={snapshot.emergency}
            tasks={tasks}
            goals={goals}
            goalCommand={goalCommand}
            roundName={focusing ? roundTasks.map(t => t.name).join('、') || '自由专注' : undefined}
            roundFocus={roundFocus}
            roundTasks={roundTasks}
            liveGoalTotals={liveGoalTotals}
            activeRoundGoalIds={activeRoundGoalIds}
            roundPrompt={roundPrompt && !timer.endsAt}
            closeRoundPrompt={() => setRoundPrompt(false)}
            changeRound={async (task, action) => {
              if (action === 'add') await addToRound(task);
              else await leaveCurrentRound(task, action);
            }}
            requestEarlyEnd={async () => {
              if (inTour) return '开发演示 · 已模拟提交，未发送消息';
              if (!runtime.isDesktop) throw Error('需要连接外部助手才能申请');
              if (localGuardian || !paConnected || runtime.authorityMode !== 'external_pa')
                throw Error('需要连接外部助手才能申请');
              await client.sendChat('申请提前结束本轮专注，剩余 ' + clockLabel(timerSecondsLeft) + '。请在对话中回复是否同意。');
              return '申请已提交，请到守护对话查看回复。';
            }}
            selectedName={selectedName}
            todayFocusMinutes={snapshot.stats.todayFocusMinutes}
            todayRounds={snapshot.stats.todayRounds}
            blockedAttemptsToday={snapshot.stats.blockedAttemptsToday}
            streakDays={snapshot.stats.streakDays}
            timer={timer}
            timerSecondsLeft={timerSecondsLeft}
            timerDurations={timerDurations}
            cycleCompleted={cycleCompleted}
            zenSession={zenSession}
            onUpdateTimerDurations={handleUpdateTimerDurations}
            onSetDeadline={handleSetDeadline}
            onDemoAdvance={inTour ? advancePreviewTimer : undefined}
            onSkipTimerPhase={handleSkipTimerPhase}
            actOnTimer={actOnTimer}
            onToggleTask={id => void dispatchGoal({ type: 'toggle', id })}
            onAddTask={(name,plan,planEnd,plannedDay)=>dispatchGoal({type:'add',plan,planEnd,plannedDay,id:createClientMessageId(),name})}
            onDeleteTask={async id => {
              if (!await dispatchGoal({ type: 'remove', id })) return;
              pushToast('slate', '已移至「已删除」', '30 天内可恢复', () => void dispatchGoal({ type: 'restore', id }));
            }}
            onNotify={pushToast}
          />
          </KeepAlivePane>
        )}

        <KeepAlivePane active={tab === 'guardian'} className="chat-tab-panel" data-tour="guardian-view">
          {showGuardianTree ? (needsGuardianSetup ? (
            <div className="guardian-setup">
              <h2>申请记录</h2>
              <p>连接外部助手后，可以在这里查看申请记录。</p>
              <button className="btn btn-primary" onClick={() => openSettingsAt('companion')} data-tool="command">连接外部助手</button>
            </div>
          ) : localGuardian ? (<GuardianRequests
            isActive={tab === 'guardian'}
            policy={config} desk={desk} runtime={runtime} grants={snapshot.tempGrants||[]}
            onOpenGuardianSettings={runtime.isDesktop ? () => openSettingsAt('companion') : undefined} />) : <GuardianChatView
            config={config}
            runtime={runtime}
            serverVersion={snapshot.serverVersion}
            serverCompat={serverCompat}
            serverUrl={runtime.serverUrl}
            authorityMode={snapshot.authorityMode}
            canServerSign={snapshot.canServerSign}
            isActive={tab === 'guardian'}
            messages={snapshot.messages}
            draft={draft}
            usageSummary={usageSummary}
            todayFocusMinutes={snapshot.stats.todayFocusMinutes}
            blockedAttemptsToday={snapshot.stats.blockedAttemptsToday}
            emergency={snapshot.emergency}
            agentBrain={snapshot.agentBrain}
            pendingChat={snapshot.pendingChat}
            streamingReply={snapshot.streamingReply}
            onDraftChange={setDraft}
            onSendMessage={async (text, opts) => {
              await client.sendChat(text, opts);
            }}
            onApplyProposal={async (id) => {
              try {
                await client.applyProposal(id);
                pushToast('emerald', '已确认并生效');
              } catch (err) {
                pushToast('crimson', '应用提案失败', err instanceof Error ? err.message : undefined);
                throw err;
              }
            }}
            onDismissProposal={async (id) => {
              try {
                await client.dismissProposal(id);
              } catch (err) {
                pushToast('crimson', '忽略提案失败', err instanceof Error ? err.message : undefined);
                throw err;
              }
            }}
            onOpenEmergencyModal={() => setEmergencyOpen(true)}
            onOpenSettings={() => openSettingsAt('companion')}
            onCopyText={(t) => client.copyText(t)}
          />) : null}
        </KeepAlivePane>

        {showRulesTree && (
          <KeepAlivePane active={tab === 'rules'}>
          <RulesView
            key={snapshot.serverFingerprint}
            remoteReadOnly={localGuardian ? !desk.data?.ruleProposals : snapshot.serverCapabilities?.includes('client-policy-readonly')}
            ruleDesk={localGuardian ? desk : undefined}
            onCopyText={handleCopyText}
            localGuardian={Boolean(localGuardian)}
            revision={snapshot.signedPolicy?.revision}
            config={config}
            runtime={runtime}
            activeGrant={snapshot.activeGrant}
            policyDigest={snapshot.signedPolicy?.digest}
            nowMs={nowMs}
            onListWindows={handleListWindows}
            onListInstalledApps={handleListInstalledApps}
            onUpdateConfig={handleUpdateConfig}
            onAskGuardian={(prefill, appHint) => {
              chooseRequest(appHint);
              setDraft(prefill);
              navigateTab('guardian');
            }}
            onOpenCompanions={runtime.isDesktop && runtime.connectionMode === 'local' ? () => openSettingsAt('companion') : undefined}
            onSubscribeVisitedHost={client.onVisitedHost}
            onSubscribeVisitedApp={client.onVisitedApp}
            requestedCategory={requestedRulesCategory}
            externalDraft={pendingRulesDraft}
            onExternalDraftConsumed={() => setPendingRulesDraft(null)}
            appChangesVersion={appChangesVersion}
            onModalOpenChange={setRulesModalOpen}
            recentVisitedHosts={recentVisitedHosts}
            recentHostsSimulated={recentHostsSimulated}
          />
          </KeepAlivePane>
        )}

        {showReviewTree && (
          <KeepAlivePane active={tab === 'review'}>
          <ReviewView
            runtime={runtime}
            config={config}
            sessions={snapshot.sessions}
            goalsState={goals.state}
            liveGoalTotals={liveGoalTotals}
            auditLog={snapshot.auditLog}
            stats={snapshot.stats}
            nowMs={nowMs}
          />
          </KeepAlivePane>
        )}
      </main>
      {memoOpen && <MemoRecorder memo={focusMemo} />}

      {(settingsOpen || settingsClosing) && (
      <SettingsDrawer
        updates={updates}
        open={settingsOpen}
        closing={settingsClosing}
        initialTab={settingsInitialTab}
        theme={theme}
        runtime={runtime}
        snapshot={snapshot}
        onClose={handleCloseSettings}
        onGuide={section => guide.open(section === 'general' ? undefined : section)}
        onToggleTheme={setTheme}
        onUpdateConfig={handleUpdateConfig}
        onOpenExtensionFolder={handleOpenExtensionFolder}
        onCopyText={handleCopyText}
        onToggleLaunchOnBoot={handleToggleLaunchOnBoot}
        onTogglePrivacyMode={handleTogglePrivacyMode}
        onToggleAutoDetectApps={runtime.isDesktop || devDesktopBridge ? handleToggleAutoDetectApps : undefined}
        onConnectLocal={connectGuardianService}
        onLoadLocalGuardianConfig={handleLoadLocalGuardianConfig}
        onSaveLocalGuardianConfig={handleSaveLocalGuardianConfig}
        sharedCompanions={desk.peers}
        onManageCompanions={handleManageCompanions}
        onListDevices={handleListDevices}
        onRevokeDevice={handleRevokeDevice}
        onRotateDevice={handleRotateDevice}
        onRecoveryAction={handleRecoveryAction}
        onGetBridgeToken={handleGetBridgeToken}
        onCopyBridgeToken={handleCopyBridgeToken}
        onRestartOnboarding={() => {
          setSettingsOpen(false);
          setOnboardingStartStep(1);
          setShowOnboarding(true);
        }}
        onResetLocalState={async () => {
          if (inTour) { window.location.reload(); return; }
          try {
            resetFocusSession();
            await saveChoice(initialSkin);
            await client.resetLocalState();
            setRuntime(await client.getRuntimeStatus());
            if (!await dispatchGoal('reset')) throw new Error('清理今日小目标失败');
            resetAppSession();
            pushToast('emerald', '已恢复为初始空白状态');
          } catch (err) {
            pushToast('crimson', '重置失败', err instanceof Error ? err.message : undefined);
          }
        }}
      />
      )}

      {(emergencyOpen || emergencyClosing) && (
      <EmergencyModal
        open={emergencyOpen}
        closing={emergencyClosing}
        agentName={localGuardian?'外部助手':config.agentName}
        agentOnline={emergencyAgentOnline}
        serverOnline={runtime.serverOnline}
        lastAgentSeenAt={emergencyAgentSeenAt}
        emergency={snapshot.emergency}
        discipline={snapshot.discipline}
        localGuardian={Boolean(localGuardian)}
        emergencyPermission={emergencyPermission}
        onOpenSettings={openCompanionFromEmergency}
        demo={inTour || runtime.connectionMode === 'local' && !runtime.isDesktop && !devDesktopBridge}
        onClose={closeEmergencyAnimated}
        onStart={async (reason, target) => {
          await client.startEmergency(reason, target);
        }}
        onCancel={async () => {
          await client.cancelEmergency();
          pushToast('emerald', '已恢复常规守护');
        }}
      />
      )}

      {AssistantTools && assistantToolsOpen && goals.state && (
        <Suspense fallback={null}>
          <AssistantTools goals={goals} state={goals.state} close={() => setAssistantToolsOpen(false)} />
        </Suspense>
      )}
      {appChangeModalOpen && (
      <AppChangeModal
        open={appChangeModalOpen}
        events={pendingAppChanges}
        config={config}
        mode={
          localGuardian
            ? desk.data?.ruleProposals
              ? 'proposal'
              : 'readonly'
            : snapshot.serverCapabilities?.includes('client-policy-readonly')
              ? 'readonly'
              : 'direct'
        }
        onClose={() => setAppChangeModalOpen(false)}
        onDismissAll={handleDismissAllAppChanges}
        onApplyDirect={handleUpdateConfig}
        onStageToRules={(nextPolicy) => {
          setPendingRulesDraft({ id: `appchg-${Date.now()}`, nextPolicy });
          setRequestedRulesCategory({ id: Date.now(), category: 1 });
          navigateTab('rules');
        }}
        onAskGuardian={(prefillText) => {
          setDraft(prefillText);
          navigateTab('guardian');
          void handleDismissAllAppChanges();
        }}
      />
      )}

      {updateModalOpen && (
      <UpdateModal
        open={updateModalOpen}
        updates={updates}
        onClose={() => setUpdateModalOpen(false)}
      />
      )}

      {zenSession.autoEnterCountdown !== null && !zenSession.zenOpen && (
        <div className="zen-sleep-banner" role="status" aria-live="polite" data-tour="zen-sleep-banner">
          <span>
            专注休眠 · 将在 <strong>{zenSession.autoEnterCountdown}</strong> 秒后自动进入全屏专注
          </span>
          <button type="button" className="zen-sleep-cancel" onClick={zenSession.cancelAutoEnter} data-tool="command">
            暂不进入
          </button>
        </div>
      )}

      <VerdictToast toasts={zenSession.zenDndActive || memoOpen || (tab === 'today' && focusMemo.panel) ? [] : toasts} onDismiss={dismissToast} />
    </div>
  );
}
