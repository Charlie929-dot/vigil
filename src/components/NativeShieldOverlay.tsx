import { preferences, copyBrowserText } from '../engine/tourFrame';
import { buildAccessPromptForAgent, buildConfirmPromptForAgent } from '../engine/agentPrompts';
import { createClientMessageId } from '../engine/chatHelpers';
import { devDesktopBridge } from '../engine/devDesktopBridge';
import { GUARDIAN_TEMP_MAX_MINUTES, GUARDIAN_TEMP_MIN_MINUTES } from '../../server/limits.js';
import { normalizeProcessName } from '../engine/policy';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, ArrowLeft, Check, ChevronDown, Copy, MessageSquare, RotateCcw, Sparkles, Timer } from 'lucide-react';
import type { ShieldOverlayPayload, VigilDesktopApi } from '../types';
import { Hologram } from './Orbit';
import { UsageCard } from './UsageCard';
import '../styles/guardianReview.css';

interface NativeShieldOverlayProps {
  initialPayload?: ShieldOverlayPayload;
  request?: VigilDesktopApi['shieldRequest'];
  onInAppAction?: (
    action: 'return' | 'negotiate' | 'grace' | 'emergency' | 'report',
    detail?: string,
  ) => void | Promise<void>;
}

const DEFAULT_PAYLOAD: ShieldOverlayPayload = {
  verdict: 'SHIELD',
  targetName: '应用窗口',
  processName: 'app',
  headline: '当前窗口已暂缓打开',
  reason: '此应用当前处于守护限制范围。',
  matchedRule: 'shield',
  agentName: 'Vigil 守护者',
  agentMessage: '',
  graceRemaining: 3,
  graceMinutes: 1,
  curfewEnd: '06:30',
};

const QUICK_REASONS = ['查一下工作资料', '回复一条重要消息', '快速保存收尾'];
const BREATH_GATE_SECONDS = 4;

function readBreathGatePref(): boolean {
  try {
    return preferences.getItem('vigil-breath-gate') === '1';
  } catch {
    return false;
  }
}

function formatOfflineDuration(sinceMs: number | undefined, nowMs: number): string {
  if (!sinceMs || sinceMs <= 0) return '';
  const diffMin = Math.floor(Math.max(0, nowMs - sinceMs) / 60_000);
  if (diffMin < 1) return '刚刚离线';
  if (diffMin < 60) return `已离线 ${diffMin} 分钟`;
  const h = Math.floor(diffMin / 60);
  const m = diffMin % 60;
  return m > 0 ? `已离线 ${h} 小时 ${m} 分` : `已离线 ${h} 小时`;
}

export function NativeShieldOverlay({ initialPayload, request, onInAppAction }: NativeShieldOverlayProps) {
  const [payload, setPayload] = useState<ShieldOverlayPayload>(initialPayload ?? DEFAULT_PAYLOAD);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [copyError, setCopyError] = useState('');
  const [quickOpen, setQuickOpen] = useState(false);
  const [breathGateEnabled, setBreathGateEnabled] = useState(readBreathGatePref);
  const [breathLeftSec, setBreathLeftSec] = useState(0);
  const hologramWrapRef = useRef<HTMLDivElement>(null);
  const copyTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const syncBreath = () => setBreathGateEnabled(readBreathGatePref());
    const onStorage = (e: StorageEvent) => {
      if (!e.key || e.key === 'vigil-breath-gate') syncBreath();
    };
    window.addEventListener('storage', onStorage);
    document.addEventListener('visibilitychange', syncBreath);
    return () => {
      window.removeEventListener('storage', onStorage);
      document.removeEventListener('visibilitychange', syncBreath);
    };
  }, []);

  useEffect(() => {
    if (breathLeftSec <= 0) return;
    const id = window.setTimeout(() => {
      if (breathLeftSec <= 1) {
        setBreathLeftSec(0);
        setQuickOpen(true);
      } else {
        setBreathLeftSec((s) => s - 1);
      }
    }, 1000);
    return () => window.clearTimeout(id);
  }, [breathLeftSec]);

  useEffect(() => {
    if (initialPayload) {
      setNowMs(Date.now());
      setPayload(initialPayload);
      setQuickOpen(false);
      setBreathLeftSec(0);
    }
  }, [initialPayload]);

  useEffect(() => {
    if (!window.vigilDesktop) return;
    return window.vigilDesktop.onShieldData((data) => {
      setNowMs(Date.now());
      setPayload(data);
      setQuickOpen(false);
      setBreathLeftSec(0);
    });
  }, []);

  const isEmergencyWaiting =
    payload.emergencyPhase === 'waiting' &&
    Boolean(payload.emergencyWaitEndsAt && payload.emergencyWaitEndsAt > nowMs);
  const isGuardianOffline = payload.agentOnline === false;

  useEffect(() => {
    if (!isEmergencyWaiting && !isGuardianOffline) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [isEmergencyWaiting, isGuardianOffline]);

  const emergencyWaitLeftSec =
    payload.emergencyPhase === 'waiting' && payload.emergencyWaitEndsAt
      ? Math.max(0, Math.ceil((payload.emergencyWaitEndsAt - nowMs) / 1000))
      : 0;
  const offlineDuration = isGuardianOffline ? formatOfflineDuration(payload.agentOfflineSinceMs, nowMs) : '';

  const trigger = useCallback(
    (action: 'return' | 'negotiate' | 'grace' | 'emergency' | 'report', detail?: string) => {
      if (onInAppAction) {
        return onInAppAction(action, detail);
      }
      return window.vigilDesktop?.shieldAction(action, detail ?? payload.targetName);
    },
    [onInAppAction, payload.targetName],
  );

  // Esc returns to focus immediately (or blurs active input first if typing).
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return;
      const active = document.activeElement;
      if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
        active.blur();
        return;
      }
      e.preventDefault();
      void trigger('return');
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [trigger]);

  const isCurfew = payload.verdict === 'CURFEW';
  const canQuickRequest =
    !isCurfew &&
    !payload.disciplineOffline &&
    Boolean(
      payload.localGuardian &&
        (request || (typeof window !== 'undefined' && window.vigilDesktop?.shieldRequest) || devDesktopBridge),
    );
  const toneClass = isCurfew ? 'is-curfew' : isEmergencyWaiting ? 'is-emergency' : 'is-focus';
  const targetLabel = (payload.targetName || payload.processName || '').trim();

  return (
    <div
      className={`native-shield-root ${toneClass}`}
      onPointerMove={(e) => {
        const el = hologramWrapRef.current;
        if (!el) return;
        const rect = el.getBoundingClientRect();
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const lx = Math.max(-7, Math.min(7, (e.clientX - cx) * 0.025));
        const ly = Math.max(-5, Math.min(5, (e.clientY - cy) * 0.025));
        el.style.setProperty('--lookX', `${lx.toFixed(1)}px`);
        el.style.setProperty('--lookY', `${ly.toFixed(1)}px`);
      }}
      onPointerLeave={() => {
        const el = hologramWrapRef.current;
        if (!el) return;
        el.style.removeProperty('--lookX');
        el.style.removeProperty('--lookY');
      }}
    >
      <div className={`native-shield-card ${toneClass}`}>
        <div className="shield-hero">
          <div className="shield-aura-wrap" ref={hologramWrapRef}>
            <span className="shield-breath-ring" aria-hidden="true" />
            <Hologram />
          </div>

          <div className="native-shield-chips">
            <span className={`chip ${isCurfew ? 'chip-crimson' : 'chip-vermilion'}`}>
              {isCurfew ? `夜间休息时段 · 至 ${payload.curfewEnd}` : `${payload.agentName} · 专注守护`}
            </span>
            {payload.agentStatusText && (
              <span className={`chip ${payload.agentOnline ? 'chip-emerald' : ''}`}>
                {payload.agentStatusText}
              </span>
            )}
          </div>

          <h1 className="shield-headline">{payload.headline}</h1>

          {targetLabel && (
            <div className="shield-target-pill" title={targetLabel}>
              {targetLabel}
            </div>
          )}
        </div>

        {payload.usage ? (
          <UsageCard
            usage={payload.usage}
            compact
            onReportDone={isCurfew || payload.localGuardian ? undefined : (item) => trigger('report', item)}
          />
        ) : (
          <p className="shield-reason">{payload.reason}</p>
        )}

        {payload.agentMessage && <div className="native-shield-note">{payload.agentMessage}</div>}

        {isEmergencyWaiting ? (
          <div className="soft-banner tone-amber shield-banner">
            <strong>紧急放行倒计时中 · 剩 {emergencyWaitLeftSec} 秒</strong>
            <div style={{ marginTop: 2, opacity: 0.9 }}>
              外部助手已收件。到期未拒绝，将全局放行全部应用与网站 30 分钟。
            </div>
          </div>
        ) : isGuardianOffline ? (
          <div className="soft-banner tone-amber shield-banner">
            {payload.serverOnline === false
              ? '本机守护引擎未就绪。未收到外部助手确认，限制保持生效。'
              : `${payload.agentName} 当前未在线${offlineDuration ? `（${offlineDuration}）` : ''}，暂时无法即时审批。点击「紧急恢复」提交申请，外部助手收件后才开始计时。`}
          </div>
        ) : null}

        <div className="shield-primary-bar">
          <button className="btn btn-primary shield-return-btn" onClick={() => trigger('return')} data-tool="command">
            <ArrowLeft size={16} />
            <span>回到专注</span>
            <kbd className="shield-kbd">Esc</kbd>
          </button>

          {payload.disciplineOffline ? (
            <button className="btn" onClick={() => trigger('emergency')} data-tool="command">自律放行</button>
          ) : canQuickRequest ? (
            <button
              className={`btn shield-quick-toggle${quickOpen || breathLeftSec > 0 ? ' is-open' : ''}`}
              data-tour="shield-quick-btn"
              aria-expanded={quickOpen}
              onClick={() => {
                if (quickOpen) {
                  setQuickOpen(false);
                  return;
                }
                if (breathLeftSec > 0) {
                  setBreathLeftSec(0);
                  return;
                }
                if (breathGateEnabled) {
                  setBreathLeftSec(BREATH_GATE_SECONDS);
                } else {
                  setQuickOpen(true);
                }
              }} data-tool="command"
            >
              <Sparkles size={15} />
              <span>{breathLeftSec > 0 ? `呼吸缓冲 ${breathLeftSec}s` : '快捷申请'}</span>
              <ChevronDown size={14} className="shield-chevron" />
            </button>
          ) : (
            <button className="btn" onClick={() => trigger('negotiate')} data-tool="command">
              <MessageSquare size={15} />
              <span>向 {payload.agentName} 申请访问</span>
            </button>
          )}
        </div>

        {canQuickRequest && breathLeftSec > 0 && (() => {
          const r = 21;
          const circ = 2 * Math.PI * r;
          const progress = Math.max(0, Math.min(1, (BREATH_GATE_SECONDS - breathLeftSec) / BREATH_GATE_SECONDS));
          const offset = circ * (1 - progress);
          const rhythmText = breathLeftSec > Math.ceil(BREATH_GATE_SECONDS / 2) ? '慢慢吸气…' : '缓缓呼气…';
          return (
            <div className="shield-breath-gate" data-tour="shield-breath-gate" role="status" aria-live="polite">
              <div className="breath-gate-orb" aria-hidden="true">
                <svg className="breath-gate-ring-svg" viewBox="0 0 48 48">
                  <circle className="breath-gate-ring-track" cx="24" cy="24" r={r} />
                  <circle
                    className="breath-gate-ring-progress"
                    cx="24"
                    cy="24"
                    r={r}
                    strokeDasharray={circ}
                    strokeDashoffset={offset}
                  />
                </svg>
                <span>{breathLeftSec}</span>
              </div>
              <div className="breath-gate-copy">
                <strong>{rhythmText}（{breathLeftSec}s）</strong>
                <span>确认此刻真的需要打开「{targetLabel || '该应用'}」，倒计时结束自动展开申请</span>
              </div>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => setBreathLeftSec(0)} data-tool="command"
              >
                取消缓冲
              </button>
            </div>
          );
        })()}

        {canQuickRequest && quickOpen && (
          <QuickRequest
            onRecord={onInAppAction ? key => onInAppAction('negotiate', key) : undefined}
            onEnterApp={() => void trigger('return')}
            service={request}
            key={payload.processName + ':' + payload.presentation}
            app={normalizeProcessName(payload.processName)}
          />
        )}

        {copyError && (
          <div role="alert" className="lg-alert-inline" style={{ margin: 0 }}>
            {copyError}
          </div>
        )}

        <div className="native-shield-actions shield-secondary-bar">
          {canQuickRequest && (
            <button className="btn btn-sm btn-ghost" onClick={() => trigger('negotiate')} data-tool="command">
              <MessageSquare size={14} />
              打开完整申请页
            </button>
          )}

          {!isCurfew && (
            <button
              className="btn btn-sm btn-ghost"
              onClick={async () => {
                const isDomainTarget =
                  Boolean(payload.targetName) &&
                  /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(payload.targetName.trim());
                const promptText = buildAccessPromptForAgent({
                  kind: isDomainTarget ? 'domain' : 'app',
                  target: isDomainTarget
                    ? payload.targetName.trim().toLowerCase()
                    : normalizeProcessName(payload.processName || payload.targetName),
                  minutes: 15,
                });
                try {
                  setCopyError('');
                  if (window.vigilDesktop?.copyText) {
                    await window.vigilDesktop.copyText(promptText);
                  } else {
                    await copyBrowserText(promptText);
                  }
                  if (!mountedRef.current) return;
                  setCopiedPrompt(true);
                  if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
                  copyTimerRef.current = window.setTimeout(() => {
                    copyTimerRef.current = null;
                    if (mountedRef.current) setCopiedPrompt(false);
                  }, 2500);
                } catch {
                  if (mountedRef.current) setCopyError('复制提示词失败，请允许剪贴板访问后重试。');
                }
              }} data-tool="command"
            >
              {copiedPrompt ? <Check size={14} /> : <Copy size={14} />}
              {copiedPrompt ? '已复制提示词' : '复制提示词给外部家长'}
            </button>
          )}

          {!isCurfew && !payload.localGuardian && payload.graceRemaining > 0 && (
            <button className="btn btn-sm btn-ghost" onClick={() => trigger('grace')} data-tool="command">
              <Timer size={14} />
              收尾宽限 {payload.graceMinutes} 分钟（余 {payload.graceRemaining} 次）
            </button>
          )}

          <button
            className={`btn btn-sm ${isEmergencyWaiting || isGuardianOffline ? 'btn-vermilion' : 'btn-ghost'}`}
            style={isEmergencyWaiting || isGuardianOffline ? undefined : { color: 'var(--vermilion)' }}
            onClick={() => trigger('emergency')} data-tool="command"
          >
            <AlertTriangle size={14} />
            {isEmergencyWaiting
              ? `应急倒计时 ${emergencyWaitLeftSec}s`
              : '紧急恢复'}
          </button>
        </div>
      </div>
    </div>
  );
}

const DEMO_SHIELD_REQUEST: NonNullable<NonNullable<typeof window.vigilDesktop>['shieldRequest']> =
  async (rawInput) => {
    const input = rawInput as { action?: string; minutes?: number; reason?: string };
    if (input.action === 'overview') {
      return { fresh: true, remaining: 30 };
    }
    await new Promise((r) => setTimeout(r, 420));
    return {
      key: undefined,
      fresh: true,
      remaining: Math.max(0, 30 - (input.minutes ?? 15)),
      decision: 'approved',
      minutes: input.minutes ?? 15,
      reason: `已放行「${input.reason || '学习查资料'}」`,
    };
  };

function QuickRequest({ app, service, onRecord, onEnterApp }: {
  app: string;
  service?: VigilDesktopApi['shieldRequest'];
  onRecord?: (key: string) => void;
  onEnterApp?: () => void;
}) {
  const [minutes, choose] = useState('15');
  const [custom, enter] = useState('');
  const [reason, write] = useState('');
  const [prevReason, setPrevReason] = useState<string | null>(null);
  const [remaining, set] = useState<number>();
  const [unlimited, setUnlimited] = useState(false);
  const [recordKey, setRecordKey] = useState<string>();
  const [outcomeTone, setOutcomeTone] = useState<'approved' | 'denied' | 'neutral' | null>(null);
  const [rejected, setRejected] = useState<{ id: string; reason: string; minutes: number }>();
  const [copiedConfirm, setCopiedConfirm] = useState(false);
  const [confirmCopyError, setConfirmCopyError] = useState('');
  const [status, show] = useState('');
  const [busy, wait] = useState(false);
  const [stale, setStale] = useState(false);
  const last = useRef({ key: '', id: '' });
  const reasonRef = useRef<HTMLTextAreaElement>(null);
  const confirmCopyTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const duration = Number(minutes || custom);
  const length = [...reason].length;
  const validDuration = Number.isInteger(duration) && duration >= GUARDIAN_TEMP_MIN_MINUTES && duration <= GUARDIAN_TEMP_MAX_MINUTES;
  const request: NonNullable<NonNullable<typeof window.vigilDesktop>['shieldRequest']> =
    service ?? window.vigilDesktop?.shieldRequest ?? DEMO_SHIELD_REQUEST;
  const requestRef = useRef(request);
  requestRef.current = request;
  const canSubmit = !busy && !stale && (unlimited || Boolean(remaining)) && Boolean(reason.trim()) && length <= 200 && validDuration;

  useEffect(() => {
    mountedRef.current = true;
    reasonRef.current?.focus();
    return () => {
      mountedRef.current = false;
      if (confirmCopyTimerRef.current !== null) {
        window.clearTimeout(confirmCopyTimerRef.current);
        confirmCopyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    let active = true;
    requestRef.current({ action: 'overview', app })
      .then((d) => {
        if (active) {
          set(d.remaining);
          setUnlimited(Boolean(d.unlimited));
          setStale(d.fresh === false);
        }
      })
      .catch(() => {
        if (active) show('当前无法快捷申请，请打开完整记录');
      });
    return () => {
      active = false;
    };
  }, [app]);

  async function send() {
    if (!canSubmit) return;
    const key = JSON.stringify([app, duration, reason]);
    if (last.current.key !== key) last.current = { key, id: createClientMessageId() };
    wait(true);
    setRecordKey(undefined);
    setRejected(undefined);
    setOutcomeTone(null);
    setConfirmCopyError('');
    show('');
    try {
      const d = await request({ action: 'submit', app, minutes: duration, id: last.current.id, reason });
      if (!mountedRef.current) return;
      set(d.remaining);
      setUnlimited(Boolean(d.unlimited));
      setStale(d.fresh === false);
      setRecordKey(d.key);
      if (d.decision === 'approved' || d.decision === 'partial') {
        setOutcomeTone('approved');
      } else if (d.decision === 'denied' || d.decision === 'need_info') {
        setOutcomeTone('denied');
        setRejected({ id: last.current.id, reason: d.reason || '', minutes: duration });
      } else {
        setOutcomeTone('neutral');
      }
      const labels = {
        approved: '已批准',
        partial: '部分批准',
        denied: '已拒绝',
        need_info: '请在完整记录中补充理由',
        pending: '审批中',
      };
      show(
        d.decision
          ? labels[d.decision] + (d.minutes ? ' ' + d.minutes + ' 分钟' : '') + ' · ' + d.reason
          : '请查询完整记录',
      );
    } catch {
      if (mountedRef.current) {
        setOutcomeTone('denied');
        show('未确认审批结果，请查询记录或重试');
      }
    } finally {
      if (mountedRef.current) wait(false);
    }
  }

  return (
    <fieldset className="shield-request" disabled={busy}>
      <legend>
        <span>快捷申请 · {app}</span>
        <span>可用 {unlimited ? '不限' : remaining ?? '—'} 分钟</span>
      </legend>
      {!unlimited && remaining === 0 && (
        <div role="status" className="shield-outcome is-denied">
          今日额外额度已用完，暂时无法提交快捷申请，可在完整记录中查看审批历史。
        </div>
      )}
      <div className="request-options" role="group" aria-label="申请时长">
        {['5', '15', '30', ''].map((v) => (
          <button
            key={v}
            type="button"
            className="btn btn-sm"
            aria-pressed={minutes === v}
            onClick={() => choose(v)} data-tool="command"
          >
            {v ? v + ' 分钟' : '自定义'}
          </button>
        ))}
      </div>
      {!minutes && (
        <label className="shield-duration">
          自定义时长
          <input
            type="number"
            aria-label="分钟"
            className="text-input"
            placeholder={`${GUARDIAN_TEMP_MIN_MINUTES}–${GUARDIAN_TEMP_MAX_MINUTES}`}
            autoFocus
            min={GUARDIAN_TEMP_MIN_MINUTES}
            max={GUARDIAN_TEMP_MAX_MINUTES}
            aria-invalid={!!custom && !validDuration}
            value={custom}
            onChange={(e) => enter(e.target.value)} data-tool="settings"
          />
          分钟
        </label>
      )}
      <div className="shield-quick-chips" role="group" aria-label="常用理由">
        {QUICK_REASONS.map((preset) => (
          <button
            key={preset}
            type="button"
            className="shield-reason-chip"
            aria-pressed={reason.trim() === preset}
            onClick={() => {
              const trimmed = reason.trim();
              if (!trimmed || QUICK_REASONS.includes(trimmed)) {
                setPrevReason(null);
                write(preset);
              } else if (!trimmed.includes(preset)) {
                setPrevReason(reason);
                write(`${trimmed}；${preset}`);
              }
            }} data-tool="command"
          >
            {preset}
          </button>
        ))}
        {prevReason !== null && (
          <button
            type="button"
            className="shield-chip-undo"
            onClick={() => {
              write(prevReason);
              setPrevReason(null);
            }} data-tool="command"
          >
            <RotateCcw size={11} />
            撤销追加
          </button>
        )}
      </div>
      <textarea
        ref={reasonRef}
        className="text-input"
        aria-label="申请理由"
        aria-invalid={length > 200}
        placeholder="说明这次需要使用的原因…（Ctrl + Enter 提交）"
        value={reason}
        onChange={(e) => {
          write(e.target.value);
          if (prevReason !== null) setPrevReason(null);
        }}
        onKeyDown={(e) => {
          if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && canSubmit) {
            e.preventDefault();
            void send();
          }
        }} data-tool="settings"
      />
      <div className="shield-submit">
        <span>{length} / 200 字</span>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          onClick={send}
          disabled={!canSubmit} data-tool="command"
        >
          {busy ? '审批中…' : '提交审批'}
        </button>
      </div>
      {(stale || status) && (
        <div
          role="status"
          className={
            stale
              ? 'shield-outcome is-denied'
              : outcomeTone === 'approved'
                ? 'shield-outcome is-approved'
                : outcomeTone === 'denied'
                  ? 'shield-outcome is-denied'
                  : 'shield-outcome'
          }
        >
          <span>{stale ? '执行器用量待同步，请到完整申请页刷新。' : status}</span>
          {outcomeTone === 'approved' && onEnterApp && (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button type="button" className="btn btn-primary btn-sm" onClick={onEnterApp} data-tool="command">
                立即进入应用
              </button>
            </div>
          )}
        </div>
      )}
      {confirmCopyError && (
        <div role="alert" className="lg-alert-inline" style={{ margin: 0 }}>
          {confirmCopyError}
        </div>
      )}
      {(rejected || recordKey) && (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 4 }}>
          {rejected && (
            <button
              type="button"
              className="btn btn-sm btn-primary"
              onClick={async () => {
                const text = buildConfirmPromptForAgent({
                  id: rejected.id,
                  targetLabel: app,
                  teacherReason: rejected.reason,
                  minutes: rejected.minutes,
                });
                try {
                  setConfirmCopyError('');
                  if (window.vigilDesktop?.copyText) await window.vigilDesktop.copyText(text);
                  else await copyBrowserText(text);
                  if (!mountedRef.current) return;
                  setCopiedConfirm(true);
                  if (confirmCopyTimerRef.current !== null) window.clearTimeout(confirmCopyTimerRef.current);
                  confirmCopyTimerRef.current = window.setTimeout(() => {
                    confirmCopyTimerRef.current = null;
                    if (mountedRef.current) setCopiedConfirm(false);
                  }, 2500);
                } catch {
                  if (mountedRef.current) setConfirmCopyError('复制复核提示词失败，请手动查看完整记录。');
                }
              }} data-tool="command"
            >
              {copiedConfirm ? <Check size={13} /> : <Copy size={13} />}
              {copiedConfirm ? '已复制复核提示词 ✓' : '复制复核提示词给外部家长（confirm）'}
            </button>
          )}
          {recordKey && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => onRecord && recordKey ? onRecord(recordKey) : window.vigilDesktop?.shieldAction('negotiate', app, recordKey)} data-tool="command"
            >
              查看这条申请
            </button>
          )}
        </div>
      )}
    </fieldset>
  );
}
