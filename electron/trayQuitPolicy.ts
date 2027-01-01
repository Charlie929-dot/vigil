import { isCurfewActiveAt } from './policyEval';
import type { SyncEngine, VerifiedServerSnapshot } from './sync';

export interface TrayQuitPolicy {
  allowImmediateQuit: boolean;
  requireSignature: boolean;
  hasSignedQuitPass: boolean;
  outageDegraded: boolean;
  quitPassUntil: number;
  requireConfirm: boolean;
  requireDoubleConfirm: boolean;
  notifyParentOnQuit: boolean;
  inCurfew: boolean;
  shieldActive: boolean;
  emergencyActive: boolean;
  reason:
    | 'not_onboarded'
    | 'assistant_unavailable'
    | 'signed_quit_pass'
    | 'service_outage_degraded'
    | 'emergency_active'
    | 'curfew'
    | 'shield_active'
    | 'guarding';
  headline: string;
  detail: string;
}

export function getTrayAssistantStatus(sync: SyncEngine, agentName: string): string {
  const snap = sync.getSnapshot();
  const brain = snap?.agentBrain;
  // Local Guardian uses signed heartbeats even in mcp_inbox mode.
  if (brain?.localGuardian) return `${agentName} · 外部助手`;
  if (
    (brain?.mode === 'relay' || brain?.mode === 'mcp_inbox') &&
    !sync.relayClient.agentOnline && !snap?.relayPresence?.agentOnline
  ) return '外部助手离线 · 仅自律模式';
  return `${agentName} · 守护运行中`;
}

export function getTrayQuitPolicy(
  snap: VerifiedServerSnapshot | null | undefined,
  nowMs = Date.now(),
  opts?: {
    shieldActive?: boolean;
    outageDegraded?: boolean;
    assistantUnavailable?: boolean;
    protectedByAuthority?: boolean;
  },
): TrayQuitPolicy {
  const shieldActive = Boolean(opts?.shieldActive);
  const outageDegraded = Boolean(opts?.outageDegraded);
  const assistantUnavailable = Boolean(opts?.assistantUnavailable);
  if (!snap || !snap.onboardingDone) {
    if (opts?.protectedByAuthority) {
      // Authority/onboarding is known from the vault, but no verified snapshot is available
      // (locked vault, startup race or first refresh failure): fail closed instead of quitting.
      return {
        allowImmediateQuit: false,
        requireSignature: true,
        hasSignedQuitPass: false,
        outageDegraded: false,
        quitPassUntil: 0,
        requireConfirm: true,
        requireDoubleConfirm: false,
        notifyParentOnQuit: true,
        inCurfew: false,
        shieldActive: false,
        emergencyActive: false,
        reason: 'guarding',
        headline: '退出 VIGIL 需要数字家长签署退出令',
        detail: '本地守护状态尚未就绪，退出仍需数字家长签发的退出令（quit1:...）。',
      };
    }
    return {
      allowImmediateQuit: true,
      requireSignature: false,
      hasSignedQuitPass: false,
      outageDegraded: false,
      quitPassUntil: 0,
      requireConfirm: false,
      requireDoubleConfirm: false,
      notifyParentOnQuit: false,
      inCurfew: false,
      shieldActive: false,
      emergencyActive: false,
      reason: 'not_onboarded',
      headline: '',
      detail: '',
    };
  }

  const agentName = snap.agentName || snap.policy?.agentName || '数字家长';
  const quitPassUntil = Number(snap.quitPassUntil || 0);
  const hasSignedQuitPass = Boolean(snap.quitPassActive && quitPassUntil > nowMs);

  const em = snap.emergency;
  const emergencyActive = Boolean(
    em && (em.phase === 'approved' || em.phase === 'auto_released') && em.releaseEndsAt > nowMs,
  );
  const now = new Date(nowMs);
  const curfewPassActive = Boolean(snap.curfewPassActive && (snap.curfewPassUntil || 0) > nowMs);
  const inCurfew = Boolean(
    snap.policy?.curfew?.enabled &&
      !curfewPassActive &&
      isCurfewActiveAt(snap.policy.curfew, now.getHours() * 60 + now.getMinutes(), now.getDay()),
  );

  if (assistantUnavailable) {
    return {
      allowImmediateQuit: true,
      requireSignature: false,
      hasSignedQuitPass,
      outageDegraded: false,
      quitPassUntil,
      requireConfirm: false,
      requireDoubleConfirm: false,
      notifyParentOnQuit: false,
      inCurfew: false,
      shieldActive: false,
      emergencyActive: false,
      reason: 'assistant_unavailable',
      headline: '外部助手未连通 · 仅自律模式',
      detail: '当前无法确认外部助手可达，VIGIL 不会强制拦截应用或网站，也不阻止退出。恢复连接并收到有效助手心跳后会自动恢复强制守护。',
    };
  }

  if (outageDegraded) {
    return {
      allowImmediateQuit: false,
      requireSignature: false,
      hasSignedQuitPass,
      outageDegraded: true,
      quitPassUntil,
      requireConfirm: true,
      requireDoubleConfirm: false,
      notifyParentOnQuit: true,
      inCurfew,
      shieldActive,
      emergencyActive,
      reason: 'service_outage_degraded',
      headline: '检测到服务或数字家长持续异常，已自动降级',
      detail: '网络正常但守护服务/数字家长持续无法联系（或本地核心组件异常熔断）。你可以直接退出 VIGIL 或使用「一键彻底卸载」；若服务恢复正常，守护将自动恢复。',
    };
  }

  if (hasSignedQuitPass) {
    const leftMin = Math.max(1, Math.ceil((quitPassUntil - nowMs) / 60_000));
    return {
      allowImmediateQuit: false,
      requireSignature: false,
      hasSignedQuitPass: true,
      outageDegraded: false,
      quitPassUntil,
      requireConfirm: true,
      requireDoubleConfirm: false,
      notifyParentOnQuit: true,
      inCurfew,
      shieldActive,
      emergencyActive,
      reason: 'signed_quit_pass',
      headline: `已获得「${agentName}」签署的退出授权令`,
      detail: `退出令剩余有效约 ${leftMin} 分钟。确认退出后将停止本机桌面守护，并向「${agentName}」发送退出通知。`,
    };
  }

  if (inCurfew) {
    return {
      allowImmediateQuit: false,
      requireSignature: true,
      hasSignedQuitPass: false,
      outageDegraded: false,
      quitPassUntil: 0,
      requireConfirm: true,
      requireDoubleConfirm: true,
      notifyParentOnQuit: true,
      inCurfew: true,
      shieldActive,
      emergencyActive,
      reason: 'curfew',
      headline: `夜间宵禁守护中（至 ${snap.policy.curfew.end}），退出需数字家长签署`,
      detail: `与规则修改、临时放行一致，退出托盘需要「${agentName}」签发的退出令（quit1:...）。本次退出尝试已通知数字家长。`,
    };
  }

  if (shieldActive) {
    return {
      allowImmediateQuit: false,
      requireSignature: true,
      hasSignedQuitPass: false,
      outageDegraded: false,
      quitPassUntil: 0,
      requireConfirm: true,
      requireDoubleConfirm: true,
      notifyParentOnQuit: true,
      inCurfew: false,
      shieldActive: true,
      emergencyActive,
      reason: 'shield_active',
      headline: '专注遮罩生效中，退出需数字家长签署',
      detail: `为防止绕过专注遮罩，退出托盘需要「${agentName}」签发的退出令（quit1:...）。本次退出尝试已通知数字家长。`,
    };
  }

  if (emergencyActive) {
    return {
      allowImmediateQuit: false,
      requireSignature: true,
      hasSignedQuitPass: false,
      outageDegraded: false,
      quitPassUntil: 0,
      requireConfirm: true,
      requireDoubleConfirm: false,
      notifyParentOnQuit: true,
      inCurfew: false,
      shieldActive: false,
      emergencyActive: true,
      reason: 'emergency_active',
      headline: '应急放行仅限临时使用，退出守护仍需签署',
      detail: `60 秒应急放行不会解除退出保护。如需关闭 VIGIL，请向「${agentName}」申请签发退出令（quit1:...）。本次尝试已通知数字家长。`,
    };
  }

  return {
    allowImmediateQuit: false,
    requireSignature: true,
    hasSignedQuitPass: false,
    outageDegraded: false,
    quitPassUntil: 0,
    requireConfirm: true,
    requireDoubleConfirm: false,
    notifyParentOnQuit: true,
    inCurfew: false,
    shieldActive: false,
    emergencyActive: false,
    reason: 'guarding',
    headline: '退出 VIGIL 需要数字家长签署退出令',
    detail: `与所有需要签署的权限一样，从托盘退出需「${agentName}」签发退出令（quit1:...）并校验通过。请向数字家长申请或在下方粘贴已签署的退出令。`,
  };
}
