import { useEffect, useRef, useState } from 'react';
import { Activity, ArrowUpRight, ChevronDown, Clock, Compass, Inbox, MessageSquare, X } from 'lucide-react';
import { clockLabel, freshTimer, TIMER_MODE_META } from '../engine/focusTimer';
import type { LauncherState } from '../engine/launcher';
import { captionInset } from '../engine/overlayLayout';
import { TimerModes, TimerToggle, useSecondsLeft } from './TimerControls';
import { Sphere } from './Orbit';
import '../styles/launcher.css';

declare global {
  interface Window {
    vigilLauncher?: {
      send(action: string): void;
      subscribe(listener: (state: LauncherState | null, expanded: boolean) => void): () => void;
    };
  }
}
const send = (action: string) => window.vigilLauncher?.send(action);
const idle = freshTimer('focus');

function MiniDial({ timer, seconds, compact = false }: {
  timer: LauncherState['timer']; seconds: number; compact?: boolean;
}) {
  const mode = TIMER_MODE_META[timer.mode];
  const remaining = seconds / (mode.minutes * 60);
  return <span className="mini-dial">
    <svg viewBox="0 0 100 100" aria-hidden="true">
      <circle cx="50" cy="50" r="48" pathLength="60" strokeDasharray=".15 .85" strokeOpacity=".18" strokeWidth="2"/>
      <circle cx="50" cy="50" r="47" pathLength="12" strokeDasharray=".06 .94" strokeOpacity=".45" strokeWidth="4"/>
      <circle cx="50" cy="50" r="42" stroke="var(--surface-muted)" strokeWidth="3"/>
      <circle cx="50" cy="50" r="42" pathLength="1" strokeDasharray="1" strokeDashoffset={remaining}
        stroke={timer.mode === 'focus' ? 'var(--accent)' : 'var(--brass)'} strokeWidth="3" strokeLinecap="round"/>
    </svg>
    {!compact && <span className="dial-phase">{mode.phase}</span>}
    <strong className="dial-clock" role="timer">{clockLabel(seconds)}</strong>
    {!compact && <small>{seconds === 0 ? '本轮结束' : timer.endsAt ? mode.short + '中' : remaining < 1 ? '已暂停' : mode.label}</small>}
  </span>;
}

export function DesktopLauncher({ panel = false }: { panel?: boolean }) {
  const [state, setState] = useState<LauncherState | null>(null);
  const [expanded, setExpanded] = useState(false);
  const hover = useRef<number>(undefined);
  const press = useRef<{ id: number; x: number; y: number; moved: boolean }>(undefined);
  const clearHover = () => window.clearTimeout(hover.current);
  useEffect(() => {
    const original = document.title;
    document.title = '';
    const unsubscribe = window.vigilLauncher?.subscribe((next, open) => {
      setState(next);
      setExpanded(open);
    });
    return () => {
      clearHover();
      unsubscribe?.();
      document.title = original;
    };
  }, []);
  const timer = panel && !expanded ? idle : state?.timer ?? idle;
  const seconds = useSecondsLeft(timer);
  const mode = TIMER_MODE_META[timer.mode];
  const active = !!timer.endsAt || seconds < mode.minutes * 60;
  const caption = seconds === 0 ? '已结束' : timer.endsAt ? mode.short + '中' :
    seconds < mode.minutes * 60 ? '已暂停' : state && state.status !== '守护中' ? state.status : 'VIGIL';
  function endDrag() {
    if (!press.current) return;
    press.current = undefined;
    send('end');
  }
  return <div className="launcher-surface" style={{ top: captionInset }} data-tone={state?.tone} data-theme={state?.night ? 'night' : 'day'}
    onPointerEnter={() => {
      send('enter');
      if (!panel && !press.current) hover.current = window.setTimeout(() => send('expand'), 380);
    }}
    onPointerLeave={() => { clearHover(); send('leave'); }}
    onContextMenu={e => {
      e.preventDefault();
      clearHover();
      send(expanded ? 'close' : 'expand');
    }}>
    {panel ? state && expanded && (
      <section className="quick-panel" aria-label="快捷操作">
        <header>
          <span className="quick-status">{state.status}</span>
          {state.remaining !== null && <small>额外 {state.remaining} 分钟</small>}
          <button aria-label="收起快捷操作" onClick={() => send('close')}><X size={15}/></button>
        </header>
        <TimerModes timer={timer} act={send} compact/>
        <div className="quick-timer">
          <MiniDial timer={timer} seconds={seconds}/>
          <div className="quick-stats">
            <span>今日专注 <b>{state.focus} 分钟</b></span>
            <span>待办 <b>{state.tasks} 项</b></span>
            <TimerToggle timer={timer} act={send}/>
          </div>
        </div>
        {state.modal ? <button className="quick-return" onClick={() => send('open')}>返回当前窗口 <ArrowUpRight size={15}/></button> :
          <nav aria-label="打开主窗口">
            <button onClick={() => send('today')}><span className="node-globe"><Clock/></span>今日</button>
            <button onClick={() => send('guardian')}><span className="node-globe">{state.local ? <Inbox/> : <MessageSquare/>}</span>{state.local ? '申请' : '守护'}</button>
            <button onClick={() => send('rules')}><span className="node-globe"><Compass/></span>规则</button>
            <button onClick={() => send('review')}><span className="node-globe"><Activity/></span>回顾</button>
          </nav>}
      </section>
    ) : <>
      <button className={active ? 'desktop-launcher timing' : 'desktop-launcher'} aria-label="返回 VIGIL 主界面，按住拖动"
        onPointerDown={e => {
          clearHover();
          if (e.button !== 0 || !e.isPrimary) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          press.current = { id: e.pointerId, x: e.screenX, y: e.screenY, moved: false };
          send('start');
        }}
        onPointerMove={e => {
          const start = press.current;
          if (!start || start.id !== e.pointerId) return;
          if (Math.hypot(e.screenX - start.x, e.screenY - start.y) >= 4) start.moved = true;
          if (start.moved) send('move');
        }}
        onLostPointerCapture={endDrag}
        onPointerCancel={endDrag}
        onPointerUp={e => {
          if (press.current?.id !== e.pointerId) return;
          const click = !press.current.moved;
          endDrag();
          if (click) send('open');
        }}
        onClick={e => { if (!e.detail) send('open'); }}>
        {active ? <MiniDial timer={timer} seconds={seconds} compact/> : <Sphere/>}
      </button>
      <button className="desktop-launcher-tag" aria-expanded={expanded} aria-label="快捷操作"
        onClick={() => { clearHover(); send(!state ? 'open' : expanded ? 'close' : 'expand'); }}>
        {caption}
        {state && <ChevronDown size={11}/>}
      </button>
    </>}
  </div>;
}
