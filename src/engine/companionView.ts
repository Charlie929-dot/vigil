import type { CompanionStatus } from '../types';

export const COMPANION_ONLINE_WINDOW_MS = 60_000;
const CLOCK_SKEW_MS = 5_000;

export function isCompanionOnline(lastSeen?: number, now = Date.now()): boolean {
  if (typeof lastSeen !== 'number' || !Number.isFinite(lastSeen)) return false;
  const age = now - lastSeen;
  return age >= -CLOCK_SKEW_MS && age < COMPANION_ONLINE_WINDOW_MS;
}

export function companionLastSeen(
  lastSeen?: number,
  now = Date.now(),
): { online: boolean; label: string; full: string } {
  if (typeof lastSeen !== 'number' || !Number.isFinite(lastSeen)) {
    return { online: false, label: '本次启动后尚无通信记录', full: '尚无通信记录' };
  }
  const full = new Date(lastSeen).toLocaleString();
  const age = Math.max(0, now - lastSeen);
  let label: string;
  if (age < 10_000) label = '刚刚通信';
  else if (age < COMPANION_ONLINE_WINDOW_MS) label = `${Math.floor(age / 1000)} 秒前通信`;
  else if (age < 3_600_000) label = `${Math.floor(age / 60_000)} 分钟前通信`;
  else if (age < 86_400_000) label = `${Math.floor(age / 3_600_000)} 小时前通信`;
  else label = '最后通信 ' + full;
  return { online: isCompanionOnline(lastSeen, now), label, full };
}

export type CompanionSummaryTone = 'off' | 'error' | 'waiting' | 'online' | 'offline';

export interface CompanionSummary {
  tone: CompanionSummaryTone;
  title: string;
  chip?: string;
  detail: string;
  onlineCount: number;
  pairedCount: number;
  pendingCount: number;
}

export function companionSummary({
  enabled,
  status,
  listenError,
  now = Date.now(),
}: {
  enabled: boolean;
  status?: CompanionStatus | null;
  listenError?: string;
  now?: number;
}): CompanionSummary {
  const active = status?.active ?? [];
  const pairedCount = active.length;
  const onlineCount = active.filter((peer) => isCompanionOnline(peer.lastSeen, now)).length;
  const pendingCount = status?.pending.length ?? 0;
  const counts = { onlineCount, pairedCount, pendingCount };
  if (!enabled) {
    return {
      ...counts,
      tone: 'off',
      title: '外部助手未开启',
      detail: '配对 Claude Code、Muse、DeepSeek 等助手，代办延时申请、写入今日小目标或协作修改规则。',
    };
  }
  const error = listenError ?? status?.listenError;
  if (error) {
    return {
      ...counts,
      tone: 'error',
      title: '外部助手端口异常',
      detail: `端口启动失败：${error}。请在「连接地址与网络诊断」检查端口占用。`,
    };
  }
  if (onlineCount > 0) {
    return {
      ...counts,
      tone: 'online',
      title: '外部助手已连接',
      chip: `在线 ${onlineCount}/${pairedCount}`,
      detail: '任一助手保持心跳时强制守护生效；全部离线 60 秒后自动降级为自律模式。',
    };
  }
  if (pairedCount > 0) {
    return {
      ...counts,
      tone: 'offline',
      title: '外部助手离线',
      chip: `0/${pairedCount} 在线`,
      detail: '当前没有助手在线，VIGIL 仅作自律工具；助手恢复心跳后自动恢复强制拦截。',
    };
  }
  if (pendingCount > 0) {
    const waitingClaim = status!.pending.every((item) => item.status === 'approved');
    return {
      ...counts,
      tone: 'waiting',
      title: waitingClaim ? '等待助手领取凭证' : '外部助手待确认',
      detail: waitingClaim
        ? '已确认配对。请助手再次调用 pair 领取凭证，随后保持在线即可启用强制守护。'
        : '请核对下方 6 位数字并确认配对；助手保持在线后启用强制守护。',
    };
  }
  return {
    ...counts,
    tone: 'waiting',
    title: '外部助手已开启',
    chip: '等待配对',
    detail: '复制下方配置给可信助手并核对 6 位数字；适配器启动后自动发送心跳，启用强制守护。',
  };
}
