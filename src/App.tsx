import { Component, type ErrorInfo, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Clock,
  Compass,
  MessageSquare,
  Moon,
  Settings,
  Shield,
  Sun,
} from 'lucide-react';
import type {
  DesktopRuntimeStatus,
  FocusTask,
  NavTab,
  PolicyConfig,
  VerdictToastItem,
  VerifiedServerSnapshot,
} from './types';
import { createVigilClient } from './engine/client';
import { countActivePendingProposals, createClientMessageId, isPaTransientlyReconnecting } from './engine/chatHelpers';
import { soundscapeEngine } from './engine/audio';
import { buildUsageSummary, createEmptyPolicy } from './engine/policy';
import { evaluateServerCompatibility } from './engine/version';
import { OnboardingWizard } from './components/OnboardingWizard';
import { TIMER_MODE_META, type TimerMode, TodayView } from './components/TodayView';
import { GuardianChatView } from './components/GuardianChatView';
import { RulesView } from './components/RulesView';
import { ReviewView } from './components/ReviewView';
import { SettingsDrawer } from './components/SettingsDrawer';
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
  const [tab, setTab] = useState<NavTab>('today');
  const [draft, setDraft] = useState('');
  const [runtime, setRuntime] = useState<DesktopRuntimeStatus>(DEFAULT_RUNTIME);
  const [snapshot, setSnapshot] = useState<VerifiedServerSnapshot | null>(null);
  const [bootLoaded, setBootLoaded] = useState(false);

  const [showOnboarding, setShowOnboarding] = useState(false);
  const onboardingOpenRef = useRef(false);
  onboardingOpenRef.current = showOnboarding;
  const [onboardingStartStep, setOnboardingStartStep] = useState(1);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsInitialStep, setSettingsInitialStep] = useState<1 | 2 | 3 | undefined>(undefined);
  const [emergencyOpen, setEmergencyOpen] = useState(false);
  const [healthPopoverOpen, setHealthPopoverOpen] = useState(false);
  const healthWrapRef = useRef<HTMLDivElement>(null);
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

  const openSettingsAt = useCallback((step?: 1 | 2 | 3) => {
    setSettingsInitialStep(step);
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

  // Close health popover on outside click or Escape key
  useEffect(() => {
    if (!healthPopoverOpen) return;
    const onDown = (e: MouseEvent) => {
      if (healthWrapRef.current && !healthWrapRef.current.contains(e.target as Node)) {
        setHealthPopoverOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setHealthPopoverOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [healthPopoverOpen]);

  const handleCompleteFocusRound = useCallback(
    async (mins: number, taskName: string) => {
      try {
        const snap = await client.completeFocusRound(mins, taskName);
        setSnapshot(snap);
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
        const [rt, snap] = await Promise.all([client.getRuntimeStatus(), client.getSnapshot()]);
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

    const unsubs: Array<() => void> = [];
    if (window.vigilDesktop) {
      unsubs.push(
        window.vigilDesktop.onSnapshot((nextSnap) => {
          setSnapshot(nextSnap);
          setNowMs(Date.now());
          if (nextSnap.onboardingDone && !onboardingOpenRef.current) {
            setShowOnboarding(false);
          }
        }),
      );
      unsubs.push(
        window.vigilDesktop.onStatus((nextRt) => {
          setRuntime(nextRt);
        }),
      );
      unsubs.push(
        window.vigilDesktop.onNavigate((nav) => {
          if (nav.tab) setTab(nav.tab);
          if (nav.prefillDraft) setDraft(nav.prefillDraft);
          if (nav.openEmergency) setEmergencyOpen(true);
        }),
      );
    } else if (client.subscribe) {
      unsubs.push(
        client.subscribe({
          onSnapshot: (nextSnap) => {
            setSnapshot(nextSnap);
            setNowMs(Date.now());
            if (nextSnap.onboardingDone && !onboardingOpenRef.current) {
              setShowOnboarding(false);
            }
          },
          onStatus: (nextRt) => {
            setRuntime(nextRt);
          },
        }),
      );
    }

    return () => {
      active = false;
      unsubs.forEach((u) => u());
    };
  }, [client, pushToast]);

  const refreshAll = useCallback(async () => {
    const [rt, snap] = await Promise.all([client.getRuntimeStatus(), client.getSnapshot()]);
    setRuntime(rt);
    if (snap) setSnapshot(snap);
  }, [client]);

  const handleListWindows = useCallback(() => client.listVisibleWindows(), [client]);
  const handleOpenExtensionFolder = useCallback(() => client.openExtensionFolder(), [client]);
  const handleCopyText = useCallback((text: string) => client.copyText(text), [client]);
  const handleCopyBridgeToken = useCallback(async () => {
    const res = await client.copyBridgeToken();
    if (res.ok) pushToast('emerald', '已复制 Bridge Token', '可直接粘贴到浏览器扩展弹窗');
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
      if (saved.mode === 'external_pa') {
        pushToast('emerald', '已切换为自有 Personal Agent 模式');
      } else {
        pushToast('emerald', '已保存内置 LLM 配置', saved.model);
      }
      return saved;
    },
    [client, refreshAll, pushToast],
  );
  const handleTestLlmConnection = useCallback(
    (draft?: { baseUrl?: string; apiKey?: string; model?: string }) => client.testLlmConnection(draft),
    [client],
  );
  const handleGetExternalPreset = useCallback(() => client.getExternalPreset(), [client]);
  const handleGetBridgeToken = useCallback(() => client.getBridgeToken(), [client]);
  const handleGetHealthStatus = useCallback(() => client.getHealthStatus(), [client]);
  const handleRestartWatcher = useCallback(async () => {
    const res = await client.restartWatcher();
    await refreshAll();
    pushToast(
      res.watcher.alive ? 'emerald' : 'amber',
      res.watcher.alive ? '原生监听助手已重启' : '监听助手重启未就绪',
      res.watcher.detail,
    );
    return res;
  }, [client, refreshAll, pushToast]);
  const handleCloseSettings = useCallback(() => {
    setSettingsOpen(false);
    setSettingsInitialStep(undefined);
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
            const snap = await client.connectLocalTrial();
            setSnapshot(snap);
            setRuntime(await client.getRuntimeStatus());
            pushToast('emerald', '本机守护服务端已启动');
          }}
          onPairRemote={async (url, code) => {
            const snap = await client.pairRemoteServer(url, code);
            setSnapshot(snap);
            setRuntime(await client.getRuntimeStatus());
            pushToast('emerald', '已成功配对个人服务器');
            return snap;
          }}
          onRefreshState={refreshAll}
          onListWindows={handleListWindows}
          onOpenExtensionFolder={handleOpenExtensionFolder}
          onCopyText={handleCopyText}
          onCopyBridgeToken={handleCopyBridgeToken}
          onToggleLaunchOnBoot={handleToggleLaunchOnBoot}
          onLoadLlmConfig={handleLoadLlmConfig}
          onSaveLlmConfig={handleSaveLlmConfig}
          onTestLlmConnection={handleTestLlmConnection}
          onGetExternalPreset={handleGetExternalPreset}
          onFinishExistingPolicy={async () => {
            const snap = await client.setupInitialPolicy({ keepExisting: true });
            setSnapshot(snap);
            setRuntime(await client.getRuntimeStatus());
            setShowOnboarding(false);
            pushToast('emerald', '已完成引导并保留服务端规则');
          }}
          onCompleteOnboarding={async (payload) => {
            const snap = await client.setupInitialPolicy(payload);
            setSnapshot(snap);
            setRuntime(await client.getRuntimeStatus());
            setShowOnboarding(false);
            pushToast('emerald', '已完成初始设定');
          }}
        />
        <VerdictToast toasts={toasts} onDismiss={() => setToasts([])} />
      </div>
    );
  }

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
      const snap = await client.sendChat(msg, { messageId: createClientMessageId() });
      setSnapshot(snap);
      setTab('guardian');
      pushToast('emerald', '已向助手汇报完成', clean || '当前任务已完成');
    } catch (err) {
      setDraft(msg);
      pushToast('amber', '暂未直接发送，已填入对话草稿', err instanceof Error ? err.message : undefined);
      throw err;
    }
  };
  const pendingProposalsCount = countActivePendingProposals(snapshot.messages, nowMs);
  const serverCompat = evaluateServerCompatibility(snapshot);
  const isOutdatedServer = serverCompat.isLegacyIncompatible;
  const serverNeedsUpgrade = Boolean(runtime.serverOnline && serverCompat.needsUpgrade);
  const agentBrainMode = snapshot.agentBrain?.mode;
  const relayOnline = Boolean(runtime.agentOnline || snapshot.agentBrain?.relayOnline);
  const llmActive = Boolean(
    agentBrainMode === 'llm' ||
      ((!agentBrainMode || agentBrainMode === 'unconfigured') &&
        (runtime.llmConfigured || snapshot.agentBrain?.llmConfigured)),
  );
  const paConnected = Boolean(
    !isOutdatedServer && (relayOnline || agentBrainMode === 'webhook' || llmActive),
  );
  const paConfiguredOffline = Boolean(
    !isOutdatedServer &&
      !paConnected &&
      (agentBrainMode === 'relay' || agentBrainMode === 'mcp_inbox'),
  );
  const paReconnecting = Boolean(
    paConfiguredOffline && isPaTransientlyReconnecting(snapshot.agentBrain, relayOnline, nowMs),
  );

  return (
    <div className={`app-shell${tab === 'guardian' ? ' is-chat-view' : ''}`}>
      <header className="topbar">
        <div className="topbar-inner">
          {/* Left: Brand & Health Pill */}
          <div ref={healthWrapRef} style={{ position: 'relative', display: 'flex', alignItems: 'center', gap: 10 }}>
            <div className="brand-lockup">
              <div className="brand-mark" aria-hidden="true">
                <Shield size={16} strokeWidth={2.2} />
              </div>
              <span className="brand-name">VIGIL</span>
            </div>

            <button
              type="button"
              className={`health-pill ${
                !runtime.signatureValid
                  ? 'is-danger'
                  : emergencyActive || serverNeedsUpgrade || (runtime.serverOnline && !paConnected)
                    ? 'is-warm'
                    : runtime.serverOnline
                      ? 'is-ok'
                      : ''
              }`}
              aria-expanded={healthPopoverOpen}
              aria-haspopup="dialog"
              onClick={() => setHealthPopoverOpen((v) => !v)}
              title="查看连接与守护状态"
            >
              <span className="status-dot" />
              <span>
                {!runtime.signatureValid
                  ? '验签异常'
                  : emergencyActive
                    ? '应急放行中'
                    : !runtime.serverOnline
                      ? '服务端离线'
                      : serverNeedsUpgrade
                        ? serverCompat.badgeLabel || '服务端需升级'
                        : paReconnecting
                          ? '家长重连中'
                          : paConfiguredOffline
                            ? '家长离线'
                            : !paConnected
                              ? '待配置家长'
                              : '守护中'}
              </span>
            </button>

            {healthPopoverOpen && (
              <div
                className="health-popover"
                role="dialog"
                aria-label="连接与守护状态"
                onMouseLeave={() => setHealthPopoverOpen(false)}
              >
                <div className="health-pop-row">
                  <span>守护服务器</span>
                  <strong
                    style={{
                      color: !runtime.serverOnline
                        ? 'var(--crimson)'
                        : serverNeedsUpgrade
                          ? 'var(--brass)'
                          : 'var(--accent)',
                    }}
                  >
                    {!runtime.serverOnline
                      ? '离线'
                      : serverNeedsUpgrade
                        ? `${serverCompat.badgeLabel || '可升级'} (v${serverCompat.serverProtocolVersion || 1}→v${serverCompat.expectedProtocolVersion})`
                        : '已连接 ✓'}
                  </strong>
                </div>
                <div className="health-pop-row">
                  <span>数字家长</span>
                  <strong
                    style={{
                      color:
                        !runtime.serverOnline
                          ? 'var(--crimson)'
                          : isOutdatedServer
                            ? 'var(--brass)'
                            : paConnected
                              ? 'var(--accent)'
                              : 'var(--brass)',
                    }}
                  >
                    {!runtime.serverOnline
                      ? '服务端离线'
                      : isOutdatedServer
                        ? '服务端旧版'
                        : relayOnline
                          ? `${config.agentName} · 在线 ✓`
                          : agentBrainMode === 'webhook'
                            ? 'Webhook 已接入'
                            : paReconnecting
                              ? '重连中 · 自动排队'
                              : agentBrainMode === 'relay' || agentBrainMode === 'mcp_inbox'
                                ? '离线 · 排队中'
                              : llmActive
                                ? `${config.agentName} · 内置 LLM ✓`
                                : '待配置'}
                  </strong>
                </div>
                <div className="health-pop-row">
                  <span>桌面窗口守护</span>
                  <strong>{runtime.isDesktop ? (runtime.watcherReady ? '运行中 ✓' : '准备中') : '浏览器模式'}</strong>
                </div>
                <div className="health-pop-row">
                  <span>浏览器网页扩展</span>
                  <strong style={{ color: runtime.extensionConnected ? 'var(--accent)' : 'var(--ink-tertiary)' }}>
                    {runtime.extensionConnected ? '已连接 ✓' : '未连接'}
                  </strong>
                </div>
                <button
                  className="btn btn-sm"
                  style={{ width: '100%', marginTop: 6 }}
                  onClick={() => {
                    setHealthPopoverOpen(false);
                    openSettingsAt(!runtime.serverOnline || serverNeedsUpgrade ? 1 : !paConnected ? 2 : 3);
                  }}
                >
                  {serverNeedsUpgrade
                    ? '查看升级指令'
                    : paConfiguredOffline
                      ? '查看连接状态'
                      : !paConnected
                        ? '去配置数字家长'
                        : '管理连接与设置'}
                </button>
              </div>
            )}
          </div>

          {/* Center: 4 Clean Navigation Tabs */}
          <nav className="nav-rail" aria-label="主导航">
            <button
              type="button"
              className={`nav-btn ${tab === 'today' ? 'active' : ''}`}
              aria-current={tab === 'today' ? 'page' : undefined}
              onClick={() => setTab('today')}
            >
              <Clock size={14} />
              今日
            </button>
            <button
              type="button"
              className={`nav-btn ${tab === 'guardian' ? 'active' : ''}`}
              aria-current={tab === 'guardian' ? 'page' : undefined}
              onClick={() => setTab('guardian')}
            >
              <MessageSquare size={14} />
              对话
              {pendingProposalsCount > 0 && <span className="nav-badge">{pendingProposalsCount}</span>}
            </button>
            <button
              type="button"
              className={`nav-btn ${tab === 'rules' ? 'active' : ''}`}
              aria-current={tab === 'rules' ? 'page' : undefined}
              onClick={() => setTab('rules')}
            >
              <Compass size={14} />
              规则
            </button>
            <button
              type="button"
              className={`nav-btn ${tab === 'review' ? 'active' : ''}`}
              aria-current={tab === 'review' ? 'page' : undefined}
              onClick={() => setTab('review')}
            >
              <Activity size={14} />
              回顾
            </button>
          </nav>

          {/* Right: Theme + Settings */}
          <div className="topbar-right">
            <button
              type="button"
              className="icon-btn"
              onClick={() => setTheme((t) => (t === 'day' ? 'night' : 'day'))}
              title={theme === 'day' ? '切换低蓝光夜巡模式' : '切换暖纸日间模式'}
              aria-label="切换明暗主题"
            >
              {theme === 'day' ? <Moon size={16} /> : <Sun size={16} />}
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={() => openSettingsAt(undefined)}
              title="设置与工具"
              aria-label="打开设置"
            >
              <Settings size={16} />
            </button>
          </div>
        </div>
      </header>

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
                  const snap = await client.cancelEmergency();
                  setSnapshot(snap);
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

      <main className={`workspace${tab === 'guardian' ? ' is-chat-tab' : ''}`}>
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
              setDraft(`我想用 ${appHint} 放松 15 分钟`);
              setTab('guardian');
            }}
            onReportTaskDone={handleReportTaskDone}
          />
        )}

        <div className="chat-tab-panel" hidden={tab !== 'guardian'}>
          <GuardianChatView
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
              const snap = await client.sendChat(text, opts);
              setSnapshot(snap);
            }}
            onApplyProposal={async (id) => {
              try {
                const snap = await client.applyProposal(id);
                setSnapshot(snap);
                pushToast('emerald', '已确认并生效');
              } catch (err) {
                pushToast('crimson', '应用提案失败', err instanceof Error ? err.message : undefined);
                throw err;
              }
            }}
            onDismissProposal={async (id) => {
              try {
                const snap = await client.dismissProposal(id);
                setSnapshot(snap);
              } catch (err) {
                pushToast('crimson', '忽略提案失败', err instanceof Error ? err.message : undefined);
                throw err;
              }
            }}
            onOpenEmergencyModal={() => setEmergencyOpen(true)}
            onOpenSettings={() => openSettingsAt(2)}
            onCopyText={(t) => client.copyText(t)}
          />
        </div>

        {tab === 'rules' && (
          <RulesView
            config={config}
            runtime={runtime}
            activeGrant={snapshot.activeGrant}
            policyDigest={snapshot.signedPolicy?.digest}
            nowMs={nowMs}
            onListWindows={handleListWindows}
            onUpdateConfig={async (next, title, detail) => {
              try {
                const snap = await client.updatePolicy(next, title, detail);
                setSnapshot(snap);
                pushToast('emerald', title, detail);
              } catch (err) {
                pushToast('crimson', '更新规则失败', err instanceof Error ? err.message : undefined);
                throw err;
              }
            }}
            onAskGuardian={(prefill) => {
              setDraft(prefill);
              setTab('guardian');
            }}
          />
        )}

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
        initialConnectStep={settingsInitialStep}
        theme={theme}
        runtime={runtime}
        snapshot={snapshot}
        onClose={handleCloseSettings}
        onToggleTheme={setTheme}
        onConnectLocal={async () => {
          const snap = await client.connectLocalTrial();
          setSnapshot(snap);
          await refreshAll();
        }}
        onPairRemote={async (url, code) => {
          const snap = await client.pairRemoteServer(url, code);
          setSnapshot(snap);
          await refreshAll();
        }}
        onUpdateConfig={async (next, title, detail) => {
          try {
            const snap = await client.updatePolicy(next, title, detail);
            setSnapshot(snap);
            pushToast('emerald', title, detail);
          } catch (err) {
            pushToast('crimson', '更新规则失败', err instanceof Error ? err.message : undefined);
            throw err;
          }
        }}
        onOpenExtensionFolder={handleOpenExtensionFolder}
        onCopyText={handleCopyText}
        onToggleLaunchOnBoot={handleToggleLaunchOnBoot}
        onTogglePrivacyMode={handleTogglePrivacyMode}
        onLoadLlmConfig={handleLoadLlmConfig}
        onSaveLlmConfig={handleSaveLlmConfig}
        onTestLlmConnection={handleTestLlmConnection}
        onGetBridgeToken={handleGetBridgeToken}
        onCopyBridgeToken={handleCopyBridgeToken}
        onGetHealthStatus={handleGetHealthStatus}
        onRestartWatcher={handleRestartWatcher}
        onRefreshState={refreshAll}
        onRestartOnboarding={() => {
          setSettingsOpen(false);
          setOnboardingStartStep(1);
          setShowOnboarding(true);
        }}
        onResetLocalState={async () => {
          try {
            await client.resetLocalState();
            setSettingsOpen(false);
            setSnapshot(null);
            setTasks([]);
            setSelectedTaskId(null);
            setDraft('');
            setRuntime(await client.getRuntimeStatus());
            setOnboardingStartStep(1);
            setShowOnboarding(true);
            pushToast('emerald', '已恢复为初始空白状态');
          } catch (err) {
            pushToast('crimson', '重置失败', err instanceof Error ? err.message : undefined);
          }
        }}
        onRecoveryAction={async (action, payload) => {
          const snap = await client.recoveryAction(action, payload);
          setSnapshot(snap);
        }}
      />

      <EmergencyModal
        open={emergencyOpen}
        agentName={config.agentName}
        agentOnline={Boolean(
          runtime.serverOnline &&
            (relayOnline ||
              snapshot.relayPresence?.agentOnline ||
              agentBrainMode === 'webhook' ||
              llmActive),
        )}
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
            const snap = await client.startEmergency(reason);
            setSnapshot(snap);
            pushToast('amber', '已发起 60 秒应急申请');
          } catch (err) {
            pushToast('crimson', '发起应急申请失败', err instanceof Error ? err.message : undefined);
            throw err;
          }
        }}
        onCancel={async () => {
          try {
            const snap = await client.cancelEmergency();
            setSnapshot(snap);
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
