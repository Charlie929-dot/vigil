import { inTour } from '../engine/tourFrame';
import { ballSize } from '../engine/overlayLayout';
import { type ReactNode, lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ArrowUpCircle, Bell, BookOpen, Code2, Eye, FlaskConical, Layers, Maximize2, Minus, Monitor, PackagePlus, RefreshCw, ShieldAlert, ShieldCheck, ShieldOff, Sparkles, Square, Trash2, Tv, X } from 'lucide-react';
import { AssistantPreviewContext, devDesktopBridge } from '../engine/devDesktopBridge';
import { devSim } from '../engine/devDesktopSim';
import { DEFAULT_MOCK_APP, foregroundForMockApp, resetMockStageState, type MockApp } from '../engine/simulatedFocus';
import { DevAssistantPreview } from './DevAssistantPreview';
import { AttachmentPreviewContext } from './GoalAttachments';
import { createAttachmentPreview } from './attachmentPreview';
import { launcherControls, type LauncherControl, type LauncherState, type LauncherTab } from '../engine/launcher';
import type { AppChangeEvent, AppChangeToastPayload, ShieldOverlayPayload } from '../types';
import { UsageDemo } from './AppUsage';
import { DesktopLauncher } from './DesktopLauncher';
import { LauncherThoughts } from './LauncherThoughts';
import { ballSide, thoughtBounds, thoughtWindowSize } from '../engine/thoughtLayout';
import { thoughtNavigation } from '../engine/thoughts';
import { NativeAppChangeToast } from './NativeAppChangeToast';
import { NativeShieldOverlay } from './NativeShieldOverlay';
import { placeWarning, warningLineHeight } from '../engine/overlayLayout';
import { NativeWarningPill } from './NativeWarningPill';
import { QuitPrompt } from './Orbit';
import '../styles/devDesktop.css';

type ShieldVariant = 'focus' | 'curfew' | 'emergency';

const { width: BALL_W, height: BALL_H } = ballSize;
const PANEL_W = 288;
const PANEL_H = 254;
const TASKBAR_H = 48;

const DevInjectPanel = import.meta.env.DEV
  ? lazy(() => import('./DevInjectPanel').then((m) => ({ default: m.DevInjectPanel })))
  : null;

const DevReminderPreview = import.meta.env.DEV
  ? lazy(() => import('./DevReminderPreview').then((m) => ({ default: m.DevReminderPreview })))
  : null;

function clampBall(x: number, y: number): { x: number; y: number } {
  const maxX = Math.max(0, window.innerWidth - BALL_W);
  const maxY = Math.max(0, window.innerHeight - TASKBAR_H - BALL_H);
  return {
    x: Math.round(Math.max(0, Math.min(maxX, x))),
    y: Math.round(Math.max(0, Math.min(maxY, y))),
  };
}

function snapBallToEdge(pos: { x: number; y: number }): { x: number; y: number } {
  const w = window.innerWidth;
  const distLeft = pos.x;
  const distRight = w - (pos.x + BALL_W);
  let targetX = pos.x;
  if (distLeft <= 88 && distLeft <= distRight) targetX = 12;
  else if (distRight <= 88) targetX = w - BALL_W - 12;
  return clampBall(targetX, pos.y);
}

function computeVector(ballPos: { x: number; y: number }) {
  const vw = window.innerWidth;
  const vh = window.innerHeight - TASKBAR_H;
  const ballCx = ballPos.x + BALL_W / 2;
  const ballCy = ballPos.y + BALL_H / 2;
  const dx = Math.round(ballCx - vw / 2);
  const dy = Math.round(ballCy - vh / 2);
  const originX = Math.round(Math.max(0, Math.min(100, (ballCx / Math.max(1, vw)) * 100)));
  const originY = Math.round(Math.max(0, Math.min(100, (ballCy / Math.max(1, vh)) * 100)));
  return { dx, dy, originX, originY };
}

interface WindowBox { x: number; y: number; w: number; h: number }

function centeredWindowBox(): WindowBox {
  const w = Math.min(980, Math.max(320, window.innerWidth - 64));
  const h = Math.max(260, window.innerHeight - 108);
  return { x: Math.round((window.innerWidth - w) / 2), y: 28, w, h };
}

function clampWindowBox(box: WindowBox): WindowBox {
  const w = Math.max(320, Math.min(box.w, window.innerWidth - 16));
  const h = Math.max(240, Math.min(box.h, window.innerHeight - TASKBAR_H - 16));
  return {
    w, h,
    x: Math.round(Math.max(8, Math.min(window.innerWidth - w - 8, box.x))),
    y: Math.round(Math.max(8, Math.min(window.innerHeight - TASKBAR_H - h - 8, box.y))),
  };
}

function buildMockShieldPayload(variant: ShieldVariant): ShieldOverlayPayload {
  if (variant === 'curfew') {
    return {
      verdict: 'CURFEW',
      targetName: 'bilibili.com',
      processName: 'msedge',
      headline: '夜间休息时段 · 娱乐网页已暂缓打开',
      reason: '当前处于夜间宵禁时段（23:00 – 06:30），放下屏幕好好休息吧。',
      matchedRule: 'curfew',
      agentName: 'Vigil 守护者',
      agentMessage: '早点休息，明天精力充沛再继续。',
      agentOnline: true,
      agentStatusText: '夜间宵禁守护中',
      graceRemaining: 0,
      graceMinutes: 1,
      curfewEnd: '06:30',
      localGuardian: true,
      presentation: 2,
    };
  }
  if (variant === 'emergency') {
    return {
      verdict: 'SHIELD',
      targetName: 'steam.exe',
      processName: 'steam',
      headline: '当前窗口已暂缓打开',
      reason: '此应用今日娱乐额度已用完，正在应急倒计时中。',
      matchedRule: 'shield',
      agentName: 'Vigil 守护者',
      agentMessage: '若确认有急事，倒计时结束将自动放行 30 分钟。',
      agentOnline: false,
      agentStatusText: 'PA 离线 · 应急通道可用',
      emergencyPhase: 'waiting',
      emergencyWaitEndsAt: Date.now() + 45_000,
      graceRemaining: 2,
      graceMinutes: 1,
      curfewEnd: '06:30',
      localGuardian: false,
      presentation: 3,
    };
  }
  return {
    verdict: 'SHIELD',
    targetName: 'bilibili.com',
    processName: 'bilibili',
    headline: '「哔哩哔哩」已暂缓打开',
    reason: '今日「视频与娱乐」共享额度已用完（30 / 30 分钟），先回到专注任务吧。',
    matchedRule: 'shared_pool_exhausted',
    agentName: '外部助手',
    agentMessage: '如果只是查学习视频，可以点击「快捷申请」说明用途。',
    agentOnline: true,
    agentStatusText: '助手审批守护中',
    graceRemaining: 2,
    graceMinutes: 1,
    curfewEnd: '06:30',
    localGuardian: true,
    presentation: 1,
  };
}

export function DevDesktopStage({ children }: { children: ReactNode }) {
  const attachments = useMemo(createAttachmentPreview, []);
  const [minimized, setMinimized] = useState(false);
  const [ballEnabled, setBallEnabled] = useState(true);
  const [mockApp, setMockApp] = useState<MockApp>(DEFAULT_MOCK_APP);
  const [simSystemPaused, setSimSystemPaused] = useState(false);
  const resetEpoch = useSyncExternalStore(devSim.subscribe, devSim.getResetEpoch, devSim.getResetEpoch);
  const lastResetEpochRef = useRef(resetEpoch);
  const [shieldOpen, setShieldOpen] = useState(false);
  const [shieldVariant, setShieldVariant] = useState<ShieldVariant>('focus');
  const [warningOpen, setWarningOpen] = useState(false);
  const warningLayer = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const layer = warningLayer.current;
    if (!warningOpen || !layer) return;
    let folded = false;
    const pill = layer.querySelector('.native-warning-pill');
    if (!pill) return;
    let cursor: { x: number; y: number } | undefined;
    const sync = () => {
      if (!cursor) return;
      const width = layer.offsetWidth;
      const home = { x: (innerWidth - width) / 2, y: 0, width, height: 56 };
      const result = placeWarning({ x: 0, y: 0, width: innerWidth, height: innerHeight }, home,
        cursor, folded, pill.classList.contains('is-expanded'));
      folded = result.height === warningLineHeight;
      layer.style.height = folded ? warningLineHeight + 'px' : '';
    };
    const move = (event: PointerEvent) => {
      cursor = { x: event.clientX, y: event.clientY };
      sync();
    };
    const reset = () => {
      cursor = undefined;
      folded = false;
      layer.style.height = '';
    };
    document.addEventListener('pointerleave', reset);
    const observer = new MutationObserver(sync);
    observer.observe(pill, { attributes: true, attributeFilter: ['class'] });
    window.addEventListener('resize', sync);
    window.addEventListener('pointermove', move);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', sync);
      document.removeEventListener('pointerleave', reset);
      window.removeEventListener('pointermove', move);
    };
  }, [warningOpen]);
  const [reminderPreviewOpen, setReminderPreviewOpen] = useState(false);
  const [quitOpen, setQuitOpen] = useState(false);
  const [assistantOpen, setAssistantOpen] = useState(false);
  const previewAssistant = useCallback(() => setAssistantOpen(true), []);
  const [appChangeToast, setAppChangeToast] = useState<AppChangeToastPayload | null>(null);
  const [trayOpen, setTrayOpen] = useState(false);
  const [eventMenuOpen, setEventMenuOpen] = useState(false);
  const [injectOpen, setInjectOpen] = useState(false);
  const [mockWinMinimized, setMockWinMinimized] = useState(false);
  const [winMaximized, setWinMaximized] = useState(false);
  const [winBox, setWinBox] = useState<WindowBox>(centeredWindowBox);
  const restoreWinBoxRef = useRef<WindowBox | null>(null);
  const winDragRef = useRef<{ dx: number; dy: number } | null>(null);
  const [ballPos, setBallPos] = useState(() =>
    clampBall(window.innerWidth - BALL_W - 16, Math.round((window.innerHeight - TASKBAR_H - BALL_H) / 2)),
  );
  const [launcherState, setLauncherState] = useState<LauncherState | null>(devDesktopBridge?.latestState ?? null);
  const [panelExpanded, setPanelExpanded] = useState(false);
  const [panelMode, setPanelMode] = useState<'panel' | 'radial'>('panel');
  const [clock, setClock] = useState(() => new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }));

  const ballPosRef = useRef(ballPos);
  ballPosRef.current = ballPos;
  const foldTimerRef = useRef<number | null>(null);
  const closePanelTimerRef = useRef<number | null>(null);
  const dragOffsetRef = useRef<{ x: number; y: number } | null>(null);
  const launcherSubsRef = useRef(
    new Set<(state: LauncherState | null, expanded: boolean, mode?: 'panel' | 'radial' | null, side?: 'left' | 'right') => void>(),
  );
  const pulseSubsRef = useRef(new Set<(kind: 'absorb' | 'bloom') => void>());

  const panelSide: 'left' | 'right' = ballSide(
    { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight - TASKBAR_H },
    { x: ballPos.x, y: ballPos.y, ...ballSize },
  );

  const launcherSnapshotRef = useRef<{
    state: LauncherState | null;
    expanded: boolean;
    mode: 'panel' | 'radial';
    side: 'left' | 'right';
  }>({ state: launcherState, expanded: panelExpanded, mode: panelMode, side: panelSide });
  launcherSnapshotRef.current = {
    state: launcherState,
    expanded: panelExpanded,
    mode: panelMode,
    side: panelSide,
  };

  const broadcastLauncher = useCallback(
    (nextState: LauncherState | null, nextExpanded: boolean, nextMode: 'panel' | 'radial', nextSide: 'left' | 'right') => {
      const m = nextExpanded ? nextMode : null;
      for (const fn of launcherSubsRef.current) fn(nextState, nextExpanded, m, nextSide);
    },
    [],
  );

  const emitBallPulse = useCallback((kind: 'absorb' | 'bloom') => {
    for (const fn of pulseSubsRef.current) fn(kind);
  }, []);

  const foldToBall = useCallback(() => {
    if (minimized) return;
    if (foldTimerRef.current !== null) window.clearTimeout(foldTimerRef.current);
    const vec = computeVector(ballPosRef.current);
    devDesktopBridge?.emitTransition({ phase: 'fold', ...vec });
    foldTimerRef.current = window.setTimeout(() => {
      foldTimerRef.current = null;
      setMinimized(true);
      emitBallPulse('absorb');
    }, 110);
  }, [minimized, emitBallPulse]);

  const restoreFromBall = useCallback(
    (tab?: LauncherTab) => {
      if (foldTimerRef.current !== null) {
        window.clearTimeout(foldTimerRef.current);
        foldTimerRef.current = null;
      }
      setPanelExpanded(false);
      const vec = computeVector(ballPosRef.current);
      setMinimized(false);
      devDesktopBridge?.emitTransition({ phase: 'emerge', ...vec });
      if (tab) {
        devDesktopBridge?.emitNavigate({ tab });
      }
    },
    [],
  );

  // Sync launcher state from MainAppShell via devDesktopBridge
  useEffect(() => {
    if (!devDesktopBridge) return;
    const unsubState = devDesktopBridge.onOrbState((next) => setLauncherState(next));
    const unsubMin = devDesktopBridge.onMinimizeRequest(reason => {
      if (reason !== 'background') return foldToBall();
      if (!ballEnabled || minimized || foldTimerRef.current !== null) return;
      setMinimized(true);
      emitBallPulse('absorb');
    });
    return () => {
      unsubState();
      unsubMin();
    };
  }, [ballEnabled, minimized, foldToBall, emitBallPulse]);

  useEffect(() => {
    broadcastLauncher(launcherState, panelExpanded, panelMode, panelSide);
  }, [launcherState, panelExpanded, panelMode, panelSide, broadcastLauncher]);

  // Clock tick
  useEffect(() => {
    const id = window.setInterval(
      () => setClock(new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })),
      15_000,
    );
    return () => window.clearInterval(id);
  }, []);

  // Dev-only simulated foreground: the mock window / taskbar app feeds the focus expectation machine.
  useEffect(() => {
    devSim.setSimulatedForeground(
      mockWinMinimized ? { process: 'explorer' } : foregroundForMockApp(mockApp),
    );
  }, [mockApp, mockWinMinimized]);

  // Store resets (e.g. 首次使用 preset) reset the simulated machine; keep the stage UI and foreground in sync.
  useEffect(() => {
    if (lastResetEpochRef.current === resetEpoch) return;
    lastResetEpochRef.current = resetEpoch;
    const next = resetMockStageState();
    setMockApp(next.mockApp);
    setMockWinMinimized(next.mockWinMinimized);
    setSimSystemPaused(next.simSystemPaused);
    devSim.setSimulatedForeground(foregroundForMockApp(next.mockApp));
  }, [resetEpoch]);

  const toggleSimulatedLock = useCallback(() => {
    const next = !simSystemPaused;
    setSimSystemPaused(next);
    devSim.setSimulatedSystemPaused(next);
  }, [simSystemPaused]);

  useEffect(() => {
    if (!trayOpen && !eventMenuOpen && !injectOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (!target) return;
      if (trayOpen && !target.closest('.dev-tray-menu, .dev-tb-tray-btn')) setTrayOpen(false);
      if (eventMenuOpen && !target.closest('.dev-event-menu, .dev-tb-event-btn')) setEventMenuOpen(false);
      if (injectOpen && !target.closest('.dev-inject-panel, .dev-tb-inject')) setInjectOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return;
      if (trayOpen || eventMenuOpen || injectOpen) {
        e.preventDefault();
        e.stopPropagation();
        setTrayOpen(false);
        setEventMenuOpen(false);
        setInjectOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [trayOpen, eventMenuOpen, injectOpen]);

  // Keep ball and simulated window on-screen when browser resizes
  useEffect(() => {
    const onResize = () => {
      setBallPos((p) => clampBall(p.x, p.y));
      setWinBox((prev) => winMaximized
        ? clampWindowBox({ x: 8, y: 8, w: window.innerWidth - 16, h: window.innerHeight - TASKBAR_H - 16 })
        : clampWindowBox(prev));
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [winMaximized]);

  // Install in-page vigilLauncher + quitPrompt bridges ONLY in dev browser mode
  useEffect(() => {
    const pointerPos = { x: 0, y: 0 };
    const trackPointer = (e: PointerEvent) => {
      pointerPos.x = e.clientX;
      pointerPos.y = e.clientY;
    };
    window.addEventListener('pointermove', trackPointer, { passive: true });
    window.addEventListener('pointerdown', trackPointer, { passive: true });

    window.vigilLauncher = {
      send(action: string) {
        if (action === 'enter') {
          if (closePanelTimerRef.current !== null) {
            window.clearTimeout(closePanelTimerRef.current);
            closePanelTimerRef.current = null;
          }
        } else if (action === 'leave') {
          if (closePanelTimerRef.current !== null) window.clearTimeout(closePanelTimerRef.current);
          closePanelTimerRef.current = window.setTimeout(() => {
            closePanelTimerRef.current = null;
            setPanelExpanded(false);
          }, 420);
        } else if (action === 'close') {
          setPanelExpanded(false);
        } else if (action === 'expand') {
          if (closePanelTimerRef.current !== null) {
            window.clearTimeout(closePanelTimerRef.current);
            closePanelTimerRef.current = null;
          }
          setPanelMode('panel');
          setPanelExpanded(true);
        } else if (action === 'radial') {
          if (closePanelTimerRef.current !== null) {
            window.clearTimeout(closePanelTimerRef.current);
            closePanelTimerRef.current = null;
          }
          setPanelMode('radial');
          setPanelExpanded(true);
        } else if (action === 'updates') {
          restoreFromBall();
          devDesktopBridge?.emitNavigate({ openUpdates: true });
        } else if (action === 'open') {
          restoreFromBall();
        } else if (action === 'drag-start') {
          dragOffsetRef.current = {
            x: pointerPos.x - ballPosRef.current.x,
            y: pointerPos.y - ballPosRef.current.y,
          };
        } else if (action === 'move' && dragOffsetRef.current) {
          setPanelExpanded(false);
          setBallPos(
            clampBall(
              pointerPos.x - dragOffsetRef.current.x,
              pointerPos.y - dragOffsetRef.current.y,
            ),
          );
        } else if (action === 'end') {
          dragOffsetRef.current = null;
          setBallPos((curr) => snapBallToEdge(curr));
        } else if (action.startsWith('thought:') || action.startsWith('dismiss:')) {
          const { state, expanded } = launcherSnapshotRef.current;
          const thought = state?.thoughts?.find(item => action === 'thought:' + item.id || action === 'dismiss:' + item.id);
          if (!thought || state?.modal || expanded) return;
          if (action === 'dismiss:' + thought.id) {
            devDesktopBridge?.emitNavigate({ thoughtId: thought.id });
          } else if (action === 'thought:' + thought.id) {
            restoreFromBall();
            devDesktopBridge?.emitNavigate({ ...thoughtNavigation(thought.action), thoughtId: thought.id });
          }
        } else if (['today', 'guardian', 'rules', 'review'].includes(action)) {
          restoreFromBall(action as LauncherTab);
        } else if (launcherControls.some(control => control === action)) {
          devDesktopBridge?.emitControl(action as LauncherControl);
        }
      },
      subscribe(listener) {
        launcherSubsRef.current.add(listener);
        const snap = launcherSnapshotRef.current;
        listener(snap.state, snap.expanded, snap.expanded ? snap.mode : null, snap.side);
        return () => {
          launcherSubsRef.current.delete(listener);
        };
      },
      onPulse(listener) {
        pulseSubsRef.current.add(listener);
        return () => {
          pulseSubsRef.current.delete(listener);
        };
      },
    };

    if (!inTour) window.quitPrompt = {
      async read() {
        return {
          title: 'VIGIL 签名退出保护（Dev 预览）',
          message: '退出 VIGIL 需要数字家长签署退出令',
          detail: '填写退出理由并复制提示词发给外部数字家长，或在下方粘贴已签署的 quit1:... 退出令。',
          buttons: ['继续守护（取消）'],
          requireSignature: true,
          contextLabel: '常规守护时段',
          tokenPlaceholder: '粘贴数字家长签署的 quit1:... 退出令',
        };
      },
      choose() {
        setQuitOpen(false);
      },
      async verifyToken(token: string) {
        if (token.startsWith('quit1:')) {
          setQuitOpen(false);
          return { ok: true };
        }
        return { ok: false, error: 'Dev 预览模式：请输入以 quit1: 开头的模拟退出令' };
      },
      async copyText(text: string) {
        await navigator.clipboard.writeText(text);
      },
    };

    return () => {
      window.removeEventListener('pointermove', trackPointer);
      window.removeEventListener('pointerdown', trackPointer);
      if (foldTimerRef.current !== null) window.clearTimeout(foldTimerRef.current);
      if (closePanelTimerRef.current !== null) window.clearTimeout(closePanelTimerRef.current);
      delete window.vigilLauncher;
      delete window.quitPrompt;
    };
  }, [restoreFromBall]);

  const panelPos = useMemo(() => {
    const x =
      panelSide === 'left'
        ? Math.max(8, ballPos.x - PANEL_W)
        : Math.min(window.innerWidth - PANEL_W - 8, ballPos.x + BALL_W);
    const y = Math.max(
      8,
      Math.min(window.innerHeight - TASKBAR_H - PANEL_H - 8, ballPos.y + (BALL_H - PANEL_H) / 2),
    );
    return { x: Math.round(x), y: Math.round(y) };
  }, [ballPos, panelSide]);

  const triggerMockAppChange = useCallback(() => {
    const now = Date.now();
    const events: AppChangeEvent[] = [
      { id: `dev-ins-steam-${now}`, kind: 'installed', process: 'steam', label: 'Steam', source: 'installed', detectedAt: now },
      { id: `dev-ins-figma-${now}`, kind: 'installed', process: 'figma', label: 'Figma', source: 'installed', detectedAt: now - 10 },
      { id: `dev-unins-bili-${now}`, kind: 'uninstalled', process: 'bilibili', label: '哔哩哔哩', source: 'installed', detectedAt: now - 20 },
    ];
    devDesktopBridge?.emitAppChanges(events);
    setAppChangeToast({
      events,
      matchedRuleSummary: { bilibili: ['规则组「娱乐」'] },
      detectedAt: now,
    });
  }, []);
  const openMockApp = useCallback((app: MockApp) => {
    setMockWinMinimized(false);
    setMockApp(app);
  }, []);
  const minimizeMockWindow = useCallback(() => setMockWinMinimized(true), []);
  const closeMockWindow = useCallback(() => {
    setMockWinMinimized(false);
    setMockApp('clean');
  }, []);
  const toggleMaximizeWindow = useCallback(() => {
    if (winMaximized) {
      setWinBox(restoreWinBoxRef.current ?? centeredWindowBox());
      restoreWinBoxRef.current = null;
      setWinMaximized(false);
    } else {
      restoreWinBoxRef.current = winBox;
      setWinBox(clampWindowBox({ x: 8, y: 8, w: window.innerWidth - 16, h: window.innerHeight - TASKBAR_H - 16 }));
      setWinMaximized(true);
    }
  }, [winBox, winMaximized]);
  const onMockTitlePointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (winMaximized || e.button !== 0 || (e.target as Element).closest('button')) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    winDragRef.current = { dx: e.clientX - winBox.x, dy: e.clientY - winBox.y };
  }, [winBox, winMaximized]);
  const onMockTitlePointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const drag = winDragRef.current;
    if (!drag) return;
    setWinBox(clampWindowBox({ ...winBox, x: e.clientX - drag.dx, y: e.clientY - drag.dy }));
  }, [winBox]);
  const onMockTitlePointerUp = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!winDragRef.current) return;
    winDragRef.current = null;
    try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
  }, []);
  const triggerBilibiliShield = useCallback(() => {
    setMockApp('bilibili');
    setMockWinMinimized(false);
    setShieldVariant('focus');
    setShieldOpen(true);
  }, []);
  const shieldPayload = useMemo(() => buildMockShieldPayload(shieldVariant), [shieldVariant]);
  const isNight = launcherState?.night ?? document.documentElement.dataset.theme === 'night';
  const thoughtBox = thoughtBounds(
    { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight - TASKBAR_H },
    { x: ballPos.x, y: ballPos.y, ...ballSize },
    thoughtWindowSize,
  );

  return (
    <div className="dev-desktop-stage" data-tour-stage={inTour || undefined} data-theme={isNight ? 'night' : 'day'}>
      {/* Simulated Desktop Icons */}
      {!inTour && (
        <div className="dev-desktop-icons" aria-hidden="true">
          <span><Monitor size={22} /><small>此电脑</small></span>
          <span><ShieldCheck size={22} /><small>VIGIL</small></span>
          <span><Trash2 size={22} /><small>回收站</small></span>
        </div>
      )}

      {/* Background Mock Desktop Windows */}
      {!mockWinMinimized && mockApp !== 'clean' && (
        <div
          className="dev-mock-window"
          data-app={mockApp}
          style={{ left: winBox.x, top: winBox.y, width: winBox.w, height: winBox.h }}
        >
          <div
            className="dev-mock-titlebar"
            onPointerDown={onMockTitlePointerDown}
            onPointerMove={onMockTitlePointerMove}
            onPointerUp={onMockTitlePointerUp}
            onPointerCancel={onMockTitlePointerUp}
            onDoubleClick={toggleMaximizeWindow}
          >
            <span className="dev-mock-app-icon">
              {mockApp === 'vscode' ? <Code2 size={14} /> : mockApp === 'mooc' ? <BookOpen size={14} /> : <Tv size={14} />}
            </span>
            <span className="dev-mock-title">
              {mockApp === 'vscode'
                ? 'Visual Studio Code — vigil / src / App.tsx（工作白名单）'
                : mockApp === 'mooc'
                  ? '网课 — 高等数学（模拟预期网站 mooc.example）'
                  : '哔哩哔哩 (゜-゜)つロ 干杯~ — 受限娱乐应用示例'}
            </span>
            <span className="dev-win-actions">
              <button
                type="button"
                aria-label="最小化模拟窗口"
                title="最小化模拟窗口"
                onClick={(e) => { e.stopPropagation(); minimizeMockWindow(); }}
              >
                <Minus size={13} />
              </button>
              <button
                type="button"
                aria-label={winMaximized ? '还原模拟窗口' : '最大化模拟窗口'}
                title={winMaximized ? '还原模拟窗口' : '最大化模拟窗口'}
                onClick={(e) => { e.stopPropagation(); toggleMaximizeWindow(); }}
              >
                {winMaximized ? <Square size={11} /> : <Maximize2 size={12} />}
              </button>
              <button
                type="button"
                className="close"
                aria-label="关闭模拟窗口"
                title="关闭模拟窗口"
                onClick={(e) => { e.stopPropagation(); closeMockWindow(); }}
              >
                <X size={13} />
              </button>
            </span>
          </div>
          {mockApp === 'vscode' ? (
            <div className="dev-mock-body">
              <div><span style={{ color: '#7cc7b0' }}>export function</span> <span style={{ color: '#f2c97d' }}>VigilDesktopWorkspace</span>() {'{'}</div>
              <div style={{ paddingLeft: 20 }}>// 这是模拟的工作窗口：VIGIL 悬浮球透明浮于桌面之上</div>
              <div style={{ paddingLeft: 20 }}>// 点击工具栏中的「−」最小化到桌面小悬浮球，再点小悬浮球返回</div>
              <div style={{ paddingLeft: 20 }}>// 右键或长按桌面小悬浮球体验「径向快捷手势环」</div>
              <div style={{ paddingLeft: 20 }}>// 点击底部任务栏「注入数据」可切换场景或填充测试数据</div>
              <div style={{ paddingLeft: 20 }}>// 点击底部任务栏「拦截遮罩 / 提醒条 / 退出窗」可直接预览桌面原生浮层</div>
              <div>{'}'}</div>
            </div>
          ) : mockApp === 'mooc' ? (
            <div className="dev-mock-body">
              <div className="dev-mock-browser-bar">
                <span>https://mooc.example/course/math</span>
                <small>模拟预期网站 · 专注预期校验命中示例</small>
              </div>
              <div style={{ display: 'grid', gap: 10, fontFamily: 'var(--font-sans)', fontSize: 13, opacity: 1 }}>
                <strong>高等数学 · 第 3 讲 导数与微分</strong>
                <span style={{ opacity: 0.8 }}>这是开发预览的模拟学习页面：示例目标可设置预期应用（如 VS Code / code）与预期网站 mooc.example；开发预览预设、引导与注入模板附带模拟凭据，专注本轮时即使被全局规则拦截也按预期额外放行（宵禁仍生效）；仅写预期字段但没有匹配模拟凭据时显示未授权且不额外放行。</span>
                <span style={{ opacity: 0.65 }}>点击任务栏的 VS Code / Bilibili / 纯净桌面可切换模拟前台，观察宽限、自动暂停与恢复。</span>
              </div>
            </div>
          ) : (
            <div className="dev-mock-body">
              <div className="dev-mock-browser-bar">
                <span>https://www.bilibili.com</span>
                <small>模拟受限应用 · 点击视频卡片可预览拦截遮罩</small>
              </div>
              <div className="dev-mock-video-grid">
                {['【4K】超解压机械键盘打字音', '十分钟看完今年最火动画', '深夜美食探店合集'].map((title) => (
                  <button
                    type="button"
                    key={title}
                    className="dev-mock-video-card"
                    onClick={triggerBilibiliShield}
                    title="点击体验受限应用拦截遮罩"
                  >
                    <div className="dev-mock-video-thumb" />
                    <strong style={{ fontSize: 13 }}>{title}</strong>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Main VIGIL App Layer */}
      <div className={`dev-vigil-layer${minimized ? ' is-hidden' : ''}`}>
        <AssistantPreviewContext.Provider value={inTour ? undefined : previewAssistant}><UsageDemo.Provider value={mockApp}>
          <AttachmentPreviewContext.Provider value={inTour ? undefined : attachments}>{children}</AttachmentPreviewContext.Provider>
        </UsageDemo.Provider></AssistantPreviewContext.Provider>
      </div>
      {assistantOpen && <DevAssistantPreview close={() => setAssistantOpen(false)} />}

      {/* Live Desktop Floating Ball + Quick Panel / Radial Gesture Ring */}
      {minimized && ballEnabled && (
        <>
          <div className="dev-ball-host" style={{ ...ballSize, left: ballPos.x, top: ballPos.y }}>
            <DesktopLauncher />
          </div>
          <div
            className="dev-thoughts-host"
            style={{ left: thoughtBox.x, top: thoughtBox.y, width: thoughtBox.width, height: thoughtBox.height }}
            data-side={thoughtBox.side}
          >
            <LauncherThoughts below={thoughtBox.below} />
          </div>
          {panelExpanded && (
            <div className="dev-panel-host" style={{ left: panelPos.x, top: panelPos.y }}>
              <DesktopLauncher panel />
            </div>
          )}
        </>
      )}

      {/* Live Native Warning Pill Preview */}
      {warningOpen && (
        <div ref={warningLayer} className="dev-warning-layer">
          <NativeWarningPill />
        </div>
      )}

      {/* Live Native Shield Overlay Preview */}
      {shieldOpen && (
        <div className="dev-overlay-layer">
          <div className="dev-shield-toolbar">
            <span>遮罩模拟：</span>
            <button className={shieldVariant === 'focus' ? 'active' : ''} onClick={() => setShieldVariant('focus')}>
              专注拦截
            </button>
            <button className={shieldVariant === 'curfew' ? 'active' : ''} onClick={() => setShieldVariant('curfew')}>
              夜间宵禁
            </button>
            <button className={shieldVariant === 'emergency' ? 'active' : ''} onClick={() => setShieldVariant('emergency')}>
              应急倒计时
            </button>
            <button onClick={() => setShieldOpen(false)} aria-label="关闭遮罩预览">
              <X size={13} />
            </button>
          </div>
          <NativeShieldOverlay
            initialPayload={shieldPayload}
            onInAppAction={(action, recordKey) => {
              if (action === 'return') {
                setShieldOpen(false);
                setMockApp('vscode');
              } else if (action === 'negotiate') {
                setShieldOpen(false);
                restoreFromBall();
                devDesktopBridge?.emitNavigate({ tab: 'guardian', targetApp: shieldPayload.processName, recordKey });
              } else if (action === 'emergency') {
                setShieldVariant('emergency');
              } else if (action === 'grace') {
                setShieldOpen(false);
                setWarningOpen(true);
              }
            }}
          />
        </div>
      )}

      {/* Live Quit Prompt Preview */}
      {quitOpen && (
        <div className="dev-quit-layer" onClick={(e) => { if (e.target === e.currentTarget) setQuitOpen(false); }}>
          <QuitPrompt theme={isNight ? 'night' : 'day'} />
        </div>
      )}

      {/* Live Bottom-Right App Change Floating Toast Preview */}
      {appChangeToast && (
        <div className="dev-app-change-toast-layer">
          <NativeAppChangeToast
            initialPayload={appChangeToast}
            onInAppAction={(action) => {
              setAppChangeToast(null);
              if (action === 'edit') {
                restoreFromBall('rules');
                devDesktopBridge?.emitNavigate({ tab: 'rules', rulesCategory: 1, openAppChangesModal: true });
              } else if (action === 'dismiss') {
                devDesktopBridge?.emitAppChanges([]);
              }
            }}
          />
        </div>
      )}

      {reminderPreviewOpen && !inTour && DevReminderPreview && (
        <Suspense fallback={null}>
          <DevReminderPreview isNight={isNight} onClose={() => setReminderPreviewOpen(false)} />
        </Suspense>
      )}

      {/* Desktop Simulation & Data Injection Panel */}
      {injectOpen && !inTour && DevInjectPanel && (
        <Suspense fallback={null}>
          <DevInjectPanel isNight={isNight} onClose={() => setInjectOpen(false)} />
        </Suspense>
      )}

      {/* Simulated desktop events menu */}
      {eventMenuOpen && (
        <div className="dev-event-menu" role="menu" aria-label="模拟桌面事件">
          <div className="dev-tray-header">桌面事件预览</div>
          <button onClick={() => { setEventMenuOpen(false); setShieldOpen((v) => !v); }}>
            <ShieldAlert size={14} /> {shieldOpen ? '关闭拦截遮罩预览' : '拦截遮罩'}
          </button>
          <button onClick={() => { setEventMenuOpen(false); setWarningOpen((v) => !v); }}>
            <Bell size={14} /> {warningOpen ? '关闭提醒条预览' : '提醒条'}
          </button>
          {DevReminderPreview && (
            <button onClick={() => { setEventMenuOpen(false); setReminderPreviewOpen((v) => !v); }}>
              <Bell size={14} /> {reminderPreviewOpen ? '关闭计划提醒预览' : '计划提醒（模拟）'}
            </button>
          )}
          <button onClick={() => { setEventMenuOpen(false); devDesktopBridge?.emitCommand({ type: 'inject-due-task', name: '整理本周学习笔记' }); }}>
            <Bell size={14} /> 计划到点（模拟思考）
          </button>
          <button onClick={() => { setEventMenuOpen(false); setQuitOpen((v) => !v); }}>
            <ShieldOff size={14} /> {quitOpen ? '关闭退出窗预览' : '退出窗'}
          </button>
          <button onClick={() => { setEventMenuOpen(false); if (appChangeToast) setAppChangeToast(null); else triggerMockAppChange(); }}>
            <PackagePlus size={14} /> {appChangeToast ? '关闭应用变动浮窗' : '应用变动'}
          </button>
          <button onClick={() => { setEventMenuOpen(false); devDesktopBridge?.emitNavigate({ simulateUpdate: true }); }}>
            <ArrowUpCircle size={14} /> 模拟发现新版本
          </button>
          <button onClick={() => { setEventMenuOpen(false); devDesktopBridge?.emitNavigate({ simulateUpdateRestart: true }); }}>
            <RefreshCw size={14} /> 模拟更新重启完成
          </button>
          <button onClick={() => { setEventMenuOpen(false); devDesktopBridge?.emitDemoRound(); }}>
            <Sparkles size={14} /> 光环 +1{launcherState?.rounds ? ` (${launcherState.rounds}/8)` : ''}
          </button>
        </div>
      )}

      {/* Mock Windows System Tray Menu */}
      {trayOpen && (
        <div className="dev-tray-menu" role="menu">
          <div className="dev-tray-header">VIGIL · {launcherState?.status ?? '守护运行中'}（模拟托盘）</div>
          <button onClick={() => { setTrayOpen(false); restoreFromBall(); }}>打开 VIGIL 主界面</button>
          <button onClick={() => { setTrayOpen(false); setBallEnabled((v) => !v); }}>
            {ballEnabled ? '✓ ' : ''}显示桌面悬浮球
          </button>
          <button onClick={() => { setTrayOpen(false); restoreFromBall('guardian'); }}>查看申请记录</button>
          <button onClick={() => { setTrayOpen(false); restoreFromBall(); devDesktopBridge?.emitNavigate({ openUpdates: true }); }}>检查应用更新</button>
          <button onClick={() => { setTrayOpen(false); setInjectOpen(true); }}>桌面模拟与数据注入…</button>
          <button onClick={() => { setTrayOpen(false); setQuitOpen(true); }}>退出 VIGIL（触发签名验证）</button>
        </div>
      )}

      {/* Bottom Mock OS Taskbar */}
      {!inTour && <footer className="dev-taskbar" aria-label="网页模拟桌面任务栏">
        <div className="dev-taskbar-group dev-taskbar-left">
          <span className="dev-tb-badge" title={import.meta.env.VIGIL_DEV_FOLDER}>DEV</span>
          <button
            className={`dev-tb-pill dev-tb-inject${injectOpen ? ' active' : ''}`}
            onClick={() => { setEventMenuOpen(false); setTrayOpen(false); setInjectOpen((v) => !v); }}
            aria-pressed={injectOpen}
            title="打开桌面模拟与数据注入，填充场景、运行时和测试数据"
          >
            <FlaskConical size={14} /> 注入数据
          </button>
          <button className="dev-tb-pill" onClick={() => {
            if (minimized) restoreFromBall();
            devDesktopBridge?.emitNavigate({ explore: true });
          }}>
            <BookOpen size={14} /> 功能探索
          </button>
          <button className="dev-tb-pill" onClick={() => {
            if (minimized) restoreFromBall();
            devDesktopBridge?.emitNavigate({ explore: 'extension' });
          }}>扩展演示</button>
          <button className="dev-tb-pill" onClick={() => {
            if (minimized) restoreFromBall();
            devDesktopBridge?.emitNavigate({ explore: 'appGroups' });
          }}>分屏遮罩</button>
          <button
            className={`dev-tb-pill${simSystemPaused ? ' warn active' : ''}`}
            onClick={toggleSimulatedLock}
            aria-pressed={simSystemPaused}
            title="仅开发预览：模拟锁屏/解锁；前台应用由任务栏的模拟应用决定，用于体验专注预期校验"
          >
            {simSystemPaused ? '模拟解锁' : '模拟锁屏'}
          </button>
          <button className={`dev-tb-pill${assistantOpen ? ' active' : ''}`} aria-pressed={assistantOpen} onClick={previewAssistant}>
            <RefreshCw size={14} /> 助手同步演示
          </button>
        </div>
        <div className="dev-taskbar-group dev-taskbar-apps" aria-label="模拟应用窗口">
          <button
            className={`dev-tb-pill${mockApp === 'vscode' && !mockWinMinimized ? ' active' : ''}`}
            onClick={() => openMockApp('vscode')}
          >
            <Code2 size={14} /> VS Code
          </button>
          <button
            className={`dev-tb-pill warn${mockApp === 'bilibili' && !mockWinMinimized ? ' active' : ''}`}
            onClick={triggerBilibiliShield}
            title="点击切换受限应用并触发拦截遮罩"
          >
            <Tv size={14} /> Bilibili (受限)
          </button>
          <button
            className={`dev-tb-pill${mockApp === 'mooc' && !mockWinMinimized ? ' active' : ''}`}
            onClick={() => openMockApp('mooc')}
            title="模拟访问预期网站 mooc.example"
          >
            <BookOpen size={14} /> 网课
          </button>
          <button
            className={`dev-tb-pill${mockApp === 'clean' ? ' active' : ''}`}
            onClick={() => { setMockWinMinimized(false); setMockApp('clean'); }}
          >
            <Monitor size={14} /> 纯净桌面
          </button>
        </div>

        <div className="dev-taskbar-group dev-taskbar-tools" aria-label="模拟桌面事件">
          <button
            className={`dev-tb-pill${!minimized ? ' active' : ''}`}
            onClick={() => (minimized ? restoreFromBall() : foldToBall())}
          >
            <Layers size={14} /> {minimized ? '从悬浮球展开' : '最小化到悬浮球'}
          </button>
          <button
            className={`dev-tb-pill dev-tb-event-btn warn${eventMenuOpen || shieldOpen || warningOpen || reminderPreviewOpen || quitOpen || appChangeToast ? ' active' : ''}`}
            onClick={() => { setTrayOpen(false); setEventMenuOpen((v) => !v); }}
            aria-expanded={eventMenuOpen}
            aria-haspopup="menu"
            title="预览原生浮层与桌面事件：拦截遮罩、提醒条、计划提醒、退出窗、应用变动、光环"
          >
            <ShieldAlert size={14} /> 桌面事件
          </button>
        </div>

        <div className="dev-taskbar-group dev-taskbar-tray">
          <button
            className={`dev-tb-pill dev-tb-tray-btn${trayOpen ? ' active' : ''}`}
            onClick={() => { setEventMenuOpen(false); setTrayOpen((v) => !v); }}
            aria-expanded={trayOpen}
            aria-haspopup="menu"
            title="模拟系统托盘菜单"
          >
            <Eye size={14} /> 托盘
          </button>
          <span className="dev-tb-clock">{clock}</span>
        </div>
      </footer>}
    </div>
  );
}
