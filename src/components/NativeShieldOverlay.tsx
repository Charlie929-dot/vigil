import { buildAccessPromptForAgent, buildConfirmPromptForAgent } from '../engine/agentPrompts';
import { createClientMessageId } from '../engine/chatHelpers';
import { normalizeProcessName } from '../engine/policy';
import { useEffect, useState, useRef } from 'react';
import { AlertTriangle, ArrowLeft, Check, Copy, MessageSquare, Timer } from 'lucide-react';
import type { ShieldOverlayPayload } from '../types';
import { Hologram } from './Orbit';
import { UsageCard } from './UsageCard';

interface NativeShieldOverlayProps {
  initialPayload?: ShieldOverlayPayload;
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

function formatOfflineDuration(sinceMs: number | undefined, nowMs: number): string {
  if (!sinceMs || sinceMs <= 0) return '';
  const diffMin = Math.floor(Math.max(0, nowMs - sinceMs) / 60_000);
  if (diffMin < 1) return '刚刚离线';
  if (diffMin < 60) return `已离线 ${diffMin} 分钟`;
  const h = Math.floor(diffMin / 60);
  const m = diffMin % 60;
  return m > 0 ? `已离线 ${h} 小时 ${m} 分` : `已离线 ${h} 小时`;
}

const LOCAL_PREFS_KEY = 'vigil-ui-prefs-v2';

function syncOverlayTheme(): void {
  try {
    const raw = localStorage.getItem(LOCAL_PREFS_KEY);
    const parsed = raw ? (JSON.parse(raw) as { theme?: 'day' | 'night' }) : null;
    document.documentElement.dataset.theme = parsed?.theme === 'night' ? 'night' : 'day';
  } catch {
    document.documentElement.dataset.theme = 'day';
  }
}

export function NativeShieldOverlay({ initialPayload, onInAppAction }: NativeShieldOverlayProps) {
  const [payload, setPayload] = useState<ShieldOverlayPayload>(initialPayload ?? DEFAULT_PAYLOAD);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [copiedPrompt, setCopiedPrompt] = useState(false);

  useEffect(() => {
    syncOverlayTheme();
    const onStorage = (e: StorageEvent) => {
      if (!e.key || e.key === LOCAL_PREFS_KEY) syncOverlayTheme();
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  useEffect(() => {
    if (initialPayload) {
      setNowMs(Date.now());
      setPayload(initialPayload);
    }
  }, [initialPayload]);

  useEffect(() => {
    if (!window.vigilDesktop) return;
    return window.vigilDesktop.onShieldData((data) => {
      syncOverlayTheme();
      setNowMs(Date.now());
      setPayload(data);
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

  const trigger = (action: 'return' | 'negotiate' | 'grace' | 'emergency' | 'report', detail?: string) => {
    if (onInAppAction) {
      return onInAppAction(action, detail);
    }
    return window.vigilDesktop?.shieldAction(action, detail ?? payload.targetName);
  };

  const isCurfew = payload.verdict === 'CURFEW';

  return (
    <div className="native-shield-root">
      <div className={`native-shield-card ${isCurfew ? 'is-curfew' : ''}`}>
        <Hologram />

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

        <h1 style={{ margin: '2px 0 0', fontSize: 21, lineHeight: 1.35, letterSpacing: '-0.01em' }}>
          {payload.headline}
        </h1>

        {payload.usage ? (
          <UsageCard
            usage={payload.usage}
            compact
            onReportDone={isCurfew || payload.localGuardian ? undefined : (item) => trigger('report', item)}
          />
        ) : (
          <p style={{ margin: 0, color: 'var(--ink-secondary)', maxWidth: 420, lineHeight: 1.65 }}>
            {payload.reason}
          </p>
        )}

        {payload.agentMessage && <div className="native-shield-note">{payload.agentMessage}</div>}

        {isEmergencyWaiting ? (
          <div
            className="soft-banner tone-amber"
            style={{ fontSize: 12.5, textAlign: 'left', width: '100%' }}
          >
            <strong>紧急放行倒计时中 · 剩 {emergencyWaitLeftSec} 秒</strong>
            <div style={{ marginTop: 2, opacity: 0.9 }}>
              无需 {payload.agentName} 在线，倒计时结束未收到否决将自动临时放行 30 分钟。
            </div>
          </div>
        ) : isGuardianOffline ? (
          <div
            className="soft-banner tone-amber"
            style={{ fontSize: 12.5, textAlign: 'left', width: '100%' }}
          >
            {payload.serverOnline === false
              ? '本机守护引擎当前未就绪。若遇紧急事务，可直接点击下方「紧急情况」启动 60 秒自动临时放行（30 分钟）。'
              : `${payload.agentName} 当前未在线${offlineDuration ? `（${offlineDuration}）` : ''}，暂时无法即时审批。若遇急事，点击下方「紧急情况」等待 60 秒即可自动放行 30 分钟。`}
          </div>
        ) : null}

        {!isCurfew && payload.localGuardian && window.vigilDesktop?.shieldRequest && (
          <QuickRequest
            key={payload.processName + ':' + payload.presentation}
            app={normalizeProcessName(payload.processName)}
          />
        )}
        <div className="native-shield-actions">
          <button className="btn btn-primary" onClick={() => trigger('return')}>
            <ArrowLeft size={15} />
            回到专注
          </button>

          <button className="btn" onClick={() => trigger('negotiate')}>
            <MessageSquare size={15} />
            {payload.localGuardian ? '完整申请与记录' : '向 ' + payload.agentName + ' 申请访问'}
          </button>

          {!isCurfew && (
            <button
              className="btn"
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
                  if (window.vigilDesktop?.copyText) {
                    await window.vigilDesktop.copyText(promptText);
                  } else {
                    await navigator.clipboard.writeText(promptText);
                  }
                  setCopiedPrompt(true);
                  setTimeout(() => setCopiedPrompt(false), 2500);
                } catch {
                  // ignore clipboard failure
                }
              }}
            >
              {copiedPrompt ? <Check size={15} /> : <Copy size={15} />}
              {copiedPrompt ? '已复制申请提示词' : '复制提示词给外部家长'}
            </button>
          )}

          {!isCurfew && !payload.localGuardian && payload.graceRemaining > 0 && (
            <button className="btn" onClick={() => trigger('grace')}>
              <Timer size={15} />
              收尾宽限 {payload.graceMinutes} 分钟（余 {payload.graceRemaining} 次）
            </button>
          )}

          <button
            className={`btn ${isEmergencyWaiting || isGuardianOffline ? 'btn-vermilion' : 'btn-ghost'}`}
            style={isEmergencyWaiting || isGuardianOffline ? undefined : { color: 'var(--vermilion)' }}
            onClick={() => trigger('emergency')}
          >
            <AlertTriangle size={15} />
            {isEmergencyWaiting
              ? `应急倒计时 ${emergencyWaitLeftSec}s`
              : isGuardianOffline
                ? '60s 本地应急放行'
                : '紧急情况'}
          </button>
        </div>
      </div>
    </div>
  );
}

function QuickRequest({ app }: { app: string }) {
  const [minutes, choose] = useState('15');
  const [custom, enter] = useState('');
  const [reason, write] = useState('');
  const [remaining, set] = useState<number>();
  const [recordKey, setRecordKey] = useState<string>();
  const [rejected, setRejected] = useState<{ id: string; reason: string; minutes: number }>();
  const [copiedConfirm, setCopiedConfirm] = useState(false);
  const [status, show] = useState('');
  const [busy, wait] = useState(false);
  const [cloud, setCloud] = useState(false);
  const [stale, setStale] = useState(false);
  const last = useRef({ key: '', id: '' });
  const duration = Number(minutes || custom);
  const request = window.vigilDesktop!.shieldRequest!;
  useEffect(() => {
    let active = true;
    request({ action: 'overview', app })
      .then((d) => {
        if (active) {
          setCloud(d.inference === 'cloud');
          set(d.remaining);
          setStale(d.fresh === false);
        }
      })
      .catch(() => {
        if (active) show('当前无法快捷申请，请打开完整记录');
      });
    return () => {
      active = false;
    };
  }, [app, request]);
  async function send() {
    if (busy) return;
    const key = JSON.stringify([app, duration, reason]);
    if (last.current.key !== key) last.current = { key, id: createClientMessageId() };
    wait(true);
    setRecordKey(undefined);
    setRejected(undefined);
    show('');
    try {
      const d = await request({ action: 'submit', app, minutes: duration, id: last.current.id, reason });
      set(d.remaining);
      setStale(d.fresh === false);
      setRecordKey(d.key);
      if (d.decision === 'denied' || d.decision === 'need_info') {
        setRejected({ id: last.current.id, reason: d.reason || '', minutes: duration });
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
      show('未确认审批结果，请查询记录或重试');
    } finally {
      wait(false);
    }
  }
  return (
    <fieldset disabled={busy} style={{ width: '100%', border: 0, padding: 0 }}>
      <legend>
        {app} · 可用 {remaining ?? '—'} 分钟
      </legend>
      <div className="request-options">
        {['5', '15', '30', ''].map((v) => (
          <button
            key={v}
            className={'btn btn-sm ' + (minutes === v ? 'btn-primary' : '')}
            onClick={() => choose(v)}
          >
            {v ? v + ' 分钟' : '自定义'}
          </button>
        ))}
        {!minutes && (
          <input
            type="number"
            aria-label="分钟"
            min={1}
            max={60}
            value={custom}
            onChange={(e) => enter(e.target.value)}
          />
        )}
      </div>
      <textarea
        className="text-input"
        placeholder="说明用途，最多 200 字"
        value={reason}
        onChange={(e) => write(e.target.value)}
      />
      <button
        className="btn btn-sm"
        onClick={send}
        disabled={
          stale ||
          !remaining ||
          !reason.trim() ||
          [...reason].length > 200 ||
          !Number.isInteger(duration) ||
          duration < 1 ||
          duration > 60
        }
      >
        {busy ? '审批中…' : cloud ? '提交云端文字审批' : '提交本机审批'} · {[...reason].length}/200
      </button>
      <div role="status">{stale ? '执行器用量待同步，请到完整申请页刷新。' : status}</div>
      {(rejected || recordKey) && (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 4 }}>
          {rejected && (
            <button
              className="btn btn-sm btn-primary"
              onClick={async () => {
                const text = buildConfirmPromptForAgent({
                  id: rejected.id,
                  targetLabel: app,
                  teacherReason: rejected.reason,
                  minutes: rejected.minutes,
                });
                try {
                  if (window.vigilDesktop?.copyText) await window.vigilDesktop.copyText(text);
                  else await navigator.clipboard.writeText(text);
                  setCopiedConfirm(true);
                  setTimeout(() => setCopiedConfirm(false), 2500);
                } catch {
                  // ignore
                }
              }}
            >
              {copiedConfirm ? <Check size={13} /> : <Copy size={13} />}
              {copiedConfirm ? '已复制复核提示词 ✓' : '复制复核提示词给外部家长（confirm）'}
            </button>
          )}
          {recordKey && (
            <button
              className="btn btn-sm"
              onClick={() => window.vigilDesktop?.shieldAction('negotiate', app, recordKey)}
            >
              查看这条申请
            </button>
          )}
        </div>
      )}
    </fieldset>
  );
}
