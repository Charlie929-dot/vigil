import { inThemeTools } from './themeTools';
import { CopySuccess, COPY_SUCCESS_MS } from './CopySuccess';
import { Sphere } from './Sphere';
export { Sphere } from './Sphere';
import { useLook } from './Appearance';
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Minus, MousePointer2, X, type LucideIcon } from 'lucide-react';
import { buildQuitPromptForAgent } from '../engine/agentPrompts';
import { devDesktopBridge, hasMinimizeAction, triggerMinimizeAction } from '../engine/devDesktopBridge';
import type { LauncherMood } from '../engine/launcher';
import { orbPassThrough } from '../engine/orbitPointer';
import '../styles/orbit.css';
import '../styles/projection.css';

type Action = [string, string, LucideIcon, () => void];

export function StreakHalo({ rounds, goalUnread }: { rounds?: number; goalUnread?: boolean }) {
  const count = Math.min(8, Math.max(0, rounds ?? 0));
  if (!goalUnread && count === 0) return null;
  const arcRatio = count / 8;
  return (
    <svg className="streak-halo" viewBox="0 0 100 100" aria-hidden="true">
      {goalUnread && <circle style={{fill:"none", animation:"none", filter:"drop-shadow(0 0 3px #28c5ae)"}} cx="50" cy="50" r="49" fill="none" stroke="#28c5ae" strokeWidth="2" />}
      <circle
        className="halo-arc"
        cx="50"
        cy="50"
        r="46"
        pathLength="1"
        strokeDasharray={`${arcRatio.toFixed(3)} 1`}
        transform="rotate(-90 50 50)"
      />
      {Array.from({ length: count }, (_, i) => {
        const angle = (i / 8) * Math.PI * 2 - Math.PI / 2;
        const cx = 50 + Math.cos(angle) * 46;
        const cy = 50 + Math.sin(angle) * 46;
        return (
          <circle
            key={i}
            cx={cx.toFixed(1)}
            cy={cy.toFixed(1)}
            r={i === count - 1 ? 3.4 : 2.6}
            style={{ animationDelay: `${i * 0.35}s` }}
          />
        );
      })}
    </svg>
  );
}

export function Orbit({ actions, active, status, details, panel, onBack, hint, tone, progress, mood, rounds, goalUnread, absorbPulse }: {
  actions: Action[];
  active?: number;
  status?: string;
  details?: ReactNode;
  panel: boolean;
  onBack: () => void;
  hint?: string;
  tone?: string;
  progress?: number;
  mood?: LauncherMood;
  rounds?: number;
  goalUnread?: boolean;
  absorbPulse?: number;
}) {
  const regionLook = useLook('orbit');
  const [info, showInfo] = useState(false);
  const base = useRef<HTMLDivElement>(null);
  const baseSwitchRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const satRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const closeInfo = (restoreFocus = false) => {
    showInfo(false);
    if (restoreFocus) {
      window.requestAnimationFrame(() => baseSwitchRef.current?.focus({ preventScroll: true }));
    }
  };
  useEffect(() => {
    if (!info) return;
    const frame = window.requestAnimationFrame(() => {
      const firstControl = popoverRef.current?.querySelector<HTMLElement>(
        'button:not(:disabled), a[href], input:not(:disabled), [tabindex="0"]',
      );
      firstControl?.focus({ preventScroll: true });
    });
    function outside(e: PointerEvent) {
      if (!base.current?.contains(e.target as Node) && !inThemeTools(e.target)) showInfo(false);
    }
    function escape(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeInfo(true);
      }
    }
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      window.cancelAnimationFrame(frame);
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
    function resetOnHide() {
      // The main process restores mouse input before showing this window.
      if (document.hidden) ignoring = false;
    }
    const hasBlockingOverlay = () => Boolean(document.querySelector('.drawer-backdrop, .modal-backdrop, dialog[open]'));
    function track(event: MouseEvent) {
      if (document.hidden) return;
      const pass = orbPassThrough(
        event.target instanceof Element ? event.target : null,
        hasBlockingOverlay,
      );
      if (pass !== ignoring) {
        ignoring = pass;
        void desktop?.setOrbPassThrough(pass);
      }
    }
    window.addEventListener('mousemove', track);
    document.addEventListener('visibilitychange', resetOnHide);
    return () => {
      window.removeEventListener('mousemove', track);
      document.removeEventListener('visibilitychange', resetOnHide);
      if (ignoring) void desktop.setOrbPassThrough(false);
    };
  }, [desktop]);
  const [orbPulse, setOrbPulse] = useState<'absorb' | null>(null);
  const pulseTimerRef = useRef<number | null>(null);
  const triggerOrbPulse = () => {
    if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current);
    setOrbPulse('absorb');
    pulseTimerRef.current = window.setTimeout(() => {
      pulseTimerRef.current = null;
      setOrbPulse(null);
    }, 450);
  };
  useEffect(() => {
    if (absorbPulse && absorbPulse > 0) triggerOrbPulse();
  }, [absorbPulse]);
  useEffect(() => () => { if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current); }, []);
  const open = expanded && !panel;
  const shortcuts = panel && active !== undefined;
  const visible = open || shortcuts;
  const actionOrder = actions.map((_, idx) => idx);
  // Docked pills mirror the vertical layout: outer-left to inner-left, then inner-right to outer-right.
  const dockedOrder = actions.length % 2 === 0
    ? [...actionOrder.filter(idx => idx % 2 === 0).reverse(), ...actionOrder.filter(idx => idx % 2 === 1)]
    : actionOrder;
  return <div {...regionLook} data-tone={tone} data-count={actions.length} style={{'--progress':progress||0} as CSSProperties} data-desktop={!!desktop || !!devDesktopBridge} data-shortcuts={shortcuts} className={`orbit ${panel ? 'docked' : ''} ${open ? 'spread' : ''}`}>
    <button className="orb-button" ref={ball} aria-expanded={open}
      data-tour="orbit-ball"
      data-pulse={orbPulse ?? undefined}
      aria-label={panel ? '返回悬浮球' : open ? '收起菜单' : '展开菜单'}
      onClick={() => {
        if (panel) {
          triggerOrbPulse();
          onBack();
          expand(true);
        } else {
          if (open) triggerOrbPulse();
          expand(!open);
        }
      }}
      onPointerMove={e => {
        const box = e.currentTarget.getBoundingClientRect();
        e.currentTarget.style.setProperty('--lookX', (e.clientX-box.left-box.width/2)*.09+'px');
        e.currentTarget.style.setProperty('--lookY', (e.clientY-box.top-box.height/2)*.09+'px');
      }}
      onPointerLeave={e => { e.currentTarget.style.removeProperty('--lookX'); e.currentTarget.style.removeProperty('--lookY'); }} data-tool="state">
      <Sphere mood={mood}/>
      <StreakHalo goalUnread={goalUnread} rounds={rounds}/>
      {!!progress && <span className="focus-arc" aria-hidden="true"/>}
    </button>
    <div className="projector" ref={base}>
      <button ref={baseSwitchRef} className="base-switch" title="查看守护状态与应用额度" data-tour="orbit-status" aria-expanded={info} aria-haspopup="dialog"
        aria-label={`查看守护状态与应用额度 · ${status ?? '初始设置'}`}
        onClick={() => showInfo(!info)} data-tool="command">
        <span className="base-caption">{status ?? '初始设置'}</span>
        <span className="base-light" data-state={status}/>
      </button>
      {info && <div ref={popoverRef} role="dialog" aria-label="连接与守护状态" className="health-popover"
        onClick={e => {
          const btn = (e.target as Element).closest('button');
          if (!btn) return;
          closeInfo(btn.getAttribute('aria-label') === '关闭详情');
        }} data-tool="command">
        <div className="base-title">
          <span className="orbit-brand">VIGIL</span>
          {hasMinimizeAction() && <button type="button" aria-label="最小化" data-theme-navigate="" onClick={() => triggerMinimizeAction()} data-tool="command"><Minus size={16}/></button>}
          <button type="button" aria-label="关闭详情" data-tool="command"><X size={16}/></button>
        </div>
        <strong>{status ?? '初始设置'}</strong>
        {details ?? '选择专注模式，配置守护规则与连接。'}
      </div>}
    </div>
    <nav className="satellites" aria-label="悬浮球菜单" inert={!visible}>
      {actions.map(([label, sub, Icon, run], i) => {
        const row = Math.floor(i/2) - (actions.length/2-1)/2;
        const dockSide = i % 2 ? 1 : -1;
        const dockSlot = Math.floor(i / 2) + 1;
        return <button key={i} ref={el => { satRefs.current[i] = el; }} data-tour={`orbit-action-${i}`} title={`${label} · ${sub}`} aria-label={`${label} · ${sub}`} aria-current={active === i ? 'page' : undefined} className="satellite" style={{
          '--side': dockSide, '--row': row, '--slot': dockSlot, '--dock-side': dockSide, '--dock-slot': dockSlot,
        } as CSSProperties} onKeyDown={(e) => {
          if (!shortcuts) return;
          const pos = dockedOrder.indexOf(i);
          if (pos < 0) return;
          if (e.key === 'ArrowRight') {
            e.preventDefault();
            satRefs.current[dockedOrder[(pos + 1) % dockedOrder.length]]?.focus();
          } else if (e.key === 'ArrowLeft') {
            e.preventDefault();
            satRefs.current[dockedOrder[(pos - 1 + dockedOrder.length) % dockedOrder.length]]?.focus();
          } else if (e.key === 'Tab') {
            const nextPos = e.shiftKey ? pos - 1 : pos + 1;
            if (nextPos >= 0 && nextPos < dockedOrder.length) {
              e.preventDefault();
              satRefs.current[dockedOrder[nextPos]]?.focus();
            }
          }
        }} onClick={() => { if (!shortcuts) ball.current?.focus({preventScroll:true}); showInfo(false); run(); }} data-tool="command">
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
  requireSignature?: boolean;
  canDirectQuitRequest?: boolean;
  contextLabel?: string;
  tokenPlaceholder?: string;
}

declare global {
  interface Window {
    quitPrompt?: {
      read(): Promise<PromptContent>;
      choose(index: number): void;
      verifyToken(token: string): Promise<{ ok: boolean; error?: string }>;
      requestQuit?(reason: string): Promise<{ ok: boolean; decision?: string; reason?: string; error?: string }>;
      copyText?(text: string): Promise<void>;
      readClipboardText?(): Promise<string>;
      onApproved?(cb: () => void): () => void;
    };
  }
}

export function QuitPrompt({ theme }: { theme: 'day' | 'night' }) {
  const [content, setContent] = useState<PromptContent>();
  const [reason, setReason] = useState('');
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  useEffect(() => {
    if (!copiedPrompt) return;
    const timer = window.setTimeout(() => setCopiedPrompt(false), COPY_SUCCESS_MS);
    return () => window.clearTimeout(timer);
  }, [copiedPrompt]);
  const [requesting, setRequesting] = useState(false);
  const [showCopyFallback, setShowCopyFallback] = useState(false);
  const [notice, setNotice] = useState('');
  const [token, setToken] = useState('');
  const [error, setError] = useState('');
  const [verifying, setVerifying] = useState(false);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    void window.quitPrompt?.read().then(setContent);
    void window.quitPrompt?.readClipboardText?.().then((clip) => {
      if (clip && clip.startsWith('quit1:')) setToken((prev) => prev || clip);
    });
    const unsubApproved = window.quitPrompt?.onApproved?.(() => {
      setError('');
      setNotice('✓ 已收到数字家长放行授权，正在安全退出…');
    });
    function cancel(e: KeyboardEvent) {
      if (e.key === 'Escape') window.quitPrompt?.choose(0);
    }
    window.addEventListener('keydown', cancel);
    return () => {
      unsubApproved?.();
      window.removeEventListener('keydown', cancel);
    };
  }, [theme]);

  async function handleDirectQuitRequest(e: React.FormEvent) {
    e.preventDefault();
    if (!window.quitPrompt?.requestQuit || requesting) return;
    setRequesting(true);
    setError('');
    setNotice('');
    try {
      const cleanReason = reason.trim() || '测试结束，需要退出托盘';
      const res = await window.quitPrompt.requestQuit(cleanReason);
      if (res?.ok) {
        setNotice(res.reason || '已批准退出，正在安全关闭…');
      } else {
        setShowCopyFallback(true);
        if (res?.reason) {
          setNotice(res.reason);
        } else {
          setError(res?.error || '退出申请未通过');
        }
      }
    } catch (err) {
      setShowCopyFallback(true);
      setError(err instanceof Error ? err.message : '提交退出申请失败');
    } finally {
      setRequesting(false);
    }
  }

  async function handleCopyAgentPrompt(e?: React.FormEvent) {
    e?.preventDefault();
    setError('');
    const promptText = buildQuitPromptForAgent({
      reason: reason.trim() || '测试结束，需要退出托盘',
      contextLabel: content?.contextLabel,
    });
    try {
      if (window.quitPrompt?.copyText) {
        await window.quitPrompt.copyText(promptText);
      } else {
        await navigator.clipboard.writeText(promptText);
      }
      setCopiedPrompt(true);
      setNotice('请将提示词发给外部助手。放行后，本窗口会自动检测并直接退出，无需把退出令复制回来。');

    } catch {
      setError('复制失败，请手动向外部助手发送 request_quit 申请');
    }
  }

  async function handleVerify(e: React.FormEvent) {
    e.preventDefault();
    if (!token.trim() || verifying) return;
    setVerifying(true);
    setError('');
    try {
      const res = await window.quitPrompt?.verifyToken(token.trim());
      if (!res?.ok) {
        setError(res?.error || '退出令签名无效或已过期');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '校验失败，请重试');
    } finally {
      setVerifying(false);
    }
  }

  const canDirect = Boolean(content?.canDirectQuitRequest && window.quitPrompt?.requestQuit);

  return <div className="quit-shell">
    {content && <section className="quit-card" role="alertdialog" aria-labelledby="quit-title" aria-describedby="quit-detail">
      <Hologram/>
      <small>{content.title}</small>
      <h1 id="quit-title">{content.message}</h1>
      <p id="quit-detail">{content.detail}</p>
      {content.requireSignature && (
        <form className="quit-token-form" onSubmit={canDirect ? handleDirectQuitRequest : handleCopyAgentPrompt}>
          <textarea
            className="quit-reason-input"
            rows={2}
            maxLength={200}
            value={reason}
            onChange={(e) => {
              setReason(e.target.value);
              if (error) setError('');
            }}
            placeholder="填写退出理由（留空默认：测试结束，需要退出托盘）" data-tool="settings"
          />
          {notice && <div className="quit-token-notice">{notice}</div>}
          {error && <div className="quit-token-error">{error}</div>}
          {canDirect ? (
            <>
              <button type="submit" className="btn btn-primary" disabled={requesting} data-tool="command">
                {requesting ? '正在提交审批…' : '申请退出'}
              </button>
              <button type="button" className="btn" onClick={() => void handleCopyAgentPrompt()} data-tool="command">
                {copiedPrompt ? <CopySuccess /> : showCopyFallback ? '复制提示词给外部家长复核' : '复制提示词给外部家长'}
              </button>
            </>
          ) : (
            <button type="submit" className="btn btn-primary" data-tool="command">
              {copiedPrompt ? <CopySuccess /> : '一键复制退出提示词（放行后自动退出）'}
            </button>
          )}
        </form>
      )}
      {content.requireSignature && (
        <details className="quit-token-details" open={Boolean(token)}>
          <summary data-tool="command">{token ? '已自动识别剪贴板中的离线退出令（点此确认）' : '离线兜底：手动粘贴退出令（quit1:...）'}</summary>
          <form className="quit-token-form" onSubmit={handleVerify}>
            <input
              type="text"
              className="quit-token-input"
              value={token}
              onChange={(e) => {
                setToken(e.target.value);
                if (error) setError('');
              }}
              placeholder={content.tokenPlaceholder || '粘贴数字家长签署的 quit1:... 退出令'}
              autoComplete="off"
              spellCheck={false} data-tool="protected"
            />
            <button
              type="submit"
              className="btn quit-danger"
              disabled={!token.trim() || verifying} data-tool="command"
            >
              {verifying ? '正在校验签名…' : '验证退出令并退出'}
            </button>
          </form>
        </details>
      )}
      {content.buttons.map((label, i) =>
        <button key={i} autoFocus={i === 0 && !content.requireSignature}
          className={i === 0 && !content.requireSignature ? 'btn btn-primary' : !content.requireSignature && i === content.buttons.length - 1 ? 'btn quit-danger' : 'btn'}
          onClick={() => window.quitPrompt?.choose(i)} data-tool="command">{label}</button>)}
    </section>}
  </div>;
}
