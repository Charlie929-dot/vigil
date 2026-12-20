import { useEffect, useState } from 'react';
import { modalFocus } from './modalFocus';
import { AlertTriangle, ShieldCheck, X } from 'lucide-react';
import type { EmergencyState } from '../types';

interface EmergencyModalProps {
  open: boolean;
  closing?: boolean;
  agentName: string;
  agentOnline?: boolean;
  serverOnline?: boolean;
  lastAgentSeenAt?: number;
  emergency: EmergencyState;
  onClose: () => void;
  onStart: (reason: string) => Promise<void>;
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
  onStart,
  onCancel,
}: EmergencyModalProps) {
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
                专为真正突发要事准备，本机独立运行不会卡住
              </div>
            </div>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭窗口">
            <X size={16} />
          </button>
        </div>

        {emergency.phase === 'idle' || emergency.phase === 'denied' ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            {emergency.phase === 'denied' && (
              <div className="soft-banner tone-crimson">
                上一次应急申请已被 {agentName} 否决，当前守护继续生效。
              </div>
            )}

            {(agentOnline === false || serverOnline === false) && (
              <div className="soft-banner tone-amber" style={{ fontSize: 12.5, lineHeight: 1.6 }}>
                {serverOnline === false
                  ? '本机守护引擎当前离线。60 秒应急通道独立运行，到期将自动临时放行 30 分钟。'
                  : `检测到 ${agentName} 当前未在线${formatOfflineAgo(lastAgentSeenAt, nowMs)}。启动下方 60 秒应急通道后，到期将自动临时放行 30 分钟。`}
              </div>
            )}

            <p style={{ margin: 0, fontSize: 13.5, color: 'var(--ink-secondary)', lineHeight: 1.65 }}>
              发起后会通知 <strong>{agentName}</strong>。如果 60 秒内未收到否决，系统会自动为你临时放行 30 分钟，处理完急事后可随时恢复守护。
            </p>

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
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  setErrorMsg('');
                  try {
                    await onStart(reason.trim() || '紧急事务临时放行');
                  } catch (err) {
                    setErrorMsg(err instanceof Error ? err.message : '发起应急申请失败，请稍后重试');
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                发起 60 秒应急申请
              </button>
            </div>
          </div>
        ) : emergency.phase === 'waiting' ? (
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 14, padding: '8px 0' }}>
            <svg width="78" height="78" viewBox="0 0 78 78" role="img" aria-label={`应急倒计时剩余 ${waitLeftSec} 秒`}>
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
              <div style={{ fontWeight: 600, fontSize: 15 }}>正在等待 {agentName} 确认…</div>
              <div style={{ fontSize: 13, color: 'var(--ink-secondary)', marginTop: 4 }}>
                若倒计时结束未收到否决，将自动临时放行 30 分钟
              </div>
            </div>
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
                <strong>应急临时放行生效中 · 剩余 {fmt(releaseLeftSec)}</strong>
                <div style={{ fontSize: 12.5, opacity: 0.88 }}>
                  目前所有应用和网页已暂时开放，到期后会自动恢复守护。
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
