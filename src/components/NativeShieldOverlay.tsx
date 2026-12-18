import { useEffect, useState } from 'react';
import { AlertTriangle, ArrowLeft, MessageSquare, Moon, Shield, Timer } from 'lucide-react';
import type { ShieldOverlayPayload } from '../types';
import { UsageCard } from './UsageCard';

interface NativeShieldOverlayProps {
  initialPayload?: ShieldOverlayPayload;
  onInAppAction?: (action: 'return' | 'negotiate' | 'grace' | 'emergency' | 'report', detail?: string) => void | Promise<void>;
}

const DEFAULT_PAYLOAD: ShieldOverlayPayload = {
  verdict: 'SHIELD',
  targetName: '应用窗口',
  processName: 'app',
  headline: '当前窗口已暂缓打开',
  reason: '此应用当前处于守护限制范围。',
  matchedRule: 'shield',
  agentName: 'Personal Agent',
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
    payload.emergencyPhase === 'waiting' && Boolean(payload.emergencyWaitEndsAt && payload.emergencyWaitEndsAt > nowMs);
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
  const offlineDuration = isGuardianOffline
    ? formatOfflineDuration(payload.agentOfflineSinceMs, nowMs)
    : '';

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
        <div className={`native-shield-emblem ${isCurfew ? 'is-curfew' : ''}`}>
          {isCurfew ? <Moon size={24} /> : <Shield size={24} />}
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

        <h1 style={{ margin: '2px 0 0', fontSize: 21, lineHeight: 1.35, letterSpacing: '-0.01em' }}>
          {payload.headline}
        </h1>

        {payload.usage ? (
          <UsageCard
            usage={payload.usage}
            compact
            onReportDone={isCurfew ? undefined : (item) => trigger('report', item)}
          />
        ) : (
          <p style={{ margin: 0, color: 'var(--ink-secondary)', maxWidth: 420, lineHeight: 1.65 }}>
            {payload.reason}
          </p>
        )}

        {payload.agentMessage && (
          <div className="native-shield-note">{payload.agentMessage}</div>
        )}

        {isEmergencyWaiting ? (
          <div className="soft-banner tone-amber" style={{ fontSize: 12.5, textAlign: 'left', width: '100%' }}>
            <strong>紧急放行倒计时中 · 剩 {emergencyWaitLeftSec} 秒</strong>
            <div style={{ marginTop: 2, opacity: 0.9 }}>
              无需 {payload.agentName} 在线，倒计时结束未收到否决将自动临时放行 30 分钟。
            </div>
          </div>
        ) : isGuardianOffline ? (
          <div className="soft-banner tone-amber" style={{ fontSize: 12.5, textAlign: 'left', width: '100%' }}>
            {payload.serverOnline === false
              ? '守护服务端当前离线。若遇紧急事务，可直接点击下方「紧急情况」启动 60 秒本机离线自动放行（30 分钟）。'
              : `${payload.agentName} 当前离线${offlineDuration ? `（${offlineDuration}）` : ''}，暂时无法远程审批。若遇急事或云端 PA 故障，点击下方「紧急情况」等待 60 秒即可本机自动放行 30 分钟。`}
          </div>
        ) : null}

        <div className="native-shield-actions">
          <button className="btn btn-primary" onClick={() => trigger('return')}>
            <ArrowLeft size={15} />
            回到专注
          </button>

          <button className="btn" onClick={() => trigger('negotiate')}>
            <MessageSquare size={15} />
            向 {payload.agentName} 申请访问
          </button>

          {!isCurfew && payload.graceRemaining > 0 && (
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
