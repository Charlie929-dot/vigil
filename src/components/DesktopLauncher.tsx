import { controlColors } from '../engine/controlColors';
import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { ArrowUpRight, ChevronDown, Clock, Compass, Inbox, MessageSquare, Pause, Play } from 'lucide-react';
import { freshTimer, hasProgress, isCountUp, TIMER_MODE_META } from '../engine/focusTimer';
import type { LauncherState } from '../engine/launcher';
import { ballSize, captionInset } from '../engine/overlayLayout';
import { customStyle, ballStyle, LauncherPanel, MiniDial, surfaceLook } from './LauncherPanel';
import { useSecondsLeft } from './TimerControls';
import { Sphere, StreakHalo } from './Orbit';
import '../styles/launcher.css';

type LauncherPanelMode = 'panel' | 'radial' | null;
type LauncherSide = 'left' | 'right';

declare global {
  interface Window {
    vigilLauncher?: {
      send(action: string, colors?: Record<string, string>, frame?: { width: number; height: number; radius: string }): void;
      subscribe(listener: (state: LauncherState | null, expanded: boolean, mode?: LauncherPanelMode, side?: LauncherSide) => void): () => void;
      onPulse?(listener: (kind: 'absorb' | 'bloom') => void): () => void;
      reportShape?(rects: Array<{ x: number; y: number; width: number; height: number }>): void;
      setThoughtsHover?(hovered: boolean): void;
    };
  }
}
const send = (action: string) => {
  const selector = { 'pick:ball': '.desktop-launcher', 'pick:panel': '.quick-panel',
    'pick:panelButton': '.timer-toggle', 'pick:panelDial': '.quick-panel .mini-dial' }[action];
  const target = selector && document.querySelector(selector);
  if (!target) return window.vigilLauncher?.send(action);
  const { width, height } = target.getBoundingClientRect();
  window.vigilLauncher?.send(action, controlColors(target), { width, height, radius: getComputedStyle(target).borderTopLeftRadius });
};
const idle = freshTimer('focus');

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
  const picking = !!state?.picking && !state.modal && (!panel || panelMode === 'panel');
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
  return <div className="launcher-surface" data-picking={picking || undefined}
    onClickCapture={e => {
      if (!picking || e.ctrlKey || !(e.target instanceof Element)) return;
      e.preventDefault();
      e.stopPropagation();
      if (!panel) {
        if (!e.detail || e.target.closest('.desktop-launcher-tag')) send('pick:ball');
        return;
      }
      send(e.target.closest('.quick-action') ? 'pick:panelButton' : e.target.closest('.mini-dial') ? 'pick:panelDial' : 'pick:panel');
    }}
     style={{ top: captionInset, zoom: panel ? undefined : zoom }} data-tone={state?.tone} {...surfaceLook(state, panel ? 'panel' : 'ball')} data-theme={state?.night ? 'night' : 'day'} data-pulse={pulse ?? undefined}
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
        <LauncherPanel state={state} seconds={seconds} send={send}/>
      )
    ) : <>
      <button data-photo={state?.ball?.photo ? true : undefined} style={ballStyle(state?.ball)} className={active ? 'desktop-launcher timing' : 'desktop-launcher'} aria-label={(updateLabel ? updateLabel + '，' : '') + '返回 VIGIL 主界面，按住拖动，长按或右键打开快捷环'}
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
          if (click) send(picking && !e.ctrlKey ? 'pick:ball' : 'open');
        }}
        onClick={e => { if (!e.detail) send('open'); }} data-tool="command">
        {active ? <MiniDial timer={timer} seconds={seconds} compact/> : <Sphere mood={state?.mood}/>}
        <StreakHalo goalUnread={state?.goalUnread} rounds={state?.rounds}/>
        {updateLabel && <span className="launcher-update" aria-hidden="true"><ArrowUpRight size={13} strokeWidth={3}/></span>}
      </button>
      <button style={customStyle({ custom: state?.ball?.custom })} className="desktop-launcher-tag" aria-expanded={expanded} aria-label="快捷操作"
        onClick={() => { clearHover(); send(!state ? 'open' : expanded ? 'close' : 'expand'); }} data-tool="command">
        <span>{picking ? '点选' : caption}</span>
        {state && <ChevronDown size={11}/>}
      </button>
    </>}
  </div>;
}
