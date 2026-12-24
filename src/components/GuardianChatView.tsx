import { guardianStatus } from '../../server/status';
import { Fragment, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  Check,
  CheckCircle2,
  Copy,
  Send,
  Settings,
  ShieldCheck,
} from 'lucide-react';
import type {
  AgentBrainInfo,
  DesktopRuntimeStatus,
  EmergencyState,
  GuardianMessage,
  PendingChatState,
  PolicyConfig,
  SendChatOptions,
  UsageSummaryModel,
} from '../types';
import {
  buildChatScrollKey,
  canApplyProposalOnServer,
  clipProposalText,
  createClientMessageId,
  formatProposalActionDetails,
  getBrainBadgeMeta,
  getEffectiveProposalStatus,
  isPendingChatStalled,
  MAX_CHAT_TEXT_LENGTH,
  type OptimisticChatMessage,
  shouldShowOptimisticMessage,
} from '../engine/chatHelpers';
import type { ServerVersionCompatibility } from '../engine/version';
import { buildServerUpdatePrompt } from '../engine/setupGuides';
import { UsageCard } from './UsageCard';

interface GuardianChatViewProps {
  config: PolicyConfig;
  runtime?: DesktopRuntimeStatus;
  serverVersion?: string;
  serverCompat?: ServerVersionCompatibility;
  serverUrl?: string;
  authorityMode?: 'server' | 'external_pa';
  canServerSign?: boolean;
  isActive?: boolean;
  messages: GuardianMessage[];
  draft: string;
  usageSummary?: UsageSummaryModel;
  todayFocusMinutes: number;
  blockedAttemptsToday: number;
  emergency: EmergencyState;
  agentBrain?: AgentBrainInfo;
  pendingChat?: PendingChatState | null;
  streamingReply?: {
    id: string;
    text: string;
    updatedAt: number;
    done?: boolean;
  } | null;
  onDraftChange: (v: string) => void;
  onSendMessage: (text: string, opts?: SendChatOptions) => Promise<void>;
  onApplyProposal: (proposalId: string) => Promise<void>;
  onDismissProposal: (proposalId: string) => Promise<void>;
  onOpenEmergencyModal: () => void;
  onOpenSettings?: () => void;
  onCopyText?: (text: string) => Promise<void>;
}

function formatReceiptLabel(receipt?: GuardianMessage['receipt']): string {
  if (receipt === 'sending') return '发送中…';
  if (receipt === 'seen') return '已读 ✓✓';
  if (receipt === 'delivered') return '已送达 ✓';
  if (receipt === 'queued') return '排队待送达';
  return '';
}

function getLocalDayKey(ts: number): string {
  return new Date(ts).toLocaleDateString('sv-SE');
}

function formatDayDividerLabel(ts: number): string {
  const now = new Date();
  const todayKey = now.toLocaleDateString('sv-SE');
  const yest = new Date(now);
  yest.setDate(yest.getDate() - 1);
  const yestKey = yest.toLocaleDateString('sv-SE');
  const d = new Date(ts);
  const key = d.toLocaleDateString('sv-SE');
  if (key === todayKey) return '今天';
  if (key === yestKey) return '昨天';
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

export function GuardianChatView({
  config,
  runtime,
  serverVersion,
  serverCompat,
  serverUrl,
  authorityMode,
  canServerSign,
  isActive = true,
  messages,
  draft,
  usageSummary,
  todayFocusMinutes,
  blockedAttemptsToday,
  emergency,
  agentBrain,
  pendingChat,
  streamingReply,
  onDraftChange,
  onSendMessage,
  onApplyProposal,
  onDismissProposal,
  onOpenEmergencyModal,
  onOpenSettings,
  onCopyText,
}: GuardianChatViewProps) {
  const [sending, setSending] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [busyProposalId, setBusyProposalId] = useState<string | null>(null);
  const [optimisticMessage, setOptimisticMessage] = useState<OptimisticChatMessage | null>(null);
  const [sendError, setSendError] = useState('');
  const [expandedSigIds, setExpandedSigIds] = useState<Record<string, boolean>>({});
  const [nowTick, setNowTick] = useState(() => Date.now());
  const threadRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const isNearBottomRef = useRef(true);
  const [showJump, setShowJump] = useState(false);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const lastSubmitRef = useRef<{ key: string; at: number }>({ key: '', at: 0 });
  const copyTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const [copiedUpgrade, setCopiedUpgrade] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const scrollKey = buildChatScrollKey({
    messages,
    optimistic: optimisticMessage,
    streamingReply,
    pendingChat,
  });

  useEffect(() => {
    if (!isActive) return;
    const el = threadRef.current;
    if (el && isNearBottomRef.current) {
      el.scrollTop = el.scrollHeight;
      setShowJump(false);
    }
  }, [scrollKey, isActive]);

  useEffect(() => {
    if (!isActive) return;
    const ta = composerRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    const nextHeight = Math.min(112, Math.max(40, ta.scrollHeight));
    ta.style.height = `${nextHeight}px`;
    ta.style.overflowY = ta.scrollHeight > 112 ? 'auto' : 'hidden';
  }, [draft, isActive]);

  const serverOnline = runtime ? runtime.serverOnline : true;
  const isOutdatedServer =
    serverOnline && (serverCompat ? serverCompat.isLegacyIncompatible : !serverVersion && !agentBrain);
  const hasUpgradeNotice = Boolean(serverCompat?.needsUpgrade);
  const copyUpgradePrompt = async () => {
    if (!onCopyText || !serverCompat) return;
    try {
      await onCopyText(buildServerUpdatePrompt(serverUrl || '', serverCompat));
      if (!mountedRef.current) return;
      setCopiedUpgrade(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        if (mountedRef.current) setCopiedUpgrade(false);
      }, 2000);
    } catch {
      // Copy failures are surfaced by the host clipboard toast when available.
    }
  };
  const status = guardianStatus(agentBrain, runtime, isOutdatedServer);
  const { relayOnline: isRelayOnline, queued: needsPaBanner } = status;
  const isUnconfigured = serverOnline && !isOutdatedServer && !status.online && !needsPaBanner;
  const composerDisabled = isOutdatedServer || isUnconfigured;
  const hasPendingProposals = messages.some((m) => m.proposal?.status === 'pending');

  useEffect(() => {
    if (!isActive) return undefined;
    const waitingLive = pendingChat?.status === 'waiting' && pendingChat.delivery !== 'queued';
    const stalledLive = pendingChat?.status === 'stalled' && pendingChat.delivery !== 'queued';
    setNowTick(Date.now());
    if (!waitingLive && !stalledLive && !needsPaBanner && !hasPendingProposals) {
      return undefined;
    }
    const intervalMs = waitingLive ? 1000 : stalledLive ? 5000 : 15_000;
    const timer = window.setInterval(() => setNowTick(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [
    isActive,
    pendingChat?.status,
    pendingChat?.delivery,
    pendingChat?.createdAt,
    needsPaBanner,
    hasPendingProposals,
  ]);

  const handleSend = async (
    overrideText?: string,
    opts?: { retryMessageId?: string; rethrow?: boolean },
  ) => {
    const text = (overrideText ?? draft).trim();
    if (!text) return;
    if (composerDisabled) {
      if (opts?.rethrow) throw new Error('尚未配置数字家长，无法发送汇报');
      return;
    }
    if (sending) {
      if (opts?.rethrow) throw new Error('正在发送上一条消息，请稍候再试');
      return;
    }
    if (text.length > MAX_CHAT_TEXT_LENGTH) {
      const errMsg = `消息长度不能超过 ${MAX_CHAT_TEXT_LENGTH} 字（当前 ${text.length} 字）`;
      setSendError(errMsg);
      if (opts?.rethrow) throw new Error(errMsg);
      return;
    }
    const now = Date.now();
    const dedupKey = opts?.retryMessageId ? `retry:${opts.retryMessageId}` : text;
    if (lastSubmitRef.current.key === dedupKey && now - lastSubmitRef.current.at < 300) {
      return;
    }
    lastSubmitRef.current = { key: dedupKey, at: now };
    isNearBottomRef.current = true;
    setSendError('');

    const isRetry = Boolean(opts?.retryMessageId);
    const messageId = opts?.retryMessageId || createClientMessageId();
    const existingRetryMsg = isRetry
      ? messages.some((m) => m.role === 'user' && m.id === messageId)
      : false;

    if (!existingRetryMsg) {
      setOptimisticMessage({ id: messageId, text, createdAt: now });
    }
    setSending(true);
    setRetrying(isRetry);
    if (!overrideText && !isRetry) onDraftChange('');
    try {
      await onSendMessage(
        text,
        isRetry
          ? { messageId, retryMessageId: messageId }
          : { messageId },
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : '发送失败，请检查守护者连接配置';
      if (mountedRef.current) {
        setSendError(message);
      }
      if (!overrideText && !isRetry && !draftRef.current.trim()) {
        onDraftChange(text);
      }
      if (opts?.rethrow) {
        throw err instanceof Error ? err : new Error(message);
      }
    } finally {
      if (mountedRef.current) {
        setOptimisticMessage(null);
        setSending(false);
        setRetrying(false);
      }
    }
  };

  const handleProposalAction = async (
    proposalId: string,
    kind: 'apply' | 'dismiss',
    msgTimestamp: number,
  ) => {
    if (busyProposalId) return;
    const targetMsg = messages.find((m) => m.proposal?.id === proposalId);
    if (!targetMsg?.proposal) return;
    const effStatus = getEffectiveProposalStatus(targetMsg.proposal, msgTimestamp, Date.now());
    if (effStatus !== 'pending') {
      if (effStatus === 'expired') {
        setSendError('该提案已超过 15 分钟有效期，请重新发起申请');
      }
      return;
    }
    setBusyProposalId(proposalId);
    setSendError('');
    try {
      if (kind === 'apply') {
        await onApplyProposal(proposalId);
      } else {
        await onDismissProposal(proposalId);
      }
    } catch (err) {
      if (mountedRef.current) {
        setSendError(err instanceof Error ? err.message : kind === 'apply' ? '应用提案失败' : '忽略提案失败');
      }
    } finally {
      if (mountedRef.current) {
        setBusyProposalId(null);
      }
    }
  };

  const emergencyActive =
    emergency.phase === 'waiting' ||
    emergency.phase === 'approved' ||
    emergency.phase === 'auto_released';

  const isAgentTyping = Boolean(runtime?.agentTyping || agentBrain?.agentTyping);
  const liveActivity = runtime?.agentActivity || agentBrain?.agentActivity || '';

  const brainBadge = getBrainBadgeMeta(
    agentBrain,
    isRelayOnline,
    isOutdatedServer,
    serverOnline,
    nowTick,
  );
  const hasStreamingText = Boolean(streamingReply?.text);
  const isPendingActive = pendingChat?.status === 'waiting' || pendingChat?.status === 'stalled';
  const showWaiting =
    !hasStreamingText &&
    (sending || isPendingActive || isAgentTyping || Boolean(liveActivity));
  const hookError = sendError || (pendingChat?.status === 'error' ? pendingChat.error : '') || '';
  const lastSeenAt = agentBrain?.lastAgentSeenAt || runtime?.lastAgentSeenAt || 0;
  const paOfflineAgoText = (() => {
    if (!needsPaBanner || !lastSeenAt) return '';
    const mins = Math.floor(Math.max(0, nowTick - lastSeenAt) / 60_000);
    if (mins < 1) return '（刚刚离线）';
    if (mins < 60) return `（已离线 ${mins} 分钟）`;
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m > 0 ? `（已离线 ${h} 小时 ${m} 分）` : `（已离线 ${h} 小时）`;
  })();

  const pendingUserMsg = pendingChat?.userMessageId
    ? messages.find((m) => m.id === pendingChat.userMessageId)
    : undefined;
  const waitSeconds =
    isPendingActive && pendingChat?.delivery !== 'queued'
      ? Math.max(0, Math.floor((nowTick - pendingChat.createdAt) / 1000))
      : 0;
  const isPendingSeen = pendingUserMsg?.receipt === 'seen';
  const isStalled = isPendingChatStalled(pendingChat, nowTick, {
    sending,
    liveActivity,
    isAgentTyping,
  });
  const showWaitingDots = Boolean(
    liveActivity ||
      isAgentTyping ||
      sending ||
      (pendingChat?.status === 'waiting' && pendingChat.delivery !== 'queued' && !isStalled),
  );

  const waitingText = liveActivity
    ? liveActivity
    : isAgentTyping
      ? `${config.agentName} 正在输入…`
      : sending
        ? retrying
          ? `正在重新发送给 ${config.agentName}…`
          : `正在发送给 ${config.agentName}…`
        : isPendingActive
          ? pendingChat?.delivery === 'queued'
            ? `${config.agentName} 当前离线，消息已排队，上线后自动送达`
            : isStalled
              ? isPendingSeen
                ? `${config.agentName} 已读，暂未回复（${waitSeconds}s）`
                : `已送达 ${config.agentName}，暂未读取（${waitSeconds}s）`
              : isPendingSeen
                ? `${config.agentName} 已读，正在回复…${waitSeconds >= 10 ? `（${waitSeconds}s）` : ''}`
                : `已送达 ${config.agentName}，等待读取…${waitSeconds >= 10 ? `（${waitSeconds}s）` : ''}`
          : `正在发送给 ${config.agentName}…`;

  const effectiveAuthorityMode = authorityMode ?? agentBrain?.authorityMode ?? runtime?.authorityMode;
  const effectiveCanServerSign = canServerSign ?? agentBrain?.canServerSign;
  const showOptimistic = shouldShowOptimisticMessage(optimisticMessage, messages);
  const draftLen = draft.length;
  const draftOverLimit = draftLen > MAX_CHAT_TEXT_LENGTH;
  const showCharCounter = draftLen >= MAX_CHAT_TEXT_LENGTH - 800;

  return (
    <div className="chat-page-wrap">
      <section className="card chat-card-calm">
        <div className="chat-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, flexWrap: 'wrap' }}>
            <span
              className={`chat-agent-dot ${
                brainBadge.online ? '' : brainBadge.offlineServer ? 'is-offline' : 'is-idle'
              }`}
              aria-hidden="true"
            />
            <strong style={{ fontSize: 15.5 }}>{config.agentName}</strong>
            <span style={{ fontSize: 12, color: 'var(--ink-tertiary)' }}>
              今日专注 {todayFocusMinutes}m · 拦截 {blockedAttemptsToday} 次
            </span>
            {onOpenSettings ? (
              <button
                type="button"
                className={`chip agent-mode-pill ${brainBadge.cls}`}
                onClick={onOpenSettings}
                title="打开守护者设置"
              >
                {!serverOnline ? '离线' : brainBadge.online ? '守护运行中' : '未配置守护者'}
              </button>
            ) : (
              <span className={`chip ${brainBadge.cls}`}>
                {!serverOnline ? '离线' : brainBadge.online ? '守护运行中' : '未配置守护者'}
              </span>
            )}
          </div>

          <button
            type="button"
            className={`btn btn-sm ${emergencyActive ? 'btn-vermilion' : ''}`}
            onClick={onOpenEmergencyModal}
          >
            <AlertTriangle size={14} />
            {emergencyActive ? '应急放行中' : '紧急恢复'}
          </button>
        </div>

        {usageSummary && (
          <details className="chat-usage-dock">
            <summary>查看今日额度与汇报任务</summary>
            <UsageCard
              usage={usageSummary}
              compact
              onReportDone={
                usageSummary.mode === 'curfew' || composerDisabled
                  ? undefined
                  : (item) => {
                      const clean = item.trim();
                      return handleSend(clean ? `【已完成】${clean}` : '【已完成】当前任务已完成', {
                        rethrow: true,
                      });
                    }
              }
            />
          </details>
        )}

        <div
          className="chat-thread"
          ref={threadRef}
          role="log"
          aria-label="与数字家长的对话"
          onScroll={(e) => {
            if (!isActive) return;
            const el = e.currentTarget;
            if (el.clientHeight <= 0) return;
            isNearBottomRef.current = el.scrollHeight - el.clientHeight - el.scrollTop < 48;
            setShowJump(!isNearBottomRef.current);
          }}
        >
          {messages.length === 0 && !showOptimistic && !showWaiting && !hasStreamingText && (
            <div className="chat-setup-empty">
              {!serverOnline ? (
                <>
                  <strong>守护引擎暂未就绪</strong>
                  <p>本机守护正在启动或暂时离线，稍等片刻即可恢复；如遇急事可在「紧急恢复」提交应急申请或查看离线预授权。</p>
                </>
              ) : composerDisabled || needsPaBanner ? (
                <>
                  <strong>尚未配置守护者，暂时无法开始对话</strong>
                  <p>
                    在设置中连接外部助手后，即可从「申请与记录」申请额外时间。
                  </p>
                  {onOpenSettings && (
                    <div style={{ display: 'flex', gap: 10, justifyContent: 'center', flexWrap: 'wrap', marginTop: 4 }}>
                      <button type="button" className="btn btn-primary btn-sm" onClick={onOpenSettings}>
                        <Settings size={14} />
                        前往守护者设置
                      </button>
                    </div>
                  )}
                </>
              ) : (
                <>
                  <strong>{config.agentName} 已就绪</strong>
                  <p>需要申请使用受限应用、添加工作网站或调整休息时间时，直接在这里说明就好。</p>
                </>
              )}
            </div>
          )}

          {messages.map((msg, idx) => {
            const prevMsg = idx > 0 ? messages[idx - 1] : null;
            const showDayDivider =
              !prevMsg || getLocalDayKey(prevMsg.timestamp) !== getLocalDayKey(msg.timestamp);

            if (msg.role === 'activity') {
              return (
                <Fragment key={msg.id}>
                  {showDayDivider && (
                    <div className="chat-day-divider">
                      <span>{formatDayDividerLabel(msg.timestamp)}</span>
                    </div>
                  )}
                  <div className="msg-row activity">
                    <div className="msg-activity-line">{msg.text}</div>
                  </div>
                </Fragment>
              );
            }

            const proposal = msg.proposal;
            const sigOpen = proposal ? Boolean(expandedSigIds[proposal.id]) : false;
            const effectiveStatus = proposal
              ? getEffectiveProposalStatus(proposal, msg.timestamp, nowTick)
              : null;
            const proposalApplicable = proposal
              ? canApplyProposalOnServer(proposal, {
                  authorityMode: effectiveAuthorityMode,
                  canServerSign: effectiveCanServerSign,
                })
              : false;
            const actionDetails = proposal
              ? formatProposalActionDetails(proposal.action, config.appGroups)
              : null;
            const safeTitle = proposal ? clipProposalText(proposal.title, 60) || actionDetails?.badge || '规则提案' : '';
            const safeSummary = proposal ? clipProposalText(proposal.summary, 180) : '';

            return (
              <Fragment key={msg.id}>
                {showDayDivider && (
                  <div className="chat-day-divider">
                    <span>{formatDayDividerLabel(msg.timestamp)}</span>
                  </div>
                )}
                <div className={`msg-row ${msg.role}`}>
                  <div className="msg-bubble">{msg.text}</div>

                  {proposal && effectiveStatus && actionDetails && (
                    <div className={`proposal-card${effectiveStatus === 'expired' ? ' is-expired' : ''}`}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                        <strong className="proposal-title" title={safeTitle}>
                          <ShieldCheck size={15} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                          <span>{safeTitle}</span>
                        </strong>
                        <span
                          className={`chip ${
                            effectiveStatus === 'applied'
                              ? 'chip-emerald'
                              : effectiveStatus === 'dismissed' || effectiveStatus === 'expired'
                                ? ''
                                : 'chip-brass'
                          }`}
                        >
                          {effectiveStatus === 'applied'
                            ? '已生效'
                            : effectiveStatus === 'dismissed'
                              ? '暂未应用'
                              : effectiveStatus === 'expired'
                                ? '已过期'
                                : '待你确认'}
                        </span>
                      </div>

                      {safeSummary && <div className="proposal-summary">{safeSummary}</div>}

                      <div className="proposal-params" aria-label="提案实际执行参数">
                        <div className="proposal-params-head">{actionDetails.badge}</div>
                        {actionDetails.rows.map((row, rowIdx) => (
                          <div key={`${row.label}-${rowIdx}`} className="proposal-param-row">
                            <span className="proposal-param-key">{row.label}</span>
                            <span className="proposal-param-val">{row.value}</span>
                          </div>
                        ))}
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                        <button
                          type="button"
                          className="sig-pill-toggle"
                          aria-expanded={sigOpen}
                          onClick={() =>
                            setExpandedSigIds((prev) => ({
                              ...prev,
                              [proposal.id]: !sigOpen,
                            }))
                          }
                        >
                          {proposal.signature && proposal.digest ? '含签名凭证' : '查看详情'} ·{' '}
                          {sigOpen ? '收起' : '展开'}
                        </button>
                      </div>

                      {sigOpen && (
                        <div className="proposal-sig">
                          DIGEST: {proposal.digest ? `${proposal.digest.slice(0, 24)}…` : '无'} · SIG:{' '}
                          {proposal.signature ? `${proposal.signature.slice(0, 32)}…` : '无'}
                        </div>
                      )}

                      {effectiveStatus === 'expired' && (
                        <div className="proposal-notice">
                          该提案已超过 15 分钟有效期，无法再确认生效；如需调整请重新说明。
                        </div>
                      )}

                      {effectiveStatus === 'pending' && (
                        proposalApplicable ? (
                          <div style={{ display: 'flex', gap: 8, marginTop: 2 }}>
                            <button
                              type="button"
                              className="btn btn-primary btn-sm"
                              style={{ flex: 1 }}
                              disabled={busyProposalId !== null}
                              onClick={() => void handleProposalAction(proposal.id, 'apply', msg.timestamp)}
                            >
                              <CheckCircle2 size={14} />
                              {busyProposalId === proposal.id ? '处理中…' : '确认生效'}
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={busyProposalId !== null}
                              onClick={() => void handleProposalAction(proposal.id, 'dismiss', msg.timestamp)}
                            >
                              暂不需要
                            </button>
                          </div>
                        ) : (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 2 }}>
                            <div className="proposal-notice">
                              {proposal.inapplicableReason ||
                                '当前规则受保护，该提案暂不可由本机直接生效。'}
                            </div>
                            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                              <button
                                type="button"
                                className="btn btn-sm"
                                disabled={busyProposalId !== null}
                                onClick={() => void handleProposalAction(proposal.id, 'dismiss', msg.timestamp)}
                              >
                                暂不需要
                              </button>
                            </div>
                          </div>
                        )
                      )}
                    </div>
                  )}

                  <div className="msg-meta">
                    {msg.role === 'user' ? '你' : config.agentName} ·{' '}
                    {new Date(msg.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                    {msg.role === 'user' && formatReceiptLabel(msg.receipt) && (
                      <span
                        className={`msg-receipt ${
                          msg.receipt === 'queued'
                            ? 'is-queued'
                            : msg.receipt === 'sending'
                              ? 'is-sending'
                              : ''
                        }`}
                      >
                        {' '}· {formatReceiptLabel(msg.receipt)}
                      </span>
                    )}
                  </div>
                </div>
              </Fragment>
            );
          })}

          {showOptimistic && optimisticMessage && (
            <div className="msg-row user">
              <div className="msg-bubble">{optimisticMessage.text}</div>
              <div className="msg-meta">你 · 正在发送…</div>
            </div>
          )}

          {hasStreamingText && streamingReply && (
            <div className="msg-row guardian">
              <div className={`msg-bubble${streamingReply.done ? '' : ' is-streaming'}`}>
                {streamingReply.text}
                {!streamingReply.done && <span className="stream-caret" aria-hidden="true" />}
              </div>
              <div className="msg-meta">
                {config.agentName} · {streamingReply.done ? '回复已生成，同步中…' : '正在回复…'}
              </div>
            </div>
          )}

          {showWaiting && (
            <div className="msg-row guardian">
              <div className={`chat-waiting-row ${isStalled ? 'is-stalled' : ''}`}>
                {showWaitingDots && (
                  <span className="typing-dots" aria-hidden="true">
                    <i />
                    <i />
                    <i />
                  </span>
                )}
                <span>{waitingText}</span>
                {isStalled && pendingChat?.text && (
                  <button
                    type="button"
                    className="btn btn-sm chat-retry-btn"
                    disabled={sending}
                    onClick={() =>
                      void handleSend(pendingChat.text, {
                        retryMessageId: pendingChat.userMessageId,
                      })
                    }
                  >
                    重发
                  </button>
                )}
              </div>
            </div>
          )}
        </div>

        {showJump && <div className="chat-jump">
          <button className="btn btn-sm" onClick={() => {
            const el = threadRef.current;
            if (el) el.scrollTo({ top: el.scrollHeight, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
          }}><ArrowDown size={14}/>回到最新消息</button>
        </div>}
        {hookError && (
          <div className="chat-error-banner" role="alert">
            <span>{hookError}</span>
            {onOpenSettings && (
              <button type="button" className="btn btn-sm" onClick={onOpenSettings}>
                <Settings size={13} />
                查看接入配置
              </button>
            )}
          </div>
        )}

        {hasUpgradeNotice && serverOnline && (
          <div className="chat-offline-strip" role="status">
            <span>{serverCompat?.summary || '当前服务端或 PA Bridge 版本落后，请升级后重启。'}</span>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {onCopyText && (
                <button type="button" className="btn btn-sm" onClick={() => void copyUpgradePrompt()}>
                  {copiedUpgrade ? <Check size={13} /> : <Copy size={13} />}
                  {copiedUpgrade ? '已复制升级指令' : '复制升级指令'}
                </button>
              )}
              {onOpenSettings && (
                <button type="button" className="btn btn-sm" onClick={onOpenSettings}>
                  查看接入配置
                </button>
              )}
            </div>
          </div>
        )}

        {needsPaBanner && messages.length > 0 && (
          <div className="chat-offline-strip">
            <span>
              守护者当前未在线{paOfflineAgoText}（如遇急事可使用紧急恢复）
            </span>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <button type="button" className="btn btn-sm" onClick={onOpenEmergencyModal}>
                <AlertTriangle size={13} />
                紧急恢复
              </button>
              {onOpenSettings && (
                <button type="button" className="btn btn-sm" onClick={onOpenSettings}>
                  守护者设置
                </button>
              )}
            </div>
          </div>
        )}

        <form
          className="chat-composer"
          onSubmit={(e) => {
            e.preventDefault();
            void handleSend();
          }}
        >
          <div className="chat-composer-input-wrap">
            <textarea
              ref={composerRef}
              rows={1}
              maxLength={MAX_CHAT_TEXT_LENGTH}
              className="text-input chat-textarea"
              aria-label={`向 ${config.agentName} 发送消息`}
              disabled={composerDisabled}
              placeholder={
                composerDisabled
                  ? '请先在设置中配置守护者后即可对话'
                  : `向 ${config.agentName} 说明需要的调整或用途（Shift + Enter 换行）…`
              }
              value={draft}
              onChange={(e) => {
                onDraftChange(e.target.value);
                if (sendError) setSendError('');
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                  e.preventDefault();
                  void handleSend();
                }
              }}
            />
            {showCharCounter && (
              <span
                className={`chat-char-count mono${
                  draftOverLimit || draftLen >= MAX_CHAT_TEXT_LENGTH ? ' is-limit' : ''
                }`}
                aria-live="polite"
              >
                {draftLen} / {MAX_CHAT_TEXT_LENGTH}
              </span>
            )}
          </div>
          <button
            type="submit"
            className="btn btn-primary"
            style={{ minHeight: 40, flexShrink: 0 }}
            disabled={composerDisabled || sending || !draft.trim() || draftOverLimit}
          >
            <Send size={15} />
            {needsPaBanner ? '排队发送' : '发送'}
          </button>
        </form>
      </section>
    </div>
  );
}
