import { useEffect, useState, type FormEvent } from 'react';
import { ModalLayer } from './ModalLayer';
import { Check, Clock, LifeBuoy, Loader2, ShieldCheck, X } from 'lucide-react';
import { emergencyTargetLabel, GLOBAL_EMERGENCY_TARGET } from '../../server/policy.js';
import { COMPANION_ONLINE_WINDOW_MS } from '../engine/companionView';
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
  demo, simulate, onStart, discipline,
  onCancel,
  localGuardian,
  emergencyPermission,
  onOpenSettings,
}: EmergencyModalProps) {
  const [example, setExample] = useState<'offline'|'online'>();
  const canDemo = !!(import.meta.env.DEV && demo && simulate);
  const simulated = canDemo ? example : undefined;
  const offline = simulated ? simulated === 'offline' : Boolean(discipline?.offline);
  const [reason, setReason] = useState('');
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  useEffect(() => {
    if (!open) {
      setExample(undefined);
      setErrorMsg('');
      setReason('');
    }
  }, [open]);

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
  const selfDiscipline = !demo && !simulated && (
    serverOnline === false || agentOnline === false || offline
  );
  const activeRelease = emergency.phase === 'approved' || emergency.phase === 'auto_released';
  // Match machineAcks by requestId only (client startedAt is click time, server startedAt is receipt time).
  const matchingAcks =
    emergency.phase === 'waiting' &&
    !emergency.receivedAt &&
    Boolean(emergency.requestId) &&
    Array.isArray(emergency.machineAcks)
      ? emergency.machineAcks.filter((ack) => ack && ack.requestId === emergency.requestId)
      : [];
  const hasMachineAck = matchingAcks.length > 0;
  const ackSummary = matchingAcks
    .map((ack) => {
      const label = ack.peerName?.trim() || ack.peerId.slice(0, 8);
      if (ack.ackedAt > 0 && Number.isFinite(ack.ackedAt)) {
        return `${label}（${new Date(ack.ackedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}）`;
      }
      return label;
    })
    .join('、');

  const headline = simulated
    ? simulated === 'offline'
      ? '本地演示 · 外部助手离线，仅自律模式'
      : '本地演示 · 外部助手在线，强制守护恢复'
    : emergency.phase === 'waiting'
      ? emergency.receivedAt
        ? demo ? '模拟助手已收件 · 60 秒审批中' : `${agentName} 已收件 · 60 秒审批中`
        : hasMachineAck
          ? '助手机器已收到 · 等待助手判断'
          : '申请已提交 · 等待送达助手机器'
      : activeRelease
        ? emergency.selfGranted ? '离线自律放行生效中' : '全部应用与网站已临时放行'
        : selfDiscipline
          ? '外部助手未连通 · 当前仅自律模式'
          : '提交应急申请，临时放行全部应用与网站';

  const requestGuidance = permissionBlocked
    ? null
    : demo
      ? (simulate
          ? '本地演示：不会发送真实申请，提交后可在这里模拟助手收件与审批结果。'
          : '本地演示：不会发送真实申请。')
      : selfDiscipline
        ? serverOnline === false
          ? '服务当前离线，VIGIL 当前仅作为自律工具，不会强制拦截应用、网站或阻止退出。申请会先保存在本机，服务恢复并送达助手后才开始计时。'
          : `${agentName} 当前未连通${offlineAgo}，VIGIL 当前仅作为自律工具，不会强制拦截应用、网站或阻止退出。申请会保留，助手恢复连接并收件后才开始计时。`
        : '';

  const waitingGuidance = demo
    ? ''
    : selfDiscipline
      ? `${agentName} 当前未连通：当前不会强制拦截；申请会保留，助手恢复连接并收件后才开始计时。`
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

  async function submitEmergency(e?: FormEvent) {
    e?.preventDefault();
    if (busy || permissionBlocked) return;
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
  }

  return (
    <ModalLayer
      className="modal-backdrop emergency-modal-backdrop"
      closing={closing}
      labelledBy="emergency-modal-title"
      onClose={onClose}
      canClose={!busy}
    >
      <div className="modal-card emergency-modal" data-tour="emergency-modal" onClick={(e) => e.stopPropagation()} data-tool="command">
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
          <button
            type="button"
            className="icon-btn"
            disabled={busy}
            onClick={onClose}
            aria-label="关闭窗口" data-tool="command"
          >
            <X size={16} />
          </button>
        </div>

        {simulated ? (
          <div className="emg-demo-panel">
            <div className="emg-demo-head">
              <span>本地演示</span>
              <button type="button" className="btn btn-sm" onClick={() => setExample(undefined)} data-tool="command">退出演示</button>
            </div>
            {simulated === 'offline' ? (
              <>
                <section className="emg-offline-card">
                  <div className="emg-card-head">
                    <strong><ShieldCheck size={15} /> 纯自律模式 · 外部助手离线</strong>
                  </div>
                  <p>模拟助手离线超过 {COMPANION_ONLINE_WINDOW_MS / 1000} 秒：VIGIL 不会强制拦截应用、网站或阻止退出，只保留目标、计时与提醒等自律功能。</p>
                </section>
                <div className="emg-demo-actions">
                  <button type="button" className="btn btn-sm" onClick={() => setExample('online')} data-tool="command">模拟助手恢复心跳</button>
                </div>
              </>
            ) : (
              <>
                <p>已收到有效助手心跳，强制守护已恢复；若心跳中断会回到纯自律模式。</p>
                <div className="emg-demo-actions">
                  <button type="button" className="btn btn-sm" onClick={() => setExample('offline')} data-tool="command">模拟助手离线 {COMPANION_ONLINE_WINDOW_MS / 1000} 秒</button>
                </div>
              </>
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
                    {hasMachineAck ? (
                      <>
                        <strong>助手机器已收到 · 等待助手判断</strong>
                        <p>机器已收到，正在等待助手判断（尚未开始 60 秒计时）。助手可直接批准或拒绝，或先确认收件开始倒计时。</p>
                        <p className="emg-hint" style={{ marginTop: 4 }}>机器回执：{ackSummary}</p>
                      </>
                    ) : (
                      <>
                        <strong>申请已提交 · 等待送达助手机器</strong>
                        <p>{selfDiscipline ? '尚未开始计时；当前仅自律模式，不会强制拦截。' : '尚未开始计时，强制守护继续生效。'}待助手机器收到并由助手本人确认收件后，才开始 60 秒审批。</p>
                      </>
                    )}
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
                    <button type="button" className="btn btn-sm" onClick={() => void simulate('receive')} data-tool="command">模拟助手收件</button>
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
                      style={{ transition: 'stroke-dashoffset 0.25s linear' }}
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
                        <button key={d} type="button" className="btn btn-sm" onClick={() => void simulate(d)} data-tool="command">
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
                }} data-tool="command"
              >
                {busy && <Loader2 size={14} className="spin" />}
                {busy ? '取消中…' : '不需要了，取消申请'}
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
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={onClose} data-tool="command"
              >
                保持放行并关闭
              </button>
              <button
                type="button"
                className="btn btn-primary"
                data-tour="emergency-restore-btn"
                disabled={busy}
                onClick={() => void restoreGuardian()} data-tool="command"
              >
                {busy && <Loader2 size={14} className="spin" />}
                {busy ? '恢复中…' : '急事已办完，恢复守护'}
              </button>
            </div>
            <p className="emg-hint">关闭窗口不会提前结束放行；顶部状态条也可以随时恢复守护。</p>
          </div>
        ) : (
          <div className="emg-flow">
            {selfDiscipline && (
              <section className="emg-offline-card">
                <div className="emg-card-head">
                  <strong><ShieldCheck size={15} /> 外部助手未连通 · 当前仅自律模式</strong>
                  {discipline?.pending ? <span className="emg-pill">待补报 {discipline.pending} 项</span> : null}
                </div>
                <p>
                  无法确认外部助手可达时，VIGIL 不会强制拦截应用、网站或阻止退出。恢复连接并收到有效助手心跳后会自动恢复强制守护。
                </p>
              </section>
            )}

            {denied && (
              <div className={`soft-banner ${revokedSelf ? 'tone-amber' : 'tone-crimson'}`}>
                {revokedSelf
                  ? '离线自律放行已被外部助手撤回，当前限制已恢复。'
                  : selfDiscipline
                    ? `上一次应急申请已被 ${agentName} 拒绝；当前仅自律模式，不会强制拦截。`
                    : `上一次应急申请已被 ${agentName} 拒绝，当前限制继续生效。如情况紧急，可以重新提交。`}
              </div>
            )}

            <StepRail active={1} />

            {permissionBlocked ? (
              <div className="soft-banner tone-amber emg-permission">
                <div>
                  <strong>还没有助手开启「应急审批」</strong>
                  <p>已连接的助手中没有任何一个被允许处理应急申请，提交后无人收件。请先在「偏好设置 → 外部助手」为可信助手打开「应急审批」。</p>
                </div>
                {onOpenSettings && (
                  <button type="button" className="btn btn-sm" onClick={onOpenSettings} data-tool="command">去开启</button>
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

            <form className="emg-form" onSubmit={(e) => void submitEmergency(e)}>
              {!permissionBlocked && (
                <label className="field-group">
                  <span className="field-label">紧急事由（选填，便于之后回顾）</span>
                  <input
                    className="text-input"
                    placeholder="例如：需要临时处理紧急事务"
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    maxLength={100} data-tool="settings"
                  />
                </label>
              )}

              {errorMsg && <div className="soft-banner tone-crimson" role="alert">{errorMsg}</div>}

              <div className="emg-actions">
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={onClose} data-tool="command"
                >
                  暂不需要
                </button>
                <button
                  type="submit"
                  className="btn btn-vermilion"
                  data-tour="emergency-submit-btn"
                  disabled={busy || permissionBlocked} data-tool="command"
                >
                  {busy && <Loader2 size={14} className="spin" />}
                  {busy ? '提交中…' : '提交应急申请'}
                </button>
              </div>
            </form>

            {canDemo && (
              <div className="emg-demo-box">
                <div className="emg-demo-head">
                  <span>开发演示</span>
                  <small>仅本地预览，不发送真实申请</small>
                </div>
                <p>查看助手离线 {COMPANION_ONLINE_WINDOW_MS / 1000} 秒后切换为自律模式，以及恢复心跳后恢复强制守护。</p>
                <button type="button" className="btn btn-sm" onClick={() => setExample('offline')} data-tool="command">
                  模拟助手离线 {COMPANION_ONLINE_WINDOW_MS / 1000} 秒
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </ModalLayer>
  );
}
