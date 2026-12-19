import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Minus, MousePointer2, X, type LucideIcon } from 'lucide-react';
import '../styles/orbit.css';
import '../styles/projection.css';

type Action = [string, string, LucideIcon, () => void];

function Sphere() {
  return <span className="sphere" aria-hidden="true">
    <svg viewBox="0 0 300 300" className="tides">
      <circle cx="202" cy="66" r="27" fill="#fff7da" />
      <path d="M40 88Q60 65 84 88T133 88" stroke="#fffbee" strokeWidth="7" opacity=".7" fill="none" strokeLinecap="round"/>
      <path d="M0 210 Q80 123 166 186 T320 157 V310 H0Z" fill="#93c5ac"/>
      <path d="M0 232 Q114 257 216 188 Q274 159 320 169 V310 H0Z" fill="#65a58f"/>
      <path d="M0 192 Q84 181 162 239 T315 220 V310 H0Z" fill="#478574"/>
      <g fill="#f9bd9c">
        <ellipse cx="87" cy="154" rx="15" ry="8"/>
        <ellipse cx="213" cy="154" rx="15" ry="8"/>
      </g>
      <path d="M140 151q10 12 20 0" stroke="#284f47" strokeWidth="5" strokeLinecap="round" fill="none"/>
      <g stroke="#e6f2ce" strokeWidth="4" strokeLinecap="round">
        <path d="M80 231l-4 -6m5 6l4 -9m91 27l-3 -6m5 5l3 -6m52 -31l-4 -6m6 6l4 -8"/>
      </g>
    </svg>
    <span className="eyes"><i/><i/></span>
  </span>;
}

export function DesktopLauncher() {
  useEffect(() => {
    const original = document.title;
    document.title = '';
    return () => { document.title = original; };
  }, []);
  return <button className="desktop-launcher" aria-label="返回 VIGIL 主界面" title="点击返回 VIGIL 主界面 · 按住拖动">
    <span className="desktop-launcher-orb"><Sphere/></span>
    <span className="desktop-launcher-tag" aria-hidden="true">返回 VIGIL</span>
  </button>;
}

export function Orbit({ actions, active, status, details, panel, onBack, hint, tone, progress }: {
  actions: Action[];
  active?: number;
  status?: string;
  details?: ReactNode;
  panel: boolean;
  onBack: () => void;
  hint?: string;
  tone?: string; progress?: number;
}) {
  const [info, showInfo] = useState(false);
  const base = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!info) return;
    function outside(e: PointerEvent) {
      if (!base.current?.contains(e.target as Node)) showInfo(false);
    }
    function escape(e: KeyboardEvent) {
      if (e.key === 'Escape') showInfo(false);
    }
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [info]);
  const [expanded, expand] = useState(true);
  const ball = useRef<HTMLButtonElement>(null);
  const desktop = window.vigilDesktop;
  useEffect(() => {
    if (!desktop) return;
    let ignoring = false;
    function track(event: MouseEvent) {
      const pass = event.target instanceof Element &&
        !event.target.closest('button, .orbit-brand, .health-popover, .workspace, .onboarding-card, .emergency-strip, [role="dialog"]') &&
        !document.querySelector('.drawer-backdrop, .modal-backdrop, dialog[open]');
      if (pass !== ignoring) {
        ignoring = pass;
        void desktop?.setOrbPassThrough(pass);
      }
    }
    window.addEventListener('mousemove', track);
    return () => {
      window.removeEventListener('mousemove', track);
      if (ignoring) void desktop.setOrbPassThrough(false);
    };
  }, [desktop]);
  const open = expanded && !panel;
  const shortcuts = panel && active !== undefined;
  const visible = open || shortcuts;
  return <div data-tone={tone} style={{'--progress':progress||0} as CSSProperties} data-desktop={!!desktop} data-shortcuts={shortcuts} className={`orbit ${panel ? 'docked' : ''} ${open ? 'spread' : ''}`}>
    <button className="orb-button" ref={ball} aria-expanded={open}
      aria-label={panel ? '返回悬浮球' : open ? '收起菜单' : '展开菜单'}
      onClick={() => { if (panel) onBack(); expand(!open); }}
      onPointerMove={e => {
        const box = e.currentTarget.getBoundingClientRect();
        e.currentTarget.style.setProperty('--lookX', (e.clientX-box.left-box.width/2)*.09+'px');
        e.currentTarget.style.setProperty('--lookY', (e.clientY-box.top-box.height/2)*.09+'px');
      }}
      onPointerLeave={e => { e.currentTarget.style.removeProperty('--lookX'); e.currentTarget.style.removeProperty('--lookY'); }}>
      <Sphere/>
      {!!progress && <span className="focus-arc" aria-hidden="true"/>}
    </button>
    <div className="projector" ref={base}>
      <button className="base-switch" aria-expanded={info} aria-haspopup="dialog"
        aria-label={`查看守护状态 · ${status ?? '初始设置'}`}
        onClick={() => showInfo(!info)}>
        <span className="base-caption">{status ?? '初始设置'}</span>
        <span className="base-light" data-state={status}/>
      </button>
      {info && <div role="dialog" aria-label="连接与守护状态" className="health-popover"
        onClick={e => { if ((e.target as Element).closest('button')) showInfo(false); }}>
        <div className="base-title">
          <span className="orbit-brand">VIGIL</span>
          {desktop && <button aria-label="最小化" onClick={() => void desktop.minimizeOrb()}><Minus size={16}/></button>}
          <button aria-label="关闭详情"><X size={16}/></button>
        </div>
        <strong>{status ?? '初始设置'}</strong>
        {details ?? '选择专注模式，配置守护规则与连接。'}
      </div>}
    </div>
    <nav className="satellites" aria-label="悬浮球菜单" inert={!visible}>
      {actions.map(([label, sub, Icon, run], i) => {
        const row = Math.floor(i/2) - (actions.length/2-1)/2;
        return <button key={i} aria-current={active === i ? 'page' : undefined} className="satellite" style={{
          '--side': i%2 ? 1 : -1, '--row': row, '--slot': Math.floor(i/2) + 1, '--delay': shortcuts ? '0s' : i*22+'ms',
        } as CSSProperties} onClick={() => { if (!shortcuts) ball.current?.focus({preventScroll:true}); showInfo(false); run(); }}>
          <span className="node-globe" aria-hidden="true">
            <Icon size={32} strokeWidth={1.65}/>
          </span>
          <strong>{label}<small>{sub}</small></strong>
        </button>;
      })}
    </nav>
    <div className="orbit-hint"><MousePointer2 size={14}/>{open ? hint || '点击状态查看详情' : '点击悬浮球展开菜单'}</div>
  </div>;
}

export function Hologram() {
  return <div className="hologram" aria-hidden="true">
    <Sphere/>
  </div>;
}

interface PromptContent {
  title: string;
  message: string;
  detail: string;
  buttons: string[];
}

declare global {
  interface Window {
    quitPrompt?: { read(): Promise<PromptContent>; choose(index: number): void };
  }
}

export function QuitPrompt({ theme }: { theme: 'day' | 'night' }) {
  const [content, setContent] = useState<PromptContent>();
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    void window.quitPrompt?.read().then(setContent);
    function cancel(e: KeyboardEvent) {
      if (e.key === 'Escape') window.quitPrompt?.choose(0);
    }
    window.addEventListener('keydown', cancel);
    return () => window.removeEventListener('keydown', cancel);
  }, [theme]);
  return <div className="quit-shell">
    {content && <section className="quit-card" role="alertdialog" aria-labelledby="quit-title" aria-describedby="quit-detail">
      <Hologram/>
      <small>{content.title}</small>
      <h1 id="quit-title">{content.message}</h1>
      <p id="quit-detail">{content.detail}</p>
      {content.buttons.map((label, i) =>
        <button key={i} autoFocus={i === 0}
          className={i === 0 ? 'btn btn-primary' : i === content.buttons.length - 1 ? 'btn quit-danger' : 'btn'}
          onClick={() => window.quitPrompt?.choose(i)}>{label}</button>)}
    </section>}
  </div>;
}
