import { useEffect, useRef, useState } from 'react';
import { ArrowUpRight, ChartNoAxesColumn, Check, ChevronDown, ClipboardList, Compass, Inbox, Pause, X } from 'lucide-react';
import { clockLabel, freshTimer, TIMER_MODE_META } from '../engine/focusTimer';
import type { LauncherState } from '../engine/launcher';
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
  const total = freshTimer(timer.mode).seconds;
  const active = !!timer.endsAt || seconds < total;
  function endDrag() {
    if (!press.current) return;
    press.current = undefined;
    send('end');
  }
  return <div className="launcher-surface" data-tone={state?.tone} data-theme={state?.night ? 'night' : 'day'}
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
          <div>
            <strong role="timer">{clockLabel(seconds)}</strong>
            <small>{seconds === 0 ? '本轮结束' : timer.endsAt ? TIMER_MODE_META[timer.mode].label + '中' :
              active ? '已暂停' : TIMER_MODE_META[timer.mode].label}</small>
          </div>
          <TimerToggle timer={timer} act={send}/>
        </div>
        <div className="quick-progress"><i style={{ width: (1 - seconds / total) * 100 + '%' }}/></div>
        <div className="quick-stats">今日专注 {state.focus} 分钟<span>{state.tasks} 项待办</span></div>
        {state.modal ? <button className="quick-return" onClick={() => send('open')}>返回当前窗口 <ArrowUpRight size={15}/></button> :
          <nav aria-label="打开主窗口">
            <button onClick={() => send('today')}><ClipboardList/>今日</button>
            <button onClick={() => send('guardian')}><Inbox/>{state.local ? '申请' : '守护'}</button>
            <button onClick={() => send('rules')}><Compass/>规则</button>
            <button onClick={() => send('review')}><ChartNoAxesColumn/>回顾</button>
          </nav>}
      </section>
    ) : <>
      <button className="desktop-launcher" aria-label="返回 VIGIL 主界面，按住拖动"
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
        <Sphere/>
        {active && <svg className="quick-ring" viewBox="0 0 68 68" aria-hidden="true">
          <circle cx="34" cy="34" r="32"/>
          <circle cx="34" cy="34" r="32" pathLength="1" strokeDasharray="1" strokeDashoffset={seconds ? 1 - seconds / total : 0}/>
        </svg>}
      </button>
      <button className="desktop-launcher-tag" aria-expanded={expanded} aria-label="快捷操作"
        onClick={() => { clearHover(); send(!state ? 'open' : expanded ? 'close' : 'expand'); }}>
        {active ? seconds === 0 ? <><Check size={13}/>已结束</> :
          <>{!timer.endsAt && <Pause size={11}/>} {clockLabel(seconds)}</> :
          state && state.status !== '守护中' ? state.status : 'VIGIL'}
        {!active && state && <ChevronDown size={11}/>}
      </button>
    </>}
  </div>;
}
