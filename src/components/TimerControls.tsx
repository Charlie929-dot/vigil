import { type CSSProperties, useEffect, useState } from 'react';
import { Check, Pause, Play, RotateCcw, X } from 'lucide-react';
import { hasProgress, secondsLeft, timerVerb, TIMER_MODE_META, type Timer, type TimerAction, type TimerMode } from '../engine/focusTimer';

export function useSecondsLeft(timer: Timer) {
  const [, tick] = useState(timer.seconds);
  useEffect(() => {
    if (!timer.endsAt && !timer.deadlineAt) return;
    const id = window.setInterval(() => tick(secondsLeft(timer, Date.now())), 500);
    return () => window.clearInterval(id);
  }, [timer]);
  return secondsLeft(timer, Date.now());
}

export function TimerModes({ timer, act, compact = false }: {
  timer: Timer; act: (action: TimerAction) => void; compact?: boolean;
}) {
  const [pending, setPending] = useState<TimerMode | 'reset' | null>(null);
  useEffect(() => {
    if (!pending) return;
    const cancel = () => setPending(null);
    const id = window.setTimeout(cancel, 6000);
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('dialog[open],.drawer-backdrop,.modal-backdrop')) {
        e.stopPropagation();
        cancel();
      }
    };
    document.addEventListener('keydown', escape);
    document.addEventListener('visibilitychange', cancel);
    return () => {
      window.clearTimeout(id);
      document.removeEventListener('keydown', escape);
      document.removeEventListener('visibilitychange', cancel);
    };
  }, [pending]);
  function request(action: TimerMode | 'reset') {
    if (action === timer.mode) return;
    if (hasProgress(timer)) {
      setPending(action);
    } else act(action);
  }
  if (pending) return <div className="timer-confirm" role="group" aria-label="确认结束当前计时">
    <span>{pending === 'reset' ? '重置本轮？' : '结束本轮，切换到' + TIMER_MODE_META[pending].short + '？'}</span>
    <button autoFocus={!compact} aria-label="取消" onClick={() => setPending(null)} data-tool="command"><X size={15}/></button>
    <button aria-label="确认" onClick={() => { act(pending); setPending(null); }} data-tool="command"><Check size={15}/></button>
  </div>;
  return <div className="mode-tabs" role="group" aria-label="计时模式">
    {(Object.keys(TIMER_MODE_META) as TimerMode[]).map(m => (
      <button key={m} aria-pressed={timer.mode === m}
        className={`mode-tab ${timer.mode === m ? 'active' : ''}`} onClick={() => request(m)} data-tool="command">
        {compact ? TIMER_MODE_META[m].short : TIMER_MODE_META[m].label}
      </button>
    ))}
    <button aria-label="重置本轮" title="重置本轮" onClick={() => request('reset')} data-tool="command"><RotateCcw size={14}/></button>
  </div>;
}

export function TimerToggle({ timer, act, style }: { style?: CSSProperties; timer: Timer; act: (action: TimerAction) => void }) {
  const autoPaused = timer.autoPaused;
  const pausedLabel = autoPaused === 'device' ? '锁屏暂停' : autoPaused === 'offTarget' ? '等待回到允许范围' : '';
  return <button
    type="button"
    className="btn btn-primary timer-toggle" style={style}
    disabled={!!autoPaused}
    aria-disabled={autoPaused ? true : undefined}
    title={autoPaused ? '自动暂停中，回到允许范围或解锁后继续' : undefined}
    onClick={() => { if (timer.autoPaused) return; act(timer.endsAt ? 'pause' : 'start'); }} data-tool="command"
  >
    {(timer.endsAt || autoPaused) ? <Pause size={16}/> : <Play size={16}/>}
    {autoPaused ? pausedLabel : timerVerb(timer)}{!autoPaused && !timer.endsAt && (timer.mode === 'focus' ? '专注' : '休息')}
  </button>;
}
