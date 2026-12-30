import { selection } from '../engine/goalTree';
import { unreadGoals } from '../engine/goals';
import { inTour } from '../engine/tourFrame';
import { GoalBoard, type GoalCommand } from './GoalBoard';

import { createPortal } from 'react-dom';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { hasMinimizeAction, triggerMinimizeAction } from '../engine/devDesktopBridge';
import { enterAppFullscreen, exitAppFullscreen, type ZenFullscreenStatus } from '../engine/fullscreen';
import {
  formatAutoEnterDelay,
  loadZenLayers,
  saveZenLayers,
  ZEN_LAYER_META,
  zenStageStateClass,
  type ZenLayerId,
  type ZenLayers,
} from '../engine/zenMode';
import type { ZenSessionController } from '../engine/useZenSession';
import {
  Ellipsis,
  Clock3,
  Bell,
  BellOff,
  Check,
  CheckCircle2,
  Eye,
  EyeOff,
  Lock,
  Maximize2,
  MessageSquare,
  Minimize2,
  Minus,
  Moon,
  Pause,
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
  config: PolicyConfig;
  runtime: DesktopRuntimeStatus;
  nowMs?: number;
  emergency: EmergencyState;
  roundFocus?: RoundFocusView;
  tasks: FocusTask[];
  goals: ReturnType<typeof useGoals>;
  roundTasks: FocusTask[];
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
  config,
  runtime,
  nowMs,
  emergency,
  roundFocus,
  tasks,
  goals,
  roundName, roundTasks, roundPrompt, closeRoundPrompt, changeRound, requestEarlyEnd,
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
  const [pure, setPure] = useState(false);
  const [pureChrome, setPureChrome] = useState(false);
  const [cardPure, setCardPure] = useState(false);
  const [pureHint, setPureHint] = useState<string | null>(null);
  const [zenLayers, setZenLayers] = useState<ZenLayers>(() => loadZenLayers());
  const unlockPress = useRef(false);
  const unlockResetTimer = useRef<number | null>(null);
  const moreDismissedRef = useRef(false);
  const toolsId = useId();
  const [layersOpen, setLayersOpen] = useState(false);
  const [zenSettingsOpen, setZenSettingsOpen] = useState(false);
  const [lockPulseKey, setLockPulseKey] = useState(0);
  const [fullscreenState, setFullscreenState] = useState<ZenFullscreenStatus>('idle');
  const zenOpenRef = useRef(false);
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

  const pureBlockers = layersOpen || zenSettingsOpen || soundExpanded || durationPanelOpen || editingIntention || zenGoalPickerOpen || pendingSwitch;

  const hideOpenMorePanels = useCallback(() => {
    document.querySelectorAll<HTMLElement>('.ag-more-panel:popover-open').forEach((panel) => {
      try {
        panel.hidePopover();
      } catch {
        // Ignore if popover is already closing or disconnected.
      }
    });
  }, []);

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
    hideOpenMorePanels();
    moreDismissedRef.current = false;
    setDurationPanelOpen(false);
    setSoundExpanded(false);
    setLayersOpen(false);
    setZenSettingsOpen(false);
    setZenGoalPickerOpen(false);
    setEditingIntention(false);
    setPure(true);
    setPureChrome(false);
    if (customHint) showPureHint(customHint);
    else {
      clearPureHintTimer();
      setPureHint(null);
    }
  }, [clearPureHintTimer, hideOpenMorePanels, showPureHint]);

  const exitPureMode = useCallback(() => {
    clearPureHintTimer();
    setPure(false);
    setPureChrome(false);
    setPureHint(null);
    setLayersOpen(false);
  }, [clearPureHintTimer]);

  const exitCardPure = useCallback(() => {
    clearPureHintTimer();
    setCardPure(false);
    setPureHint(null);
  }, [clearPureHintTimer]);

  function handleStageClick(event: React.MouseEvent<HTMLDivElement>, isZen: boolean) {
    if (moreDismissedRef.current) {
      moreDismissedRef.current = false;
      return;
    }
    if (event.button !== 0 || pureBlockers) return;
    if (event.currentTarget.querySelector('.ag-more-panel:popover-open')) return;
    if (!isStageBlankTarget(event.target, event.currentTarget)) return;
    if (window.getSelection()?.toString()) return;
    if (isZen) {
      if (!pure) {
        enterPureMode();
      } else if (!pureChrome) {
        clearPureHintTimer();
        setPureHint(null);
        setPureChrome(true);
      } else {
        setPureChrome(false);
      }
      return;
    }
    if (cardPure) {
      exitCardPure();
    } else {
      hideOpenMorePanels();
      setCardPure(true);
    }
  }

  function openZen() {
    hideOpenMorePanels();
    moreDismissedRef.current = false;
    setZenSettingsOpen(false);
    zenSession.openZen();
  }

  const pulseLockControl = useCallback(() => {
    setLockPulseKey((k) => k + 1);
  }, []);

  function closeZen() {
    if (zenLocked) {
      pulseLockControl();
      return;
    }
    if (!zenSession.closeZen()) return;
    requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-tour="zen-btn"]')?.focus());
  }

  // Synchronize fullscreen & pure mode whenever Zen opens (manually or via auto-enter sleep) or closes.
  useEffect(() => {
    if (zen && !zenOpenRef.current) {
      zenOpenRef.current = true;
      hideOpenMorePanels();
      moreDismissedRef.current = false;
      exitCardPure();
      setEditingIntention(false);
      setZenSettingsOpen(false);
      if (zenSession.zenInitialPure) {
        enterPureMode();
      }
      setFullscreenState('pending');
      void enterAppFullscreen().then((next) => {
        if (zenOpenRef.current) setFullscreenState(next);
      });
    } else if (!zen && zenOpenRef.current) {
      zenOpenRef.current = false;
      hideOpenMorePanels();
      moreDismissedRef.current = false;
      unlockPress.current = false;
      clearUnlockResetTimer();
      exitPureMode();
      setEditingIntention(false);
      setZenGoalPickerOpen(false);
      setZenSettingsOpen(false);
      setFullscreenState('idle');
      void exitAppFullscreen();
    }
  }, [zen, zenSession.zenInitialPure, zenSession.zenAutoEntered, zenSession.zenLocked, clearUnlockResetTimer, enterPureMode, exitCardPure, exitPureMode, hideOpenMorePanels, showPureHint]);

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
    if (!zenOpenRef.current) return;
    zenOpenRef.current = false;
    void exitAppFullscreen();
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

  // When fullscreen lock is active, swallow all keyboard input without waking pure mode.
  useEffect(() => {
    if (!zen || !zenLocked) return;
    const blockKey = (e: KeyboardEvent) => {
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
  }, [zen, zenLocked]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (zen && zenLocked) return;
      if (e.key !== 'Escape' || e.isComposing ||
          document.querySelector('dialog[open], .modal-backdrop, .drawer-backdrop, .gt-popup:popover-open, .ag-more-panel:popover-open, .health-popover')) return;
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
        if (cardPure) {
          e.preventDefault();
          e.stopPropagation();
          exitCardPure();
        }
        return;
      }
      if (layersOpen) {
        e.preventDefault();
        e.stopPropagation();
        setLayersOpen(false);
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
  }, [pendingSwitch, closePendingSwitch, zen, zenLocked, pure, cardPure, durationPanelOpen, soundExpanded, zenSettingsOpen, zenGoalPickerOpen, editingIntention, layersOpen, exitCardPure, exitPureMode]);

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
        layersOpen ||
        zenSettingsOpen ||
        pendingSwitch ||
        document.querySelector('dialog[open], .modal-backdrop, .drawer-backdrop, .gt-popup:popover-open, .ag-more-panel:popover-open, .ag-glass-popover')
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
    : runtime.isDesktop
      ? !runtime.watcherReady
        ? '窗口监视器未连接'
        : !runtime.serverOnline
          ? '离线守护中'
          : computeNextCurfewHint(config, now)
      : `${config.agentName} · 预览`;

  const activePresetLabel =
    activePreset === 'silent' || !isAudioPlaying
      ? '海浪白噪'
      : SOUNDSCAPE_PRESETS.find((p) => p.id === activePreset)?.label ?? '自定义白噪';

  const cardPureClass = cardPure
    ? ` is-pure is-pure-chrome-hidden${!zenLayers.timer ? ' is-layer-timer-off' : ''}${!zenLayers.goals ? ' is-layer-goals-off' : ''}`
    : '';

  const isUnlockTarget = (target: EventTarget | null) =>
    target instanceof Element && Boolean(target.closest('[data-tour="zen-lock-btn"][aria-pressed="true"]'));

  const renderAfterglowStage = (isZen = false) => (
    <div
      className={`afterglow-stage ${roundPrompt ? 'round-cleared' : ''} ${isZen ? `is-zen${zenLocked ? ' is-locked' : ''} ${zenStageStateClass(true, pure, pureChrome, zenLayers)}` : `card${cardPureClass}`}`}
      style={skin.colors}
      data-tour={!isZen ? 'timer-stage' : undefined}
      data-dev-timer={import.meta.env.DEV && !zenLocked && !pendingSwitch && !expiredDraft && !timer.autoPaused
        ? (timerRunning ? 'running' : 'ready') : undefined}
      onPointerDownCapture={event => {
        const target = event.target as Element | null;
        const openMore = event.currentTarget.querySelector('.ag-more-panel:popover-open');
        moreDismissedRef.current = Boolean(openMore && (!target || !openMore.contains(target)));
        if (isZen) {
          clearUnlockResetTimer();
          unlockPress.current = isUnlockTarget(target);
        }
      }}
      onPointerUpCapture={isZen ? () => {
        if (!unlockPress.current) return;
        clearUnlockResetTimer();
        unlockResetTimer.current = window.setTimeout(() => {
          unlockResetTimer.current = null;
          unlockPress.current = false;
        }, 0);
      } : undefined}
      onPointerCancelCapture={() => {
        moreDismissedRef.current = false;
        clearUnlockResetTimer();
        unlockPress.current = false;
      }}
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
          {isZen && zenDnd && (
            <span className="ag-zen-badge is-dnd" role="status">
              <BellOff size={12} aria-hidden="true" />
              勿扰中 · 已屏蔽通知
            </span>
          )}
          {!isZen && timerRunning && timerMode === 'focus' && zenSession.prefs.autoEnter && (
            <span className="ag-zen-badge is-sleep" title={`静置 ${formatAutoEnterDelay(zenSession.prefs.autoEnterDelaySec)} 自动全屏，可在底部「更多」中调整`}>
              <Moon size={12} aria-hidden="true" />
              <span>静置 {formatAutoEnterDelay(zenSession.prefs.autoEnterDelaySec)} 自动全屏</span>
            </span>
          )}
          {isZen && ((inTour && fullscreenState === 'simulated') || fullscreenState === 'window') && (
            <span className="ag-fullscreen-note" role="status">
              {fullscreenState === 'simulated' ? '演示环境 · 模拟全屏' : '未获得系统全屏 · 已铺满当前窗口'}
            </span>
          )}
          <div className={`ag-guard-pill ${curfewNow || emergencyActive ? 'is-warm' : ''}`}>
            <i className="ag-dot" aria-hidden="true" />
            <span>{guardStatusText}</span>
          </div>
        </div>
        <div className="afterglow-top-tools">
          <div className="ag-window-tools">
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
        {roundName || !isZen ? (
          <section className="round-plan" aria-label="本轮目标">
            <div className="round-heading">
              <strong><Target size={14}/>{members.length ? '本轮目标 · ' + members.length : roundPrompt ? '目标已清空 · 已暂停' : '自由专注'}</strong>
              {roundPrompt && <>
              <button ref={requestButton} disabled={busyRound || !!reply} aria-label="申请提前结束本轮" onClick={async e => {
                const button = e.currentTarget;
                setBusyRound(true);
                try {
                  const message = await requestEarlyEnd();
                  if (requestButton.current === button) setReply(message);
                } catch (err) {
                  if (requestButton.current === button) setReply(err instanceof Error ? err.message : '申请失败');
                } finally { setBusyRound(false); }
              }} data-tool="command">申请提前结束</button>
              {reply && <small role="status">{reply}</small>}
              </>}
              {members.length < 32 && (available.length ?
                <label><Plus size={14}/>{members.length || roundPrompt ? '添加目标' : '选择目标'}
                  <select aria-label="添加其他目标" value="" disabled={busyRound} onChange={e => {
                    const task = available.find(t => t.id === e.target.value);
                    if (task) void change(task, 'add');
                  }} data-tool="settings">
                    <option disabled value="" data-tool="command">从今日待办中选择</option>
                    {available.map(t => <option key={t.id} value={t.id} data-tool="command">{t.name}</option>)}
                  </select>
                </label> : !members.length && !isZen && <button onClick={() => {
                  requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('.task-add-row textarea')?.focus());
                }} data-tool="command"><Plus size={14}/>新建目标</button>)}
            </div>
            {!!members.length && <div className="round-list">
              {members.map(task => <div key={task.id} className="round-row">
                <span title={task.name}>{task.name}</span>
                {roundName && <button className="round-done" disabled={busyRound}
                  aria-label={'完成目标 ' + task.name} onClick={() => void change(task,'complete')} data-tool="command"><Check size={14}/>完成</button>}
                <button aria-label={'移出本轮 ' + task.name} title="移出本轮，保留待办"
                  disabled={busyRound} onClick={() => void change(task,'remove')} data-tool="command">移出本轮</button>
              </div>)}
            </div>}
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
        ) : editingIntention ? (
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
          <button
            type="button"
            className="ag-task-btn"
            aria-haspopup="dialog"
            aria-expanded={zenGoalPickerOpen}
            onClick={() => {
              setDurationPanelOpen(false);
              setSoundExpanded(false);
              setLayersOpen(false);
              setIntentionDraft('');
              setZenGoalPickerOpen((open) => !open);
            }}
            title="切换或新建专注目标" data-tool="command"
          >
            <Target size={14} />
            <span>{members.length ? `${selectedName}${members.length > 1 ? ` · 共 ${members.length} 项` : ''}` : selectedName}</span>
          </button>
        )}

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
                    setLayersOpen(false);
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
            title={isAudioPlaying ? '点击静音' : '开启海浪白噪'} data-tool="command"
          >
            {isAudioPlaying ? <Volume2 size={15} /> : <Waves size={15} />}
            <span>{activePresetLabel}</span>
            <em className="ag-eq" aria-hidden="true">
              {EQ_HEIGHTS.map((h, i) => (
                <i key={i} style={{ height: h }} />
              ))}
            </em>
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
              setLayersOpen(false);
              setSoundExpanded((v) => !v);
            }} data-tool="command"
          >
            <Sliders size={14} />
          </button>
        </div>

        <div className="ag-view-tools">
          {isZen && pure && (
            <button
              type="button"
              className={`ag-tool-btn ${layersOpen ? 'is-open' : ''}`}
              data-tour="zen-layers-btn"
              aria-haspopup="dialog"
              aria-expanded={layersOpen}
              onClick={() => {
                setDurationPanelOpen(false);
                setSoundExpanded(false);
                setZenSettingsOpen(false);
                setLayersOpen((open) => !open);
              }}
              title="选择纯净模式显示内容"
              aria-label="选择纯净模式显示内容" data-tool="command"
            >
              <SlidersHorizontal size={16} />
            </button>
          )}
          {!isZen && (
            <button
              type="button"
              className={`ag-tool-btn ${cardPure ? 'is-active' : ''}`}
              data-tour="card-pure-btn"
              aria-pressed={cardPure}
              onClick={() => {
                if (cardPure) exitCardPure();
                else setCardPure(true);
              }}
              title={cardPure ? '退出纯享' : '纯享模式：隐藏卡片控件'}
              aria-label={cardPure ? '退出纯享模式' : '进入纯享模式'} data-tool="command"
            >
              {cardPure ? <Eye size={16} /> : <EyeOff size={16} />}<span>{cardPure ? '退出纯享' : '纯享'}</span>
            </button>
          )}
          {isZen && (
            <button
              type="button"
              className={`ag-tool-btn ${pure ? 'is-active' : ''}`}
              data-tour="zen-pure-btn"
              aria-pressed={pure}
              onClick={() => (pure ? exitPureMode() : enterPureMode())}
              title={pure ? '退出纯净模式' : '纯净模式：清空界面，只留壁纸'}
              aria-label={pure ? '退出纯净模式' : '进入纯净模式'} data-tool="command"
            >
              {pure ? <Eye size={16} /> : <EyeOff size={16} />}<span>{pure ? '退出纯净' : '纯净'}</span>
            </button>
          )}
          <button type="button" className="ag-tool-btn" title="更多专注选项" aria-label="更多专注选项"
            popoverTarget={toolsId + (isZen ? '-zen' : '-card')} data-tool="command">
            <Ellipsis size={18} /><span>更多</span>
          </button>
          <div className="ag-more-panel" popover="auto" id={toolsId + (isZen ? '-zen' : '-card')}
            onBeforeToggle={event => {
              if (event.newState !== 'open') return;
              const panel = event.currentTarget;
              const rect = panel.previousElementSibling!.getBoundingClientRect();
              panel.style.bottom = Math.max(8, window.innerHeight - rect.top + 8) + 'px';
              panel.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - 196)) + 'px';
            }}
            onClickCapture={event => {
              if (event.currentTarget.contains(event.target as Node) && (event.target as Element).closest('button')) {
                event.currentTarget.hidePopover();
              }
            }}>
            <SkinPicker
              status={skinStatus}
              skin={skin}
              pack={themePack}
              onSelect={selectSkin}
              onRefreshPack={refreshThemePack}
            />
            {isZen && (
              <button
                type="button"
                className={`ag-more-item ${zenDnd ? 'is-active' : ''}`}
                data-tour="zen-dnd-btn"
                aria-pressed={zenDnd}
                onClick={() => {
                  const next = !zenDnd;
                  zenSession.toggleZenDnd();
                  showPureHint(next ? '已开启勿扰 · 全屏期间屏蔽通知与弹窗' : '已关闭勿扰 · 恢复通知提醒');
                }}
                title={zenDnd ? '勿扰已开启：点击恢复通知提醒' : '开启勿扰：全屏期间屏蔽通知与弹窗'}
                aria-label={zenDnd ? '关闭全屏勿扰' : '开启全屏勿扰'} data-tool="command"
              >
                {zenDnd ? <BellOff size={16} /> : <Bell size={16} />}
                {zenDnd ? '关闭全屏勿扰' : '开启全屏勿扰'}
              </button>
            )}
            <button
              type="button"
              className={`ag-more-item ${zenSettingsOpen ? 'is-open' : ''}`}
              data-tour="zen-settings-btn"
              aria-haspopup="dialog"
              aria-expanded={zenSettingsOpen}
              onClick={() => {
                setDurationPanelOpen(false);
                setSoundExpanded(false);
                setLayersOpen(false);
                setZenGoalPickerOpen(false);
                setZenSettingsOpen((open) => !open);
              }}
              title={
                zenSession.prefs.autoEnter
                  ? `全屏专注设置（专注静置 ${formatAutoEnterDelay(zenSession.prefs.autoEnterDelaySec)} 自动休眠）`
                  : '全屏专注设置（锁定 / 勿扰 / 自动休眠）'
              }
              aria-label="全屏专注设置" data-tool="command"
            >
              <Moon size={16} />全屏专注设置
            </button>
          </div>
        </div>
      </div>

      {/* Floating Overlays (absolute-positioned so stage never stretches or distorts!) */}
      {(showDurationPopover || soundExpanded || layersOpen || zenSettingsOpen || (isZen && !roundName && zenGoalPickerOpen)) && (
        <div
          className="ag-popover-scrim"
          aria-hidden="true"
          onClick={() => {
            setDurationPanelOpen(false);
            setSoundExpanded(false);
            setLayersOpen(false);
            setZenSettingsOpen(false);
            setZenGoalPickerOpen(false);
          }} data-tool="command"
        />
      )}

      {zenSettingsOpen && (
        <ZenSettingsPopover
          prefs={zenSession.prefs}
          isZen={isZen}
          onUpdate={zenSession.updatePrefs}
          onTriggerDemoSleep={zenSession.triggerAutoEnterNow}
          onClose={() => setZenSettingsOpen(false)}
        />
      )}

      {isZen && !roundName && zenGoalPickerOpen && (
        <div
          ref={modalFocus}
          className="ag-glass-popover ag-floating-center ag-zen-goals-popover"
          role="dialog"
          aria-modal="true"
          aria-label="切换或新建专注目标"
        >
          <div className="ag-popover-head">
            <strong>本轮专注目标</strong>
            <button
              type="button"
              className="ag-popover-close"
              aria-label="关闭"
              onClick={() => setZenGoalPickerOpen(false)} data-tool="command"
            >
              <X size={14} />
            </button>
          </div>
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
          <div className="ag-zen-goal-list">
            {members.map((t) => (
              <button
                key={t.id}
                type="button"
                className="ag-zen-goal-item is-selected"
                disabled={busyRound}
                aria-pressed="true"
                onClick={() => void change(t, 'remove')} data-tool="command"
              >
                <Check size={14} />
                <span>{t.name}</span>
              </button>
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
              <p className="ag-layers-note">暂无今日待办，可在上方快速新建。</p>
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

      {isZen && pure && layersOpen && (
        <div
          ref={modalFocus}
          className="ag-glass-popover ag-floating-center ag-layers-popover"
          role="dialog"
          aria-modal="true"
          aria-label="纯净模式显示内容"
        >
          <div className="ag-popover-head">
            <strong>纯净模式显示内容</strong>
            <button
              type="button"
              className="ag-popover-close"
              data-tour="zen-layers-close"
              aria-label="关闭"
              onClick={() => setLayersOpen(false)} data-tool="command"
            >
              <X size={14} />
            </button>
          </div>
          <p className="ag-layers-note">控件隐藏时只显示勾选的部分，点击空白处可在纯净与显示控件间切换。</p>
          {ZEN_LAYER_META.map((item) => (
            <div key={item.id} className="ag-auto-toggle">
              <div>
                <strong>{item.label}</strong>
                <small id={`${descriptionId}-${item.id}`}>{item.detail}</small>
              </div>
              <input
                type="checkbox"
                className="ag-switch-input"
                checked={zenLayers[item.id]}
                aria-label={item.label} aria-describedby={`${descriptionId}-${item.id}`}
                onChange={() => toggleZenLayer(item.id)} data-tool="settings"
              />
            </div>
          ))}
        </div>
      )}

      {soundExpanded && (
        <div
          ref={modalFocus}
          className="ag-glass-popover ag-floating-bottom ag-sound-popover"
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
            <span style={{ fontSize: 12, opacity: 0.8 }}>主音量</span>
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

      {!isZen && cardPure && pureHint && (
        <div className="ag-pure-hint" role="status">{pureHint}</div>
      )}
    </div>
  );

  return (
    <div className="today-page" data-guided={inTour || undefined}>
      {zen && createPortal(
        <div className="zen-backdrop is-afterglow" ref={modalFocus} role="dialog" aria-modal="true" aria-label="沉浸专注模式">
          {renderAfterglowStage(true)}
          {pureHint && (
            <div className="ag-pure-hint" role="status">{pureHint}</div>
          )}
        </div>,
        document.body,
      )}

      <div className="sanctuary-grid" inert={zen} aria-hidden={zen || undefined}>
        <div className="today-left">
          <div className="schedule-host" ref={setScheduleHost}/>
          {!zen && renderAfterglowStage(false)}
        </div>

        <div className="sanctuary-right">
          {/* Today's Focus Tasks */}
            <h2 className="today-heading">
              <CheckCircle2 size={16}/>今日目标
                {unreadCount > 0 && <b className="goal-unread-count" aria-label={unreadCount + ' 个未读目标'}>{unreadCount}</b>}
                <small>{goals.calendar.pending.length} 项今日待办</small>
            </h2>
          <section className="card today-planner" data-tour="goals-card">
            <GoalChanges goals={goals} panel={goalPanel} show={showGoalPanel} />
            <GoalBoard goalPeers={goalPeers} goalCredentials={goalCredentials} attachmentPeers={attachmentPeers} onAddTask={onAddTask} available={available} scheduleHost={scheduleHost} goals={goals} locked={!!roundName}
              roundMembers={members} busyRound={busyRound} changeRoundTask={change}
              command={goalCommand}
              onHistory={id=>showGoalPanel({kind:'history',id})}
              onToggle={onToggleTask} onRemove={onDeleteTask}
              trash={!!goals.state?.trash.length && <button onClick={()=>showGoalPanel({kind:'trash'})} data-tool="command">
                <Trash2 size={13}/> 已删除 {goals.state.trash.length}</button>}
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
