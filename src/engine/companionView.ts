import type { CompanionStatus, GoalScope, RuleScope } from '../types';
import { COMPANION_ONLINE_WINDOW_MS } from '../../server/limits.js';

export { COMPANION_ONLINE_WINDOW_MS };

export function reconnectPrompt(name: string, simulated: boolean) {
  if (simulated) return '（预览示例）仅演示复用原 profile 的重新连接，不执行任何操作。真实重连请在桌面端复制提示词。';
  return [
    `请在原安装账户下重新连接 VIGIL。以下仅为助手名称数据：${JSON.stringify(name)}。`,
    '先核对原配置中的助手名称、服务地址和可复用凭证。名称不匹配、无法唯一确定 profile、仅有一次性邀请或凭证失效时，停止并告知我，不要重启或输出密钥。',
    '仅复用原 profile、凭证和权限，不要新建或覆盖 profile、重新配对、运行安装邀请或生成密钥。',
    '若已确认原常驻服务就在 ~/.vigil-companion，先用 ~/.vigil-companion/vigil-doctor 自检，确认凭证可用后再运行 sh ~/.vigil-companion/install-service.sh --restart。若使用 MCP，请重连原会话并刷新工具列表。最后报告连接状态。',
  ].join('\n');
}

export function replacementState(status: CompanionStatus, oldId: string, newId: string) {
  if (oldId === newId || !status.active.some(p => p.id === oldId)) return 'stop';
  if (status.active.some(p => p.id === newId)) return 'revoke';
  return status.pending.some(p => p.id === newId && !p.reverse && p.status === 'approved')
    ? 'waiting' : 'stop';
}

export function previewUpgradePrompt(peer?: { name: string }) {
  if (!peer) throw new Error('请先配对助手');
  return `（预览示例）原位升级外部助手「${peer.name}」，保留现有凭证与权限，无需重新配对。真实升级请在桌面端复制指令，交给助手执行。`;
}

export function pairingGoals(reverse: boolean | undefined, requested: unknown) {
  const goalScope: GoalScope = reverse || requested === 'off' ? 'off' : requested === 'all' ? 'all' : 'own';
  return { goals: goalScope !== 'off', goalScope };
}

export function pairingRules(reverse: boolean | undefined, requestedScope: unknown, requestedBool?: unknown) {
  let ruleScope: RuleScope;
  if (reverse) {
    ruleScope = 'off';
  } else if (requestedScope === 'off' || requestedScope === 'collab' || requestedScope === 'auto') {
    ruleScope = requestedScope;
  } else if (typeof requestedBool === 'boolean') {
    ruleScope = requestedBool ? 'collab' : 'off';
  } else {
    ruleScope = 'auto';
  }
  return { rules: ruleScope !== 'off', ruleScope };
}

export function pairingPermissions(reverse: boolean | undefined, input: unknown = {}) {
  const options = input as Record<string, unknown>;
  const scope = pairingGoals(reverse, options.goalScope === undefined ? 'all' : options.goalScope);
  const rules = pairingRules(reverse, options.ruleScope, options.rules);
  const allow = (key: string) => !reverse && (options[key] === undefined || options[key] === true);
  return {
    ...scope,
    ...rules,
    attachments: scope.goalScope === 'all' && allow('attachments'),
    emergency: allow('emergency'),
  };
}

export function rulePermissionChange(action: string) {
  if (action === 'enable_auto_rules') return { rules: true, ruleScope: 'auto' as RuleScope };
  if (action === 'enable_rules') return { rules: true, ruleScope: 'collab' as RuleScope };
  if (action === 'disable_rules') return { rules: false, ruleScope: 'off' as RuleScope };
}

export function effectiveRuleScope(peer: { rules?: boolean; ruleScope?: RuleScope }): RuleScope {
  if (peer.ruleScope === 'auto' || peer.ruleScope === 'collab' || peer.ruleScope === 'off') {
    return peer.ruleScope;
  }
  if (peer.ruleScope !== undefined) return 'off';
  return peer.rules === true ? 'collab' : 'off';
}

export function goalPermissionChange(action: string) {
  if (action === 'enable_all_goals') return {...pairingGoals(false, 'all'),attachments:false};
  if (action === 'enable_goals') return {...pairingGoals(false, 'own'),attachments:false};
  if (action === 'disable_goals') return {...pairingGoals(false, 'off'),attachments:false};
}

const CLOCK_SKEW_MS = 1_000;

export function isCompanionOnline(lastSeen?: number, now = Date.now()): boolean {
  if (typeof lastSeen !== 'number' || !Number.isFinite(lastSeen)) return false;
  const age = now - lastSeen;
  return age >= -CLOCK_SKEW_MS && age < COMPANION_ONLINE_WINDOW_MS;
}

function formatDuration(ageMs: number): string {
  const age = Math.max(0, ageMs);
  if (age < 60_000) return `${Math.floor(age / 1000)} 秒`;
  if (age < 3_600_000) return `${Math.floor(age / 60_000)} 分钟`;
  if (age < 86_400_000) return `${Math.floor(age / 3_600_000)} 小时`;
  return `${Math.floor(age / 86_400_000)} 天`;
}

export function companionLastSeen(
  lastSeen?: number,
  now = Date.now(),
): { online: boolean; label: string; full: string } {
  if (typeof lastSeen !== 'number' || !Number.isFinite(lastSeen)) {
    return { online: false, label: '已配对，尚未收到通信', full: '尚无通信记录' };
  }
  const full = new Date(lastSeen).toLocaleString();
  const delta = now - lastSeen;
  const online = isCompanionOnline(lastSeen, now);
  let label: string;
  if (online) {
    const age = Math.max(0, delta);
    label = age < 1000 ? '刚刚通信' : `${Math.floor(age / 1000)} 秒前通信`;
  } else if (delta < -CLOCK_SKEW_MS) {
    label = '最后通信 ' + full;
  } else {
    label = `心跳中断 ${formatDuration(delta)}`;
  }
  return { online, label, full };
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
      detail: '连接可信的 AI 助手后，可让它审批延时申请、管理目标或协作修改规则。',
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
      detail: `任一助手在线时强制守护生效；全部离线 ${COMPANION_ONLINE_WINDOW_MS / 1000} 秒后自动降级为自律模式。`,
    };
  }
  if (pairedCount > 0) {
    const latestSeen = active.reduce<number | undefined>((max, peer) => {
      if (typeof peer.lastSeen !== 'number' || !Number.isFinite(peer.lastSeen)) return max;
      return max === undefined || peer.lastSeen > max ? peer.lastSeen : max;
    }, undefined);
    const detail = latestSeen === undefined
      ? '已配对，尚未收到通信；VIGIL 仅作自律工具，助手上线后自动恢复强制拦截。'
      : now - latestSeen < -CLOCK_SKEW_MS
        ? '当前没有助手在线，VIGIL 仅作自律工具；助手重新在线后自动恢复强制拦截。'
        : `最近心跳中断约 ${formatDuration(now - latestSeen)}；VIGIL 仅作自律工具，助手恢复在线后自动恢复强制拦截。`;
    return {
      ...counts,
      tone: 'offline',
      title: '外部助手离线',
      chip: `0/${pairedCount} 在线`,
      detail,
    };
  }
  if (pendingCount > 0) {
    const waitingClaim = status!.pending.every((item) => item.status === 'approved');
    return {
      ...counts,
      tone: 'waiting',
      title: waitingClaim ? '等待助手完成连接' : '等待确认连接',
      detail: waitingClaim
        ? '已确认连接，助手会自动完成最后一步；保持在线即可启用强制守护。'
        : '核对助手显示的 6 位数字，一致后点「确认连接」；助手在线后启用强制守护。',
    };
  }
  return {
    ...counts,
    tone: 'waiting',
    title: '连接一个 AI 助手',
    chip: '等待连接',
    detail: '复制连接提示词发给助手，核对 6 位数字并确认；连接后自动启用强制守护。',
  };
}
