import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { Activity, ArrowUpRight, ChevronDown, Clock, Compass, Inbox, MessageSquare, Pause, Play, X } from 'lucide-react';
import { clockLabel, deadlineLabel, freshTimer, hasProgress, isCountUp, timerTotalSeconds, TIMER_MODE_META } from '../engine/focusTimer';
import type { LauncherState } from '../engine/launcher';
import { ballSize, captionInset } from '../engine/overlayLayout';
import { TimerModes, TimerToggle, useSecondsLeft } from './TimerControls';
import { Sphere, StreakHalo } from './Orbit';
import '../styles/launcher.css';

type LauncherPanelMode = 'panel' | 'radial' | null;
type LauncherSide = 'left' | 'right';

declare global {
  interface Window {
    vigilLauncher?: {
      send(action: string): void;
      subscribe(listener: (state: LauncherState | null, expanded: boolean, mode?: LauncherPanelMode, side?: LauncherSide) => void): () => void;
      onPulse?(listener: (kind: 'absorb' | 'bloom') => void): () => void;
      reportShape?(rects: Array<{ x: number; y: number; width: number; height: number }>): void;
      setThoughtsHover?(hovered: boolean): void;
    };
  }
}
const send = (action: string) => window.vigilLauncher?.send(action);
const idle = freshTimer('focus');

function MiniDial({ timer, seconds, compact = false }: {
  timer: LauncherState['timer']; seconds: number; compact?: boolean;
}) {
  const mode = TIMER_MODE_META[timer.mode];
  const countUp = isCountUp(timer);
  const remaining = countUp ? 1 : Math.min(1, seconds / Math.max(1, timerTotalSeconds(timer)));
  const autoPaused = timer.autoPaused;
  const pausedLabel = autoPaused === 'device' ? '锁屏暂停' : autoPaused === 'offTarget' ? '等待回到允许范围' : '';
  return <span className="mini-dial">
    <svg viewBox="0 0 100 100" aria-hidden="true">
      <circle cx="50" cy="50" r="48" pathLength="60" strokeDasharray=".15 .85" strokeOpacity=".18" strokeWidth="2"/>
      <circle cx="50" cy="50" r="47" pathLength="12" strokeDasharray=".06 .94" strokeOpacity=".45" strokeWidth="4"/>
      <circle cx="50" cy="50" r="42" stroke="var(--surface-muted)" strokeWidth="3"/>
      <circle cx="50" cy="50" r="42" pathLength="1" strokeDasharray="1" strokeDashoffset={remaining}
        stroke={timer.mode === 'focus' ? 'var(--accent)' : 'var(--brass)'} strokeWidth="3" strokeLinecap="round"/>
    </svg>
    {!compact && <span className="dial-phase">{autoPaused ? '暂停' : countUp ? 'FLOW' : timer.deadlineAt ? 'UNTIL ' + deadlineLabel(timer.deadlineAt) : mode.phase}</span>}
    <strong className="dial-clock" data-wide={seconds >= 6000 || undefined} role="timer">{clockLabel(seconds)}</strong>
    {!compact && <small>{autoPaused ? pausedLabel : !countUp && seconds === 0 ? '已到时' : timer.endsAt ? mode.short + '中' : hasProgress(timer) ? '已暂停' : mode.label}</small>}
  </span>;
}

// Electron keeps the host bounds in DIP when page zoom shrinks the CSS viewport.
function ballZoom() {
  return Math.min(1, window.innerWidth / ballSize.width, window.innerHeight / (ballSize.height + captionInset));
}

export function DesktopLauncher({ panel = false }: { panel?: boolean }) {
  const [zoom, setZoom] = useState(ballZoom);
  useEffect(() => {
    if (panel) return;
    const resize = () => setZoom(ballZoom());
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, [panel]);
  const [state, setState] = useState<LauncherState | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [panelMode, setPanelMode] = useState<LauncherPanelMode>(null);
  const [panelSide, setPanelSide] = useState<LauncherSide>('left');
  const [pulse, setPulse] = useState<'absorb' | 'bloom' | null>(null);
  const pulseTimer = useRef<number>(undefined);
  const hover = useRef<number>(undefined);
  const holdTimer = useRef<number>(undefined);
  const radialRef = useRef<HTMLElement>(null);
  const press = useRef<{ id: number; x: number; y: number; moved: boolean; held: boolean }>(undefined);
  const hovering = useRef(false);
  const clearHover = () => window.clearTimeout(hover.current);
  const scheduleHover = useCallback(() => {
    if (panel || !hovering.current || press.current) return;
    window.clearTimeout(hover.current);
    hover.current = window.setTimeout(() => send('expand'), 380);
  }, [panel]);
  const clearHold = () => window.clearTimeout(holdTimer.current);
  useEffect(() => {
    if (!panel || !expanded || panelMode !== 'radial') return;
    const frame = window.requestAnimationFrame(() => {
      radialRef.current?.querySelector<HTMLButtonElement>('.radial-bubble')?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [panel, expanded, panelMode]);
  useEffect(() => {
    const original = document.title;
    document.title = '';
    const unsubscribe = window.vigilLauncher?.subscribe((next, open, mode, side) => {
      setState(next);
      setExpanded(open);
      setPanelMode(open ? (mode ?? 'panel') : null);
      if (side) setPanelSide(side);
    });
    const unpulse = window.vigilLauncher?.onPulse?.((kind) => {
      window.clearTimeout(pulseTimer.current);
      setPulse(kind);
      pulseTimer.current = window.setTimeout(() => setPulse(null), 520);
    });
    return () => {
      clearHover();
      clearHold();
      window.clearTimeout(pulseTimer.current);
      unsubscribe?.();
      unpulse?.();
      document.title = original;
    };
  }, []);
  const timer = panel && !expanded ? idle : state?.timer ?? idle;
  const seconds = useSecondsLeft(timer);
  const mode = TIMER_MODE_META[timer.mode];
  const active = hasProgress(timer);
  const updateLabel = state?.update === 'ready' ? '待安装' : state?.update === 'available' ? '有更新' : '';
  const expired = !!timer.deadlineAt && !seconds;
  const autoPauseLabel = timer.autoPaused === 'device' ? '锁屏暂停' : timer.autoPaused === 'offTarget' ? '等待回到允许范围' : '';
  const finished = !isCountUp(timer) && seconds === 0;
  const hoverPhase = !state ? 'loading' : finished ? 'finished' : 'ready';
  const previousPhase = useRef(hoverPhase);
  // A late snapshot or countdown completion need not produce another pointerenter.
  useEffect(() => {
    const retry = previousPhase.current !== hoverPhase &&
      (previousPhase.current === 'loading' || hoverPhase === 'finished');
    previousPhase.current = hoverPhase;
    if (retry && !expanded) scheduleHover();
  }, [hoverPhase, expanded, scheduleHover]);
  const caption = autoPauseLabel || (finished ? '已结束' : timer.endsAt ? isCountUp(timer) ? '心流中' : mode.short + '中' :
    active ? '已暂停' : state && state.status !== '守护中' ? state.status : 'VIGIL');
  function endDrag() {
    clearHold();
    if (!press.current) return;
    press.current = undefined;
    send('end');
  }
  const radialItems = state ? [
    {
      label: autoPauseLabel || (expired ? '重选' : timer.endsAt ? '暂停' : active ? '继续' : mode.short),
      tone: 154,
      icon: timer.endsAt || timer.autoPaused ? <Pause size={17} /> : <Play size={17} />,
      run: () => { if (timer.autoPaused) return; send(expired ? 'today' : timer.endsAt ? 'pause' : 'start'); send('close'); },
    },
    {
      label: '今日',
      tone: 28,
      icon: <Clock size={17} />,
      run: () => send(state.modal ? 'open' : 'today'),
    },
    {
      label: state.local ? '记录' : '守护',
      tone: 191,
      icon: state.local ? <Inbox size={17} /> : <MessageSquare size={17} />,
      run: () => send(state.modal ? 'open' : 'guardian'),
    },
    {
      label: '规则',
      tone: 260,
      icon: <Compass size={17} />,
      run: () => send(state.modal ? 'open' : 'rules'),
    },
  ] : [];
  return <div className="launcher-surface" style={{ top: captionInset, zoom: panel ? undefined : zoom }} data-tone={state?.tone} data-palette={state?.palette} data-shape={state?.shape} data-theme={state?.night ? 'night' : 'day'} data-pulse={pulse ?? undefined}
    onPointerEnter={() => {
      send('enter');
      hovering.current = true;
      scheduleHover();
    }}
    onPointerLeave={() => { hovering.current = false; clearHover(); send('leave'); }}
    onContextMenu={e => {
      e.preventDefault();
      clearHover();
      clearHold();
      send(expanded && panelMode === 'radial' ? 'close' : 'radial');
    }}>
    {panel ? state && expanded && (
      panelMode === 'radial' ? (
        <nav
          ref={radialRef}
          className={`radial-ring side-${panelSide}`}
          aria-label="快捷手势环"
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              send('close');
              return;
            }
            const items = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('.radial-bubble'));
            if (!items.length) return;
            const currentIdx = items.indexOf(document.activeElement as HTMLButtonElement);
            if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
              e.preventDefault();
              items[(currentIdx + 1 + items.length) % items.length]?.focus();
            } else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
              e.preventDefault();
              items[(currentIdx - 1 + items.length) % items.length]?.focus();
            } else if (e.key === 'Home') {
              e.preventDefault();
              items[0]?.focus();
            } else if (e.key === 'End') {
              e.preventDefault();
              items[items.length - 1]?.focus();
            }
          }}
        >
          {radialItems.map((item, i) => (
            <button
              key={item.label}
              type="button"
              className="radial-bubble"
              style={{ '--idx': i, '--tone': item.tone } as CSSProperties}
              disabled={i === 0 && !!timer.autoPaused}
              aria-disabled={i === 0 && timer.autoPaused ? true : undefined}
              onClick={item.run} data-tool="command"
            >
              <span className="radial-orb">{item.icon}</span>
              <span className="radial-label">{item.label}</span>
            </button>
          ))}
        </nav>
      ) : (
        <section className="quick-panel" aria-label="快捷操作">
          <header>
            <span className="quick-status">{state.status}</span>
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
            <MiniDial timer={timer} seconds={seconds}/>
            <div className="quick-stats">
              {timer.deadlineAt && !active ? <span className="quick-deadline">
                <button aria-label="提前五分钟" disabled={seconds <= 300 || state.modal} onClick={() => send('earlier')} data-tool="command">−</button>
                {deadlineLabel(timer.deadlineAt)}
                <button aria-label="推迟五分钟" disabled={seconds > 14100 || state.modal} onClick={() => send('later')} data-tool="command">＋</button>
              </span> : <span>今日专注 <b>{state.focus} 分钟</b></span>}
              <span>待办 <b>{state.tasks} 项</b></span>
              {expired ? <button className="btn timer-toggle" onClick={() => send(state.modal ? 'open' : 'today')} data-tool="command">重选时刻</button>
                : <TimerToggle timer={timer} act={send}/>}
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
      )
    ) : <>
      <button className={active ? 'desktop-launcher timing' : 'desktop-launcher'} aria-label={(updateLabel ? updateLabel + '，' : '') + '返回 VIGIL 主界面，按住拖动，长按或右键打开快捷环'}
        onPointerDown={e => {
          clearHover();
          clearHold();
          if (e.button !== 0 || !e.isPrimary) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          press.current = { id: e.pointerId, x: e.screenX, y: e.screenY, moved: false, held: false };
          send('drag-start');
          holdTimer.current = window.setTimeout(() => {
            if (press.current && !press.current.moved) {
              press.current.held = true;
              send('end');
              send('radial');
            }
          }, 360);
        }}
        onPointerMove={e => {
          const box = e.currentTarget.getBoundingClientRect();
          e.currentTarget.style.setProperty('--lookX', ((e.clientX - box.left - box.width / 2) * 0.08).toFixed(1) + 'px');
          e.currentTarget.style.setProperty('--lookY', ((e.clientY - box.top - box.height / 2) * 0.08).toFixed(1) + 'px');
          const start = press.current;
          if (!start || start.id !== e.pointerId || start.held) return;
          if (Math.hypot(e.screenX - start.x, e.screenY - start.y) >= 4) {
            start.moved = true;
            clearHold();
          }
          if (start.moved) send('move');
        }}
        onPointerLeave={e => {
          e.currentTarget.style.removeProperty('--lookX');
          e.currentTarget.style.removeProperty('--lookY');
        }}
        onLostPointerCapture={endDrag}
        onPointerCancel={endDrag}
        onPointerUp={e => {
          if (press.current?.id !== e.pointerId) return;
          const click = !press.current.moved && !press.current.held;
          endDrag();
          if (click) send('open');
        }}
        onClick={e => { if (!e.detail) send('open'); }} data-tool="command">
        {active ? <MiniDial timer={timer} seconds={seconds} compact/> : <Sphere mood={state?.mood}/>}
        <StreakHalo goalUnread={state?.goalUnread} rounds={state?.rounds}/>
        {updateLabel && <span className="launcher-update" aria-hidden="true"><ArrowUpRight size={13} strokeWidth={3}/></span>}
      </button>
      <button className="desktop-launcher-tag" aria-expanded={expanded} aria-label="快捷操作"
        onClick={() => { clearHover(); send(!state ? 'open' : expanded ? 'close' : 'expand'); }} data-tool="command">
        <span>{caption}</span>
        {state && <ChevronDown size={11}/>}
      </button>
    </>}
  </div>;
}
