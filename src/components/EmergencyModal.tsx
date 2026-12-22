import { useEffect, useLayoutEffect, useState } from 'react';
import { modalFocus } from './modalFocus';
import { AlertTriangle, ShieldCheck, X } from 'lucide-react';
import { emergencyTarget } from '../../server/policy.js';
import { inTour, preferences } from '../engine/tourFrame';
import type { DisciplineStatus, EmergencyState } from '../types';

interface EmergencyModalProps {
  open: boolean;
  closing?: boolean;
  agentName: string;
  agentOnline?: boolean;
  serverOnline?: boolean;
  lastAgentSeenAt?: number;
  emergency: EmergencyState;
  onClose: () => void;
  discipline?: DisciplineStatus;
  confirmDiscipline?: (target:string) => Promise<void>;
  demo?: boolean;
  simulate?: (decision: 'receive' | 'deny' | 'approve' | 'timeout') => Promise<void>;
  onStart: (reason: string, target: string) => Promise<void>;
  onCancel: () => Promise<void>;
}

function formatOfflineAgo(sinceMs: number | undefined, nowMs: number): string {
  if (!sinceMs || sinceMs <= 0) return '';
  const mins = Math.floor(Math.max(0, nowMs - sinceMs) / 60_000);
  if (mins < 1) return '（刚刚离线）';
  if (mins < 60) return `（已离线 ${mins} 分钟）`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m > 0 ? `（已离线 ${h} 小时 ${m} 分）` : `（已离线 ${h} 小时）`;
}

export function EmergencyModal({
  open,
  closing,
  agentName,
  agentOnline,
  serverOnline,
  lastAgentSeenAt,
  emergency,
  onClose,
  demo, simulate, onStart, discipline, confirmDiscipline,
  onCancel,
}: EmergencyModalProps) {
  const [example, setExample] = useState<'offline'|'granted'|'reported'|'revoked'>();
  const [buffer, setBuffer] = useState(0);
  const canDemo = !!(import.meta.env.DEV && demo && simulate);
  const simulated = canDemo && example;
  const offline = simulated ? example === 'offline' : discipline?.offline;
  const allowed = simulated ? 'docs.example.org' : discipline?.target;
  useLayoutEffect(() => {
    if (!open) { setExample(undefined); setBuffer(0); setErrorMsg(''); return; }
    setBuffer(0);
    if (!offline || !allowed) return;
    let enabled = true;
    try { enabled = preferences.getItem('vigil-breath-gate') === '1'; } catch { /* retain buffer */ }
    if (!enabled) return;
    const until = performance.now()+4000;
    setBuffer(4);
    const timer = window.setInterval(() => {
      const left = Math.max(0, Math.ceil((until-performance.now())/1000));
      setBuffer(left);
      if (!left) window.clearInterval(timer);
    },100);
    return () => window.clearInterval(timer);
  },[open, offline, allowed]);
  const [scope, setScope] = useState(inTour ? 'example.org' : '');
  const target = emergencyTarget(scope);
  const [reason, setReason] = useState('');
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  useEffect(() => {
    if (!open) return;
    setNowMs(Date.now());
    const isCountdownPhase =
      emergency.phase === 'waiting' ||
      emergency.phase === 'approved' ||
      emergency.phase === 'auto_released';
    if (!isCountdownPhase) {
      if (agentOnline !== false) return;
      const slowId = window.setInterval(() => setNowMs(Date.now()), 30_000);
      return () => window.clearInterval(slowId);
    }
    const id = window.setInterval(() => setNowMs(Date.now()), 250);
    return () => window.clearInterval(id);
  }, [open, emergency.phase, agentOnline]);

  useEffect(() => {
    if (!open) {
      setErrorMsg('');
      return;
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const waitLeftSec =
    emergency.phase === 'waiting' ? Math.max(0, Math.ceil((emergency.waitEndsAt - nowMs) / 1000)) : 0;
  const releaseLeftSec =
    emergency.phase === 'approved' || emergency.phase === 'auto_released'
      ? Math.max(0, Math.ceil((emergency.releaseEndsAt - nowMs) / 1000))
      : 0;

  const ringR = 30;
  const ringC = 2 * Math.PI * ringR;
  const ringPct = emergency.phase === 'waiting' ? (60 - waitLeftSec) / 60 : 1;

  const fmt = (sec: number) =>
    `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;

  return (
    <div
      className={`modal-backdrop${closing ? ' is-retracting' : ''}`}
      ref={modalFocus}
      role="dialog"
      aria-modal="true"
      aria-labelledby="emergency-modal-title"
      onClick={onClose}
    >
      <div className="modal-card" data-tour="emergency-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span className="modal-icon-warm">
              <AlertTriangle size={18} />
            </span>
            <div>
              <h2 id="emergency-modal-title" style={{ margin: 0, fontSize: 17 }}>紧急情况通道</h2>
              <div style={{ fontSize: 12.5, color: 'var(--ink-secondary)' }}>
                外部助手审批 · 离线仅允许预授权项目
              </div>
            </div>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭窗口">
            <X size={16} />
          </button>
        </div>

        {canDemo && emergency.phase === 'idle' && <div className="goal-buttons">
          <button className="btn btn-sm" onClick={() => setExample(example ? undefined : 'offline')}>
            {example ? '退出自律演示' : '模拟助手离线 60 秒'}
          </button>
        </div>}
        {!simulated && discipline && <p role="status">
          {discipline.offline ? '纯自律模式 · 其他限制继续生效' : '已收到外部助手心跳'}
          {discipline.pending ? ' · 待补报 ' + discipline.pending + ' 项' : ''}
        </p>}
        {simulated && example !== 'offline' ? <div className="soft-banner tone-amber">
          <strong>本地演示 · docs.example.org</strong>
          {example === 'granted' ? <><p>已自律放行 15 分钟，等待补报。</p>
            <button className="btn" onClick={() => setExample('reported')}>模拟恢复并补报</button></>
          : example === 'reported' ? <><p>已补报，原放行继续至到期。</p>
            <button className="btn" onClick={() => setExample('revoked')}>模拟撤回本次放行</button></>
          : <p>本次放行已撤回，原限制已恢复。</p>}
        </div> : offline && ['idle','denied'].includes(emergency.phase) ? <section className="soft-banner tone-amber">
          <strong>{simulated ? '开发演示 · 纯自律模式' : '离线自律确认'}</strong>
          {allowed ? <>
            <p>仅放行 <b>{allowed}</b>，最长 {simulated ? 15 : discipline?.minutes} 分钟。恢复连接后补报，外部助手可撤回。</p>
            <button className="btn btn-primary" disabled={busy || buffer > 0} onClick={async () => {
              if (simulated) { setExample('granted'); return; }
              setBusy(true);
              try { await confirmDiscipline?.(allowed); }
              catch (err) { setErrorMsg(err instanceof Error ? err.message : '预授权不可用'); }
              finally { setBusy(false); }
            }}>{buffer ? '呼吸缓冲 · ' + buffer + ' 秒' : '确认自律放行'}</button>
          </> : <p>没有可用的预授权，或本次额度已使用。现有限制继续生效。</p>}
          {errorMsg && <p role="alert">{errorMsg}</p>}
        </section> : emergency.phase === 'idle' || emergency.phase === 'denied' ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            {emergency.phase === 'denied' && (
              <div className="soft-banner tone-crimson">
                上一次应急申请已被 {agentName} 否决，当前守护继续生效。
              </div>
            )}

            {(agentOnline === false || serverOnline === false) && (
              <div className="soft-banner tone-amber" style={{ fontSize: 12.5, lineHeight: 1.6 }}>
                {serverOnline === false
                  ? '服务离线，未确认收件前不会计时或放行。'
                  : `检测到 ${agentName} 当前未在线${formatOfflineAgo(lastAgentSeenAt, nowMs)}。外部助手未收件前保持限制。`}
              </div>
            )}

            <p style={{ margin: 0, fontSize: 13.5, color: 'var(--ink-secondary)', lineHeight: 1.65 }}>
              外部助手确认收件后开始 60 秒审批，超时仅放行所选目标 30 分钟。{demo && <strong> 本地演示 · 模拟收件，不外发。</strong>}
            </p>

            <label className="field-group">
              <span className="field-label">仅放行一个应用或网站</span>
              <input className="text-input" placeholder="例如 steam.exe 或 docs.example.com" value={scope}
                onChange={e => setScope(e.target.value)} maxLength={253}/>
              {scope && !target && <small>填写完整进程名或单个域名，浏览器请指定网站。</small>}
            </label>
            <label className="field-group">
              <span className="field-label">简单写下紧急事由（便于之后回顾）</span>
              <input
                className="text-input"
                placeholder="例如：需要临时处理紧急事务"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                maxLength={100}
              />
            </label>

            {errorMsg && <div className="soft-banner tone-crimson">{errorMsg}</div>}

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
              <button type="button" className="btn" onClick={onClose}>
                再等等
              </button>
              <button
                type="button"
                className="btn btn-vermilion"
                data-tour="emergency-submit-btn"
                disabled={busy || !target}
                onClick={async () => {
                  setBusy(true);
                  setErrorMsg('');
                  try {
                    await onStart(reason.trim() || '紧急事务临时放行', target);
                  } catch (err) {
                    setErrorMsg(err instanceof Error ? err.message : '发起应急申请失败，请稍后重试');
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                提交应急申请
              </button>
            </div>
          </div>
        ) : emergency.phase === 'waiting' ? (
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 14, padding: '8px 0' }}>
            <strong>{emergency.target}</strong>
            {demo && simulate && <div className="goal-buttons">
              {!emergency.receivedAt ? <button className="btn" onClick={() => void simulate('receive')}>模拟助手收件</button> :
                <>{(['approve','deny','timeout'] as const).map((d,i) => <button key={d} className="btn" onClick={() => void simulate(d)}>
                  模拟{['批准','拒绝','超时'][i]}</button>)}</>}
            </div>}
            {!emergency.receivedAt ? <p role="status">等待外部助手收件 · 尚未开始计时，限制保持生效</p> : <>
            <svg width="78"  height="78" viewBox="0 0 78 78" role="img" aria-label={`应急倒计时剩余 ${waitLeftSec} 秒`}>
              <circle cx="39" cy="39" r={ringR} fill="none" stroke="var(--surface-muted)" strokeWidth="5" />
              <circle
                cx="39"
                cy="39"
                r={ringR}
                fill="none"
                stroke="var(--vermilion)"
                strokeWidth="5"
                strokeLinecap="round"
                strokeDasharray={ringC}
                strokeDashoffset={ringC * (1 - ringPct)}
                transform="rotate(-90 39 39)"
              />
              <text
                x="39"
                y="44"
                textAnchor="middle"
                fill="var(--ink)"
                fontSize="15"
                fontFamily="var(--font-mono)"
                fontWeight="600"
              >
                {waitLeftSec}s
              </text>
            </svg>
            <div style={{ textAlign: 'center' }}>
              <div style={{ fontWeight: 600, fontSize: 15 }}>{demo ? "模拟收件" : "外部助手已收件"} · 等待审批</div>
              <div style={{ fontSize: 13, color: 'var(--ink-secondary)', marginTop: 4 }}>
                若倒计时结束未收到否决，将自动临时放行 30 分钟
              </div>
            </div>
            </>}
            {errorMsg && <div className="soft-banner tone-crimson" style={{ width: '100%' }}>{errorMsg}</div>}
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                setErrorMsg('');
                try {
                  await onCancel();
                } catch (err) {
                  setErrorMsg(err instanceof Error ? err.message : '取消应急申请失败，请稍后重试');
                } finally {
                  setBusy(false);
                }
              }}
            >
              不需要了，取消申请
            </button>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div className="soft-banner tone-amber" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <ShieldCheck size={18} />
              <div>
                <strong>{emergency.selfGranted ? '自律放行生效中' : '应急临时放行生效中'} · 剩余 {fmt(releaseLeftSec)}</strong>
                <div style={{ fontSize: 12.5, opacity: 0.88 }}>
                  仅放行 {emergency.target}，到期后会自动恢复守护。
                </div>
              </div>
            </div>

            {errorMsg && <div className="soft-banner tone-crimson">{errorMsg}</div>}

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
              <button type="button" className="btn" onClick={onClose}>
                保持放行并关闭
              </button>
              <button
                type="button"
                className="btn btn-primary"
                data-tour="emergency-restore-btn"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  setErrorMsg('');
                  try {
                    await onCancel();
                    onClose();
                  } catch (err) {
                    setErrorMsg(err instanceof Error ? err.message : '恢复守护失败，请稍后重试');
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                急事已办完，恢复守护
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
