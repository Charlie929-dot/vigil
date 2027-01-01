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
import { useGoalSnapshotSync, useGoals } from './engine/useGoals';
import { useAssistantDelivery } from './engine/useAssistantDelivery';
import { DesktopLauncher } from './components/DesktopLauncher';
import { LauncherThoughts } from './components/LauncherThoughts';
import { useLauncherThoughts } from './engine/useLauncherThoughts';
import { locateThought, highlightThought } from './engine/thoughtTarget';
import { type TimerThoughtNotice } from './engine/thoughts';
import { QuitPrompt } from './components/Orbit';
import { guardianStatus } from '../server/status';
import { Component, type ErrorInfo, lazy, memo, type ReactNode, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { devDesktopBridge } from './engine/devDesktopBridge';
import { resolveDesktopHostAdapter, useDesktopHost } from './engine/desktopHostAdapter';
import { useDevBridgeCommands } from './engine/useDevBridgeCommands';
import { useFocusSession } from './engine/useFocusSession';
import {
  AlertTriangle,
  PackagePlus,
  ShieldCheck,
  SlidersHorizontal,
} from 'lucide-react';
import type {
  AppChangeEvent,
  DesktopNavigation,
  DesktopRuntimeStatus,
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
  clockLabel,
  isCountUp,
  timerTotalSeconds,
} from './engine/focusTimer';
import { PlanReminder } from './components/PlanReminder';
import { setZenMemoInput } from './engine/fullscreen';
import { useZenSession } from './engine/useZenSession';
import type { GoalCommand } from './components/GoalBoard';
import { appendToast, removeToast } from './engine/toasts';
import { useAnimatedClose } from './engine/useAnimatedClose';
import { useShellNavigation } from './engine/useShellNavigation';
import { unreadGoals } from './engine/goals';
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
  const hostAdapter = useMemo(() => resolveDesktopHostAdapter(), []);
  const initialPrefs = useMemo(() => loadUiPrefs(), []);

  const [theme, setTheme] = useState<'day' | 'night'>(initialPrefs.theme);
  const goals = useGoals(initialPrefs.tasks, LOCAL_PREFS_KEY);
  const { tasks, dispatch: dispatchGoal } = goals;
  const [assistantToolsOpen, setAssistantToolsOpen] = useState(false);

  const [quotaOpen, setQuotaOpen] = useState(false);
  const [celebrating, setCelebrating] = useState(false);
  const [demoExtraRounds, setDemoExtraRounds] = useState(0);
  const celebrateTimerRef = useRef<number | null>(null);
  const triggerCelebrate = useCallback((durationMs: number) => {
    setCelebrating(true);
    if (celebrateTimerRef.current !== null) window.clearTimeout(celebrateTimerRef.current);
    celebrateTimerRef.current = window.setTimeout(() => {
      celebrateTimerRef.current = null;
      setCelebrating(false);
    }, durationMs);
  }, []);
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
  const [goalCommand, setGoalCommand] = useState<GoalCommand>();

  const handleOrbTransition = useCallback((evt: OrbTransitionEvent) => {
    if (orbMotionTimerRef.current !== null) {
      window.clearTimeout(orbMotionTimerRef.current);
      orbMotionTimerRef.current = null;
    }
    setOrbMotion(evt);
    orbMotionTimerRef.current = window.setTimeout(() => {
      orbMotionTimerRef.current = null;
      setOrbMotion((curr) => (curr === evt ? null : curr));
    }, 140);
  }, []);
  useEffect(() => () => {
    if (orbMotionTimerRef.current !== null) {
      window.clearTimeout(orbMotionTimerRef.current);
      orbMotionTimerRef.current = null;
    }
  }, []);

  const orbMotionClass = orbMotion ? ` orb-motion-${orbMotion.phase}` : '';

  const openSettingsAt = useCallback((nextTab: SettingsTab = 'guardian') => {
    setSettingsInitialTab(nextTab);
    settingsModal.openNow();
  }, [settingsModal.openNow]);

  const updates = useAppUpdate();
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

  const focusSession = useFocusSession({
    client,
    goals,
    goalExpectationCredentials: snapshot?.goalExpectationCredentials,
    runtime,
    pushToast,
    onCelebrate: triggerCelebrate,
    onTimerThought: setTimerThought,
  });
  const { timer, timerSecondsLeft, timerDurations, focusing, actOnTimer } = focusSession;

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
    hostAdapter.setTheme(theme);
    try {
      const prefs = JSON.parse(preferences.getItem(LOCAL_PREFS_KEY) || '{}');
      preferences.setItem(LOCAL_PREFS_KEY, JSON.stringify({ ...prefs, theme }));
    } catch {
      // ignore
    }
  }, [theme, hostAdapter]);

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
  const chooseRequest = desk.choose;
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

  // Single unified desktop host subscription (Electron preload & dev preview share identical fields).
  const handleHostNavigate = useCallback((nav: DesktopNavigation) => {
    if (nav.openUpdates) openUpdates();
    if (nav.tab === 'today' || nav.tab === 'guardian' || nav.tab === 'rules' || nav.tab === 'review') {
      navigateTab(nav.tab);
    }
    if (nav.tab === 'guardian') {
      chooseRequest(nav.targetApp, nav.recordKey);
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
  }, [chooseRequest, openUpdates, navigateTab, emergencyModal.openNow, openSettingsAt]);

  useDesktopHost(hostAdapter, {
    onNavigate: handleHostNavigate,
    onOrbControl: focusSession.handleOrbControl,
    onOrbTransition: handleOrbTransition,
  });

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
    hostAdapter.clearAppChangesPreview();
    if (client.dismissAppChanges) {
      const remaining = await client.dismissAppChanges().catch(() => []);
      setPendingAppChanges(Array.isArray(remaining) ? remaining : []);
    }
  }, [client, hostAdapter]);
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
    focusSession.reset();
    setTimerThought(null);
    resetThoughts();
    setThoughtVisited(false);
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
    hostAdapter.clearAppChangesPreview();
    resetGuideRef.current();
  }, [focusSession.reset, hostAdapter, resetThoughts, resetAppearance, setOrbAbsorbTick, setTab, setSettingsOpen, setSettingsClosing, setEmergencyOpen, setEmergencyClosing]);

  const resetLocalStateFlow = useCallback(async () => {
    try {
      focusSession.reset();
      await saveChoice(initialSkin);
      await client.resetLocalState();
      setRuntime(await client.getRuntimeStatus());
      if (!await dispatchGoal('reset')) throw new Error('清理今日小目标失败');
      resetAppSession();
      pushToast('emerald', '已恢复为初始空白状态');
    } catch (err) {
      pushToast('crimson', '重置失败', err instanceof Error ? err.message : undefined);
    }
  }, [focusSession.reset, client, dispatchGoal, resetAppSession, pushToast]);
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

  useDevBridgeCommands({
    client,
    dispatchGoal,
    pushToast,
    actOnTimer,
    advancePreviewTimer: focusSession.advancePreviewTimer,
    previewUpdate: updates.previewUpdate,
    simulateUpdate: updates.handleSimulateUpdate,
    simulateUpdateCompleted: updates.handleSimulateUpdateCompleted,
    onOpenAssistantTools: () => setAssistantToolsOpen(true),
    onTheme: setTheme,
    onEnterApp: () => {
      setShowOnboarding(false);
      setOnboardingStartStep(1);
    },
    onAppChanges: (events) => {
      setPendingAppChanges(events);
      setAppChangesVersion((v) => v + 1);
    },
    onDemoRound: () => {
      setDemoExtraRounds((n) => (n >= 8 ? 0 : n + 1));
      triggerCelebrate(5000);
    },
    onResetFresh: resetLocalStateFlow,
  });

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

  const reminderPaused = emergencyOpen || quotaOpen || settingsOpen;
  const reminderSuppressed = memoOpen || appChangeModalOpen || updateModalOpen || rulesModalOpen ||
    guide.hubOpen || (!inTour && !!guide.tour);
  const orbitModal = reminderSuppressed || reminderPaused;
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
        hostAdapter.minimizeOrb('background');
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
          canAddToRound={focusSession.canJoinRound}
          onAddToRound={focusSession.addToRound}
          onComplete={task => focusSession.leaveCurrentRound(task, 'reminder')}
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
            focusSession={focusSession}
            requestEarlyEnd={async () => {
              if (inTour) return '开发演示 · 已模拟提交，未发送消息';
              if (!runtime.isDesktop) throw Error('需要连接外部助手才能申请');
              if (localGuardian || !paConnected || runtime.authorityMode !== 'external_pa')
                throw Error('需要连接外部助手才能申请');
              await client.sendChat('申请提前结束本轮专注，剩余 ' + clockLabel(timerSecondsLeft) + '。请在对话中回复是否同意。');
              return '申请已提交，请到守护对话查看回复。';
            }}
            todayFocusMinutes={snapshot.stats.todayFocusMinutes}
            todayRounds={snapshot.stats.todayRounds}
            blockedAttemptsToday={snapshot.stats.blockedAttemptsToday}
            streakDays={snapshot.stats.streakDays}
            zenSession={zenSession}
            onDemoAdvance={inTour ? focusSession.advancePreviewTimer : undefined}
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
            liveGoalTotals={focusSession.liveGoalTotals}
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
          await resetLocalStateFlow();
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
