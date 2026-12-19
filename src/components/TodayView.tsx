import { useEffect, useState } from 'react';
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  ChartNoAxesColumn,
  Maximize2,
  MessageSquare,
  Minimize2,
  Pause,
  Play,
  Plus,
  RotateCcw,
  Scissors,
  Sliders,
  Trash2,
  Volume2,
  VolumeX,
  Waves,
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
import { UsageCard } from './UsageCard';

interface TodayViewProps {
  config: PolicyConfig;
  runtime: DesktopRuntimeStatus;
  activeGrant: GroupGrant | null;
  policyDigest?: string;
  nowMs?: number;
  usageSummary?: UsageSummaryModel;
  emergency: EmergencyState;
  tasks: FocusTask[];
  selectedTaskId: string | null;
  todayFocusMinutes: number;
  todayRounds: number;
  blockedAttemptsToday: number;
  streakDays: number;
  timerMode: TimerMode;
  timerRunning: boolean;
  timerSecondsLeft: number;
  onSwitchTimerMode: (next: TimerMode) => void;
  onToggleTimer: () => void;
  onResetTimer: () => void;
  onSelectTask: (id: string) => void;
  onToggleTask: (id: string) => void;
  onAddTask: (name: string, parentId?: string) => void;
  onDeleteTask: (id: string) => void;
  onGoRules: () => void;
  onAskGroupTime: (groupLabel: string, apps: string[]) => void;
  onReportTaskDone?: (item: string) => void | Promise<void>;
}

export type TimerMode = 'focus' | 'short' | 'long';

export const TIMER_MODE_META: Record<TimerMode, { label: string; minutes: number; phase: string }> = {
  focus: { label: '深度专注', minutes: 25, phase: 'DEEP FOCUS' },
  short: { label: '短休片刻', minutes: 5, phase: 'SHORT BREAK' },
  long: { label: '长休复原', minutes: 15, phase: 'LONG REST' },
};

export function computeNextCurfewHint(config: PolicyConfig, now = new Date()): string {
  const min = now.getHours() * 60 + now.getMinutes();
  const dow = now.getDay();
  if (isCurfewActiveAt(config.curfew, min, dow)) {
    return `夜间休息时段中 · ${config.curfew.end} 恢复`;
  }
  if (!config.curfew.enabled) {
    return '日间自由专注节奏';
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
  selectedTaskId,
  todayFocusMinutes,
  todayRounds,
  blockedAttemptsToday,
  streakDays,
  timerMode,
  timerRunning,
  timerSecondsLeft,
  onSwitchTimerMode,
  onToggleTimer,
  onResetTimer,
  onSelectTask,
  onToggleTask,
  onAddTask,
  onDeleteTask,
  onGoRules,
  onAskGroupTime,
  onReportTaskDone,
}: TodayViewProps) {
  const [zen, setZen] = useState(false);
  const [newTaskText, setNewTaskText] = useState('');
  const [breakingTaskId, setBreakingTaskId] = useState<string | null>(null);
  const [microStepText, setMicroStepText] = useState('');

  // Soundscape compact state hydrated from singleton engine so tab switches stay in sync
  const [soundExpanded, setSoundExpanded] = useState(false);
  const [mix, setMix] = useState<Record<SoundChannelId, number>>(() => soundscapeEngine.getState().levels);
  const [masterVol, setMasterVol] = useState(() => soundscapeEngine.getState().masterVolume);
  const [activePreset, setActivePreset] = useState<string>(() => soundscapeEngine.getState().activePreset);

  const totalSeconds = TIMER_MODE_META[timerMode].minutes * 60;
  const progress = Math.max(0, Math.min(1, (totalSeconds - timerSecondsLeft) / totalSeconds));
  const selectedTask = tasks.find((t) => t.id === selectedTaskId) ?? tasks.find((t) => !t.done) ?? null;

  useEffect(() => {
    if (!zen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setZen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [zen]);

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

  const handleMasterVol = (val: number) => {
    setMasterVol(val);
    soundscapeEngine.setMasterVolume(val);
  };

  const formattedClock = `${String(Math.floor(timerSecondsLeft / 60)).padStart(2, '0')}:${String(
    timerSecondsLeft % 60,
  ).padStart(2, '0')}`;

  const radius = 114;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - progress);
  const ticks = Array.from({ length: 60 }, (_, i) => i);

  const effectiveNowMs = nowMs ?? Date.now();
  const now = new Date(effectiveNowMs);
  const minuteNow = now.getHours() * 60 + now.getMinutes();
  const curfewNow = isCurfewActiveAt(config.curfew, minuteNow, now.getDay());
  const emergencyActive =
    emergency.releaseEndsAt > effectiveNowMs &&
    (emergency.phase === 'approved' || emergency.phase === 'auto_released');

  const renderChronometer = (compactZen = false) => (
    <div className={compactZen ? 'zen-timer' : 'card chronometer-card'}>
      <div className="timer-face">
        <div className="mode-tabs" role="tablist" aria-label="计时模式">
          {(Object.keys(TIMER_MODE_META) as TimerMode[]).map((m) => (
            <button
              key={m}
              role="tab"
              aria-selected={timerMode === m}
              className={`mode-tab ${timerMode === m ? 'active' : ''}`}
              onClick={() => onSwitchTimerMode(m)}
            >
              {TIMER_MODE_META[m].label}
            </button>
          ))}
        </div>

        <div className="dial-stage">
          <svg className="dial-svg" viewBox="0 0 264 264" aria-hidden="true">
            {ticks.map((i) => {
              const angle = (i / 60) * 360 - 90;
              const rad = (angle * Math.PI) / 180;
              const major = i % 5 === 0;
              const r1 = major ? 124 : 127;
              const r2 = 131;
              return (
                <line
                  key={i}
                  x1={132 + r1 * Math.cos(rad)}
                  y1={132 + r1 * Math.sin(rad)}
                  x2={132 + r2 * Math.cos(rad)}
                  y2={132 + r2 * Math.sin(rad)}
                  stroke="currentColor"
                  strokeOpacity={major ? 0.28 : 0.11}
                  strokeWidth={major ? 1.5 : 1}
                  strokeLinecap="round"
                />
              );
            })}
            <circle cx="132" cy="132" r={radius} fill="none" stroke="var(--surface-muted)" strokeWidth="6.5" />
            <circle
              cx="132"
              cy="132"
              r={radius}
              fill="none"
              stroke={timerMode === 'focus' ? 'var(--accent)' : 'var(--brass)'}
              strokeWidth="6.5"
              strokeLinecap="round"
              strokeDasharray={circumference}
              strokeDashoffset={dashOffset}
              transform="rotate(-90 132 132)"
              style={{ transition: 'stroke-dashoffset 0.35s ease' }}
            />
          </svg>

          <div className="dial-center">
            <div className="dial-phase">
              {timerRunning ? `${TIMER_MODE_META[timerMode].phase} · LIVE` : TIMER_MODE_META[timerMode].phase}
            </div>
            <div className="dial-clock" role="timer" aria-live="off">
              {formattedClock}
            </div>
            <div className="dial-task-label" title={selectedTask?.name ?? '自由专注'}>
              {selectedTask ? selectedTask.name : '选一项任务，或直接开始'}
            </div>
          </div>
        </div>

        <div className="dial-controls">
          <button type="button" className="icon-btn" onClick={onResetTimer} title="重置本轮" aria-label="重置本轮">
            <RotateCcw size={16} />
          </button>
          <button type="button" className="btn btn-primary" onClick={onToggleTimer}>
            {timerRunning ? <Pause size={16} /> : <Play size={16} />}
            {timerRunning ? '暂停' : timerSecondsLeft < totalSeconds ? '继续专注' : '开始专注'}
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => setZen((z) => !z)}
            title={zen ? '退出沉浸 (Esc)' : '沉浸全屏'}
            aria-label={zen ? '退出沉浸模式' : '进入沉浸模式'}
          >
            {zen ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
          </button>
        </div>
      </div>

      {!compactZen && (
        <>
          <div className="dial-meta-row">
            <div>
              <div className="dial-stat-val">{todayFocusMinutes} min</div>
              <div className="dial-stat-lbl">今日专注 · {todayRounds} 轮</div>
            </div>
            <div>
              <div className="dial-stat-val">{blockedAttemptsToday} 次</div>
              <div className="dial-stat-lbl">今日拦截分心</div>
            </div>
            <div>
              <div className="dial-stat-val">{streakDays} 天</div>
              <div className="dial-stat-lbl">连续专注</div>
            </div>
          </div>

          {/* Compact inline soundscape bar */}
          <div className="sound-compact-box">
            <div className="sound-compact-row">
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, color: 'var(--ink-secondary)' }}>
                {isAudioPlaying ? <Volume2 size={15} style={{ color: 'var(--accent)' }} /> : <VolumeX size={15} />}
                <span>环境白噪</span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                {SOUNDSCAPE_PRESETS.filter((p) => p.id !== 'coast').map((p) => (
                  <button
                    key={p.id}
                    className={`pill-choice sm ${activePreset === p.id ? 'active' : ''}`}
                    onClick={() => handleApplyPreset(p.id)}
                  >
                    {p.label}
                  </button>
                ))}
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  aria-expanded={soundExpanded}
                  onClick={() => setSoundExpanded((v) => !v)}
                >
                  <Waves size={13} />
                  {soundExpanded ? '收起' : '微调'}
                  {soundExpanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                </button>
              </div>
            </div>

            {soundExpanded && (
              <div className="sound-expanded-panel">
                <div className="sound-channel-list">
                  {SOUND_CHANNELS.map((ch) => (
                    <div key={ch.id} className="sound-channel-row">
                      <div className="sound-label">
                        <strong>{ch.name}</strong>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={100}
                        value={mix[ch.id]}
                        aria-label={`${ch.name} 音量`}
                        className="range-slider"
                        onChange={(e) => handleChannelChange(ch.id, Number(e.target.value))}
                      />
                      <span className="mono" style={{ fontSize: 11.5, textAlign: 'right', color: 'var(--ink-tertiary)' }}>
                        {mix[ch.id]}%
                      </span>
                    </div>
                  ))}
                </div>
                <div className="sound-master-row">
                  <Sliders size={13} style={{ color: 'var(--ink-tertiary)' }} />
                  <span style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>主音量</span>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    value={masterVol}
                    aria-label="主音量"
                    className="range-slider"
                    onChange={(e) => handleMasterVol(Number(e.target.value))}
                  />
                  <span className="mono" style={{ fontSize: 11.5, width: 34, textAlign: 'right' }}>
                    {masterVol}%
                  </span>
                </div>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );

  return (
    <div>
      {zen && (
        <div className="zen-backdrop" role="dialog" aria-modal="true" aria-label="沉浸专注模式">
          <button type="button" className="btn zen-exit" onClick={() => setZen(false)}>
            <Minimize2 size={15} />
            退出沉浸 (Esc)
          </button>
          {renderChronometer(true)}
        </div>
      )}

      {/* Calm single-line status strip */}
      <div className="today-status-strip">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <Clock size={15} style={{ color: curfewNow ? 'var(--crimson)' : 'var(--accent)' }} />
          <span style={{ fontWeight: 600 }}>
            {emergencyActive ? '应急放行生效中' : computeNextCurfewHint(config, now)}
          </span>
        </div>
        <div style={{ fontSize: 12.5, color: 'var(--ink-secondary)' }}>
          {runtime.isDesktop
            ? !runtime.watcherReady
              ? '前台窗口监视器未连接'
              : !runtime.serverOnline
                ? '离线守护 · 仅保留宵禁和 Agent 应用限制'
                : runtime.extensionConnected ? '桌面窗口与网页守护均在线' : '窗口与 Firefox 地址栏守护在线'
            : `${config.agentName} · 浏览器预览模式`}
        </div>
      </div>

      <div className="sanctuary-grid">
        {renderChronometer(false)}

        <div className="sanctuary-right">
          {/* Today's Focus Tasks */}
          <section className="card">
            <div className="card-header">
              <h2 className="card-title">
                <CheckCircle2 size={17} />
                今日小目标
              </h2>
              {tasks.length > 0 && (
                <span className="task-count">已完成 {tasks.filter((task) => task.done).length} / {tasks.length}</span>
              )}
            </div>

            <form
              className="task-add-row"
              onSubmit={(e) => {
                e.preventDefault();
                if (!newTaskText.trim()) return;
                onAddTask(newTaskText.trim());
                setNewTaskText('');
              }}
            >
              <input
                className="text-input"
                aria-label="新增今日小目标"
                placeholder="写下一件今天想推进的事…"
                value={newTaskText}
                onChange={(e) => setNewTaskText(e.target.value)}
                maxLength={80}
              />
              <button type="submit" className="btn btn-primary" disabled={!newTaskText.trim()}>
                <Plus size={15} />
                添加
              </button>
            </form>

            <div className="task-list">
              {tasks.length === 0 && (
                <div style={{ textAlign: 'center', padding: '18px 0', color: 'var(--ink-tertiary)', fontSize: 13 }}>
                  添加一个微小起步动作，开始今天的节奏。
                </div>
              )}
              {tasks.map((task) => {
                const selected = selectedTask?.id === task.id;
                return (
                  <div key={task.id}>
                    <div
                      className={`task-row ${selected ? 'is-selected' : ''} ${
                        task.parentId ? 'is-subtask' : ''
                      }`}
                    >
                      <button
                        type="button"
                        className={`task-check ${task.done ? 'checked' : ''}`}
                        onClick={() => onToggleTask(task.id)}
                        aria-label={`标记完成 ${task.name}`}
                      >
                        {task.done && <Check size={12} strokeWidth={3} />}
                      </button>
                      <button
                        type="button"
                        className={`task-name-btn ${task.done ? 'done' : ''}`}
                        onClick={() => onSelectTask(task.id)}
                      >
                        {task.name}
                      </button>
                      <div className="task-actions">
                        {!task.done && !task.parentId && (
                          <button
                            type="button"
                            className="task-mini-btn"
                            title="任务太大？拆出一个 5 分钟微步骤"
                            aria-label={`拆解任务 ${task.name}`}
                            aria-expanded={breakingTaskId === task.id}
                            onClick={() => {
                              setBreakingTaskId((prev) => (prev === task.id ? null : task.id));
                              setMicroStepText('');
                            }}
                          >
                            <Scissors size={14} />
                          </button>
                        )}
                        <button
                          type="button"
                          className="task-mini-btn"
                          title="删除"
                          aria-label={`删除任务 ${task.name}`}
                          onClick={() => onDeleteTask(task.id)}
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    </div>

                    {breakingTaskId === task.id && (
                      <form
                        style={{ display: 'flex', gap: 6, margin: '6px 0 6px 24px' }}
                        onSubmit={(e) => {
                          e.preventDefault();
                          if (!microStepText.trim()) return;
                          onAddTask(`↳ 第一步：${microStepText.trim()}`, task.id);
                          setBreakingTaskId(null);
                          setMicroStepText('');
                        }}
                      >
                        <input
                          className="text-input"
                          style={{ height: 32, fontSize: 12.5 }}
                          placeholder="拆出 5 分钟就能开始的微动作…"
                          value={microStepText}
                          onChange={(e) => setMicroStepText(e.target.value)}
                          autoFocus
                        />
                        <button type="submit" className="btn btn-primary btn-sm">
                          拆解
                        </button>
                      </form>
                    )}
                  </div>
                );
              })}
            </div>
          </section>

          {/* App Group Quotas */}
          <section className="card">
            <div className="card-header">
              <h2 className="card-title">
                <ChartNoAxesColumn size={17} />
                今日应用额度
              </h2>
              <span style={{ fontSize: 12, color: 'var(--ink-tertiary)' }}>
                {config.agentName} 守护
              </span>
            </div>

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
                          {balance > 0 && ` · 含加时 ${Math.ceil(balance)}m`}
                        </span>
                        <button
                          className="btn btn-ghost btn-sm"
                          style={{ padding: '0 8px', height: 26, fontSize: 12 }}
                          onClick={() => onAskGroupTime(group.label, group.apps)}
                        >
                          <MessageSquare size={12} />
                          {openNow ? '多申请一点' : '申请放行'}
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
          </section>
        </div>
      </div>
    </div>
  );
}
