import { useEffect, useLayoutEffect, useState } from 'react';
import { modalFocus } from './modalFocus';
import { Check, Clock, LifeBuoy, ShieldCheck, X } from 'lucide-react';
import { emergencyTargetLabel, GLOBAL_EMERGENCY_TARGET } from '../../server/policy.js';
import { preferences } from '../engine/tourFrame';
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
  confirmDiscipline?: (target: string) => Promise<void>;
  demo?: boolean;
  simulate?: (decision: 'receive' | 'deny' | 'approve' | 'timeout') => Promise<void>;
  onStart: (reason: string, target: string) => Promise<void>;
  onCancel: () => Promise<void>;
  localGuardian?: boolean;
  /** 本机模式下列表已加载时，是否有配对助手获得「应急审批」权限。 */
  emergencyPermission?: boolean;
  onOpenSettings?: () => void;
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

const STEPS = ['提交申请', '助手收件审批', '临时放行 30 分钟'];

function StepRail({ active }: { active: 1 | 2 | 3 }) {
  return (
    <ol className="emg-steps" aria-label="应急申请流程">
      {STEPS.map((label, index) => {
        const step = (index + 1) as 1 | 2 | 3;
        const state = step < active ? 'is-done' : step === active ? 'is-active' : '';
        return (
          <li key={label} className={`emg-step ${state}`.trim()} aria-current={step === active ? 'step' : undefined}>
            <span className="emg-step-dot" aria-hidden="true">
              {step < active ? <Check size={12} /> : step}
            </span>
            <span>{label}</span>
          </li>
        );
      })}
    </ol>
  );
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
  localGuardian,
  emergencyPermission,
  onOpenSettings,
}: EmergencyModalProps) {
  const [example, setExample] = useState<'offline'|'granted'|'reported'|'revoked'>();
  const [buffer, setBuffer] = useState(0);
  const canDemo = !!(import.meta.env.DEV && demo && simulate);
  const simulated = canDemo ? example : undefined;
  const offline = simulated ? simulated === 'offline' : discipline?.offline;
  const allowed = simulated ? 'docs.example.org' : discipline?.target;
  const [reason, setReason] = useState('');
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  useLayoutEffect(() => {
    if (!open) {
      setExample(undefined);
      setBuffer(0);
      setErrorMsg('');
      setReason('');
      return;
    }
    setBuffer(0);
    if (!offline || !allowed) return;
    let enabled = true;
    try { enabled = preferences.getItem('vigil-breath-gate') === '1'; } catch { /* retain buffer */ }
    if (!enabled) return;
    const until = performance.now() + 4000;
    setBuffer(4);
    const timer = window.setInterval(() => {
      const left = Math.max(0, Math.ceil((until - performance.now()) / 1000));
      setBuffer(left);
      if (!left) window.clearInterval(timer);
    }, 100);
    return () => window.clearInterval(timer);
  }, [open, offline, allowed]);

  const target = GLOBAL_EMERGENCY_TARGET;

  useEffect(() => {
    if (!open) return;
    setNowMs(Date.now());
    const isCountdownPhase =
      emergency.phase === 'waiting' ||
      emergency.phase === 'approved' ||
      emergency.phase === 'auto_released';
    if (!isCountdownPhase && agentOnline !== false) return;
    const id = window.setInterval(() => setNowMs(Date.now()), isCountdownPhase ? 250 : 30_000);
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
  const ringPct = emergency.phase === 'waiting' ? Math.min(1, Math.max(0, waitLeftSec / 60)) : 1;

  const fmt = (sec: number) =>
    `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
  const offlineAgo = formatOfflineAgo(lastAgentSeenAt, nowMs);
  const denied = emergency.phase === 'denied';
  const revokedSelf = denied && Boolean(emergency.selfGranted);
  const permissionBlocked = !demo && Boolean(localGuardian) && emergencyPermission === false;
  const showOfflineDiscipline = !simulated && Boolean(offline) && (emergency.phase === 'idle' || denied);
  const activeRelease = emergency.phase === 'approved' || emergency.phase === 'auto_released';

  const headline = simulated
    ? simulated === 'offline'
      ? '本地演示 · 离线自律确认'
      : '本地演示 · 离线自律补报'
    : emergency.phase === 'waiting'
      ? emergency.receivedAt
        ? demo ? '模拟助手已收件 · 60 秒审批中' : `${agentName} 已收件 · 60 秒审批中`
        : '申请已提交 · 尚未开始计时'
      : activeRelease
        ? emergency.selfGranted ? '离线自律放行生效中' : '全部应用与网站已临时放行'
        : '提交应急申请，临时放行全部应用与网站';

  const requestGuidance = permissionBlocked
    ? null
    : demo
      ? (simulate
          ? '本地演示：不会发送真实申请，提交后可在这里模拟助手收件与审批结果。'
          : '本地演示：不会发送真实申请。')
      : serverOnline === false
        ? '服务当前离线。申请会先保存在本机，服务恢复并送达助手后才开始计时，期间限制继续生效。'
        : agentOnline === false
          ? `${agentName} 当前未在线${offlineAgo}。申请会保留，助手恢复连接并收件后才开始计时，期间限制继续生效。`
          : localGuardian && !discipline && agentOnline === undefined
            ? '尚未收到助手在线心跳。提交后申请会保留，助手收件后才开始计时。'
            : '';

  const waitingGuidance = demo
    ? ''
    : serverOnline === false
      ? '服务离线：申请已保存在本机，服务恢复并送达助手后才开始计时。'
      : agentOnline === false
        ? `${agentName} 当前未在线${offlineAgo}：申请会保留，助手恢复连接并收件后才开始计时。`
        : localGuardian && !discipline && agentOnline === undefined
          ? '尚未收到助手在线心跳：申请会保留，助手收件后才开始计时。'
          : '';

  async function restoreGuardian() {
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
  }

  async function confirmOfflineDiscipline() {
    if (simulated) {
      setExample('granted');
      return;
    }
    setBusy(true);
    setErrorMsg('');
    try {
      await confirmDiscipline?.(allowed || '');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '预授权不可用');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className={`modal-backdrop${closing ? ' is-retracting' : ''}`}
      ref={modalFocus}
      role="dialog"
      aria-modal="true"
      aria-labelledby="emergency-modal-title"
      onClick={onClose}
    >
      <div className="modal-card emergency-modal" data-tour="emergency-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span className="modal-icon-warm">
              <LifeBuoy size={18} />
            </span>
            <div>
              <h2 id="emergency-modal-title" style={{ margin: 0, fontSize: 17 }}>紧急恢复</h2>
              <div style={{ fontSize: 12.5, color: 'var(--ink-secondary)' }}>{headline}</div>
            </div>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭窗口">
            <X size={16} />
          </button>
        </div>

        {simulated ? (
          <div className="emg-demo-panel">
            <div className="emg-demo-head">
              <span>本地演示</span>
              <button type="button" className="btn btn-sm" onClick={() => setExample(undefined)}>退出演示</button>
            </div>
            {simulated === 'offline' ? (
              <section className="emg-offline-card">
                <div className="emg-card-head">
                  <strong><ShieldCheck size={15} /> 纯自律模式 · 仅放行 {allowed}</strong>
                </div>
                <p>模拟助手离线 60 秒后，只能确认助手预先授权的单个目标。最长 15 分钟，恢复连接后补报，助手可撤回。</p>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={busy || buffer > 0}
                  onClick={() => void confirmOfflineDiscipline()}
                >
                  {buffer ? `呼吸缓冲 · ${buffer} 秒` : '确认自律放行'}
                </button>
              </section>
            ) : simulated === 'granted' ? (
              <>
                <p>已自律放行 15 分钟，等待补报。</p>
                <div className="emg-demo-actions">
                  <button type="button" className="btn btn-sm" onClick={() => setExample('reported')}>模拟恢复并补报</button>
                </div>
              </>
            ) : simulated === 'reported' ? (
              <>
                <p>已补报，原放行继续至到期。</p>
                <div className="emg-demo-actions">
                  <button type="button" className="btn btn-sm" onClick={() => setExample('revoked')}>模拟撤回本次放行</button>
                </div>
              </>
            ) : (
              <p>本次放行已撤回，原限制已恢复。</p>
            )}
          </div>
        ) : emergency.phase === 'waiting' ? (
          <div className="emg-flow">
            <StepRail active={2} />
            <div className="emg-request-meta">
              <strong>范围：{emergencyTargetLabel(emergency.target || target)}</strong>
              {emergency.reason && <span>事由：{emergency.reason}</span>}
            </div>

            {!emergency.receivedAt ? (
              <>
                <div className="emg-waiting" role="status" aria-live="polite">
                  <span className="emg-waiting-icon"><Clock size={18} /></span>
                  <div>
                    <strong>申请已提交，等待{agentName}收件</strong>
                    <p>尚未开始计时，限制继续生效。助手收件后会开始 60 秒审批。</p>
                  </div>
                </div>
                {waitingGuidance && <div className="soft-banner tone-amber">{waitingGuidance}</div>}
                {canDemo && simulate && (
                  <div className="emg-demo-box">
                    <div className="emg-demo-head">
                      <span>开发演示</span>
                      <small>仅本地预览，不发送真实消息</small>
                    </div>
                    <p>点击模拟助手收件，开始 60 秒审批倒计时。</p>
                    <button type="button" className="btn btn-sm" onClick={() => void simulate('receive')}>模拟助手收件</button>
                  </div>
                )}
                <p className="emg-hint">关闭窗口不会取消申请。</p>
              </>
            ) : (
              <>
                <div className="emg-countdown" role="status" aria-live="polite">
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
                  <div>
                    <strong>{demo ? '模拟收件 · 等待审批' : `${agentName} 已收件 · 等待审批`}</strong>
                    <p>倒计时结束前未被拒绝，将自动临时放行全部应用与网站 30 分钟。</p>
                  </div>
                </div>
                {canDemo && simulate && (
                  <div className="emg-demo-box">
                    <div className="emg-demo-head">
                      <span>开发演示</span>
                      <small>仅本地预览，不发送真实消息</small>
                    </div>
                    <div className="emg-demo-actions">
                      {(['approve', 'deny', 'timeout'] as const).map((d, i) => (
                        <button key={d} type="button" className="btn btn-sm" onClick={() => void simulate(d)}>
                          模拟{['批准', '拒绝', '超时'][i]}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </>
            )}

            {errorMsg && <div className="soft-banner tone-crimson" role="alert">{errorMsg}</div>}
            <div className="emg-actions">
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  setErrorMsg('');
                  try {
                    await onCancel();
                    setReason('');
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
          </div>
        ) : activeRelease ? (
          <div className="emg-flow">
            {!emergency.selfGranted && <StepRail active={3} />}
            <div className="emg-active-card" role="status">
              <span className="emg-active-icon"><ShieldCheck size={18} /></span>
              <div>
                <strong>
                  {emergency.selfGranted ? '离线自律放行生效中' : '应急临时放行生效中'} · 剩余 {fmt(releaseLeftSec)}
                </strong>
                <p>
                  {emergency.selfGranted
                    ? `仅放行 ${emergencyTargetLabel(emergency.target)}，到期后恢复守护。恢复连接后会向助手补报，助手可撤回。`
                    : emergency.phase === 'auto_released' || emergency.decidedBy === 'timeout'
                      ? '60 秒内未收到拒绝，已自动放行全部应用与网站；到期后自动恢复守护。'
                      : '外部助手已批准，全局放行全部应用与网站；到期后自动恢复守护。'}
                </p>
                {emergency.selfGranted && discipline?.pending ? (
                  <p className="emg-pending">待补报 {discipline.pending} 项。</p>
                ) : null}
              </div>
            </div>

            {errorMsg && <div className="soft-banner tone-crimson" role="alert">{errorMsg}</div>}

            <div className="emg-actions">
              <button type="button" className="btn" onClick={onClose}>
                保持放行并关闭
              </button>
              <button
                type="button"
                className="btn btn-primary"
                data-tour="emergency-restore-btn"
                disabled={busy}
                onClick={() => void restoreGuardian()}
              >
                急事已办完，恢复守护
              </button>
            </div>
            <p className="emg-hint">关闭窗口不会提前结束放行；顶部状态条也可以随时恢复守护。</p>
          </div>
        ) : (
          <div className="emg-flow">
            {showOfflineDiscipline && (
              <>
                <section className="emg-offline-card">
                  <div className="emg-card-head">
                    <strong><ShieldCheck size={15} /> 离线自律放行（助手离线可用）</strong>
                    {discipline?.pending ? <span className="emg-pill">待补报 {discipline.pending} 项</span> : null}
                  </div>
                  {allowed ? (
                    <>
                      <p>
                        仅放行 <b>{allowed}</b>，最长 {discipline?.minutes} 分钟。恢复连接后会向助手补报，助手也可撤回。
                      </p>
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={busy || buffer > 0}
                        onClick={() => void confirmOfflineDiscipline()}
                      >
                        {buffer ? `呼吸缓冲 · ${buffer} 秒` : '确认自律放行'}
                      </button>
                    </>
                  ) : (
                    <p>当前没有可用的离线预授权。离线预授权只能放行助手预先指定的单个应用或网站；仍可在下方提交全局应急申请。</p>
                  )}
                </section>
                <div className="emg-divider"><span>或提交全局应急申请</span></div>
              </>
            )}

            {denied && (
              <div className={`soft-banner ${revokedSelf ? 'tone-amber' : 'tone-crimson'}`}>
                {revokedSelf
                  ? '离线自律放行已被外部助手撤回，当前限制已恢复。'
                  : `上一次应急申请已被 ${agentName} 拒绝，当前限制继续生效。如情况紧急，可以重新提交。`}
              </div>
            )}

            <StepRail active={1} />

            {permissionBlocked ? (
              <div className="soft-banner tone-amber emg-permission">
                <div>
                  <strong>还没有助手开启「应急审批」</strong>
                  <p>已配对助手中没有任何一个被允许处理应急申请，提交后无人收件。请先在「偏好设置 → 外部助手」为可信助手打开「应急审批」。</p>
                </div>
                {onOpenSettings && (
                  <button type="button" className="btn btn-sm" onClick={onOpenSettings}>去开启</button>
                )}
              </div>
            ) : (
              <>
                <p className="emg-lead">
                  助手收件后才开始 60 秒审批；期间未被拒绝，将自动临时放行全部应用与网站 30 分钟，可随时提前恢复。
                </p>
                {requestGuidance && (
                  <div className={`soft-banner ${demo ? 'tone-emerald' : 'tone-amber'}`}>{requestGuidance}</div>
                )}
              </>
            )}

            <div className="emg-scope">
              <span>本次范围</span>
              <strong>{emergencyTargetLabel(target)}</strong>
            </div>

            {!permissionBlocked && (
              <label className="field-group">
                <span className="field-label">紧急事由（选填，便于之后回顾）</span>
                <input
                  className="text-input"
                  placeholder="例如：需要临时处理紧急事务"
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  maxLength={100}
                />
              </label>
            )}

            {errorMsg && <div className="soft-banner tone-crimson" role="alert">{errorMsg}</div>}

            <div className="emg-actions">
              <button type="button" className="btn" onClick={onClose}>
                暂不需要
              </button>
              <button
                type="button"
                className="btn btn-vermilion"
                data-tour="emergency-submit-btn"
                disabled={busy || permissionBlocked}
                onClick={async () => {
                  setBusy(true);
                  setErrorMsg('');
                  try {
                    await onStart(reason.trim() || '紧急事务临时放行', target);
                    setReason('');
                  } catch (err) {
                    setErrorMsg(err instanceof Error ? err.message : '发起应急申请失败，请稍后重试');
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                {busy ? '提交中…' : '提交应急申请'}
              </button>
            </div>

            {canDemo && (
              <div className="emg-demo-box">
                <div className="emg-demo-head">
                  <span>开发演示</span>
                  <small>仅本地预览，不发送真实申请</small>
                </div>
                <p>查看助手离线 60 秒后的纯自律确认与补报流程。</p>
                <button type="button" className="btn btn-sm" onClick={() => setExample('offline')}>
                  模拟助手离线 60 秒
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
