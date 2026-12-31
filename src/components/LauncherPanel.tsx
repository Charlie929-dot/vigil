import { photoStyle } from '../engine/controlPhoto';
import { Activity, ArrowUpRight, Clock, Compass, Inbox, MessageSquare, X } from 'lucide-react';
import { clockLabel, deadlineLabel, hasProgress, isCountUp, timerTotalSeconds, TIMER_MODE_META } from '../engine/focusTimer';
import type { LauncherState } from '../engine/launcher';
import type { CSSProperties } from 'react';
import { ballDiameter, type LauncherLook, type Look } from '../engine/themeOptions';
import { TimerModes, TimerToggle } from './TimerControls';
import '../styles/launcher.css';

export function customStyle(look?: Look): CSSProperties | undefined {
  const custom = look?.custom;
  if (!custom && !look?.photo) return;
  return {
    color: custom?.color, backgroundColor: custom?.['background-color'],
    ...(custom?.['background-color'] && !look?.photo && { backgroundImage: 'none' }),
    borderColor: custom?.['border-color'], borderRadius: custom?.['border-radius'],
    fontSize: custom?.['font-size'],
    ...(look?.photo && photoStyle(look.photo)),
    ...(custom?.['border-color'] && { borderStyle: 'solid', borderWidth: 1 }),
  };
}

export function ballStyle(look?: Look): CSSProperties | undefined {
  const style = customStyle(look);
  const diameter = look?.custom?.diameter ?? ballDiameter.default + 'px';
  return { ...style, width: diameter, height: diameter, justifySelf: look?.custom?.align ?? 'center',
    '--ball-size': diameter, '--ball-bg': style?.backgroundColor, '--ball-ink': style?.color,
    '--ball-edge': style?.borderColor, '--ball-radius': style?.borderRadius,
    '--ball-font': style?.fontSize } as CSSProperties;
}

export function surfaceLook(state: LauncherLook | null, area: 'ball' | 'panel') {
  return {
    'data-palette': state?.[area]?.palette ?? state?.palette,
    'data-shape': state?.[area]?.shape ?? state?.shape,
  };
}

export function MiniDial({ timer, seconds, compact = false, look }: {
  timer: LauncherState['timer']; seconds: number; compact?: boolean; look?: Look;
}) {
  const mode = TIMER_MODE_META[timer.mode];
  const countUp = isCountUp(timer);
  const remaining = countUp ? 1 : Math.min(1, seconds / Math.max(1, timerTotalSeconds(timer)));
  const autoPaused = timer.autoPaused;
  const pausedLabel = autoPaused === 'device' ? '锁屏暂停' : autoPaused === 'offTarget' ? '等待回到允许范围' : '';
  return <span className="mini-dial" style={customStyle(look)} data-palette={look?.palette} data-shape={look?.shape}>
    <svg viewBox="0 0 100 100" aria-hidden="true">
      <circle cx="50" cy="50" r="48" pathLength="60" strokeDasharray=".15 .85" strokeOpacity=".18" strokeWidth="2"/>
      <circle cx="50" cy="50" r="47" pathLength="12" strokeDasharray=".06 .94" strokeOpacity=".45" strokeWidth="4"/>
      <circle cx="50" cy="50" r="42" stroke="var(--surface-muted)" strokeWidth="3"/>
      <circle cx="50" cy="50" r="42" pathLength="1" strokeDasharray="1" strokeDashoffset={remaining}
        stroke={timer.mode === 'focus' ? 'var(--accent)' : 'var(--brass)'} strokeWidth="3" strokeLinecap="round"/>
    </svg>
    {!compact && <span className="dial-phase">{autoPaused ? '暂停' : countUp ? 'FLOW' : timer.deadlineAt ? 'UNTIL ' + deadlineLabel(timer.deadlineAt) : mode.phase}</span>}
    <strong className="dial-clock" style={{ fontSize: look?.custom?.['font-size'], color: look?.custom?.color }} data-wide={seconds >= 6000 || undefined} role="timer">{clockLabel(seconds)}</strong>
    {!compact && <small>{autoPaused ? pausedLabel : !countUp && seconds === 0 ? '已到时' : timer.endsAt ? mode.short + '中' : hasProgress(timer) ? '已暂停' : mode.label}</small>}
  </span>;
}

export function LauncherPanel({ state, seconds, send }: {
  state: LauncherState; seconds: number; send: (action: string) => void;
}) {
  const { timer } = state;
  const active = hasProgress(timer);
  const expired = !!timer.deadlineAt && !seconds;
  const updateLabel = state.update === 'ready' ? '待安装' : state.update === 'available' ? '有更新' : '';
  return (
    <section className="quick-panel" style={customStyle(state.panel)} aria-label="快捷操作">
      <header>
        <span className="quick-status" style={{ fontSize: state.panel?.custom?.['font-size'], color: state.panel?.custom?.color }}>{state.status}</span>
        {updateLabel && !state.modal
          ? <button className="quick-update" onClick={() => send('updates')} data-tool="command">{updateLabel}<ArrowUpRight size={13}/></button>
          : state.remaining !== null && <small>额外 {state.remaining} 分钟</small>}
        <button aria-label="收起快捷操作" onClick={() => send('close')} data-tool="command"><X size={15}/></button>
      </header>
      {!active ? (
        <div className="mode-tabs quick-modes" role="group" aria-label="计时模式">
          {([['pomodoro', '番茄'], ['flow', '心流'], ['deadline', '按时'], ['short', '短休'], ['long', '长休']] as const)
            .map(([action, title]) => {
              const selected = (timer.mode === 'focus' ? timer.kind ?? 'pomodoro' : timer.mode) === action;
              return <button key={action} className={'mode-tab' + (selected ? ' active' : '')}
                aria-pressed={selected} disabled={state.modal} onClick={() => { if (!selected || expired) send(action); }} data-tool="command">
                {title}
              </button>;
            })}
        </div>
      ) : timer.kind ? (
        <div className="quick-session">
          <span>{timer.deadlineAt ? deadlineLabel(timer.deadlineAt) + ' 结束' : isCountUp(timer) ? '自由心流' : '心流休息'}</span>
          {active && timer.mode === 'focus'
            ? <button onClick={() => send('finish')} data-tool="command">结束专注</button>
            : <button onClick={() => send(state.modal ? 'open' : 'today')} data-tool="command">查看计时 <ArrowUpRight size={13}/></button>}
        </div>
      ) : <TimerModes timer={timer} act={send} compact/>}
      <div className="quick-timer">
        <MiniDial timer={timer} seconds={seconds} look={state.panelDial}/>
        <div className="quick-stats">
          {timer.deadlineAt && !active ? <span className="quick-deadline">
            <button aria-label="提前五分钟" disabled={seconds <= 300 || state.modal} onClick={() => send('earlier')} data-tool="command">−</button>
            {deadlineLabel(timer.deadlineAt)}
            <button aria-label="推迟五分钟" disabled={seconds > 14100 || state.modal} onClick={() => send('later')} data-tool="command">＋</button>
          </span> : <span>今日专注 <b>{state.focus} 分钟</b></span>}
          <span>待办 <b>{state.tasks} 项</b></span>
          <div className="quick-action" data-palette={state.panelButton?.palette} data-shape={state.panelButton?.shape}>
            {expired ? <button style={customStyle(state.panelButton)} className="btn timer-toggle" onClick={() => send(state.modal ? 'open' : 'today')} data-tool="command">重选时刻</button>
              : <TimerToggle style={customStyle(state.panelButton)} timer={timer} act={send}/>}
          </div>
        </div>
      </div>
      {state.modal ? <button className="quick-return" onClick={() => send('open')} data-tool="command">返回当前窗口 <ArrowUpRight size={15}/></button> :
        <nav aria-label="打开主窗口">
          <button onClick={() => send('today')} data-tool="command"><span className="node-globe"><Clock/></span>今日</button>
          <button onClick={() => send('guardian')} data-tool="command"><span className="node-globe">{state.local ? <Inbox/> : <MessageSquare/>}</span>{state.local ? '记录' : '守护'}</button>
          <button onClick={() => send('rules')} data-tool="command"><span className="node-globe"><Compass/></span>规则</button>
          <button onClick={() => send('review')} data-tool="command"><span className="node-globe"><Activity/></span>回顾</button>
        </nav>}
    </section>
  );
}
