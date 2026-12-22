import { selection } from '../engine/goalTree';
import { unreadGoals } from '../engine/goals';
import { inTour } from '../engine/tourFrame';
import { GoalBoard } from './GoalBoard';

import { useEffect, useRef, useState } from 'react';
import { hasMinimizeAction, triggerMinimizeAction } from '../engine/devDesktopBridge';
import {
  Check,
  CheckCircle2,
  NotebookPen,
  ChartNoAxesColumn,
  Maximize2,
  MessageSquare,
  Minimize2,
  Minus,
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
  GroupGrant,
  PolicyConfig,
  SoundChannelId,
  UsageSummaryModel,
} from '../types';
import { groupBudget, formatAppLabel, isCurfewActiveAt, isWindowCovering, parseClockMinutes } from '../engine/policy';
import { SOUND_CHANNELS, SOUNDSCAPE_PRESETS, soundscapeEngine } from '../engine/audio';
import { CountdownClock } from './CountdownClock';
import { AfterglowCanvas } from './AfterglowCanvas';
import { modalFocus } from './modalFocus';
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
import type { useGoals } from '../engine/useGoals';
import { tourLive } from '../engine/tourLive';

interface TodayViewProps {
  config: PolicyConfig;
  runtime: DesktopRuntimeStatus;
  activeGrant: GroupGrant | null;
  policyDigest?: string;
  nowMs?: number;
  usageSummary?: UsageSummaryModel;
  emergency: EmergencyState;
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
  onUpdateTimerDurations: (next: TimerDurations) => void;
  onDemoAdvance?: () => void;
  onSetDeadline: (at: number) => void;
  onSkipTimerPhase: () => void;
  actOnTimer: (action: TimerAction) => void;
  onToggleTask: (id: string) => void;
  onAddTask: (name: string, plan: 'none' | number, planEnd?: number) => Promise<boolean>;
  onDeleteTask: (id: string) => void;
  onGoRules: () => void;
  onAskGroupTime: (groupLabel: string, apps: string[]) => void;
  onReportTaskDone?: (item: string) => void | Promise<void>;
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
  activeGrant,
  policyDigest,
  nowMs,
  usageSummary,
  emergency,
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
  onUpdateTimerDurations,
  onDemoAdvance,
  onSetDeadline,
  onSkipTimerPhase,
  actOnTimer,
  onToggleTask,
  onAddTask,
  onDeleteTask,
  onGoRules,
  onAskGroupTime,
  onReportTaskDone,
}: TodayViewProps) {
  const unreadCount = unreadGoals(goals.state).length;
  const [busyRound, setBusyRound] = useState(false);
  const [reply, setReply] = useState('');
  const requestButton = useRef<HTMLButtonElement>(null);
  const members = roundName ? roundTasks : goals.state ? selection(goals.state).chosen : [];
  const available = tasks.filter(t => !t.done && !t.backlog && !members.some(m => m.id === t.id));
  useEffect(() => { if (!roundPrompt) setReply(''); }, [roundPrompt]);
  async function change(task: FocusTask, action: 'add' | 'complete' | 'remove') {
    setBusyRound(true);
    try {
      if (roundName) await changeRound(task, action);
      else await goals.dispatch({type:'tree', op:'pick', id:task.id});
      if (action === 'add') { closeRoundPrompt(); }
    } finally { setBusyRound(false); }
  }
  const [zen, setZen] = useState(false);
  const [scheduleHost,setScheduleHost]=useState<HTMLDivElement|null>(null);
  const [panel, setPanel] = useState<'goals'|'notes'|'quota'>('goals');
  const [timing, setTiming] = useState('');
  const [date, setDate] = useState('');
  const [from, setFrom] = useState('');
  const [until, setUntil] = useState('');
  const rangeValid = timing === 'none' || (timing === 'timed' && !!date && !!from && until > from);
  const [newTaskText, setNewTaskText] = useState('');
  useEffect(() => tourLive.subscribe((next) => {
    if (next === 'goals-demo') {
      setTiming('none');
      setNewTaskText((prev) => prev || '整理本周项目复盘');
    }
  }), []);
  // Afterglow inline popovers (duration settings, quick intention edit, sound mixer)
  const [pendingSwitch, setPendingSwitch] = useState<FocusStyle | 'reset' | null>(null);
  const [durationPanelOpen, setDurationPanelOpen] = useState(false);
  const [editingIntention, setEditingIntention] = useState(false);
  const [intentionDraft, setIntentionDraft] = useState('');
  const intentionInputRef = useRef<HTMLInputElement>(null);

  // Soundscape state hydrated from singleton engine
  const [soundExpanded, setSoundExpanded] = useState(false);
  const [mix, setMix] = useState<Record<SoundChannelId, number>>(() => soundscapeEngine.getState().levels);
  const [masterVol, setMasterVol] = useState(() => soundscapeEngine.getState().masterVolume);
  const [activePreset, setActivePreset] = useState<string>(() => soundscapeEngine.getState().activePreset);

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
    ? expiredDraft ? '时间已过，点数字重新选择'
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

  useEffect(() => {
    setPendingSwitch(null);
    setDurationPanelOpen(false);
  }, [style, timerMode, timerActive]);

  useEffect(() => {
    if (!pendingSwitch) return;
    const id = window.setTimeout(() => setPendingSwitch(null), 6000);
    return () => window.clearTimeout(id);
  }, [pendingSwitch]);

  useEffect(() => {
    if (!zen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('.modal-backdrop, .drawer-backdrop')) {
        if (durationPanelOpen) {
          setDurationPanelOpen(false);
        } else if (soundExpanded) {
          setSoundExpanded(false);
        } else if (editingIntention) {
          setEditingIntention(false);
        } else {
          setZen(false);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [zen, durationPanelOpen, soundExpanded, editingIntention]);

  useEffect(() => {
    if (editingIntention) {
      requestAnimationFrame(() => intentionInputRef.current?.focus());
    }
  }, [editingIntention]);

  const isAudioPlaying = Object.values(mix).some((v) => v > 0);

  const handleChannelChange = (id: SoundChannelId, val: number) => {
    setActivePreset('custom');
    soundscapeEngine.setActivePreset('custom');
    setMix((prev) => ({ ...prev, [id]: val }));
    soundscapeEngine.setChannelLevel(id, val);
  };

  const handleApplyPreset = (presetId: string) => {
    const preset = SOUNDSCAPE_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    setActivePreset(presetId);
    setMix({ ...preset.mix });
    soundscapeEngine.applyMix(preset.mix, presetId);
  };

  const handleQuickSoundToggle = () => {
    if (isAudioPlaying) {
      handleApplyPreset('silent');
    } else {
      handleApplyPreset('coast');
    }
  };

  const handleMasterVol = (val: number) => {
    setMasterVol(val);
    soundscapeEngine.setMasterVolume(val);
  };

  const requestTimerAction = (action: FocusStyle | 'reset') => {
    if (action === style) return;
    setDurationPanelOpen(false);
    if (timerActive) {
      setPendingSwitch(action);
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

  const renderAfterglowStage = (isZen = false) => (
    <div className={`afterglow-stage ${isZen ? 'is-zen' : 'card'}`} data-tour={!isZen ? 'timer-stage' : undefined}>
      <AfterglowCanvas />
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

        <div className="afterglow-top-tools">
          {hasMinimizeAction() && !isZen && (
            <button
              type="button"
              className="ag-tool-btn"
              data-tour="minimize-btn"
              onClick={() => triggerMinimizeAction()}
              title="最小化到悬浮球"
              aria-label="最小化到悬浮球"
            >
              <Minus size={16} />
            </button>
          )}
          <button
            type="button"
            className="ag-tool-btn"
            data-tour={isZen ? 'zen-exit-btn' : 'zen-btn'}
            onClick={() => setZen((z) => !z)}
            title={isZen ? '退出沉浸 (Esc)' : '沉浸全屏'}
            aria-label={isZen ? '退出沉浸模式' : '进入沉浸模式'}
          >
            {isZen ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
          </button>
        </div>
      </div>

      {/* Centerpiece Countdown (Afterglow Layout) */}
      <div className="afterglow-center">
        {pendingSwitch ? (
          <div className="ag-confirm-pill" role="group" aria-label="确认结束当前计时">
            <span>
              {pendingSwitch === 'reset'
                ? '重置当前计时？'
                : `放弃本段并切换到${FOCUS_STYLES[pendingSwitch]}？`}
            </span>
            <button
              type="button"
              className="ag-confirm-btn"
              aria-label="取消"
              onClick={() => setPendingSwitch(null)}
            >
              <X size={14} />
            </button>
            <button
              type="button"
              className="ag-confirm-btn is-yes"
              aria-label="确认"
              onClick={() => {
                actOnTimer(pendingSwitch);
                setPendingSwitch(null);
              }}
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
                onClick={() => requestTimerAction(kind)}>
                {FOCUS_STYLES[kind]}
              </button>
            ))}
          </div>
        )}

        <CountdownClock key={style + timerMode + (timerActive ? '-active' : '')}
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

        {timerActive && !countUp && <div className="ag-progress-track" aria-hidden="true">
          <div className="ag-progress-fill" style={{ width: `${progress * 100}%` }} />
        </div>}

              {/* Focus Intention / Active Task */}
        {roundName || !isZen ? (
          <section className="round-plan" aria-label="本轮目标">
            <div className="round-heading">
              <strong><Target size={14}/>{members.length ? '本轮目标 · ' + members.length : roundPrompt ? '本轮目标已清空' : '自由专注'}</strong>
              {roundPrompt && <button onClick={closeRoundPrompt}>继续自由专注</button>}
              {roundPrompt && <>
              <button ref={requestButton} disabled={busyRound || !!reply} aria-label="申请提前结束本轮" onClick={async e => {
                const button = e.currentTarget;
                setBusyRound(true);
                try {
                  const message = await requestEarlyEnd();
                  if (requestButton.current === button) setReply(message);
                } catch (err) {
                  if (requestButton.current === button) setReply(err instanceof Error ? err.message : '申请失败，计时继续');
                } finally { setBusyRound(false); }
              }}>申请提前结束</button>
              {reply && <small role="status">{reply}</small>}
              </>}
              {members.length < 32 && (available.length ?
                <label><Plus size={14}/>{members.length || roundPrompt ? '添加目标' : '选择目标'}
                  <select aria-label="添加其他目标" value="" disabled={busyRound} onChange={e => {
                    const task = available.find(t => t.id === e.target.value);
                    if (task) void change(task, 'add');
                  }}>
                    <option disabled value="">从今日待办中选择</option>
                    {available.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
                  </select>
                </label> : !members.length && !isZen && <button onClick={() => {
                  setPanel('goals');
                  requestAnimationFrame(() => document.querySelector<HTMLInputElement>('.task-add-row input')?.focus());
                }}><Plus size={14}/>新建目标</button>)}
            </div>
            {!!members.length && <div className="round-list">
              {members.map(task => <div key={task.id} className="round-row">
                <span title={task.name}>{task.name}</span>
                {roundName && <button className="round-done" disabled={busyRound}
                  aria-label={'完成目标 ' + task.name} onClick={() => void change(task,'complete')}><Check size={14}/>完成</button>}
                <button aria-label={'移出本轮 ' + task.name} title="移出本轮，保留待办"
                  disabled={busyRound} onClick={() => void change(task,'remove')}>移出本轮</button>
              </div>)}
            </div>}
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
              }}
            />
            <button type="submit" className="ag-confirm-btn is-yes" aria-label="确认无时间目标" title="添加无时间目标">
              <Check size={14} />
            </button>
            <button
              type="button"
              className="ag-confirm-btn"
              aria-label="取消"
              onClick={() => setEditingIntention(false)}
            >
              <X size={14} />
            </button>
          </form>
        ) : (
          <button
            type="button"
            className="ag-task-btn"
            onClick={() => {
              setIntentionDraft('');
              setEditingIntention(true);
            }}
            title="点击设置新的专注目标"
          >
            <Plus size={15} />
            <span>{selectedName}</span>
          </button>
        )}

        {/* Primary Warm Peach-Gold CTA + Reset / Duration Tool */}
        <div className="ag-actions" data-tour={!isZen ? 'timer-actions' : undefined}>
          <button
            type="button"
            className="ag-primary-btn"
            disabled={expiredDraft}
            data-tour={!isZen ? 'timer-primary-btn' : undefined}
            onClick={() => {
              setDurationPanelOpen(false);
              actOnTimer(timerRunning ? 'pause' : 'start');
            }}
          >
            {timerRunning ? <Pause size={18} /> : <Play size={18} />}
            <span>
              {timerActive ? timerVerb(timer, timerDurations) : timerMode !== 'focus' ? '开始休息' : countUp ? '开始计时' : '开始专注'}
            </span>
          </button>

          {customFocus && timerActive ? (
            <button type="button" className="ag-finish" data-tour={!isZen ? 'timer-finish' : undefined}
              aria-label="结束专注" onClick={() => { setPendingSwitch(null); actOnTimer('finish'); }}>
              <Check size={16} />结束
            </button>
          ) : timerActive ? (
            <>
              <button type="button" className="ag-circle-tool" title="重置本段" aria-label="重置本段"
                onClick={() => requestTimerAction('reset')}>
                <RotateCcw size={18} />
              </button>
              <button type="button" className="ag-circle-tool" aria-label="跳过本段"
                title={timerMode === 'focus' ? '跳过本轮，不计入完成轮数' : '跳过休息回到专注'}
                onClick={() => { setPendingSwitch(null); onSkipTimerPhase(); }}>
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
                  setDurationPanelOpen((v) => !v);
                }}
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
                  onClick={onSkipTimerPhase}
                >
                  <SkipForward size={18} />
                </button>
              )}
            </>
          )}
        </div>
        {onDemoAdvance && timerRunning && (countUp || timerSecondsLeft > 3) && (
          <button type="button" className="ag-demo-advance" data-tour="timer-demo-advance" onClick={onDemoAdvance}>
            <SkipForward size={13} />{countUp ? '演示快进 25 分钟' : '演示剩余 3 秒'}
          </button>
        )}
      </div>

      {/* Bottom Atmospheric Footer (Soundscape Equalizer + Live Guard Status) */}
      <div className="afterglow-footer">
        <div className="ag-sound-wrap" data-tour={!isZen ? 'soundscape' : undefined}>
          <button
            type="button"
            className={`ag-footer-pill ${isAudioPlaying ? 'playing' : ''}`}
            data-tour={!isZen ? 'soundscape-toggle' : undefined}
            onClick={handleQuickSoundToggle}
            title={isAudioPlaying ? '点击静音' : '开启海浪白噪'}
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
              setSoundExpanded((v) => !v);
            }}
          >
            <Sliders size={14} />
          </button>
        </div>

        <div className={`ag-guard-pill ${curfewNow || emergencyActive ? 'is-warm' : ''}`}>
          <i className="ag-dot" aria-hidden="true" />
          <span>{guardStatusText}</span>
        </div>
      </div>

      {/* Floating Overlays (absolute-positioned so stage never stretches or distorts!) */}
      {(showDurationPopover || soundExpanded) && (
        <div
          className="ag-popover-scrim"
          aria-hidden="true"
          onClick={() => {
            setDurationPanelOpen(false);
            setSoundExpanded(false);
          }}
        />
      )}

      {showDurationPopover && (
        <div className="ag-glass-popover ag-floating-center ag-duration-popover" role="dialog" aria-label="计时时长与循环设置">
          <div className="ag-popover-head">
            <strong>节律与时长</strong>
            <button
              type="button"
              className="ag-popover-close"
              data-tour="timer-duration-close"
              aria-label="关闭"
              onClick={() => setDurationPanelOpen(false)}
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
                  onClick={() => updateDurationField(p.d)}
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
                  onClick={() => { actOnTimer(mode); setDurationPanelOpen(false); }}>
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
                      onClick={() => updateDurationField({ [item.key]: Math.max(item.min, val - item.step) })}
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
                      onChange={(e) => updateDurationField({ [item.key]: Number(e.target.value) })}
                    />
                    <button
                      type="button"
                      className="ag-step-btn"
                      title={`增加 ${stepText}`}
                      aria-label={`增加${item.label}`}
                      disabled={val >= item.max}
                      onClick={() => updateDurationField({ [item.key]: Math.min(item.max, val + item.step) })}
                    >
                      +
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          <label className="ag-auto-toggle">
            <div>
              <strong>自动衔接下一段</strong>
              <small>本段结束后自动开始下一段（专注 ↔ 短休/长休）</small>
            </div>
            <input
              type="checkbox"
              className="ag-switch-input"
              checked={timerDurations.autoStartNext}
              onChange={(e) => updateDurationField({ autoStartNext: e.target.checked })}
            />
          </label>
        </div>
      )}

      {soundExpanded && (
        <div className="ag-glass-popover ag-floating-bottom ag-sound-popover" role="dialog" aria-label="环境白噪调节">
          <div className="ag-popover-head">
            <strong>环境白噪</strong>
            <div className="ag-quick-presets">
              {SOUNDSCAPE_PRESETS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className={`ag-mini-chip ${activePreset === p.id ? 'is-active' : ''}`}
                  onClick={() => handleApplyPreset(p.id)}
                >
                  {p.label}
                </button>
              ))}
              <button
                type="button"
                className="ag-popover-close"
                data-tour="sound-popover-close"
                aria-label="关闭"
                onClick={() => setSoundExpanded(false)}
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
                  onChange={(e) => handleChannelChange(ch.id, Number(e.target.value))}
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
              onChange={(e) => handleMasterVol(Number(e.target.value))}
            />
            <span className="mono" style={{ fontSize: 11.5, width: 34, textAlign: 'right', opacity: 0.85 }}>
              {masterVol}%
            </span>
          </div>
        </div>
      )}
    </div>
  );

  return (
    <div className="today-page" data-guided={inTour || undefined}>
      {zen && (
        <div className="zen-backdrop is-afterglow" ref={modalFocus} role="dialog" aria-modal="true" aria-label="沉浸专注模式">
          {renderAfterglowStage(true)}
        </div>
      )}

      <div className="sanctuary-grid">
        <div className="today-left">
          <div className="schedule-host" ref={setScheduleHost}/>
          {renderAfterglowStage(false)}
        </div>

        <div className="sanctuary-right">
          {/* Today's Focus Tasks */}
            <div className="today-tabs" role="group" aria-label="今日专注视图">
              <button aria-pressed={panel==='goals'} onClick={()=>setPanel('goals')}><CheckCircle2 size={16}/>今日目标
                {unreadCount > 0 && <b className="goal-unread-count" aria-label={unreadCount + ' 个未读目标'}>{unreadCount}</b>}
                {tasks.some(t=>!t.backlog)&&<small>{tasks.filter(t=>!t.backlog&&t.done).length}/{tasks.filter(t=>!t.backlog).length}</small>}
              </button>
              <button aria-pressed={panel==='notes'} onClick={()=>setPanel('notes')}><NotebookPen size={15}/>专注记录</button>
              <button aria-pressed={panel==='quota'} onClick={()=>setPanel('quota')}><ChartNoAxesColumn size={15}/>应用额度</button>
            </div>
          <section className="card today-planner" data-tour="goals-card">
            <div className="today-goals" hidden={panel!=='goals'}>
            <GoalChanges goals={goals} panel={goalPanel} show={showGoalPanel} />
            <form
              className="task-add-row"
              data-tour="goals-input"
              onSubmit={(e) => {
                e.preventDefault();
                if (!newTaskText.trim() || !rangeValid) return;
                const draft = newTaskText;
                const instant = (time: string) => +new Date(date + 'T' + time);
                void onAddTask(draft.trim(), timing === 'none' ? 'none' : instant(from),
                  timing === 'none' ? undefined : instant(until)).then(ok => {
                  if (ok) { setTiming(''); setDate(''); setFrom(''); setUntil(''); }
                  if (ok) setNewTaskText(current => current === draft ? '' : current);
                });
              }}
            >
              <input
                className="text-input"
                aria-label="新增今日小目标"
                placeholder="写下一件今天想推进的事…"
                value={newTaskText}
                onChange={(e) => setNewTaskText(e.target.value)}
                maxLength={500}
              />
              <select className="goal-time-choice" aria-label="目标时间" value={timing} required onChange={e => setTiming(e.target.value)}>
                <option value="" disabled>选择时间</option>
                <option value="none">无时间</option>
                <option value="timed">有时间</option>
              </select>
              <button type="submit" className="btn btn-primary" data-tour="goal-submit-btn" disabled={!newTaskText.trim() || !rangeValid}>
                <Plus size={15} />
                添加
              </button>
              {timing === 'timed' && <div className="goal-time-range">
                <input type="date" aria-label="目标日期" required value={date} onChange={e => setDate(e.target.value)} />
                <input type="time" aria-label="开始时间" required value={from} onChange={e => setFrom(e.target.value)} />
                <span>至</span>
                <input type="time" aria-label="结束时间" required value={until} onChange={e => setUntil(e.target.value)} />
                {from && until && until <= from && <small role="alert">结束时间须晚于开始时间</small>}
              </div>}
            </form>

            </div>
            <GoalBoard scheduleHost={scheduleHost} goals={goals} locked={!!roundName}
              roundMembers={members} busyRound={busyRound} changeRoundTask={change} panel={panel}
              onHistory={id=>showGoalPanel({kind:'history',id})}
              onToggle={onToggleTask} onRemove={onDeleteTask}
              trash={!!goals.state?.trash.length && <button onClick={()=>showGoalPanel({kind:'trash'})}>
                <Trash2 size={13}/> 已删除 {goals.state.trash.length}</button>}
              />
          {panel==='notes' && goals.error && <p role="alert" className="goal-danger">{goals.error}</p>}
          <div className="today-quota" data-tour="quota-card" hidden={panel!=='quota'}>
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
                    <button type="button" className="btn btn-sm" onClick={onGoRules}>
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
                          onClick={() => onAskGroupTime(group.label, group.apps)}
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
          </section>
        </div>
      </div>
    </div>
  );
}
