import { useEffect, useRef, useState } from 'react';
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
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
  usageSummary?: UsageSummaryModel;
  emergency: EmergencyState;
  tasks: FocusTask[];
  selectedTaskId: string | null;
  todayFocusMinutes: number;
  todayRounds: number;
  blockedAttemptsToday: number;
  streakDays: number;
  onSelectTask: (id: string) => void;
  onToggleTask: (id: string) => void;
  onAddTask: (name: string, parentId?: string) => void;
  onDeleteTask: (id: string) => void;
  onCompleteFocusRound: (minutes: number, taskName: string) => void;
  onGoRules: () => void;
  onAskGroupTime: (groupLabel: string, apps: string[]) => void;
  onReportTaskDone?: (item: string) => void;
}

type TimerMode = 'focus' | 'short' | 'long';

const MODE_META: Record<TimerMode, { label: string; minutes: number; phase: string }> = {
  focus: { label: '深度专注', minutes: 25, phase: 'DEEP FOCUS' },
  short: { label: '短休片刻', minutes: 5, phase: 'SHORT BREAK' },
  long: { label: '长休复原', minutes: 15, phase: 'LONG REST' },
};

function computeNextCurfewHint(config: PolicyConfig): string {
  const now = new Date();
  const min = now.getHours() * 60 + now.getMinutes();
  const dow = now.getDay();
  if (isCurfewActiveAt(config.curfew, min, dow)) {
    return `夜间休息时段中 · ${config.curfew.end} 恢复`;
  }
  if (!config.curfew.enabled) {
    return '日间自由专注节奏';
  }
  const isFriSat = dow === 5 || dow === 6;
  const startMin = parseClockMinutes(isFriSat ? config.curfew.weekendStart : config.curfew.weekdayStart);
  if (startMin < 0) return '守护运行中';
  const diff = (startMin - min + 1440) % 1440;
  const h = Math.floor(diff / 60);
  const m = diff % 60;
  return h > 0 ? `距晚间休息还有 ${h} 小时 ${m} 分` : `距晚间休息还有 ${m} 分钟`;
}

export function TodayView({
  config,
  runtime,
  activeGrant,
  usageSummary,
  emergency,
  tasks,
  selectedTaskId,
  todayFocusMinutes,
  todayRounds,
  blockedAttemptsToday,
  streakDays,
  onSelectTask,
  onToggleTask,
  onAddTask,
  onDeleteTask,
  onCompleteFocusRound,
  onGoRules,
  onAskGroupTime,
  onReportTaskDone,
}: TodayViewProps) {
  const [mode, setMode] = useState<TimerMode>('focus');
  const [secondsLeft, setSecondsLeft] = useState(MODE_META.focus.minutes * 60);
  const [running, setRunning] = useState(false);
  const [zen, setZen] = useState(false);
  const [newTaskText, setNewTaskText] = useState('');
  const [breakingTaskId, setBreakingTaskId] = useState<string | null>(null);
  const [microStepText, setMicroStepText] = useState('');

  // Soundscape compact state
  const [soundExpanded, setSoundExpanded] = useState(false);
  const [mix, setMix] = useState<Record<SoundChannelId, number>>({
    rain: 0,
    forest: 0,
    ocean: 0,
    hearth: 0,
    cafe: 0,
  });
  const [masterVol, setMasterVol] = useState(65);
  const [activePreset, setActivePreset] = useState<string>('silent');
  const lastCompletedRef = useRef<number>(0);

  const totalSeconds = MODE_META[mode].minutes * 60;
  const progress = Math.max(0, Math.min(1, (totalSeconds - secondsLeft) / totalSeconds));
  const selectedTask = tasks.find((t) => t.id === selectedTaskId) ?? tasks.find((t) => !t.done) ?? null;

  useEffect(() => {
    if (!running) return;
    const id = window.setInterval(() => {
      setSecondsLeft((prev) => {
        if (prev <= 1) {
          setRunning(false);
          const now = Date.now();
          if (now - lastCompletedRef.current > 1500) {
            lastCompletedRef.current = now;
            if (mode === 'focus') {
              onCompleteFocusRound(MODE_META[mode].minutes, selectedTask?.name ?? '自由专注');
            }
          }
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(id);
  }, [running, mode, selectedTask?.name, onCompleteFocusRound]);

  useEffect(() => {
    if (!zen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setZen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [zen]);

  const isAudioPlaying = Object.values(mix).some((v) => v > 0);

  const switchMode = (next: TimerMode) => {
    setRunning(false);
    setMode(next);
    setSecondsLeft(MODE_META[next].minutes * 60);
  };

  const handleReset = () => {
    setRunning(false);
    setSecondsLeft(totalSeconds);
  };

  const handleChannelChange = (id: SoundChannelId, val: number) => {
    setActivePreset('custom');
    setMix((prev) => ({ ...prev, [id]: val }));
    soundscapeEngine.setChannelLevel(id, val);
  };

  const handleApplyPreset = (presetId: string) => {
    const preset = SOUNDSCAPE_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    setActivePreset(presetId);
    setMix({ ...preset.mix });
    soundscapeEngine.applyMix(preset.mix);
  };

  const handleMasterVol = (val: number) => {
    setMasterVol(val);
    soundscapeEngine.setMasterVolume(val);
  };

  const formattedClock = `${String(Math.floor(secondsLeft / 60)).padStart(2, '0')}:${String(
    secondsLeft % 60,
  ).padStart(2, '0')}`;

  const radius = 114;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - progress);
  const ticks = Array.from({ length: 60 }, (_, i) => i);

  const now = new Date();
  const minuteNow = now.getHours() * 60 + now.getMinutes();
  const curfewNow = isCurfewActiveAt(config.curfew, minuteNow, now.getDay());
  const emergencyActive = emergency.phase === 'approved' || emergency.phase === 'auto_released';

  const renderChronometer = (compactZen = false) => (
    <div
      className={compactZen ? '' : 'card chronometer-card'}
      style={compactZen ? { display: 'flex', flexDirection: 'column', alignItems: 'center' } : undefined}
    >
      <div className="mode-tabs" role="tablist" aria-label="计时模式">
        {(Object.keys(MODE_META) as TimerMode[]).map((m) => (
          <button
            key={m}
            role="tab"
            aria-selected={mode === m}
            className={`mode-tab ${mode === m ? 'active' : ''}`}
            onClick={() => switchMode(m)}
          >
            {MODE_META[m].label}
          </button>
        ))}
      </div>

      <div className="dial-stage" style={compactZen ? { width: 320, height: 320 } : undefined}>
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
            stroke={mode === 'focus' ? 'var(--accent)' : 'var(--brass)'}
            strokeWidth="6.5"
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={dashOffset}
            transform="rotate(-90 132 132)"
            style={{ transition: 'stroke-dashoffset 0.35s ease' }}
          />
        </svg>

        <div className="dial-center">
          <div className="dial-phase">{running ? `${MODE_META[mode].phase} · LIVE` : MODE_META[mode].phase}</div>
          <div className="dial-clock" role="timer" aria-live="off">
            {formattedClock}
          </div>
          <div className="dial-task-label" title={selectedTask?.name ?? '自由专注'}>
            {selectedTask ? selectedTask.name : '选一项任务，或直接开始'}
          </div>
        </div>
      </div>

      <div className="dial-controls">
        <button className="icon-btn" onClick={handleReset} title="重置本轮" aria-label="重置本轮">
          <RotateCcw size={16} />
        </button>
        <button
          className="btn btn-primary"
          onClick={() => {
            if (secondsLeft === 0) setSecondsLeft(totalSeconds);
            setRunning((r) => !r);
          }}
        >
          {running ? <Pause size={16} /> : <Play size={16} />}
          {running ? '暂停' : secondsLeft < totalSeconds ? '继续专注' : '开始专注'}
        </button>
        <button
          className="icon-btn"
          onClick={() => setZen((z) => !z)}
          title={zen ? '退出沉浸 (Esc)' : '沉浸全屏'}
          aria-label="沉浸模式"
        >
          {zen ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
        </button>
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
                  className="btn btn-ghost btn-sm"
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
        <div className="zen-backdrop" role="dialog" aria-label="沉浸专注模式">
          <button className="btn zen-exit" onClick={() => setZen(false)}>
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
            {emergencyActive ? '应急放行生效中' : computeNextCurfewHint(config)}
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
          {/* App Group Quotas */}
          <section className="card">
            <div className="card-header">
              <h2 className="card-title">今日应用额度</h2>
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
                      可通过 PA 在「对话」或服务端设定
                    </span>
                  )}
                </div>
              )}
              {config.appGroups.map((group) => {
                const { cap, used, left, outsideLeft, balance } = groupBudget(group, activeGrant);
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

          {/* Today's Focus Tasks */}
          <section className="card">
            <div className="card-header">
              <h2 className="card-title">
                <CheckCircle2 size={17} />
                今日小目标
              </h2>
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
                placeholder="写下一件今天想推进的事…"
                value={newTaskText}
                onChange={(e) => setNewTaskText(e.target.value)}
                maxLength={80}
              />
              <button type="submit" className="btn btn-primary">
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
        </div>
      </div>
    </div>
  );
}
