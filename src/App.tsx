import { GuardianOrbit } from './components/Workbench';
import { FeatureGuide, useExploration } from './components/FeatureGuide';
import { useGuardianDesk } from './engine/guardianDesk';
import { useGoalDelivery, useGoals } from './engine/useGoals';
import { DesktopLauncher } from './components/DesktopLauncher';
import { QuitPrompt } from './components/Orbit';
import { guardianStatus } from '../server/status';
import { Component, type CSSProperties, type ErrorInfo, lazy, type ReactNode, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { devDesktopBridge } from './engine/devDesktopBridge';
import {
  AlertTriangle,
  PackagePlus,
  SlidersHorizontal,
} from 'lucide-react';
import type {
  AppChangeEvent,
  DesktopRuntimeStatus,
  FocusTask,
  LocalGuardianConfig,
  NavTab,
  OrbTransitionEvent,
  PolicyConfig,
  VerdictToastItem,
  VerifiedServerSnapshot,
} from './types';
import { createVigilClient } from './engine/client';
import { countActivePendingProposals, createClientMessageId } from './engine/chatHelpers';
import { soundscapeEngine } from './engine/audio';
import { buildUsageSummary, createEmptyPolicy } from './engine/policy';
import { evaluateServerCompatibility } from './engine/version';
import { OnboardingWizard } from './components/OnboardingWizard';
import { TodayView } from './components/TodayView';
import {
  changeTimer,
  clockLabel,
  freshTimer,
  hasProgress,
  loadTimerDurations,
  nextCycleStep,
  playSoftChime,
  saveTimerDurations,
  timerTotalSeconds,
  type TimerAction,
  type TimerDurations,
} from './engine/focusTimer';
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

const DevDesktopStage = devDesktopBridge
  ? lazy(() => import('./components/DevDesktopStage').then((m) => ({ default: m.DevDesktopStage })))
  : null;

const INITIAL_TASKS: FocusTask[] = [];

const LOCAL_PREFS_KEY = 'vigil-ui-prefs-v2';

function loadUiPrefs(): { theme: 'day' | 'night'; tasks: FocusTask[] } {
  try {
    const raw = localStorage.getItem(LOCAL_PREFS_KEY);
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
  serverUrl: 'http://127.0.0.1:47820',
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
  llmConfigured: false,
  guardianTrack: 'llm',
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
                onClick={() => this.setState({ error: null })}
              >
                重试渲染
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => window.location.reload()}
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

  if (DevDesktopStage) {
    return (
      <AppErrorBoundary>
        <Suspense fallback={<MainAppShell />}>
          <DevDesktopStage>
            <MainAppShell />
          </DevDesktopStage>
        </Suspense>
      </AppErrorBoundary>
    );
  }

  return (
    <AppErrorBoundary>
      <MainAppShell />
    </AppErrorBoundary>
  );
}

function MainAppShell() {
  const client = useMemo(() => createVigilClient(), []);
  const initialPrefs = useMemo(() => loadUiPrefs(), []);

  const [theme, setTheme] = useState<'day' | 'night'>(initialPrefs.theme);
  const goals = useGoals(initialPrefs.tasks, LOCAL_PREFS_KEY);
  const { tasks, dispatch: dispatchGoal } = goals;
  const selectedTaskId = goals.state?.selected ?? null;
  const [tab, setTab] = useState<NavTab|null>(null);
  const [retractingTab, setRetractingTab] = useState(false);
  const [celebrating, setCelebrating] = useState(false);
  const [demoExtraRounds, setDemoExtraRounds] = useState(0);
  const [orbAbsorbTick, setOrbAbsorbTick] = useState(0);
  const retractTimerRef = useRef<number | null>(null);
  const celebrateTimerRef = useRef<number | null>(null);
  const navigateTab = useCallback((next: NavTab | null) => {
    if (retractTimerRef.current !== null) {
      window.clearTimeout(retractTimerRef.current);
      retractTimerRef.current = null;
    }
    if (next === null && tab !== null) {
      setRetractingTab(true);
      setOrbAbsorbTick((n) => n + 1);
      retractTimerRef.current = window.setTimeout(() => {
        retractTimerRef.current = null;
        setRetractingTab(false);
        setTab(null);
      }, 220);
      return;
    }
    setRetractingTab(false);
    setTab(next);
  }, [tab]);
  useEffect(() => () => {
    if (retractTimerRef.current !== null) window.clearTimeout(retractTimerRef.current);
    if (celebrateTimerRef.current !== null) window.clearTimeout(celebrateTimerRef.current);
  }, []);
  const workspace = useRef<HTMLElement>(null);
  useEffect(() => {
    workspace.current?.scrollTo(0, 0);
  }, [tab]);
  const [draft, setDraft] = useState('');
  const [runtime, setRuntime] = useState<DesktopRuntimeStatus>(DEFAULT_RUNTIME);
  const [snapshot, setSnapshot] = useState<VerifiedServerSnapshot | null>(null);
  const [bootLoaded, setBootLoaded] = useState(false);

  const [showOnboarding, setShowOnboarding] = useState(false);
  const [onboardingStartStep, setOnboardingStartStep] = useState(1);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsClosing, setSettingsClosing] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTab>('guardian');
  const [emergencyOpen, setEmergencyOpen] = useState(false);
  const [emergencyClosing, setEmergencyClosing] = useState(false);
  const [pendingAppChanges, setPendingAppChanges] = useState<AppChangeEvent[]>([]);
  const [appChangeModalOpen, setAppChangeModalOpen] = useState(false);
  const [pendingRulesDraft, setPendingRulesDraft] = useState<{ id: string; nextPolicy: PolicyConfig } | null>(null);
  const [requestedRulesCategory, setRequestedRulesCategory] = useState<{ id: number; category: number } | null>(null);
  const [appChangesVersion, setAppChangesVersion] = useState(0);
  const settingsCloseTimerRef = useRef<number | null>(null);
  const emergencyCloseTimerRef = useRef<number | null>(null);
  const [toasts, setToasts] = useState<VerdictToastItem[]>([]);
  const toastTimerRef = useRef<number | null>(null);
  const [orbMotion, setOrbMotion] = useState<OrbTransitionEvent | null>(null);
  const orbMotionTimerRef = useRef<number | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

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
        evt.phase === 'emerge' ? 640 : 650,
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
  const orbMotionStyle = orbMotion
    ? ({
        '--flood-x': `${orbMotion.dx}px`,
        '--flood-y': `${orbMotion.dy}px`,
        '--flood-ox': `${orbMotion.originX}%`,
        '--flood-oy': `${orbMotion.originY}%`,
      } as CSSProperties)
    : undefined;

  // Lifted wall-clock Pomodoro timer state (persists across tab switches & snapshot updates)
  const [timerDurations, setTimerDurations] = useState<Required<TimerDurations>>(() => loadTimerDurations());
  const timerDurationsRef = useRef<Required<TimerDurations>>(timerDurations);
  timerDurationsRef.current = timerDurations;
  const [cycleCompleted, setCycleCompleted] = useState(0);
  const [timer, setTimer] = useState(() => freshTimer('focus', timerDurationsRef.current));
  const timerSecondsLeft = useSecondsLeft(timer);
  const actOnTimer = useCallback((action: TimerAction) => {
    const now = Date.now();
    setTimer(prev => changeTimer(prev, action, now, timerDurationsRef.current));
  }, []);
  const handleUpdateTimerDurations = useCallback((next: TimerDurations) => {
    const saved = saveTimerDurations(next);
    setTimerDurations(saved);
    timerDurationsRef.current = saved;
    setTimer(prev => (prev.endsAt ? prev : freshTimer(prev.mode, saved)));
  }, []);
  const handleSkipTimerPhase = useCallback(() => {
    const cfg = timerDurationsRef.current;
    const { nextMode, nextCompletedInCycle } = nextCycleStep(timer.mode, cycleCompleted, cfg.roundsPerCycle);
    setCycleCompleted(nextCompletedInCycle);
    setTimer(freshTimer(nextMode, cfg));
  }, [timer.mode, cycleCompleted]);
  useEffect(() => {
    const u1 = window.vigilDesktop?.onOrbControl?.(actOnTimer);
    const u2 = devDesktopBridge?.onOrbControl(actOnTimer);
    const u3 = devDesktopBridge?.onNavigate((nav) => {
      if (nav.tab === 'today' || nav.tab === 'guardian' || nav.tab === 'rules' || nav.tab === 'review') {
        navigateTab(nav.tab);
      }
      if (typeof nav.rulesCategory === 'number') {
        setRequestedRulesCategory({ id: Date.now(), category: nav.rulesCategory });
      }
      if (nav.openAppChangesModal) {
        setAppChangeModalOpen(true);
      }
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
  }, [actOnTimer, navigateTab]);
  const lastCompletedRef = useRef<number>(0);
  const selectedName = tasks.find(t => t.id === selectedTaskId)?.name ?? '自由专注';
  const selectedTaskNameRef = useRef(selectedName);
  const focusing = timer.mode === 'focus' && hasProgress(timer, timerDurations);
  // A remote rename or rollback must not relabel a running or paused round.
  useLayoutEffect(() => {
    if (!focusing) selectedTaskNameRef.current = selectedName;
  }, [focusing, selectedName]);

  const openSettingsAt = useCallback((nextTab: SettingsTab = 'guardian') => {
    if (settingsCloseTimerRef.current !== null) {
      window.clearTimeout(settingsCloseTimerRef.current);
      settingsCloseTimerRef.current = null;
    }
    setSettingsClosing(false);
    setSettingsInitialTab(nextTab);
    setSettingsOpen(true);
  }, []);

  const closeEmergencyAnimated = useCallback(() => {
    if (!emergencyOpen || emergencyClosing) return;
    setEmergencyClosing(true);
    setOrbAbsorbTick((n) => n + 1);
    emergencyCloseTimerRef.current = window.setTimeout(() => {
      emergencyCloseTimerRef.current = null;
      setEmergencyClosing(false);
      setEmergencyOpen(false);
    }, 220);
  }, [emergencyOpen, emergencyClosing]);

  const pushToast = useCallback((tone: VerdictToastItem['tone'], title: string, detail?: string, undo?: () => void) => {
    const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setToasts([{ id, tone, title, detail, undo }]);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null;
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, undo ? 8000 : 3800);
  }, []);

  useEffect(
    () => () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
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
    async (mins: number, taskName: string) => {
      try {
        await client.completeFocusRound(mins, taskName);
        setCelebrating(true);
        if (celebrateTimerRef.current !== null) window.clearTimeout(celebrateTimerRef.current);
        celebrateTimerRef.current = window.setTimeout(() => {
          celebrateTimerRef.current = null;
          setCelebrating(false);
        }, 6500);
        pushToast('emerald', `专注完成 · +${mins} 分钟`, `已计入「${taskName}」`);
      } catch (err) {
        pushToast('crimson', '记录专注轮次失败', err instanceof Error ? err.message : undefined);
      }
    },
    [client, pushToast],
  );

  // Only this window records completions, including when the countdown was started from the ball.
  useEffect(() => {
    if (!timer.endsAt || timerSecondsLeft > 0 || lastCompletedRef.current === timer.endsAt) return;
    lastCompletedRef.current = timer.endsAt;
    const cfg = timerDurationsRef.current;
    const completedMins = Math.max(1, Math.round(timerTotalSeconds(timer, cfg) / 60));
    playSoftChime();
    const { nextMode, nextCompletedInCycle } = nextCycleStep(timer.mode, cycleCompleted, cfg.roundsPerCycle);
    setCycleCompleted(nextCompletedInCycle);
    const prepared = freshTimer(nextMode, cfg);
    setTimer(cfg.autoStartNext ? changeTimer(prepared, 'start', Date.now(), cfg) : prepared);
    if (timer.mode === 'focus') {
      void handleCompleteFocusRound(completedMins, selectedTaskNameRef.current);
    } else {
      pushToast('emerald', timer.mode === 'long' ? '长休结束 · 开启新一轮循环' : '短休结束 · 准备回到专注');
    }
  }, [timer, timerSecondsLeft, cycleCompleted, handleCompleteFocusRound, pushToast]);

  // Keep legacy tasks until their initial IndexedDB transaction commits.
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      const prefs = JSON.parse(localStorage.getItem(LOCAL_PREFS_KEY) || '{}');
      localStorage.setItem(LOCAL_PREFS_KEY, JSON.stringify({ ...prefs, theme }));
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

  const desk = useGuardianDesk(snapshot?.agentBrain?.localGuardian && !showOnboarding ?
    runtime.connectionMode+'|'+runtime.serverUrl+'|'+snapshot.serverFingerprint : '', handleGuardianRequest,
    runtime.connectionMode==='local'?handleManageCompanions:undefined)
  useGoalDelivery(desk.peers?.goalBatch, handleManageCompanions, dispatchGoal,
    !!goals.state && !!snapshot?.agentBrain?.localGuardian && !showOnboarding && runtime.connectionMode === 'local');
  const chooseRequest=desk.choose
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
    if (window.vigilDesktop) {
      unsubs.push(
        window.vigilDesktop.onNavigate((nav) => {
          if (nav.tab) setTab(nav.tab);
          if (nav.tab === 'guardian') {
            chooseRequest(nav.targetApp,nav.recordKey);
          }
          if (nav.prefillDraft) setDraft(nav.prefillDraft);
          if (nav.openEmergency) setEmergencyOpen(true);
          if (typeof nav.rulesCategory === 'number') {
            setRequestedRulesCategory({ id: Date.now(), category: nav.rulesCategory });
          }
          if (nav.openAppChangesModal) {
            setAppChangeModalOpen(true);
          }
        }),
      );
    }

    if (client.getAppChanges) {
      void client.getAppChanges().then((list) => {
        if (Array.isArray(list)) setPendingAppChanges(list);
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
  }, [client, pushToast, chooseRequest]);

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
    const res = await client.copyBridgeToken();
    if (res.ok) pushToast('emerald', '已复制扩展连接令牌', '可直接粘贴到浏览器扩展弹窗');
    return res;
  }, [client, pushToast]);
  const handleToggleLaunchOnBoot = useCallback(
    async (enabled: boolean) => {
      const nextRt = await client.setLaunchOnBoot(enabled);
      setRuntime(nextRt);
    },
    [client],
  );
  const handleTogglePrivacyMode = useCallback(
    async (enabled: boolean) => {
      const nextRt = await client.setPrivacyMode(enabled);
      setRuntime(nextRt);
      pushToast('emerald', enabled ? '已开启隐私保护模式' : '已关闭隐私保护模式');
    },
    [client, pushToast],
  );
  const handleToggleAutoDetectApps = useCallback(
    async (enabled: boolean) => {
      if (!client.setAutoDetectAppChanges) return;
      const nextRt = await client.setAutoDetectAppChanges(enabled);
      setRuntime(nextRt);
      pushToast('emerald', enabled ? '已开启应用安装/卸载自动检测' : '已关闭应用安装/卸载自动检测');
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
        throw new Error('当前客户端不支持配置内部 Guardian');
      }
      const saved = await client.saveLocalGuardianConfig(cfg);
      await refreshAll();
      const confirmed = await client.getSnapshot();
      if (!confirmed || Boolean(confirmed.agentBrain?.localGuardian) !== saved.enabled)
        throw new Error('配置已写入，尚未确认服务切换，请检查连接并重试');
      pushToast(
        'emerald',
        saved.enabled ? '内部 Guardian 已启用并生效' : '已关闭内部 Guardian 模式',
        saved.enabled ? `模型：${saved.model} · 每日额外 ${saved.dailyMinutes} 分钟` : undefined,
      );
      return saved;
    },
    [client, refreshAll, pushToast],
  );
  const handleProbeLocalModels = useCallback(
    () => (client.probeLocalModels ? client.probeLocalModels() : Promise.resolve([])),
    [client],
  );
  const handleGetBridgeToken = useCallback(() => client.getBridgeToken(), [client]);
  const refreshDesk=desk.refresh
  const handleCloseSettings = useCallback(() => {
    if (!settingsOpen || settingsClosing) return;
    setSettingsClosing(true);
    setOrbAbsorbTick((n) => n + 1);
    settingsCloseTimerRef.current = window.setTimeout(() => {
      settingsCloseTimerRef.current = null;
      setSettingsClosing(false);
      setSettingsOpen(false);
      void refreshDesk();
    }, 220);
  }, [refreshDesk, settingsOpen, settingsClosing]);

  const guideContext = {
    localGuardian: !!snapshot?.agentBrain?.localGuardian,
    paired: !!desk.peers?.active.some(peer => peer.goals !== undefined),
    canWrite: !!desk.peers?.active.some(peer => peer.goals),
    extensionPath: runtime.extensionPath,
    hasBridgeToken: runtime.hasBridgeToken,
  };
  const onboarding = showOnboarding || !snapshot;
  const guide = useExploration(bootLoaded && !onboarding ? {
    goals: tasks.length > 0,
    timer: focusing || !!snapshot.sessions.length || snapshot.stats.todayRounds > 0,
    rules: tab === 'rules',
    guardian: guideContext.localGuardian,
    companion: guideContext.paired,
    sync: !!goals.state?.goals.some(goal => goal.owner) || !!goals.state?.pending.length,
    extension: runtime.extensionConnected,
    requests: tab === 'guardian',
    review: tab === 'review',
  } : null);
  const exploration = <FeatureGuide guide={guide} context={guideContext}
    copy={runtime.isDesktop ? handleCopyText : text => navigator.clipboard.writeText(text)}
    go={navigateTab} settings={openSettingsAt}
    returnTo={onboarding ? '返回初始设定' : settingsOpen ? '返回设置' :
      emergencyOpen || appChangeModalOpen ? '返回当前窗口' : undefined} />;

  if (!bootLoaded) {
    return (
      <div className="app-shell" style={{ display: 'grid', placeItems: 'center' }}>
        <div style={{ color: 'var(--ink-secondary)', fontSize: 14 }}>正在准备 VIGIL…</div>
      </div>
    );
  }

  if (showOnboarding || !snapshot) {
    return (
      <div className={`app-shell${orbMotionClass}`} style={orbMotionStyle}>
        {exploration}
        <OnboardingWizard
          runtime={runtime}
          snapshot={snapshot}
          initialStep={onboardingStartStep}
          onConnectLocal={connectGuardianService}
          onSaveLocalGuardianConfig={handleSaveLocalGuardianConfig}
          onProbeLocalModels={handleProbeLocalModels}
          onCompleteOnboarding={async payload => { await client.setupInitialPolicy(payload); }}
          onFinish={() => {
            setTab(null);
            setShowOnboarding(false);
            pushToast('emerald', '已完成初始设定');
          }}
        />
        <VerdictToast toasts={toasts} onDismiss={() => setToasts([])} />
      </div>
    );
  }

  const localGuardian = snapshot.agentBrain?.localGuardian;
  const config: PolicyConfig = snapshot.policy ?? createEmptyPolicy(snapshot.agentName);
  const emergencyActive =
    snapshot.emergency.releaseEndsAt > nowMs &&
    (snapshot.emergency.phase === 'approved' || snapshot.emergency.phase === 'auto_released');
  const usageSummary = buildUsageSummary(config, {
    now: new Date(nowMs),
    activeGrant: snapshot.activeGrant,
    bonusGrant: snapshot.bonusGrant || null,
    tempGrants: snapshot.tempGrants || [],
    emergencyActive,
    curfewPass: Boolean(snapshot.curfewPassActive && (snapshot.curfewPassUntil || 0) > nowMs),
    localTasks: tasks.filter((t) => !t.done && !t.parentId).map((t) => t.name),
    policyDigest: snapshot.signedPolicy?.digest,
  });
  const handleReportTaskDone = async (item: string) => {
    const clean = item.trim().slice(0, 120);
    const msg = clean ? `【已完成】${clean}` : '【已完成】当前任务已完成';
    try {
      await client.sendChat(msg, { messageId: createClientMessageId() });
      setTab('guardian');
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
    !runtime.llmConfigured && !snapshot.agentBrain?.llmConfigured &&
    !snapshot.agentBrain?.webhookConfigured && !snapshot.messages.some(m => m.role === 'user') &&
    !pendingProposalsCount && runtime.authorityMode !== 'external_pa';

  return (
    <div
      className={`app-shell vigil-shell${tab === 'guardian' ? ' is-chat-view' : ''}${orbMotionClass}`}
      style={orbMotionStyle}
    >
      {exploration}
      <GuardianOrbit page={tab} go={navigateTab} explore={guide.open} needsSetup={needsGuardianSetup} local={!!localGuardian} desk={desk} runtime={runtime}
        config={config} pending={pendingProposalsCount} modal={settingsOpen||emergencyOpen||appChangeModalOpen||!!guide.current}
        settings={openSettingsAt} rescue={()=>setEmergencyOpen(true)} emergency={emergencyActive}
        night={theme==='night'} theme={()=>setTheme(theme==='day'?'night':'day')}
        connected={paConnected} tasks={tasks.filter(t=>!t.done&&!t.parentId).length}
        focus={snapshot.stats.todayFocusMinutes}
        rounds={snapshot.stats.todayRounds + demoExtraRounds}
        celebrating={celebrating}
        absorbPulse={orbAbsorbTick}
        progress={timer.endsAt ? timerSecondsLeft / timerTotalSeconds(timer, timerDurations) : 0}
        clock={timer.endsAt ? clockLabel(timerSecondsLeft) : ''} timer={timer} actOnTimer={actOnTimer}/>
      {emergencyActive && (
        <div className="emergency-strip" role="alert">
          <div className="emergency-strip-inner">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <AlertTriangle size={15} />
              <span>应急临时放行生效中 · 当前所有应用和网页均可访问</span>
            </div>
            <button
              onClick={async () => {
                try {
                  await client.cancelEmergency();
                  pushToast('emerald', '已恢复常规守护');
                } catch (err) {
                  pushToast('crimson', '恢复守护失败', err instanceof Error ? err.message : undefined);
                }
              }}
            >
              急事办完，恢复守护
            </button>
          </div>
        </div>
      )}

      {pendingAppChanges.length > 0 && !appChangeModalOpen && (
        <div className="app-change-banner" role="status">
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
              <button type="button" className="btn btn-primary btn-sm" onClick={() => setAppChangeModalOpen(true)}>
                <SlidersHorizontal size={13} />
                编辑规则组
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  setRequestedRulesCategory({ id: Date.now(), category: 1 });
                  setTab('rules');
                }}
              >
                前往应用管控
              </button>
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => void handleDismissAllAppChanges()}>
                忽略
              </button>
            </div>
          </div>
        </div>
      )}

      <main ref={workspace} hidden={!tab} data-view={tab} className={`workspace${tab === 'guardian' ? ' is-chat-tab' : ''}${retractingTab ? ' is-retracting' : ''}`}>
        {tab === 'today' && (
          <TodayView
            config={localGuardian ? {...config, agentName:'内部 Guardian'} : config}
            runtime={runtime}
            activeGrant={snapshot.activeGrant}
            policyDigest={snapshot.signedPolicy?.digest}
            nowMs={nowMs}
            usageSummary={usageSummary}
            emergency={snapshot.emergency}
            tasks={tasks}
            goals={goals}
            roundName={focusing ? selectedTaskNameRef.current : undefined}
            selectedTaskId={selectedTaskId}
            todayFocusMinutes={snapshot.stats.todayFocusMinutes}
            todayRounds={snapshot.stats.todayRounds}
            blockedAttemptsToday={snapshot.stats.blockedAttemptsToday}
            streakDays={snapshot.stats.streakDays}
            timer={timer}
            timerSecondsLeft={timerSecondsLeft}
            timerDurations={timerDurations}
            cycleCompleted={cycleCompleted}
            onUpdateTimerDurations={handleUpdateTimerDurations}
            onSkipTimerPhase={handleSkipTimerPhase}
            actOnTimer={actOnTimer}
            onSelectTask={async id => {
              const name = tasks.find(t => t.id === id)?.name;
              if (name && await dispatchGoal({ type: 'select', id })) selectedTaskNameRef.current = name;
            }}
            onToggleTask={id => void dispatchGoal({ type: 'toggle', id })}
            onAddTask={async (name, parentId) => {
              if (await dispatchGoal({ type: 'add', id: createClientMessageId(), name, parentId })) {
                selectedTaskNameRef.current = name;
              }
            }}
            onDeleteTask={async id => {
              if (!await dispatchGoal({ type: 'remove', id })) return;
              pushToast('slate', '已移至「已删除」', '30 天内可恢复', () => void dispatchGoal({ type: 'restore', id }));
            }}
            onGoRules={() => setTab('rules')}
            onAskGroupTime={(label, apps) => {
              const appHint = apps[0] || label;
              chooseRequest(appHint);
              setDraft(`我想用 ${appHint} 放松 15 分钟`);
              setTab('guardian');
            }}
            onReportTaskDone={localGuardian || needsGuardianSetup ? undefined : handleReportTaskDone}
          />
        )}

        <div className="chat-tab-panel" hidden={tab !== 'guardian'}>
          {needsGuardianSetup ? (
            <div className="guardian-setup">
              <h2>申请与审批记录</h2>
              <p>选择审核模型后，可以在这里申请额外时间。无需配对外部助手。</p>
              <button className="btn btn-primary" onClick={() => openSettingsAt('guardian')}>配置审核模型</button>
            </div>
          ) : localGuardian ? (tab === 'guardian' && <GuardianRequests
            policy={config} desk={desk} runtime={runtime} grants={snapshot.tempGrants||[]}
            onOpenGuardianSettings={runtime.isDesktop ? () => openSettingsAt('guardian') : undefined} />) : <GuardianChatView
            config={config}
            runtime={runtime}
            serverVersion={snapshot.serverVersion}
            serverCompat={serverCompat}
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
            onOpenSettings={() => openSettingsAt('guardian')}
            onCopyText={(t) => client.copyText(t)}
          />}
        </div>

        <div hidden={tab !== 'rules'}>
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
              setTab('guardian');
            }}
            onOpenCompanions={runtime.isDesktop && runtime.connectionMode === 'local' ? () => openSettingsAt('companion') : undefined}
            onSubscribeVisitedHost={client.onVisitedHost}
            onSubscribeVisitedApp={client.onVisitedApp}
            requestedCategory={requestedRulesCategory}
            externalDraft={pendingRulesDraft}
            onExternalDraftConsumed={() => setPendingRulesDraft(null)}
            appChangesVersion={appChangesVersion}
          />
        </div>

        {tab === 'review' && (
          <ReviewView
            config={config}
            sessions={snapshot.sessions}
            auditLog={snapshot.auditLog}
            stats={snapshot.stats}
          />
        )}
      </main>

      <SettingsDrawer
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
        onProbeLocalModels={handleProbeLocalModels}
        onManageCompanions={handleManageCompanions}
        onGetBridgeToken={handleGetBridgeToken}
        onCopyBridgeToken={handleCopyBridgeToken}
        onRestartOnboarding={() => {
          setSettingsOpen(false);
          setOnboardingStartStep(1);
          setShowOnboarding(true);
        }}
        onResetLocalState={async () => {
          try {
            await client.resetLocalState();
            setRuntime(await client.getRuntimeStatus());
            setSettingsOpen(false);
            setSnapshot(null);
            if (!await dispatchGoal('reset')) throw new Error('清理今日小目标失败');
            guide.reset();
            setDraft('');
            setOnboardingStartStep(1);
            setShowOnboarding(true);
            pushToast('emerald', '已恢复为初始空白状态');
          } catch (err) {
            pushToast('crimson', '重置失败', err instanceof Error ? err.message : undefined);
          }
        }}
      />

      <EmergencyModal
        open={emergencyOpen}
        closing={emergencyClosing}
        agentName={localGuardian?'内部 Guardian':config.agentName}
        agentOnline={paConnected}
        serverOnline={runtime.serverOnline}
        lastAgentSeenAt={
          snapshot.relayPresence?.lastAgentSeenAt ||
          snapshot.agentBrain?.lastAgentSeenAt ||
          runtime.lastAgentSeenAt ||
          0
        }
        emergency={snapshot.emergency}
        onClose={closeEmergencyAnimated}
        onStart={async (reason) => {
          try {
            await client.startEmergency(reason);
            pushToast('amber', '已发起 60 秒应急申请');
          } catch (err) {
            pushToast('crimson', '发起应急申请失败', err instanceof Error ? err.message : undefined);
            throw err;
          }
        }}
        onCancel={async () => {
          try {
            await client.cancelEmergency();
            pushToast('emerald', '已恢复常规守护');
          } catch (err) {
            pushToast('crimson', '恢复守护失败', err instanceof Error ? err.message : undefined);
            throw err;
          }
        }}
      />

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
          setTab('rules');
        }}
        onAskGuardian={(prefillText) => {
          setDraft(prefillText);
          setTab('guardian');
          void handleDismissAllAppChanges();
        }}
      />

      <VerdictToast toasts={toasts} onDismiss={() => setToasts([])} />
    </div>
  );
}
