import { selection } from '../engine/goalTree';
import { unreadGoals } from '../engine/goals';
import { inTour } from '../engine/tourFrame';
import { MemoPanel, type MemoController } from './FocusMemo';
import { GoalBoard, type GoalCommand } from './GoalBoard';
import type { NotifyToast } from './VerdictToast';

import { createPortal } from 'react-dom';
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { hasMinimizeAction, triggerMinimizeAction } from '../engine/devDesktopBridge';
import {
  confirmAppFullscreenPaint,
  enterAppFullscreen,
  exitAppFullscreen,
  shouldBlockLockedMemoKey,
  waitForFullscreenViewport,
  type ZenFullscreenStatus,
} from '../engine/fullscreen';
import {
  formatAutoEnterDelay,
  loadZenLayers,
  saveZenLayers,
  zenStageStateClass,
  type ZenLayerId,
  type ZenLayers,
} from '../engine/zenMode';
import type { ZenSessionController } from '../engine/useZenSession';
import {
  Clock3,
  Bell,
  BellOff,
  Check,
  CheckCircle2,
  Lock,
  Maximize2,
  MessageSquare,
  Minimize2,
  Minus,
  Moon,
  Pause,
  NotebookPen,
  Settings,
  Target,
  Play,
  Plus,
  RotateCcw,
  SkipForward,
  Sliders,
  SlidersHorizontal,
  Trash2,
  Volume2,
  Waves,
  X,
} from 'lucide-react';
import type {
  DesktopRuntimeStatus,
  EmergencyState,
  FocusTask,
  CompanionStatus,
  GoalExpectationCredential,
  GroupGrant,
  PolicyConfig,
  SoundChannelId,
  UsageSummaryModel,
} from '../types';
import { groupBudget, formatAppLabel, isCurfewActiveAt, isWindowCovering, parseClockMinutes } from '../engine/policy';
import { SOUND_CHANNELS, SOUNDSCAPE_PRESETS, soundscapeEngine } from '../engine/audio';
import { CountdownClock } from './CountdownClock';
import { SkinBackground, SkinPicker, useFocusSkin } from './FocusSkins';
import { modalFocus } from './modalFocus';
import { useDialogBackdrop } from './dialogBackdrop';
import { closeDialog, showDialog } from './dialogLifecycle';
import {
  deadlineLabel,
  durationLabel,
  flowRestMinutes,
  FOCUS_STYLES,
  isCountUp,
  type FocusStyle,
  hasProgress,
  TIMER_MINUTES,
  TIMER_MODE_META,
  timerTotalSeconds,
  timerVerb,
  type Timer,
  type TimerAction,
  type TimerDurations,
  type TimerMode,
} from '../engine/focusTimer';
import { UsageCard } from './UsageCard';
import { GoalChanges, type GoalPanel } from './GoalChanges';
import { ZenLockControl } from './ZenLockControl';
import { ZenSettingsPopover } from './ZenSettingsPopover';
import type { RoundFocusView } from '../engine/focusStatus';
import type { useGoals } from '../engine/useGoals';

interface TodayViewProps {
  focusMemo?: MemoController;
  isActive?: boolean;
  config: PolicyConfig;
  runtime: DesktopRuntimeStatus;
  nowMs?: number;
  emergency: EmergencyState;
  roundFocus?: RoundFocusView;
  tasks: FocusTask[];
  goals: ReturnType<typeof useGoals>;
  roundTasks: FocusTask[];
  liveGoalTotals?: Map<string, number>;
  activeRoundGoalIds?: Set<string>;
  roundPrompt: boolean;
  closeRoundPrompt: () => void;
  changeRound: (task: FocusTask, action: 'add' | 'remove' | 'complete') => Promise<void>;
  requestEarlyEnd: () => Promise<string>;
  roundName?: string;
  selectedName: string;
  todayFocusMinutes: number;
  todayRounds: number;
  blockedAttemptsToday: number;
  streakDays: number;
  timer: Timer;
  timerSecondsLeft: number;
  timerDurations: Required<TimerDurations>;
  cycleCompleted: number;
  zenSession: ZenSessionController;
  onUpdateTimerDurations: (next: TimerDurations) => void;
  onDemoAdvance?: () => void;
  onSetDeadline: (at: number) => void;
  onSkipTimerPhase: () => void;
  actOnTimer: (action: TimerAction) => void;
  onToggleTask: (id: string) => void;
  attachmentPeers?: string[];
  goalPeers?: CompanionStatus;
  goalCredentials?: GoalExpectationCredential[];
  onAddTask: (name: string, plan: 'none' | number, planEnd?: number, plannedDay?: string) => Promise<boolean>;
  onDeleteTask: (id: string) => void;
  onNotify?: NotifyToast;
  goalCommand?: GoalCommand;
}

const STAGE_NON_BLANK_SELECTOR = [
  'button',
  'a',
  'input',
  'select',
  'textarea',
  'label',
  'summary',
  '[role="button"]',
  '[role="dialog"]',
  '[role="group"]',
  '.afterglow-stats-pill',
  '.ag-guard-pill',
  '.ag-fullscreen-note',
  '.ag-zen-badge',
  '.ag-switch',
  '.ag-confirm-pill',
  '.ag-time',
  '.ag-cycle-row',
  '.ag-progress-track',
  '.round-plan',
  '.ag-actions',
  '.ag-sound-wrap',
  '.ag-intention-form',
  '.ag-glass-popover',
  '.ag-popover-scrim',
].join(', ');

export function isStageBlankTarget(target: EventTarget | null, stage?: Element | null): boolean {
  if (!(target instanceof Element)) return false;
  if (stage && !stage.contains(target)) return false;
  const hit = target.closest(STAGE_NON_BLANK_SELECTOR);
  if (!hit) return true;
  return stage ? !stage.contains(hit) : false;
}

const EQ_HEIGHTS = [6, 12, 18, 9, 15, 7, 11];

export function computeNextCurfewHint(config: PolicyConfig, now = new Date()): string {
  const min = now.getHours() * 60 + now.getMinutes();
  const dow = now.getDay();
  if (isCurfewActiveAt(config.curfew, min, dow)) {
    return `夜间休息时段 · ${config.curfew.end} 恢复`;
  }
  if (!config.curfew.enabled) {
    return '日间自由专注';
  }
  const endMin = parseClockMinutes(config.curfew.end);
  if (endMin < 0) return '守护运行中';
  let bestDiff = Infinity;
  for (let dayOffset = -1; dayOffset <= 7; dayOffset++) {
    const eveDow = (dow + dayOffset + 7) % 7;
    const startStr =
      eveDow === 5 || eveDow === 6 ? config.curfew.weekendStart : config.curfew.weekdayStart;
    const startMin = parseClockMinutes(startStr);
    if (startMin < 0 || startMin === endMin) continue;
    const startDayOffset = startMin < endMin ? dayOffset + 1 : dayOffset;
    const diff = startDayOffset * 1440 + startMin - min;
    if (diff > 0 && diff < bestDiff) {
      bestDiff = diff;
    }
  }
  if (!Number.isFinite(bestDiff)) return '守护运行中';
  const h = Math.floor(bestDiff / 60);
  const m = bestDiff % 60;
  return h > 0 ? `距晚间休息还有 ${h} 小时 ${m} 分` : `距晚间休息还有 ${m} 分钟`;
}

export function TodayView({
  focusMemo,
  isActive = true,
  config,
  runtime,
  nowMs,
  emergency,
  roundFocus,
  tasks,
  goals,
  roundName, roundTasks, liveGoalTotals, activeRoundGoalIds, roundPrompt, closeRoundPrompt, changeRound, requestEarlyEnd,
  selectedName,
  todayFocusMinutes,
  todayRounds,
  blockedAttemptsToday,
  streakDays,
  timer,
  timerSecondsLeft,
  timerDurations,
  cycleCompleted,
  zenSession,
  onUpdateTimerDurations,
  onDemoAdvance,
  onSetDeadline,
  onSkipTimerPhase,
  actOnTimer,
  onToggleTask,
  attachmentPeers, goalPeers, goalCredentials, onAddTask,
  onDeleteTask,
  onNotify,
  goalCommand,
}: TodayViewProps) {
  const unreadCount = unreadGoals(goals.state).length;
  const descriptionId = useId();
  const [busyRound, setBusyRound] = useState(false);
  const [reply, setReply] = useState('');
  const requestButton = useRef<HTMLButtonElement>(null);
  const members = roundName ? roundTasks : goals.state ? selection(goals.state).chosen : [];
  const available = tasks.filter(t => goals.calendar.eligible.has(t.id) && !members.some(m => m.id === t.id));
  useEffect(() => { if (!roundPrompt) setReply(''); }, [roundPrompt]);
  async function change(task: FocusTask, action: 'add' | 'complete' | 'remove') {
    setBusyRound(true);
    try {
      if (roundName) await changeRound(task, action);
      else await goals.dispatch({type:'tree', op:'pick', id:task.id});
      if (action === 'add') { closeRoundPrompt(); }
    } finally { setBusyRound(false); }
  }
  const [searchHost, setSearchHost] = useState<HTMLDivElement | null>(null);
  const [scheduleHost,setScheduleHost]=useState<HTMLDivElement|null>(null);
  const [skin, selectSkin, skinStatus, themePack, refreshThemePack] = useFocusSkin();
  const editClock = useRef<HTMLButtonElement>(null);
  // Afterglow inline popovers (duration settings, quick intention edit, sound mixer)
  const [pendingSwitch, setPendingSwitch] = useState<FocusStyle | 'reset' | 'skip' | null>(null);
  const confirmOpenerRef = useRef<HTMLElement | null>(null);
  const confirmCancelRef = useRef<HTMLButtonElement | null>(null);
  const [durationPanelOpen, setDurationPanelOpen] = useState(false);
  const [editingIntention, setEditingIntention] = useState(false);
  const [zenGoalPickerOpen, setZenGoalPickerOpen] = useState(false);
  const [intentionDraft, setIntentionDraft] = useState('');
  const intentionInputRef = useRef<HTMLInputElement>(null);

  // Immersive mode: native fullscreen with optional wallpaper-only clean view, lock, DND & focus sleep.
  const zen = zenSession.zenOpen;
  const zenLocked = zenSession.zenLocked;
  const zenDnd = zenSession.zenDndActive;
  const dndLabel = zenDnd ? '勿扰中' : '勿扰';
  const dndHint = zenSession.systemDnd === 'failed' ? 'Windows 通知可能仍会出现'
    : zenSession.systemDnd === 'preview' ? '网页预览仅模拟通知静音'
    : '锁定时静音 Windows 通知，解锁后恢复';
  const [pure, setPure] = useState(false);
  const [pureHint, setPureHint] = useState<string | null>(null);
  const [zenLayers, setZenLayers] = useState<ZenLayers>(() => loadZenLayers());
  const unlockPress = useRef(false);
  const unlockResetTimer = useRef<number | null>(null);
  const [zenSettingsOpen, setZenSettingsOpen] = useState(false);
  const [lockPulseKey, setLockPulseKey] = useState(0);
  const [fullscreenState, setFullscreenState] = useState<ZenFullscreenStatus>('idle');
  const fullscreenStateRef = useRef<ZenFullscreenStatus>('idle');
  fullscreenStateRef.current = fullscreenState;
  const [zenPhase, setZenPhase] = useState<'closed' | 'pending-enter' | 'entering' | 'open' | 'exiting'>('closed');
  const zenOpenRef = useRef(false);
  const zenViewportRef = useRef<{ width: number; height: number } | null>(null);
  const zenTransitionSeqRef = useRef(0);
  const zenTransitionCancelRef = useRef<(() => void) | null>(null);
  const pureHintTimer = useRef<number | null>(null);

  // Soundscape state hydrated from singleton engine
  const [soundExpanded, setSoundExpanded] = useState(false);
  const [mix, setMix] = useState<Record<SoundChannelId, number>>(() => soundscapeEngine.getState().levels);
  const [masterVol, setMasterVol] = useState(() => soundscapeEngine.getState().masterVolume);
  const [activePreset, setActivePreset] = useState<string>(() => soundscapeEngine.getState().activePreset);
  const lastSoundRef = useRef<{ preset: string; mix: Record<SoundChannelId, number> } | null>(
    Object.values(soundscapeEngine.getState().levels).some((v) => v > 0)
      ? { preset: soundscapeEngine.getState().activePreset, mix: { ...soundscapeEngine.getState().levels } }
      : null,
  );

  const timerMode = timer.mode;
  const style = timer.kind ?? 'pomodoro';
  const countUp = isCountUp(timer);
  const customFocus = !!timer.kind && timerMode === 'focus';
  const expiredDraft = !!timer.deadlineAt && !hasProgress(timer) && timerSecondsLeft === 0;
  const timerRunning = !!timer.endsAt;
  const timerActive = hasProgress(timer, timerDurations);
  const showDurationPopover = durationPanelOpen && !timerActive;
  const totalSeconds = timerTotalSeconds(timer, timerDurations);
  const progress = Math.max(0, Math.min(1, (totalSeconds - timerSecondsLeft) / Math.max(1, totalSeconds)));

  const [goalPanel, showGoalPanel] = useState<GoalPanel>();

  const roundsPerCycle = timerDurations.roundsPerCycle;
  const nextRest = cycleCompleted + 1 >= roundsPerCycle ? 'long' : 'short';
  const cycleHint = timer.deadlineAt
    ? expiredDraft ? '结束时间已过'
      : `${deadlineLabel(timer.deadlineAt)} 结束 · ${!timerActive ? '点数字改时间' : timerRunning ? '到点收尾' : '已暂停记录'}`
    : countUp
      ? !timerActive ? '从零计时 · 每 5 分钟换 1 分钟休息'
        : timerSecondsLeft < 60 ? '满 1 分钟后计入回顾' : `结束后建议休息 ${flowRestMinutes(timerSecondsLeft)} 分钟`
      : timer.kind === 'flow' ? '建议休息 · 随时返回心流'
      : timerMode === 'focus'
        ? `专注 · 完成后${TIMER_MODE_META[nextRest].label} ${durationLabel(timerDurations[nextRest])}`
        : `${TIMER_MODE_META[timerMode].label} · 下一轮专注 ${durationLabel(timerDurations.focus)}`;

  const updateDurationField = (patch: Partial<TimerDurations>) => {
    onUpdateTimerDurations({ ...timerDurations, ...patch });
  };

  const pureBlockers = zenSettingsOpen || soundExpanded || durationPanelOpen || editingIntention || zenGoalPickerOpen || pendingSwitch;

  const clearUnlockResetTimer = useCallback(() => {
    if (unlockResetTimer.current !== null) {
      window.clearTimeout(unlockResetTimer.current);
      unlockResetTimer.current = null;
    }
  }, []);

  const clearPureHintTimer = useCallback(() => {
    if (pureHintTimer.current !== null) {
      window.clearTimeout(pureHintTimer.current);
      pureHintTimer.current = null;
    }
  }, []);

  const showPureHint = useCallback((message: string) => {
    clearPureHintTimer();
    setPureHint(message);
    pureHintTimer.current = window.setTimeout(() => {
      pureHintTimer.current = null;
      setPureHint(null);
    }, 3600);
  }, [clearPureHintTimer]);

  const enterPureMode = useCallback((customHint?: string) => {
    setDurationPanelOpen(false);
    setSoundExpanded(false);
    setZenSettingsOpen(false);
    setZenGoalPickerOpen(false);
    setEditingIntention(false);
    setPure(true);
    if (customHint) showPureHint(customHint);
    else {
      clearPureHintTimer();
      setPureHint(null);
    }
  }, [clearPureHintTimer, showPureHint]);

  const exitPureMode = useCallback(() => {
    clearPureHintTimer();
    setPure(false);
    setPureHint(null);
  }, [clearPureHintTimer]);

  function handleStageClick(event: React.MouseEvent<HTMLDivElement>, isZen: boolean) {
    if (!isZen || event.button !== 0 || pureBlockers) return;
    if (!isStageBlankTarget(event.target, event.currentTarget)) return;
    if (window.getSelection()?.toString()) return;
    if (!pure) {
      enterPureMode();
    } else {
      exitPureMode();
    }
  }

  function openZen() {
    setZenSettingsOpen(false);
    zenSession.openZen();
  }

  const pulseLockControl = useCallback(() => {
    setLockPulseKey((k) => k + 1);
  }, []);

  const focusZenToggle = useCallback(() => {
    requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-tour="zen-btn"]')?.focus());
  }, []);

  function closeZen() {
    if (zenLocked) {
      pulseLockControl();
      return;
    }
    if (!zenSession.closeZen()) return;
  }

  // Synchronize fullscreen & pure mode whenever Zen opens (manually or via auto-enter sleep) or closes.
  // On desktop, keep the portal synced with the native HWND transition mask so neither entering nor
  // exiting exposes a stale bitmap at the wrong window dimensions.
  useLayoutEffect(() => {
    const hasDesktopFullscreen = typeof window !== 'undefined' && Boolean(window.vigilDesktop?.setFullScreen);
    if (zen && !zenOpenRef.current) {
      zenOpenRef.current = true;
      const seq = ++zenTransitionSeqRef.current;
      zenTransitionCancelRef.current?.();
      zenTransitionCancelRef.current = null;
      const prevWidth = window.innerWidth;
      const prevHeight = window.innerHeight;
      zenViewportRef.current = null;
      setEditingIntention(false);
      setZenSettingsOpen(false);
      if (zenSession.zenInitialPure) {
        enterPureMode();
      }
      setZenPhase(hasDesktopFullscreen ? 'pending-enter' : 'entering');
      fullscreenStateRef.current = 'pending';
      setFullscreenState('pending');
      void enterAppFullscreen().then((next) => {
        if (seq !== zenTransitionSeqRef.current || !zenOpenRef.current) return;
        fullscreenStateRef.current = next;
        setFullscreenState(next);
        if (hasDesktopFullscreen) {
          setZenPhase('open');
          if (next === 'native') {
            zenTransitionCancelRef.current = waitForFullscreenViewport(() => {
              if (seq === zenTransitionSeqRef.current && zenOpenRef.current) {
                zenTransitionCancelRef.current = null;
                zenViewportRef.current = { width: window.innerWidth, height: window.innerHeight };
                void confirmAppFullscreenPaint();
              }
            }, { prevWidth, prevHeight, frames: 2, timeoutMs: 220 });
          } else {
            void confirmAppFullscreenPaint();
          }
          return;
        }
        if (next === 'native') {
          zenTransitionCancelRef.current = waitForFullscreenViewport(() => {
            if (seq === zenTransitionSeqRef.current && zenOpenRef.current) {
              zenTransitionCancelRef.current = null;
              zenViewportRef.current = { width: window.innerWidth, height: window.innerHeight };
              setZenPhase('open');
            }
          }, { prevWidth, prevHeight, frames: 2, timeoutMs: 180 });
        } else {
          const raf = window.requestAnimationFrame(() => {
            if (seq === zenTransitionSeqRef.current && zenOpenRef.current) {
              zenTransitionCancelRef.current = null;
              setZenPhase('open');
            }
          });
          zenTransitionCancelRef.current = () => window.cancelAnimationFrame(raf);
        }
      });
    } else if (!zen && zenOpenRef.current) {
      zenOpenRef.current = false;
      const seq = ++zenTransitionSeqRef.current;
      zenTransitionCancelRef.current?.();
      zenTransitionCancelRef.current = null;
      const wasNative = fullscreenStateRef.current === 'native' || fullscreenStateRef.current === 'pending';
      const prevWidth = zenViewportRef.current?.width ?? window.innerWidth;
      const prevHeight = zenViewportRef.current?.height ?? window.innerHeight;
      zenViewportRef.current = null;
      unlockPress.current = false;
      clearUnlockResetTimer();
      exitPureMode();
      setEditingIntention(false);
      setZenGoalPickerOpen(false);
      setZenSettingsOpen(false);
      fullscreenStateRef.current = 'idle';
      setFullscreenState('idle');
      if (!wasNative) {
        setZenPhase('closed');
        void exitAppFullscreen().finally(() => {
          void confirmAppFullscreenPaint();
        });
        focusZenToggle();
      } else if (hasDesktopFullscreen) {
        setZenPhase('exiting');
        void exitAppFullscreen().finally(() => {
          if (seq !== zenTransitionSeqRef.current || zenOpenRef.current) return;
          setZenPhase('closed');
          zenTransitionCancelRef.current = waitForFullscreenViewport(() => {
            if (seq === zenTransitionSeqRef.current && !zenOpenRef.current) {
              zenTransitionCancelRef.current = null;
              void confirmAppFullscreenPaint();
              focusZenToggle();
            }
          }, { prevWidth, prevHeight, frames: 2, timeoutMs: 220 });
        });
      } else {
        setZenPhase('exiting');
        void exitAppFullscreen().finally(() => {
          if (seq !== zenTransitionSeqRef.current || zenOpenRef.current) return;
          zenTransitionCancelRef.current = waitForFullscreenViewport(() => {
            if (seq === zenTransitionSeqRef.current && !zenOpenRef.current) {
              zenTransitionCancelRef.current = null;
              setZenPhase('closed');
              focusZenToggle();
            }
          }, { prevWidth, prevHeight, frames: 2, timeoutMs: 180 });
        });
      }
    }
  }, [zen, zenSession.zenInitialPure, zenSession.zenAutoEntered, zenSession.zenLocked, clearUnlockResetTimer, enterPureMode, exitPureMode, focusZenToggle, showPureHint]);

  // Close popovers and blur focused controls when keyboard lock engages.
  useEffect(() => {
    if (!zen || !zenLocked) return;
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
  }, [zen, zenLocked]);

  function updateZenLayers(next: ZenLayers) {
    setZenLayers(next);
    saveZenLayers(next);
  }

  function toggleZenLayer(id: ZenLayerId) {
    updateZenLayers({ ...zenLayers, [id]: !zenLayers[id] });
  }

  const openPendingSwitch = useCallback((action: FocusStyle | 'reset' | 'skip') => {
    confirmOpenerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setDurationPanelOpen(false);
    setPendingSwitch(action);
  }, []);

  const closePendingSwitch = useCallback((restoreFocus = true) => {
    setPendingSwitch(null);
    const opener = confirmOpenerRef.current;
    confirmOpenerRef.current = null;
    if (!restoreFocus) return;
    requestAnimationFrame(() => {
      if (opener && opener.isConnected) opener.focus({ preventScroll: true });
      else document.querySelector<HTMLElement>('.ag-primary-btn')?.focus({ preventScroll: true });
    });
  }, []);

  useEffect(() => {
    setPendingSwitch(null);
    confirmOpenerRef.current = null;
    setDurationPanelOpen(false);
  }, [style, timerMode, timerActive]);

  useEffect(() => {
    if (!pendingSwitch) return;
    requestAnimationFrame(() => confirmCancelRef.current?.focus({ preventScroll: true }));
    const id = window.setTimeout(() => {
      const inConfirm = document.activeElement?.closest?.('.ag-confirm-pill');
      closePendingSwitch(!!inConfirm);
    }, 6000);
    return () => window.clearTimeout(id);
  }, [pendingSwitch, closePendingSwitch]);

  useEffect(() => () => {
    zenTransitionCancelRef.current?.();
    zenTransitionCancelRef.current = null;
    if (!zenOpenRef.current) return;
    zenOpenRef.current = false;
    void exitAppFullscreen().finally(() => {
      void confirmAppFullscreenPaint();
    });
  }, []);

  useEffect(() => {
    if (!zen) return;
    const desktopUnsub = window.vigilDesktop?.onFullScreenChange?.(next => {
      if (next) setFullscreenState('native');
      else if (zenOpenRef.current) setFullscreenState('window');
    });
    const onBrowserFullscreen = () => {
      if (inTour || window.vigilDesktop?.setFullScreen) return;
      if (document.fullscreenElement) setFullscreenState('native');
      else if (zenOpenRef.current) setFullscreenState('window');
    };
    document.addEventListener('fullscreenchange', onBrowserFullscreen);
    return () => {
      desktopUnsub?.();
      document.removeEventListener('fullscreenchange', onBrowserFullscreen);
    };
  }, [zen]);

  useEffect(() => () => {
    clearPureHintTimer();
    clearUnlockResetTimer();
  }, [clearPureHintTimer, clearUnlockResetTimer]);

  // When fullscreen lock is active, swallow keyboard input without waking pure mode,
  // except safe typing/editing inside an open Focus Memo dialog or panel.
  const zenMemoOpen = focusMemo?.mode === 'record' || Boolean(focusMemo?.panel);
  useEffect(() => {
    if (!zen || !zenLocked) return;
    const blockKey = (e: KeyboardEvent) => {
      if (zenMemoOpen && !shouldBlockLockedMemoKey(e)) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation?.();
    };
    window.addEventListener('keydown', blockKey, true);
    window.addEventListener('keyup', blockKey, true);
    window.addEventListener('keypress', blockKey, true);
    return () => {
      window.removeEventListener('keydown', blockKey, true);
      window.removeEventListener('keyup', blockKey, true);
      window.removeEventListener('keypress', blockKey, true);
    };
  }, [zen, zenLocked, zenMemoOpen]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (zen && zenLocked) return;
      if (e.key !== 'Escape' || e.isComposing ||
          document.querySelector('dialog[open], .modal-backdrop, .drawer-backdrop, .gt-popup:popover-open, .health-popover')) return;
      if (pendingSwitch) {
        e.preventDefault();
        e.stopPropagation();
        closePendingSwitch(true);
        return;
      }
      if (durationPanelOpen) {
        e.preventDefault();
        e.stopPropagation();
        setDurationPanelOpen(false);
        return;
      }
      if (soundExpanded) {
        e.preventDefault();
        e.stopPropagation();
        setSoundExpanded(false);
        return;
      }
      if (zenSettingsOpen) {
        e.preventDefault();
        e.stopPropagation();
        setZenSettingsOpen(false);
        return;
      }
      if (zenGoalPickerOpen) {
        e.preventDefault();
        e.stopPropagation();
        setZenGoalPickerOpen(false);
        return;
      }
      if (editingIntention) {
        e.preventDefault();
        e.stopPropagation();
        setEditingIntention(false);
        return;
      }
      if (!zen) {
        return;
      }
      if (e.repeat) {
        e.preventDefault();
        return;
      }
      if (pure) {
        e.preventDefault();
        e.stopPropagation();
        exitPureMode();
      } else {
        e.preventDefault();
        e.stopPropagation();
        closeZen();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
    };
  }, [pendingSwitch, closePendingSwitch, zen, zenLocked, pure, durationPanelOpen, soundExpanded, zenSettingsOpen, zenGoalPickerOpen, editingIntention, exitPureMode]);

  useEffect(() => {
    if (editingIntention) {
      requestAnimationFrame(() => intentionInputRef.current?.focus());
    }
  }, [editingIntention]);

  const isAudioPlaying = Object.values(mix).some((v) => v > 0);

  const handleChannelChange = (id: SoundChannelId, val: number) => {
    setActivePreset('custom');
    soundscapeEngine.setActivePreset('custom');
    setMix((prev) => {
      const next = { ...prev, [id]: val };
      if (Object.values(next).some((v) => v > 0)) {
        lastSoundRef.current = { preset: 'custom', mix: next };
      }
      return next;
    });
    soundscapeEngine.setChannelLevel(id, val);
  };

  const handleApplyPreset = (presetId: string) => {
    const preset = SOUNDSCAPE_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    if (presetId !== 'silent' && Object.values(preset.mix).some((v) => v > 0)) {
      lastSoundRef.current = { preset: presetId, mix: { ...preset.mix } };
    }
    setActivePreset(presetId);
    setMix({ ...preset.mix });
    soundscapeEngine.applyMix(preset.mix, presetId);
  };

  const handleQuickSoundToggle = () => {
    if (isAudioPlaying) {
      lastSoundRef.current = { preset: activePreset, mix: { ...mix } };
      handleApplyPreset('silent');
    } else if (lastSoundRef.current && Object.values(lastSoundRef.current.mix).some((v) => v > 0)) {
      const saved = lastSoundRef.current;
      setActivePreset(saved.preset);
      setMix({ ...saved.mix });
      soundscapeEngine.applyMix(saved.mix, saved.preset);
    } else {
      handleApplyPreset('coast');
    }
  };

  useEffect(() => {
    if (!isActive || focusMemo?.panel) return;
    const onShortcut = (e: KeyboardEvent) => {
      if (zen && zenLocked) return;
      if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]') || target.isContentEditable)) {
        return;
      }
      if (
        editingIntention ||
        zenGoalPickerOpen ||
        showDurationPopover ||
        soundExpanded ||
        zenSettingsOpen ||
        pendingSwitch ||
        document.querySelector('dialog[open], .modal-backdrop, .drawer-backdrop, .gt-popup:popover-open, .ag-glass-popover')
      ) {
        return;
      }
      if (e.code === 'Space' || e.key === ' ') {
        if (target?.closest('button, a, summary, [role="button"]')) return;
        if (expiredDraft) return;
        e.preventDefault();
        setDurationPanelOpen(false);
        actOnTimer(timerRunning ? 'pause' : 'start');
      } else if (e.key === 'z' || e.key === 'Z') {
        e.preventDefault();
        if (zen) closeZen();
        else openZen();
      } else if (e.key === 'm' || e.key === 'M') {
        e.preventDefault();
        handleQuickSoundToggle();
      }
    };
    window.addEventListener('keydown', onShortcut);
    return () => window.removeEventListener('keydown', onShortcut);
  });

  const handleMasterVol = (val: number) => {
    setMasterVol(val);
    soundscapeEngine.setMasterVolume(val);
  };

  const requestTimerAction = (action: FocusStyle | 'reset') => {
    if (action === style) return;
    setDurationPanelOpen(false);
    if (timerActive) {
      openPendingSwitch(action);
    } else {
      actOnTimer(action);
    }
  };

  const effectiveNowMs = nowMs ?? Date.now();
  const now = new Date(effectiveNowMs);
  const minuteNow = now.getHours() * 60 + now.getMinutes();
  const curfewNow = isCurfewActiveAt(config.curfew, minuteNow, now.getDay());
  const emergencyActive =
    emergency.releaseEndsAt > effectiveNowMs &&
    (emergency.phase === 'approved' || emergency.phase === 'auto_released');

  const guardStatusText = emergencyActive
    ? '应急放行中'
    : curfewNow
      ? `夜间休息 · ${config.curfew.end} 恢复`
      : runtime.isDesktop && !runtime.watcherReady
        ? '窗口监视器未连接'
        : runtime.isDesktop && !runtime.serverOnline
          ? '离线守护中'
          : '';
  const showGuardPill = Boolean(guardStatusText);

  const activePresetLabel =
    activePreset === 'silent' || !isAudioPlaying
      ? '白噪'
      : SOUNDSCAPE_PRESETS.find((p) => p.id === activePreset)?.label ?? '白噪';

  const isUnlockTarget = (target: EventTarget | null) =>
    target instanceof Element && Boolean(target.closest('[data-tour="zen-lock-btn"][aria-pressed="true"]'));

  const renderAfterglowStage = (isZen = false) => (
    <div
      className={`afterglow-stage ${roundPrompt ? 'round-cleared' : ''} ${isZen ? `is-zen${zenLocked ? ' is-locked' : ''} ${zenStageStateClass(true, pure, false, zenLayers)}` : 'card'}`}
      style={skin.colors}
      data-tour={!isZen ? 'timer-stage' : undefined}
      data-dev-timer={import.meta.env.DEV && !zenLocked && !pendingSwitch && !expiredDraft && !timer.autoPaused
        ? (timerRunning ? 'running' : 'ready') : undefined}
      onPointerDownCapture={isZen ? event => {
        const target = event.target as Element | null;
        clearUnlockResetTimer();
        unlockPress.current = isUnlockTarget(target);
      } : undefined}
      onPointerUpCapture={isZen ? () => {
        if (!unlockPress.current) return;
        clearUnlockResetTimer();
        unlockResetTimer.current = window.setTimeout(() => {
          unlockResetTimer.current = null;
          unlockPress.current = false;
        }, 0);
      } : undefined}
      onPointerCancelCapture={isZen ? () => {
        clearUnlockResetTimer();
        unlockPress.current = false;
      } : undefined}
      onClickCapture={isZen ? event => {
        if (!unlockPress.current || event.detail === 0) return;
        clearUnlockResetTimer();
        unlockPress.current = false;
        event.preventDefault();
        event.stopPropagation();
      } : undefined}
      onClick={(e) => handleStageClick(e, isZen)} data-tool="command"
    >
      <SkinBackground skin={skin} skins={themePack.skins} />
      <div className="afterglow-vignette" aria-hidden="true" />

      {/* Top Atmospheric Header */}
      <div className="afterglow-top">
        <div className="afterglow-stats-pill" title={`连续专注 ${streakDays} 天`}>
          <span>今日 {todayFocusMinutes} 分钟</span>
          <i className="afterglow-sep" aria-hidden="true" />
          <span>{todayRounds} 轮</span>
          {blockedAttemptsToday > 0 && (
            <>
              <i className="afterglow-sep" aria-hidden="true" />
              <span>拦截 {blockedAttemptsToday}</span>
            </>
          )}
        </div>

        <div className="ag-stage-status">
          {isZen && (
            <button
              type="button"
              className={`ag-zen-badge is-dnd${zenDnd ? ' is-active' : ''}`}
              data-tour="zen-dnd-btn"
              aria-pressed={zenDnd}
              aria-label={zenDnd ? dndLabel + '，点击关闭勿扰' : '通知提醒已开启，点击开启勿扰'}
              title={dndHint}
              onClick={() => {
                const next = !zenDnd;
                zenSession.toggleZenDnd();
                if (next) setPureHint(null);
                else showPureHint('已关闭勿扰 · 恢复通知提醒');
              }} data-tool="command"
            >
              {zenDnd ? <BellOff size={12} aria-hidden="true" /> : <Bell size={12} aria-hidden="true" />}
              <span>{dndLabel}</span>
            </button>
          )}
          {!isZen && timerRunning && timerMode === 'focus' && zenSession.prefs.autoEnter && (
            <span className="ag-zen-badge is-sleep" title={`静置 ${formatAutoEnterDelay(zenSession.prefs.autoEnterDelaySec)} 自动全屏，可在底部「设置」中调整`}>
              <Moon size={12} aria-hidden="true" />
              <span>静置 {formatAutoEnterDelay(zenSession.prefs.autoEnterDelaySec)} 自动全屏</span>
            </span>
          )}
          {isZen && ((inTour && fullscreenState === 'simulated') || fullscreenState === 'window') && (
            <span className="ag-fullscreen-note" role="status">
              {fullscreenState === 'simulated' ? '演示环境 · 模拟全屏' : '已铺满当前窗口'}
            </span>
          )}
          {showGuardPill && (
            <div className={`ag-guard-pill ${curfewNow || emergencyActive ? 'is-warm' : ''}`}>
              <i className="ag-dot" aria-hidden="true" />
              <span>{guardStatusText}</span>
            </div>
          )}
        </div>
        <div className="afterglow-top-tools">
          <div className="ag-window-tools">
            {focusMemo && (
              <button type="button" className="ag-tool-btn" aria-label="专注备忘" title="专注备忘"
                data-tool="command" onClick={focusMemo.open}><NotebookPen size={16} /></button>
            )}
            {isZen && (
              <ZenLockControl
                locked={zenLocked}
                lockMode={zenSession.zenLockMode}
                pulseKey={lockPulseKey}
                onLock={() => {
                  zenSession.setZenLocked(true);
                }}
                onUnlock={() => {
                  zenSession.setZenLocked(false);
                }}
              />
            )}
            {hasMinimizeAction() && !isZen && (
              <button
                type="button"
                className="ag-tool-btn"
                data-tour="minimize-btn" data-theme-navigate=""
                onClick={() => triggerMinimizeAction()}
                title="最小化到悬浮球"
                aria-label="最小化到悬浮球" data-tool="command"
              >
                <Minus size={16} />
              </button>
            )}
            <button
              type="button"
              className={`ag-tool-btn ${isZen && zenLocked ? 'is-locked-exit' : ''}`}
              data-tour={isZen ? 'zen-exit-btn' : 'zen-btn'}
              aria-disabled={isZen && zenLocked ? true : undefined}
              onClick={() => (zen ? closeZen() : openZen())}
              title={
                isZen
                  ? zenLocked
                    ? '已锁定，需先长按解锁才能退出全屏'
                    : '退出沉浸 (Esc)'
                  : '沉浸全屏'
              }
              aria-label={isZen ? (zenLocked ? '全屏已锁定，长按解锁后退出' : '退出沉浸模式') : '进入沉浸模式'} data-tool="command"
            >
              {isZen ? (zenLocked ? <Lock size={15} /> : <Minimize2 size={16} />) : <Maximize2 size={16} />}
            </button>
          </div>
        </div>
      </div>

      {/* Centerpiece Countdown (Afterglow Layout) */}
      <div className="afterglow-center">
        {pendingSwitch ? (
          <div className="ag-confirm-pill" role="group" aria-label="确认结束当前计时">
            <span>
              {pendingSwitch === 'reset'
                ? '重置当前计时？'
                : pendingSwitch === 'skip'
                  ? '跳过本轮专注（不计入完成轮数）？'
                  : `放弃本段并切换到${FOCUS_STYLES[pendingSwitch]}？`}
            </span>
            <button
              ref={confirmCancelRef}
              type="button"
              className="ag-confirm-btn"
              aria-label="取消"
              onClick={() => closePendingSwitch(true)} data-tool="command"
            >
              <X size={14} />
            </button>
            <button
              type="button"
              className="ag-confirm-btn is-yes"
              aria-label="确认"
              onClick={() => {
                const action = pendingSwitch;
                closePendingSwitch(true);
                if (action === 'skip') onSkipTimerPhase();
                else actOnTimer(action);
              }} data-tool="command"
            >
              <Check size={14} />
            </button>
          </div>
        ) : (
          <div className="ag-switch" role="group" aria-label="计时模式">
            {(Object.keys(FOCUS_STYLES) as FocusStyle[]).map(kind => (
              <button key={kind} type="button" aria-pressed={style === kind}
                data-tour={!isZen ? 'timer-' + kind : undefined}
                className={style === kind ? 'selected' : ''}
                onClick={() => requestTimerAction(kind)} data-tool="command">
                {FOCUS_STYLES[kind]}
              </button>
            ))}
          </div>
        )}

        <CountdownClock editRef={editClock} key={style + timerMode + (timerActive ? '-active' : '')}
          mode={timerMode} seconds={timerSecondsLeft} editable={!timerActive && (!timer.kind || !!timer.deadlineAt)}
          countUp={countUp} deadlineAt={timer.deadlineAt} onSetDeadline={onSetDeadline}
          onSave={minutes => updateDurationField({ [timerMode]: minutes })} />

        <div className="ag-cycle-row">
          {!timer.kind && <div className="ag-cycle-pips" role="img"
            aria-label={`已完成 ${cycleCompleted} 轮，每 ${roundsPerCycle} 轮长休`}>
            {Array.from({ length: roundsPerCycle }, (_, idx) => (
              <i key={idx} className={`ag-pip ${idx < cycleCompleted ? 'is-done' : idx === cycleCompleted && timerMode === 'focus' ? 'is-current' : ''}`} />
            ))}
          </div>}
          <span className="ag-cycle-hint">{cycleHint}</span>
        </div>

        {/* 心流也保留进度条占位，避免切换时整个计时区重新居中。 */}
        <div className={`ag-progress-track${timerActive && !countUp ? '' : ' is-idle'}`} aria-hidden="true">
          <div className="ag-progress-fill" style={{ width: `${timerActive ? progress * 100 : 0}%` }} />
        </div>

        {/* Focus Intention / Active Task */}
        <section className="round-plan" aria-label="本轮目标">
          {editingIntention && !roundName ? (
            <form
              className="ag-intention-form"
              onSubmit={(e) => {
                e.preventDefault();
                const clean = intentionDraft.trim();
                if (clean && !roundName) onAddTask(clean, 'none');
                setIntentionDraft('');
                setEditingIntention(false);
              }}
            >
              <input
                ref={intentionInputRef}
                className="ag-intention-input"
                placeholder="无时间目标，回车确认…"
                value={intentionDraft}
                maxLength={60}
                onChange={(e) => setIntentionDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && !e.nativeEvent.isComposing) setEditingIntention(false);
                }} data-tool="settings"
              />
              <button type="submit" className="ag-confirm-btn is-yes" aria-label="确认无时间目标" title="添加无时间目标" data-tool="command">
                <Check size={14} />
              </button>
              <button
                type="button"
                className="ag-confirm-btn"
                aria-label="取消"
                onClick={() => setEditingIntention(false)} data-tool="command"
              >
                <X size={14} />
              </button>
            </form>
          ) : (
            <div className="ag-goal-pill-row">
              <button
                type="button"
                className={`ag-task-btn${members.length ? ' has-goal' : ''}${roundPrompt ? ' is-prompt' : ''}`}
                aria-haspopup="dialog"
                aria-expanded={zenGoalPickerOpen}
                onClick={() => {
                  setDurationPanelOpen(false);
                  setSoundExpanded(false);
                  setZenSettingsOpen(false);
                  setIntentionDraft('');
                  setZenGoalPickerOpen((open) => !open);
                }}
                title="管理本轮专注目标" data-tool="command"
              >
                <Target size={14} />
                <span>
                  {members.length
                    ? `${members[0].name}${members.length > 1 ? ` · 共 ${members.length} 项` : ''}`
                    : roundPrompt
                      ? '目标已清空 · 已暂停'
                      : selectedName}
                </span>
              </button>
              {roundName && members.length === 1 && (
                <>
                  <button
                    type="button"
                    className="ag-goal-mini-btn is-done"
                    disabled={busyRound}
                    aria-label={'完成目标 ' + members[0].name}
                    title="完成当前目标"
                    onClick={() => void change(members[0], 'complete')} data-tool="command"
                  >
                    <Check size={13} />
                  </button>
                  <button
                    type="button"
                    className="ag-goal-mini-btn"
                    disabled={busyRound}
                    aria-label={'移出本轮 ' + members[0].name}
                    title="移出本轮"
                    onClick={() => void change(members[0], 'remove')} data-tool="command"
                  >
                    <X size={13} />
                  </button>
                </>
              )}
              {roundPrompt && (
                <button
                  ref={requestButton}
                  type="button"
                  className="ag-goal-early-btn"
                  disabled={busyRound || !!reply}
                  aria-label="申请提前结束本轮"
                  onClick={async (e) => {
                    const button = e.currentTarget;
                    setBusyRound(true);
                    try {
                      const message = await requestEarlyEnd();
                      if (requestButton.current === button) setReply(message);
                    } catch (err) {
                      if (requestButton.current === button) setReply(err instanceof Error ? err.message : '申请失败');
                    } finally {
                      setBusyRound(false);
                    }
                  }} data-tool="command"
                >
                  申请提前结束
                </button>
              )}
            </div>
          )}
          {roundPrompt && reply && <small className="ag-goal-reply" role="status">{reply}</small>}
          {(roundFocus?.active || roundFocus?.warning) && (
            <div className="ag-focus-summary" data-tour="focus-expect-summary">
              {roundFocus.active && (
                <span className="round-expect-badge" title={'预期：' + roundFocus.summary}>
                  预期：{roundFocus.summary}
                </span>
              )}
              {roundFocus.warning && (
                <span className="round-expect-warning">{roundFocus.warning}</span>
              )}
            </div>
          )}
          {roundFocus?.line && (
            <div className="ag-focus-status" role="status" data-tour="focus-expect-status">
              {roundFocus.line}
            </div>
          )}
        </section>

        {/* Primary Warm Peach-Gold CTA + Reset / Duration Tool */}
        <div className="ag-actions" data-tour={!isZen ? 'timer-actions' : undefined}>
          <button
            type="button"
            className="ag-primary-btn"
            disabled={!!timer.autoPaused}
            aria-haspopup={expiredDraft ? 'dialog' : undefined}
            data-autofocus={isZen ? '' : undefined}
            data-tour={!isZen ? 'timer-primary-btn' : undefined}
            onClick={() => {
              if (timer.autoPaused) return;
              setDurationPanelOpen(false);
              if (expiredDraft) return editClock.current?.click();
              actOnTimer(timerRunning ? 'pause' : 'start');
            }} data-tool="state"
          >
            {expiredDraft ? <Clock3 size={18} /> : timerRunning ? <Pause size={18} /> : <Play size={18} />}
            <span>
              {expiredDraft ? '重选结束时间' : timer.autoPaused === 'device'
                ? '解锁后自动继续'
                : timer.autoPaused === 'offTarget'
                  ? '等待回到允许范围…'
                  : timerActive ? timerVerb(timer, timerDurations) : timerMode !== 'focus' ? '开始休息' : countUp ? '开始计时' : '开始专注'}
            </span>
          </button>

          <div className="ag-actions-side">
            {customFocus && timerActive ? (
              <button type="button" className="ag-finish" data-tour={!isZen ? 'timer-finish' : undefined}
                aria-label="结束专注" onClick={() => { closePendingSwitch(false); actOnTimer('finish'); }} data-tool="command">
                <Check size={16} />结束
              </button>
            ) : timerActive ? (
              <>
                <button type="button" className="ag-circle-tool" title="重置本段" aria-label="重置本段"
                  onClick={() => requestTimerAction('reset')} data-tool="command">
                  <RotateCcw size={18} />
                </button>
                <button type="button" className="ag-circle-tool" aria-label="跳过本段"
                  title={timerMode === 'focus' ? '跳过本轮，不计入完成轮数' : '跳过休息回到专注'}
                  onClick={() => {
                    if (timerMode === 'focus') {
                      openPendingSwitch('skip');
                    } else {
                      closePendingSwitch(false);
                      onSkipTimerPhase();
                    }
                  }} data-tool="command">
                  <SkipForward size={18} />
                </button>
              </>
            ) : (
              <>
                {!timer.kind && (
                <button
                  type="button"
                  className={`ag-circle-tool ${durationPanelOpen ? 'is-open' : ''}`}
                  data-tour={!isZen ? 'timer-duration-btn' : undefined}
                  title="自定义时长与循环"
                  aria-label="自定义时长与循环"
                  aria-expanded={durationPanelOpen}
                  onClick={() => {
                    setSoundExpanded(false);
                    setZenSettingsOpen(false);
                    setDurationPanelOpen((v) => !v);
                  }} data-tool="command"
                >
                  <SlidersHorizontal size={18} />
                </button>
                )}
                {timerMode !== 'focus' && (
                  <button
                    type="button"
                    className="ag-circle-tool"
                    title="跳过休息，直接下一轮专注"
                    aria-label="跳过休息"
                    onClick={onSkipTimerPhase} data-tool="command"
                  >
                    <SkipForward size={18} />
                  </button>
                )}
              </>
            )}
          </div>
        </div>
        {onDemoAdvance && timerRunning && (countUp || timerSecondsLeft > 3) && (
          <button type="button" className="ag-demo-advance" data-tour="timer-demo-advance" onClick={onDemoAdvance} data-tool="command">
            <SkipForward size={13} />{countUp ? '演示快进 25 分钟' : '演示剩余 3 秒'}
          </button>
        )}
      </div>

      {/* Sound and display controls */}
      <div className="afterglow-footer">
        <div className="ag-sound-wrap" data-tour={!isZen ? 'soundscape' : undefined}>
          <button
            type="button"
            className={`ag-footer-pill ${isAudioPlaying ? 'playing' : ''}`}
            data-tour={!isZen ? 'soundscape-toggle' : undefined}
            onClick={handleQuickSoundToggle}
            title={isAudioPlaying ? '点击静音' : '开启环境白噪'} data-tool="command"
          >
            {isAudioPlaying ? <Volume2 size={15} /> : <Waves size={15} />}
            <span>{activePresetLabel}</span>
            {isAudioPlaying && (
              <em className="ag-eq" aria-hidden="true">
                {EQ_HEIGHTS.map((h, i) => (
                  <i key={i} style={{ height: h }} />
                ))}
              </em>
            )}
          </button>
          <button
            type="button"
            className={`ag-tool-btn is-sm ${soundExpanded ? 'is-open' : ''}`}
            data-tour={!isZen ? 'soundscape-mixer-btn' : undefined}
            aria-expanded={soundExpanded}
            aria-label="调节环境白噪"
            title="选择预设或微调声道"
            onClick={() => {
              setDurationPanelOpen(false);
              setZenSettingsOpen(false);
              setSoundExpanded((v) => !v);
            }} data-tool="command"
          >
            <Sliders size={14} />
          </button>
        </div>

        <div className="ag-view-tools">
          <button
            type="button"
            className={`ag-tool-btn ${zenSettingsOpen ? 'is-open' : ''}`}
            data-tour="zen-settings-btn"
            aria-haspopup="dialog"
            aria-expanded={zenSettingsOpen}
            onClick={() => {
              setDurationPanelOpen(false);
              setSoundExpanded(false);
              setZenGoalPickerOpen(false);
              setZenSettingsOpen((open) => !open);
            }}
            title="专注设置（背景皮肤 / 纯净显示 / 自动休眠 / 锁定）"
            aria-label="专注设置" data-tool="command"
          >
            <Settings size={15} /><span>设置</span>
          </button>
        </div>
      </div>

      {/* Floating Overlays (absolute-positioned so stage never stretches or distorts!) */}
      {(showDurationPopover || soundExpanded || zenSettingsOpen || zenGoalPickerOpen) && (
        <div
          className="ag-popover-scrim"
          aria-hidden="true"
          onClick={() => {
            setDurationPanelOpen(false);
            setSoundExpanded(false);
            setZenSettingsOpen(false);
            setZenGoalPickerOpen(false);
          }} data-tool="command"
        />
      )}

      {zenSettingsOpen && (
        <ZenSettingsPopover
          prefs={zenSession.prefs}
          layers={zenLayers}
          isZen={isZen}
          skinPicker={
            <SkinPicker
              status={skinStatus}
              skin={skin}
              pack={themePack}
              onSelect={selectSkin}
              onRefreshPack={refreshThemePack}
            />
          }
          onUpdate={zenSession.updatePrefs}
          onToggleLayer={toggleZenLayer}
          onTriggerDemoSleep={zenSession.triggerAutoEnterNow}
          onClose={() => setZenSettingsOpen(false)}
        />
      )}

      {zenGoalPickerOpen && (
        <div
          ref={modalFocus}
          className="ag-glass-popover ag-floating-center ag-zen-goals-popover"
          role="dialog"
          aria-modal="true"
          aria-label="管理本轮专注目标"
        >
          <div className="ag-popover-head">
            <strong>本轮专注目标{members.length ? ` · ${members.length}` : ''}</strong>
            <button
              type="button"
              className="ag-popover-close"
              aria-label="关闭"
              onClick={() => setZenGoalPickerOpen(false)} data-tool="command"
            >
              <X size={14} />
            </button>
          </div>
          {!roundName && (
            <form
              className="ag-zen-goal-add"
              onSubmit={async (e) => {
                e.preventDefault();
                const clean = intentionDraft.trim();
                if (!clean) return;
                const ok = await onAddTask(clean, 'none');
                if (ok) {
                  setIntentionDraft('');
                }
              }}
            >
              <input
                data-autofocus=""
                className="ag-intention-input"
                placeholder="快速添加今日目标，回车确认…"
                aria-label="快速添加今日目标"
                value={intentionDraft}
                maxLength={60}
                onChange={(e) => setIntentionDraft(e.target.value)} data-tool="settings"
              />
              <button
                type="submit"
                className="ag-confirm-btn is-yes"
                aria-label="添加目标"
                disabled={!intentionDraft.trim()} data-tool="command"
              >
                <Plus size={14} />
              </button>
            </form>
          )}
          <div className="ag-zen-goal-list">
            {members.map((t) => (
              <div key={t.id} className="ag-zen-goal-row is-selected">
                <span title={t.name}>{t.name}</span>
                {roundName && (
                  <button
                    type="button"
                    className="ag-zen-goal-act is-done"
                    disabled={busyRound}
                    aria-label={'完成目标 ' + t.name}
                    onClick={() => void change(t, 'complete')} data-tool="command"
                  >
                    <Check size={13} />完成
                  </button>
                )}
                <button
                  type="button"
                  className="ag-zen-goal-act"
                  disabled={busyRound}
                  aria-label={'移出本轮 ' + t.name}
                  onClick={() => void change(t, 'remove')} data-tool="command"
                >
                  移出
                </button>
              </div>
            ))}
            {available.map((t) => (
              <button
                key={t.id}
                type="button"
                className="ag-zen-goal-item"
                disabled={busyRound || members.length >= 32}
                aria-pressed="false"
                onClick={() => void change(t, 'add')} data-tool="command"
              >
                <Plus size={14} />
                <span>{t.name}</span>
              </button>
            ))}
            {!members.length && !available.length && (
              <p className="ag-layers-note">{roundName ? '暂无其他今日待办可加入。' : '暂无今日待办，可在上方快速新建。'}</p>
            )}
          </div>
        </div>
      )}

      {showDurationPopover && (
        <div
          ref={modalFocus}
          className="ag-glass-popover ag-floating-center ag-duration-popover"
          role="dialog"
          aria-modal="true"
          aria-label="计时时长与循环设置"
        >
          <div className="ag-popover-head">
            <strong>节律与时长</strong>
            <button
              type="button"
              className="ag-popover-close"
              data-tour="timer-duration-close"
              aria-label="关闭"
              onClick={() => setDurationPanelOpen(false)} data-tool="command"
            >
              <X size={14} />
            </button>
          </div>

          <div className="ag-dur-section">
            <span className="ag-dur-label">快捷预设</span>
            <div className="ag-preset-grid" data-tour="timer-presets">
              {[
                { label: '经典 25/5', d: { focus: 25, short: 5, long: 15, roundsPerCycle: 4 } },
                { label: '深度 45/10', d: { focus: 45, short: 10, long: 20, roundsPerCycle: 3 } },
                { label: '冲刺 15/3', d: { focus: 15, short: 3, long: 10, roundsPerCycle: 4 } },
              ].map((p) => (
                <button
                  key={p.label}
                  type="button"
                  className={`ag-preset-btn ${
                    timerDurations.focus === p.d.focus &&
                    timerDurations.short === p.d.short &&
                    timerDurations.long === p.d.long
                      ? 'is-active'
                      : ''
                  }`}
                  onClick={() => updateDurationField(p.d)} data-tool="command"
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>

          <div className="ag-dur-section">
            <span className="ag-dur-label">当前阶段</span>
            <div className="ag-phase-segment" role="group" aria-label="选择番茄阶段">
              {(Object.keys(TIMER_MODE_META) as TimerMode[]).map(mode => (
                <button type="button" key={mode} aria-pressed={timerMode === mode}
                  className={`ag-phase-btn ${timerMode === mode ? 'is-active' : ''}`}
                  onClick={() => { actOnTimer(mode); setDurationPanelOpen(false); }} data-tool="command">
                  <span>{TIMER_MODE_META[mode].label}</span>
                  <small className="mono">{durationLabel(timerDurations[mode])}</small>
                </button>
              ))}
            </div>
          </div>

          <div className="ag-stepper-grid">
            {(
              [
                { key: 'focus', label: '专注时长', ...TIMER_MINUTES.focus, step: 5, unit: '分钟' },
                { key: 'short', label: '短休时长', ...TIMER_MINUTES.short, step: 1, unit: '分钟' },
                { key: 'long', label: '长休时长', ...TIMER_MINUTES.long, step: 5, unit: '分钟' },
                { key: 'roundsPerCycle', label: '长休间隔', min: 2, max: 6, step: 1, unit: '轮' },
              ] as const
            ).map((item) => {
              const val = timerDurations[item.key];
              const stepText = `${item.step} ${item.unit}`;
              return (
                <div key={item.key} className="ag-stepper-card">
                  <div className="ag-stepper-top">
                    <span>{item.label}</span>
                    <output className="mono">{Number.isInteger(val) ? `${val} ${item.unit}` : durationLabel(val)}</output>
                  </div>
                  <div className="ag-stepper-ctrl">
                    <button
                      type="button"
                      className="ag-step-btn"
                      title={`减少 ${stepText}`}
                      aria-label={`减少${item.label}`}
                      disabled={val <= item.min}
                      onClick={() => updateDurationField({ [item.key]: Math.max(item.min, val - item.step) })} data-tool="command"
                    >
                      −
                    </button>
                    <input
                      type="range"
                      min={item.min}
                      max={item.max}
                      step={1}
                      value={Math.floor(val)}
                      aria-label={item.label}
                      className="range-slider ag-slider"
                      onChange={(e) => updateDurationField({ [item.key]: Number(e.target.value) })} data-tool="settings"
                    />
                    <button
                      type="button"
                      className="ag-step-btn"
                      title={`增加 ${stepText}`}
                      aria-label={`增加${item.label}`}
                      disabled={val >= item.max}
                      onClick={() => updateDurationField({ [item.key]: Math.min(item.max, val + item.step) })} data-tool="command"
                    >
                      +
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          <div className="ag-auto-toggle">
            <div>
              <strong>自动衔接下一段</strong>
              <small id={`${descriptionId}-next`}>本段结束后自动开始下一段（专注 ↔ 短休/长休）</small>
            </div>
            <input
              type="checkbox"
              className="ag-switch-input"
              aria-label="自动衔接下一段" aria-describedby={`${descriptionId}-next`}
              checked={timerDurations.autoStartNext}
              onChange={(e) => updateDurationField({ autoStartNext: e.target.checked })} data-tool="settings"
            />
          </div>
        </div>
      )}

      {soundExpanded && (
        <div
          ref={modalFocus}
          className="ag-glass-popover ag-floating-center ag-sound-popover"
          role="dialog"
          aria-modal="true"
          aria-label="环境白噪调节"
        >
          <div className="ag-popover-head">
            <strong>环境白噪</strong>
            <div className="ag-quick-presets">
              {SOUNDSCAPE_PRESETS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className={`ag-mini-chip ${activePreset === p.id ? 'is-active' : ''}`}
                  onClick={() => handleApplyPreset(p.id)} data-tool="command"
                >
                  {p.label}
                </button>
              ))}
              <button
                type="button"
                className="ag-popover-close"
                data-tour="sound-popover-close"
                aria-label="关闭"
                onClick={() => setSoundExpanded(false)} data-tool="command"
              >
                <X size={14} />
              </button>
            </div>
          </div>
          <div className="sound-channel-list">
            {SOUND_CHANNELS.map((ch) => (
              <div key={ch.id} className="sound-channel-row ag-sound-row">
                <div className="sound-label">
                  <strong>{ch.name}</strong>
                </div>
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={mix[ch.id]}
                  aria-label={`${ch.name} 音量`}
                  className="range-slider ag-slider"
                  onChange={(e) => handleChannelChange(ch.id, Number(e.target.value))} data-tool="settings"
                />
                <span className="mono" style={{ fontSize: 11.5, textAlign: 'right', opacity: 0.78 }}>
                  {mix[ch.id]}%
                </span>
              </div>
            ))}
          </div>
          <div className="ag-master-row">
            <span style={{ fontSize: 12, opacity: 0.8, whiteSpace: 'nowrap', flexShrink: 0 }}>主音量</span>
            <input
              type="range"
              min={0}
              max={100}
              value={masterVol}
              aria-label="主音量"
              className="range-slider ag-slider"
              onChange={(e) => handleMasterVol(Number(e.target.value))} data-tool="settings"
            />
            <span className="mono" style={{ fontSize: 11.5, width: 34, textAlign: 'right', opacity: 0.85 }}>
              {masterVol}%
            </span>
          </div>
        </div>
      )}
    </div>
  );

  const isDesktopHost = typeof window !== 'undefined' && Boolean(window.vigilDesktop);
  const hasDesktopFullscreen = typeof window !== 'undefined' && Boolean(window.vigilDesktop?.setFullScreen);
  const effectiveZenPhase = zen
    ? (zenPhase === 'open'
      ? 'open'
      : (hasDesktopFullscreen && (zenPhase === 'closed' || zenPhase === 'pending-enter') ? 'closed' : 'entering'))
    : (zenPhase === 'exiting' ? 'exiting' : 'closed');
  const showZenPortal = effectiveZenPhase !== 'closed';

  return (
    <div className="today-page" data-guided={inTour || undefined}>
      {showZenPortal && createPortal(
        <div
          className={`zen-backdrop is-afterglow${effectiveZenPhase === 'entering' ? ' is-entering' : effectiveZenPhase === 'exiting' ? ' is-exiting' : ''}`}
          data-desktop={isDesktopHost ? 'true' : undefined}
          ref={zen ? modalFocus : undefined}
          role={effectiveZenPhase === 'exiting' ? undefined : 'dialog'}
          aria-modal={effectiveZenPhase === 'exiting' ? undefined : 'true'}
          aria-label={effectiveZenPhase === 'exiting' ? undefined : '沉浸专注模式'}
          aria-hidden={effectiveZenPhase === 'exiting' ? true : undefined}
        >
          {focusMemo?.panel ? <MemoPanel memo={focusMemo} leaveZen={closeZen}/> : renderAfterglowStage(true)}
          {pureHint && (
            <div className="ag-pure-hint" role="status">{pureHint}</div>
          )}
        </div>,
        document.body,
      )}

      <div className="sanctuary-grid" inert={showZenPortal} aria-hidden={showZenPortal || undefined}>
        <div className="today-left">
          <div className="schedule-host" ref={setScheduleHost}/>
          {!showZenPortal && (focusMemo?.panel ? <MemoPanel memo={focusMemo} leaveZen={closeZen}/> : renderAfterglowStage(false))}
        </div>

        <div className="sanctuary-right" onDragLeave={focusMemo?.clearLanding} onDragOver={focusMemo?.goalDrop} onDrop={focusMemo?.goalDrop}>
          <div className="today-goal-header">
            <h2 className="today-heading">
              <CheckCircle2 size={16}/>今日目标
              {unreadCount > 0 && <b className="goal-unread-count" aria-label={unreadCount + ' 个未读目标'}>{unreadCount}</b>}
            </h2>
            <div className="today-goal-search" ref={setSearchHost} />
          </div>
          <section className="card today-planner" data-tour="goals-card">
            <GoalChanges goals={goals} panel={goalPanel} show={showGoalPanel} liveGoalTotals={liveGoalTotals} activeRoundGoalIds={activeRoundGoalIds} />
            <GoalBoard searchHost={searchHost} goalPeers={goalPeers} goalCredentials={goalCredentials} attachmentPeers={attachmentPeers} onAddTask={onAddTask} available={available} scheduleHost={scheduleHost} goals={goals} locked={!!roundName}
              roundMembers={members} liveGoalTotals={liveGoalTotals} activeRoundGoalIds={activeRoundGoalIds} busyRound={busyRound} changeRoundTask={change}
              command={goalCommand}
              onHistory={id=>showGoalPanel({kind:'history',id})}
              onToggle={onToggleTask} onRemove={onDeleteTask}
              onNotify={onNotify}
              trash={!!goals.state?.trash.length && (
                <button
                  type="button"
                  className="btn btn-sm gt-bar-icon gt-bar-trash"
                  aria-label={`已删除 ${goals.state.trash.length} 项`}
                  title={`已删除 ${goals.state.trash.length} 项`}
                  onClick={() => showGoalPanel({ kind: 'trash' })}
                  data-tool="command"
                >
                  <Trash2 size={14} aria-hidden="true" />
                  <span>{goals.state.trash.length}</span>
                </button>
              )}
              />
          </section>
        </div>
      </div>
    </div>
  );
}

interface QuotaDialogProps extends Pick<TodayViewProps, 'config' | 'nowMs'> {
  runtime: Pick<DesktopRuntimeStatus, 'connectionMode'>;
  activeGrant: GroupGrant | null;
  policyDigest?: string;
  usageSummary?: UsageSummaryModel;
  onGoRules: () => void;
  onAskGroupTime: (groupLabel: string, apps: string[]) => void;
  onReportTaskDone?: (item: string) => void | Promise<void>;
  onClose: () => void;
}

export function QuotaDialog({ config, runtime, nowMs, activeGrant, policyDigest, usageSummary, onGoRules, onAskGroupTime, onReportTaskDone, onClose }:
  QuotaDialogProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const backdrop = useDialogBackdrop(onClose);
  useEffect(() => {
    const node = dialog.current;
    if (!node) return;
    if (inTour) showDialog(node, 'show'); // Keep the guided tour controls interactive.
    else showDialog(node);
    return () => {
      closeDialog(node);
    };
  }, []);
  const now = new Date(nowMs ?? Date.now());
  const minuteNow = now.getHours() * 60 + now.getMinutes();
  const curfewNow = isCurfewActiveAt(config.curfew, minuteNow, now.getDay());
  return (
    <dialog className="quota-dialog" ref={dialog} aria-labelledby="quota-title" onCancel={onClose} {...backdrop}>
      <div className="quota-heading">
        <h2 id="quota-title">应用额度</h2>
        <button className="btn btn-sm" onClick={onClose} data-tool="command">关闭</button>
      </div>
    <div className="today-quota" data-tour="quota-card">
      <div className="today-group-list">
        {usageSummary && (
          <UsageCard
            usage={usageSummary}
            hideGroupScopes
            onReportDone={usageSummary.mode === 'curfew' ? undefined : onReportTaskDone}
          />
        )}
        {config.appGroups.length === 0 && (
          <div className="empty-subtle-box">
            <span>暂未设置受控应用分组</span>
            {runtime.connectionMode !== 'remote' ? (
              <button type="button" className="btn btn-sm" onClick={onGoRules} data-tool="command">
                去「规则」添加
              </button>
            ) : (
              <span style={{ fontSize: 12, color: 'var(--ink-tertiary)' }}>
                可在「守护规则」页面中创建或调整应用组
              </span>
            )}
          </div>
        )}
        {config.appGroups.map((group) => {
          const { cap, used, left, outsideLeft, balance } = groupBudget(group, activeGrant, policyDigest);
          const pct = cap > 0 ? Math.min(100, Math.round((used / cap) * 100)) : 100;
          const inWin = isWindowCovering(group.start, group.end, minuteNow);
          const openNow = !curfewNow && (inWin ? left : outsideLeft) > 0;

          return (
            <div key={group.id} className="today-group-item">
              <div className="today-group-top">
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span className="group-swatch" style={{ background: group.color }} />
                  <strong style={{ fontSize: 13.5 }}>{group.label}</strong>
                  <span className="mono" style={{ fontSize: 11.5, color: 'var(--ink-tertiary)' }}>
                    {group.start}–{group.end}
                  </span>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span className="mono" style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>
                    余 {Math.ceil(left)}/{cap}m
                    {balance > 0 && ` · +${Math.ceil(balance)}m`}
                  </span>
                  <button
                    className="btn btn-ghost btn-sm"
                    style={{ padding: '0 8px', height: 26, fontSize: 12 }}
                    onClick={() => onAskGroupTime(group.label, group.apps)} data-tool="command"
                  >
                    <MessageSquare size={12} />
                    {openNow ? '延时' : '申请'}
                  </button>
                </div>
              </div>

              <div className="group-bar-track">
                <div className="group-bar-fill" style={{ width: `${pct}%`, background: group.color }} />
              </div>

              <div style={{ fontSize: 11.5, color: 'var(--ink-tertiary)' }}>
                {group.apps.map(formatAppLabel).join(' · ')}
              </div>
            </div>
          );
        })}
      </div>
    </div>
    </dialog>
  );
}
