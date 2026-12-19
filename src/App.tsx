import { DesktopLauncher, Orbit, QuitPrompt } from './components/Orbit';
import { guardianStatus } from '../server/status';
import { Component, type ErrorInfo, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Clock,
  Compass,
  MessageSquare,
  Moon,
  Settings,
  Sun,
} from 'lucide-react';
import type {
  DesktopRuntimeStatus,
  FocusTask,
  LocalGuardianConfig,
  NavTab,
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
import { TIMER_MODE_META, type TimerMode, TodayView } from './components/TodayView';
import { GuardianRequests } from './components/GuardianRequests';
import { GuardianChatView } from './components/GuardianChatView';
import { RulesView } from './components/RulesView';
import { ReviewView } from './components/ReviewView';
import { SettingsDrawer, type SettingsTab } from './components/SettingsDrawer';
import { EmergencyModal } from './components/EmergencyModal';
import { VerdictToast } from './components/VerdictToast';
import { NativeShieldOverlay } from './components/NativeShieldOverlay';
import { NativeWarningPill } from './components/NativeWarningPill';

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

  if (hashRoute === '#/quit') return <QuitPrompt theme={loadUiPrefs().theme}/>;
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
  const [tasks, setTasks] = useState<FocusTask[]>(initialPrefs.tasks);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(
    initialPrefs.tasks.find((t) => !t.done)?.id ?? null,
  );
  const [tab, setTab] = useState<NavTab | null>(null);
  const workspace = useRef<HTMLElement>(null);
  useEffect(() => {
    workspace.current?.scrollTo(0, 0);
  }, [tab]);
  const [targetApp, setTargetApp] = useState<string>();
  const [draft, setDraft] = useState('');
  const [runtime, setRuntime] = useState<DesktopRuntimeStatus>(DEFAULT_RUNTIME);
  const [snapshot, setSnapshot] = useState<VerifiedServerSnapshot | null>(null);
  const [bootLoaded, setBootLoaded] = useState(false);

  const [showOnboarding, setShowOnboarding] = useState(false);
  const [onboardingStartStep, setOnboardingStartStep] = useState(1);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTab>('guardian');
  const [emergencyOpen, setEmergencyOpen] = useState(false);
  const [toasts, setToasts] = useState<VerdictToastItem[]>([]);
  const toastTimerRef = useRef<number | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Lifted wall-clock Pomodoro timer state (persists across tab switches & snapshot updates)
  const [timerMode, setTimerMode] = useState<TimerMode>('focus');
  const [timerRunning, setTimerRunning] = useState(false);
  const [timerSecondsLeft, setTimerSecondsLeft] = useState(TIMER_MODE_META.focus.minutes * 60);
  const timerEndsAtRef = useRef<number>(0);
  const lastCompletedRef = useRef<number>(0);
  const selectedTaskNameRef = useRef<string>('自由专注');
  selectedTaskNameRef.current =
    (tasks.find((t) => t.id === selectedTaskId) ?? tasks.find((t) => !t.done))?.name ?? '自由专注';

  const openSettingsAt = useCallback((nextTab: SettingsTab = 'guardian') => {
    setSettingsInitialTab(nextTab);
    setSettingsOpen(true);
  }, []);

  const pushToast = useCallback((tone: VerdictToastItem['tone'], title: string, detail?: string) => {
    const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setToasts([{ id, tone, title, detail }]);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null;
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 3800);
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
        pushToast('emerald', `专注完成 · +${mins} 分钟`, `已计入「${taskName}」`);
      } catch (err) {
        pushToast('crimson', '记录专注轮次失败', err instanceof Error ? err.message : undefined);
      }
    },
    [client, pushToast],
  );

  // Wall-clock Pomodoro interval: resilient to snapshot updates and tab switches
  useEffect(() => {
    if (!timerRunning) return;
    const id = window.setInterval(() => {
      const remaining = Math.max(0, Math.ceil((timerEndsAtRef.current - Date.now()) / 1000));
      setTimerSecondsLeft(remaining);
      if (remaining <= 0) {
        setTimerRunning(false);
        const now = Date.now();
        if (now - lastCompletedRef.current > 1500) {
          lastCompletedRef.current = now;
          if (timerMode === 'focus') {
            void handleCompleteFocusRound(TIMER_MODE_META[timerMode].minutes, selectedTaskNameRef.current);
          }
        }
      }
    }, 500);
    return () => window.clearInterval(id);
  }, [timerRunning, timerMode, handleCompleteFocusRound]);

  const handleSwitchTimerMode = useCallback((next: TimerMode) => {
    setTimerRunning(false);
    setTimerMode(next);
    setTimerSecondsLeft(TIMER_MODE_META[next].minutes * 60);
    timerEndsAtRef.current = 0;
  }, []);

  const handleToggleTimer = useCallback(() => {
    setTimerRunning((prev) => {
      if (prev) {
        const rem = Math.max(0, Math.ceil((timerEndsAtRef.current - Date.now()) / 1000));
        setTimerSecondsLeft(rem);
        return false;
      }
      const startSec = timerSecondsLeft === 0 ? TIMER_MODE_META[timerMode].minutes * 60 : timerSecondsLeft;
      if (timerSecondsLeft === 0) setTimerSecondsLeft(startSec);
      timerEndsAtRef.current = Date.now() + startSec * 1000;
      return true;
    });
  }, [timerSecondsLeft, timerMode]);

  const handleResetTimer = useCallback(() => {
    setTimerRunning(false);
    setTimerSecondsLeft(TIMER_MODE_META[timerMode].minutes * 60);
    timerEndsAtRef.current = 0;
  }, [timerMode]);

  // Persist theme & tasks
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem(LOCAL_PREFS_KEY, JSON.stringify({ theme, tasks }));
    } catch {
      // ignore
    }
  }, [theme, tasks]);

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
          if (nav.tab === 'guardian') setTargetApp(nav.targetApp);
          if (nav.prefillDraft) setDraft(nav.prefillDraft);
          if (nav.openEmergency) setEmergencyOpen(true);
        }),
      );
    }

    return () => {
      active = false;
      unsubs.forEach((u) => u());
    };
  }, [client, pushToast]);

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
  const handleGuardianRequest = useMemo(
    () => (client.guardianRequest ? (input: unknown) => client.guardianRequest!(input) : undefined),
    [client],
  );
  const handleManageCompanions = useMemo(
    () => (client.manageCompanions ? (input: unknown) => client.manageCompanions!(input) : undefined),
    [client],
  );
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
  const handleLoadLlmConfig = useCallback(() => client.getLlmConfig(), [client]);
  const handleSaveLlmConfig = useCallback(
    async (input: Parameters<typeof client.saveLlmConfig>[0]) => {
      const saved = await client.saveLlmConfig(input);
      await refreshAll();
      pushToast('emerald', '已保存守护者对话模型配置', saved.model);
      return saved;
    },
    [client, refreshAll, pushToast],
  );
  const handleTestLlmConnection = useCallback(
    (draft?: { baseUrl?: string; apiKey?: string; model?: string }) => client.testLlmConnection(draft),
    [client],
  );
  const handleLoadLocalGuardianConfig = useCallback(
    () => (client.getLocalGuardianConfig ? client.getLocalGuardianConfig() : Promise.resolve(null)),
    [client],
  );
  const handleSaveLocalGuardianConfig = useCallback(
    async (cfg: LocalGuardianConfig) => {
      if (!client.saveLocalGuardianConfig) {
        throw new Error('当前客户端不支持配置本地数字家长');
      }
      const saved = await client.saveLocalGuardianConfig(cfg);
      await refreshAll();
      pushToast(
        'emerald',
        saved.enabled ? '本地数字家长已启用并生效' : '已关闭本地数字家长模式',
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
  const handleCloseSettings = useCallback(() => {
    setSettingsOpen(false);
  }, []);

  if (!bootLoaded) {
    return (
      <div className="app-shell" style={{ display: 'grid', placeItems: 'center' }}>
        <div style={{ color: 'var(--ink-secondary)', fontSize: 14 }}>正在准备 VIGIL…</div>
      </div>
    );
  }

  if (showOnboarding || !snapshot) {
    return (
      <div className="app-shell">
        <OnboardingWizard
          runtime={runtime}
          snapshot={snapshot}
          initialStep={onboardingStartStep}
          onConnectLocal={async () => {
            await client.connectLocalTrial();
            pushToast('emerald', client.isDesktop ? '本机守护已启动' : '已进入本地预览');
          }}
          onSaveLlmConfig={handleSaveLlmConfig}
          onTestLlmConnection={handleTestLlmConnection}
          onSaveLocalGuardianConfig={handleSaveLocalGuardianConfig}
          onProbeLocalModels={handleProbeLocalModels}
          onCompleteOnboarding={async (payload) => {
            await client.setupInitialPolicy(payload);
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

  return (
    <div className={`app-shell${tab === 'guardian' ? ' is-chat-view' : ''}`}>
      <Orbit active={tab ? ['today', 'guardian', 'rules', 'review'].indexOf(tab) : undefined} panel={tab !== null} onBack={() => setTab(null)}
        actions={[
          ['今日专注', timerRunning ? Math.floor(timerSecondsLeft / 60) + ':' + String(timerSecondsLeft % 60).padStart(2, '0') : `${tasks.filter(t => !t.done && !t.parentId).length} 项待办`, Clock, () => setTab('today')],
          [localGuardian ? '申请与审批记录' : '守护对话', localGuardian ? '本地审批' : pendingProposalsCount ? pendingProposalsCount + ' 待确认' : paConnected ? '已就绪' : '待配置', MessageSquare, () => setTab('guardian')],
          ['守护规则', `${config.appGroups.length} 个应用组`, Compass, () => setTab('rules')],
          ['专注回顾', `今日 ${snapshot.stats.todayFocusMinutes} 分钟`, Activity, () => setTab('review')],
          [theme === 'day' ? '夜间模式' : '日间模式', '切换外观', theme === 'day' ? Moon : Sun, () => setTheme(theme === 'day' ? 'night' : 'day')],
          ['偏好设置', '守护者与外观', Settings, () => openSettingsAt('guardian')],
        ]}
        status={!runtime.signatureValid
                  ? '验签异常'
                  : emergencyActive
                    ? '应急放行中'
                    : !runtime.serverOnline
                      ? '正在启动'
                      : localGuardian || paConnected
                        ? '守护运行中'
                        : '待配置守护者'}
        details={
          <>
            <div className="health-pop-row">
              <span>本机守护引擎</span>
              <strong
                style={{
                  color: !runtime.serverOnline ? 'var(--crimson)' : 'var(--accent)',
                }}
              >
                {!runtime.serverOnline ? '离线' : '守护运行中 ✓'}
              </strong>
            </div>
            <div className="health-pop-row">
              <span>内置守护者</span>
              <strong
                style={{
                  color:
                    !runtime.serverOnline
                      ? 'var(--crimson)'
                      : localGuardian || paConnected
                        ? 'var(--accent)'
                        : 'var(--brass)',
                }}
              >
                {localGuardian ? '本地数字家长 ✓' : paConnected ? '已就绪 ✓' : '待配置'}
              </strong>
            </div>
            <div className="health-pop-row">
              <span>桌面窗口守护</span>
              <strong>{runtime.isDesktop ? (runtime.watcherReady ? '运行中 ✓' : '准备中') : '浏览器模式'}</strong>
            </div>
            <div className="health-pop-row">
              <span>浏览器扩展</span>
              <strong style={{ color: runtime.extensionConnected ? 'var(--accent)' : 'var(--ink-tertiary)' }}>
                {runtime.extensionConnected ? '已连接 ✓' : '未连接'}
              </strong>
            </div>
            <button
              className="btn btn-sm"
              style={{ width: '100%', marginTop: 6 }}
              onClick={() => {
                openSettingsAt(!localGuardian && !paConnected ? 'guardian' : !runtime.extensionConnected ? 'extension' : 'guardian');
              }}
            >
              {!localGuardian && !paConnected ? '前往配置守护者' : '管理守护者与设置'}
            </button>
          </>
        }
      />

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

      <main ref={workspace} data-view={tab} hidden={!tab} className={`workspace${tab === 'guardian' ? ' is-chat-tab' : ''}`}>
        {tab === 'today' && (
          <TodayView
            config={config}
            runtime={runtime}
            activeGrant={snapshot.activeGrant}
            policyDigest={snapshot.signedPolicy?.digest}
            nowMs={nowMs}
            usageSummary={usageSummary}
            emergency={snapshot.emergency}
            tasks={tasks}
            selectedTaskId={selectedTaskId}
            todayFocusMinutes={snapshot.stats.todayFocusMinutes}
            todayRounds={snapshot.stats.todayRounds}
            blockedAttemptsToday={snapshot.stats.blockedAttemptsToday}
            streakDays={snapshot.stats.streakDays}
            timerMode={timerMode}
            timerRunning={timerRunning}
            timerSecondsLeft={timerSecondsLeft}
            onSwitchTimerMode={handleSwitchTimerMode}
            onToggleTimer={handleToggleTimer}
            onResetTimer={handleResetTimer}
            onSelectTask={setSelectedTaskId}
            onToggleTask={(id) =>
              setTasks((prev) => prev.map((t) => (t.id === id ? { ...t, done: !t.done } : t)))
            }
            onAddTask={(name, parentId) => {
              const created: FocusTask = {
                id: `t-${Date.now()}`,
                name,
                done: false,
                estimatedRounds: 1,
                completedRounds: 0,
                parentId,
                createdAt: Date.now(),
              };
              setTasks((prev) => {
                if (!parentId) return [created, ...prev];
                const idx = prev.findIndex((p) => p.id === parentId);
                if (idx < 0) return [...prev, created];
                const copy = [...prev];
                copy.splice(idx + 1, 0, created);
                return copy;
              });
              setSelectedTaskId(created.id);
            }}
            onDeleteTask={(id) =>
              setTasks((prev) => prev.filter((t) => t.id !== id && t.parentId !== id))
            }
            onGoRules={() => setTab('rules')}
            onAskGroupTime={(label, apps) => {
              const appHint = apps[0] || label;
              setTargetApp(appHint);
              setDraft(`我想用 ${appHint} 放松 15 分钟`);
              setTab('guardian');
            }}
            onReportTaskDone={localGuardian ? undefined : handleReportTaskDone}
          />
        )}

        <div className="chat-tab-panel" hidden={tab !== 'guardian'}>
          {localGuardian ? (tab === 'guardian' && <GuardianRequests
            policy={config} hint={targetApp} request={handleGuardianRequest}
            manage={runtime.connectionMode === 'local' ? handleManageCompanions : undefined}
            copy={handleCopyText}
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
            remoteReadOnly={localGuardian || snapshot.serverCapabilities?.includes('client-policy-readonly')}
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
              setTargetApp(appHint);
              setDraft(prefill);
              setTab('guardian');
            }}
            onOpenGuardianSettings={runtime.isDesktop ? () => openSettingsAt('guardian') : undefined}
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
        initialTab={settingsInitialTab}
        theme={theme}
        runtime={runtime}
        snapshot={snapshot}
        onClose={handleCloseSettings}
        onToggleTheme={setTheme}
        onUpdateConfig={handleUpdateConfig}
        onOpenExtensionFolder={handleOpenExtensionFolder}
        onCopyText={handleCopyText}
        onToggleLaunchOnBoot={handleToggleLaunchOnBoot}
        onTogglePrivacyMode={handleTogglePrivacyMode}
        onLoadLlmConfig={handleLoadLlmConfig}
        onSaveLlmConfig={handleSaveLlmConfig}
        onTestLlmConnection={handleTestLlmConnection}
        onLoadLocalGuardianConfig={handleLoadLocalGuardianConfig}
        onSaveLocalGuardianConfig={handleSaveLocalGuardianConfig}
        onProbeLocalModels={handleProbeLocalModels}
        onManageCompanions={handleManageCompanions}
        onGetBridgeToken={handleGetBridgeToken}
        onCopyBridgeToken={handleCopyBridgeToken}
        onRefreshState={refreshAll}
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
            setTasks([]);
            setSelectedTaskId(null);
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
        agentName={config.agentName}
        agentOnline={paConnected}
        serverOnline={runtime.serverOnline}
        lastAgentSeenAt={
          snapshot.relayPresence?.lastAgentSeenAt ||
          snapshot.agentBrain?.lastAgentSeenAt ||
          runtime.lastAgentSeenAt ||
          0
        }
        emergency={snapshot.emergency}
        onClose={() => setEmergencyOpen(false)}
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

      <VerdictToast toasts={toasts} onDismiss={() => setToasts([])} />
    </div>
  );
}
