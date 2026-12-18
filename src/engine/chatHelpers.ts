import type {
  AgentBrainInfo,
  AppGroup,
  GuardianMessage,
  GuardianProposal,
  PendingChatState,
  ProposalAction,
} from '../types';

export const MAX_CHAT_TEXT_LENGTH = 4000;
export const PROPOSAL_TTL_MS = 15 * 60 * 1000;
export const STALLED_PENDING_THRESHOLD_SEC = 45;
export const PA_RECONNECT_GRACE_MS = 5 * 60 * 1000;

export function isPaTransientlyReconnecting(
  agentBrain: AgentBrainInfo | undefined,
  relayOnline: boolean,
  nowMs = Date.now(),
  graceMs = PA_RECONNECT_GRACE_MS,
): boolean {
  if (!agentBrain || relayOnline || agentBrain.relayOnline) return false;
  if (agentBrain.mode !== 'relay') return false;
  const lastSeen = Number(agentBrain.lastAgentSeenAt || 0);
  if (!Number.isFinite(lastSeen) || lastSeen <= 0) return false;
  const age = nowMs - lastSeen;
  return age >= 0 && age < graceMs;
}

export interface OptimisticChatMessage {
  id: string;
  text: string;
  createdAt: number;
}

export interface BrainBadgeMeta {
  label: string;
  cls: string;
  online: boolean;
  offlineServer?: boolean;
}

export interface ProposalActionDetailRow {
  label: string;
  value: string;
}

export interface ProposalActionDetails {
  badge: string;
  rows: ProposalActionDetailRow[];
}

export function createClientMessageId(): string {
  const randomPart =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 12)
      : Math.random().toString(36).slice(2, 12);
  return `msg-${Date.now()}-${randomPart}`;
}

export function clipProposalText(raw: string | undefined | null, maxLen: number): string {
  const normalized = String(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) return '';
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export function getBrainBadgeMeta(
  agentBrain: AgentBrainInfo | undefined,
  relayOnline: boolean,
  isLlmReady: boolean,
  isOutdatedServer: boolean,
  serverOnline = true,
  nowMs = Date.now(),
): BrainBadgeMeta {
  if (!serverOnline) {
    return { label: '服务端离线', cls: 'chip-crimson', online: false, offlineServer: true };
  }
  if (isOutdatedServer) {
    return { label: '服务端需更新', cls: 'chip-brass', online: false };
  }
  if (relayOnline || agentBrain?.relayOnline) {
    return { label: 'PA 实时在线', cls: 'chip-emerald', online: true };
  }
  const mode = agentBrain?.mode || 'unconfigured';
  if (mode === 'webhook') {
    return { label: 'Webhook 已接入', cls: 'chip-emerald', online: true };
  }
  if (mode === 'relay' && isPaTransientlyReconnecting(agentBrain, relayOnline, nowMs)) {
    return { label: 'PA 重连中 · 自动排队', cls: 'chip-brass', online: false };
  }
  if (mode === 'relay' || mode === 'mcp_inbox') {
    return { label: 'PA 离线 · 消息排队', cls: 'chip-brass', online: false };
  }
  if (mode === 'llm' || (mode === 'unconfigured' && (agentBrain?.llmConfigured || isLlmReady))) {
    return { label: '内置 LLM 就绪', cls: 'chip-emerald', online: true };
  }
  return { label: '未配置家长', cls: '', online: false };
}

export function getProposalExpiresAt(
  proposal: Pick<GuardianProposal, 'createdAt' | 'expiresAt'>,
  msgTimestamp: number,
): number {
  if (typeof proposal.expiresAt === 'number' && Number.isFinite(proposal.expiresAt) && proposal.expiresAt > 0) {
    return proposal.expiresAt;
  }
  const baseTs =
    typeof proposal.createdAt === 'number' && Number.isFinite(proposal.createdAt) && proposal.createdAt > 0
      ? proposal.createdAt
      : msgTimestamp;
  return baseTs + PROPOSAL_TTL_MS;
}

export function isProposalExpired(
  proposal: Pick<GuardianProposal, 'status' | 'createdAt' | 'expiresAt'>,
  msgTimestamp: number,
  nowMs: number,
): boolean {
  if (proposal.status === 'expired') return true;
  if (proposal.status !== 'pending') return false;
  return nowMs >= getProposalExpiresAt(proposal, msgTimestamp);
}

export function getEffectiveProposalStatus(
  proposal: Pick<GuardianProposal, 'status' | 'createdAt' | 'expiresAt'>,
  msgTimestamp: number,
  nowMs: number,
): 'pending' | 'applied' | 'dismissed' | 'expired' {
  if (proposal.status === 'applied') return 'applied';
  if (proposal.status === 'dismissed') return 'dismissed';
  if (isProposalExpired(proposal, msgTimestamp, nowMs)) return 'expired';
  return 'pending';
}

export function countActivePendingProposals(messages: GuardianMessage[], nowMs: number): number {
  let count = 0;
  for (const m of messages) {
    if (!m.proposal) continue;
    if (getEffectiveProposalStatus(m.proposal, m.timestamp, nowMs) === 'pending') {
      count += 1;
    }
  }
  return count;
}

export function canApplyProposalOnServer(
  proposal: Pick<GuardianProposal, 'applicable'>,
  opts: {
    authorityMode?: 'server' | 'external_pa';
    canServerSign?: boolean;
  },
): boolean {
  if (typeof proposal.applicable === 'boolean') {
    return proposal.applicable;
  }
  if (typeof opts.canServerSign === 'boolean') {
    return opts.canServerSign;
  }
  if (opts.authorityMode === 'external_pa') {
    return false;
  }
  return true;
}

function formatRevokeScope(scope?: string): string {
  switch (scope) {
    case 'all':
      return '全部临时授权';
    case 'temp':
      return '临时放行';
    case 'groups':
      return '应用组加时';
    case 'bonus':
      return '奖励加时';
    case 'legacy':
      return '全局临时解锁';
    default:
      return scope ? clipProposalText(scope, 40) : '临时放行';
  }
}

export function formatProposalActionDetails(
  action: ProposalAction | Record<string, unknown> | null | undefined,
  appGroups?: AppGroup[],
): ProposalActionDetails {
  if (!action || typeof action !== 'object') {
    return { badge: '规则提案', rows: [] };
  }
  const raw = action as Record<string, unknown>;
  const resolveGroupName = (groupId: string) => {
    const cleanId = clipProposalText(groupId, 60) || '未指定';
    const matched = appGroups?.find((g) => g.id === groupId);
    return matched ? `${matched.label} (${cleanId})` : cleanId;
  };

  switch ((action as ProposalAction).type) {
    case 'edit_group': {
      const a = action as Extract<ProposalAction, { type: 'edit_group' }>;
      const rows: ProposalActionDetailRow[] = [
        { label: '应用组', value: resolveGroupName(String(a.groupId ?? '')) },
      ];
      const before = a.before && typeof a.before === 'object' ? a.before : undefined;
      const after = a.after && typeof a.after === 'object' ? a.after : undefined;
      if (before && after) {
        rows.push({ label: '每日额度', value: `${before.minutes}m → ${after.minutes}m` });
        if (before.start || before.end || after.start || after.end) {
          const beforeWin = `${before.start || '—'}–${before.end || '—'}`;
          const afterWin = `${after.start || '—'}–${after.end || '—'}`;
          rows.push({
            label: '开放时段',
            value: beforeWin === afterWin ? afterWin : `${beforeWin} → ${afterWin}`,
          });
        }
      } else {
        const fallbackMin = after?.minutes ?? raw.minutes;
        if (fallbackMin !== undefined && fallbackMin !== null && String(fallbackMin) !== '') {
          rows.push({ label: '目标额度', value: `${fallbackMin}m` });
        }
        const start = after?.start ?? (typeof raw.start === 'string' ? raw.start : '');
        const end = after?.end ?? (typeof raw.end === 'string' ? raw.end : '');
        if (start || end) {
          rows.push({ label: '开放时段', value: `${start || '—'}–${end || '—'}` });
        }
      }
      return { badge: '修改分组规则', rows };
    }
    case 'group_grant': {
      const a = action as Extract<ProposalAction, { type: 'group_grant' }>;
      const mins = a.extraMinutes ?? raw.minutes ?? 0;
      return {
        badge: '应用组加时',
        rows: [
          { label: '应用组', value: resolveGroupName(String(a.groupId ?? '')) },
          { label: '增加时长', value: `+${mins} 分钟` },
          { label: '时段外放行', value: a.allowOutsideHours ? '允许' : '仅限开放时段内' },
        ],
      };
    }
    case 'temp_grant': {
      const a = action as Extract<ProposalAction, { type: 'temp_grant' }>;
      const targets = Array.isArray(a.targets) ? a.targets.filter(Boolean) : [];
      return {
        badge: a.kind === 'domain' ? '临时放行网站' : '临时放行应用',
        rows: [
          {
            label: a.kind === 'domain' ? '目标域名' : '目标进程',
            value: targets.length > 0 ? clipProposalText(targets.join(', '), 120) : '未指定',
          },
          { label: '有效时长', value: `${a.minutes ?? 0} 分钟` },
        ],
      };
    }
    case 'bonus_grant': {
      const a = action as Extract<ProposalAction, { type: 'bonus_grant' }>;
      const mins = a.extraMinutes ?? raw.minutes ?? 0;
      const rows: ProposalActionDetailRow[] = [
        { label: '奖励时长', value: `+${mins} 分钟` },
      ];
      if (typeof a.reason === 'string' && a.reason.trim()) {
        rows.push({ label: '奖励事由', value: clipProposalText(a.reason, 80) });
      }
      return { badge: '奖励加时', rows };
    }
    case 'allow_domain': {
      const a = action as Extract<ProposalAction, { type: 'allow_domain' }>;
      return {
        badge: '永久放行网站',
        rows: [{ label: '目标域名', value: clipProposalText(a.domain, 100) || '未指定' }],
      };
    }
    case 'allow_app': {
      const a = action as Extract<ProposalAction, { type: 'allow_app' }>;
      return {
        badge: '永久放行应用',
        rows: [{ label: '目标进程', value: clipProposalText(a.processName, 100) || '未指定' }],
      };
    }
    case 'set_curfew': {
      const a = action as Extract<ProposalAction, { type: 'set_curfew' }>;
      return {
        badge: '调整夜间休息',
        rows: a.enabled
          ? [
              { label: '状态', value: '开启' },
              {
                label: '休息时段',
                value: `工作日 ${a.weekdayStart || '—'} / 周末 ${a.weekendStart || '—'} – ${a.end || '—'}`,
              },
            ]
          : [{ label: '状态', value: '关闭夜间休息' }],
      };
    }
    case 'legacy_unlock': {
      const a = action as Extract<ProposalAction, { type: 'legacy_unlock' }>;
      return {
        badge: '临时全局解锁',
        rows: [{ label: '解锁时长', value: `${a.minutes ?? 0} 分钟` }],
      };
    }
    case 'set_tasks': {
      const a = action as Extract<ProposalAction, { type: 'set_tasks' }>;
      const tasks = Array.isArray(a.tasks) ? a.tasks.filter(Boolean) : [];
      const preview =
        tasks.length === 0
          ? '清空当前任务清单'
          : `${tasks.slice(0, 4).map((t) => clipProposalText(t, 36)).join('、')}${
              tasks.length > 4 ? ` 等 ${tasks.length} 项` : ''
            }`;
      return {
        badge: '更新任务清单',
        rows: [
          { label: '任务数量', value: `${tasks.length} 项` },
          { label: '清单内容', value: preview },
        ],
      };
    }
    case 'revoke_grant': {
      const a = action as Extract<ProposalAction, { type: 'revoke_grant' }>;
      const rows: ProposalActionDetailRow[] = [
        {
          label: '收回范围',
          value: a.grantId
            ? `指定授权 (${clipProposalText(a.grantId, 32)})`
            : formatRevokeScope(a.scope),
        },
      ];
      return { badge: '收回放行授权', rows };
    }
    default: {
      const typeLabel = typeof raw.type === 'string' ? clipProposalText(raw.type, 40) : '';
      return { badge: typeLabel || '规则提案', rows: [] };
    }
  }
}

export function shouldShowOptimisticMessage(
  optimistic: OptimisticChatMessage | null,
  messages: GuardianMessage[],
): boolean {
  if (!optimistic) return false;
  // Primary match: client-generated messageId (works in Privacy Mode & >5s LLM calls)
  if (messages.some((m) => m.role === 'user' && m.id === optimistic.id)) {
    return false;
  }
  // Fallback match for older servers that ignore client messageId
  if (
    messages.some(
      (m) =>
        m.role === 'user' &&
        m.text === optimistic.text &&
        m.timestamp >= optimistic.createdAt - 10_000,
    )
  ) {
    return false;
  }
  return true;
}

export function isPendingChatStalled(
  pendingChat: PendingChatState | null | undefined,
  nowMs: number,
  opts: {
    sending?: boolean;
    liveActivity?: string;
    isAgentTyping?: boolean;
  } = {},
): boolean {
  if (opts.sending || opts.liveActivity || opts.isAgentTyping) return false;
  if (!pendingChat || pendingChat.delivery === 'queued') return false;
  if (pendingChat.status === 'stalled') return true;
  if (pendingChat.status !== 'waiting') return false;
  const waitSec = Math.max(0, Math.floor((nowMs - pendingChat.createdAt) / 1000));
  return waitSec >= STALLED_PENDING_THRESHOLD_SEC;
}

export function buildChatScrollKey(params: {
  messages: GuardianMessage[];
  optimistic: OptimisticChatMessage | null;
  streamingReply?: { id: string; text: string; updatedAt: number; done?: boolean } | null;
  pendingChat?: PendingChatState | null;
}): string {
  const last = params.messages.length > 0 ? params.messages[params.messages.length - 1] : null;
  const lastSig = last
    ? `${last.id}|${last.timestamp}|${last.text.length}|${last.proposal?.status ?? ''}`
    : '';
  const optSig = params.optimistic ? `${params.optimistic.id}|${params.optimistic.text.length}` : '';
  const streamSig = params.streamingReply
    ? `${params.streamingReply.id}|${params.streamingReply.text.length}|${params.streamingReply.done ? 1 : 0}`
    : '';
  const pendingSig = params.pendingChat
    ? `${params.pendingChat.id}|${params.pendingChat.userMessageId}|${params.pendingChat.status}|${params.pendingChat.stalledAt ?? ''}`
    : '';
  return `${params.messages.length}::${lastSig}::${optSig}::${streamSig}::${pendingSig}`;
}
