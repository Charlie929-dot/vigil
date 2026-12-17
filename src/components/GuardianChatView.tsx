import { Fragment, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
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
  UsageSummaryModel,
} from '../types';
import { buildPaConnectPrompt, buildServerUpdatePrompt } from '../engine/setupGuides';
import { UsageCard } from './UsageCard';

interface GuardianChatViewProps {
  config: PolicyConfig;
  runtime?: DesktopRuntimeStatus;
  serverVersion?: string;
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
  } | null;
  onDraftChange: (v: string) => void;
  onSendMessage: (text: string) => Promise<void>;
  onApplyProposal: (proposalId: string) => Promise<void>;
  onDismissProposal: (proposalId: string) => Promise<void>;
  onOpenEmergencyModal: () => void;
  onOpenSettings?: () => void;
  onCopyText?: (text: string) => Promise<void>;
}

function getBrainBadgeMeta(
  agentBrain: AgentBrainInfo | undefined,
  relayOnline: boolean,
  isLlmReady: boolean,
  isOutdatedServer: boolean,
) {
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
  if (mode === 'llm' || agentBrain?.llmConfigured || isLlmReady) {
    return { label: '内置 LLM 就绪', cls: 'chip-emerald', online: true };
  }
  if (mode === 'relay' || mode === 'mcp_inbox') {
    return { label: 'PA 离线 · 消息排队', cls: 'chip-brass', online: false };
  }
  return { label: '未配置家长', cls: '', online: false };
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
  const [busyProposalId, setBusyProposalId] = useState<string | null>(null);
  const [optimisticText, setOptimisticText] = useState<string | null>(null);
  const [sendError, setSendError] = useState('');
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [expandedSigIds, setExpandedSigIds] = useState<Record<string, boolean>>({});
  const [nowTick, setNowTick] = useState(() => Date.now());
  const threadRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const isNearBottomRef = useRef(true);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const lastSubmitRef = useRef<{ text: string; at: number }>({ text: '', at: 0 });
  const copyTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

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

  useEffect(() => {
    const el = threadRef.current;
    if (el && isNearBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [messages.length, optimisticText, streamingReply?.text, pendingChat?.status]);

  useEffect(() => {
    const ta = composerRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    const nextHeight = Math.min(112, Math.max(40, ta.scrollHeight));
    ta.style.height = `${nextHeight}px`;
    ta.style.overflowY = ta.scrollHeight > 112 ? 'auto' : 'hidden';
  }, [draft]);

  const isRelayOnline = Boolean(runtime?.agentOnline || agentBrain?.relayOnline);
  const isOutdatedServer = !serverVersion && !agentBrain;
  const isLlmReady = Boolean(runtime?.llmConfigured || agentBrain?.llmConfigured || agentBrain?.mode === 'llm');
  const isUnconfigured =
    !isOutdatedServer && !isRelayOnline && !isLlmReady && (!agentBrain || agentBrain.mode === 'unconfigured');
  const composerDisabled = isOutdatedServer || isUnconfigured;
  const needsPaBanner =
    !composerDisabled &&
    !isRelayOnline &&
    (agentBrain?.mode === 'relay' || agentBrain?.mode === 'mcp_inbox');

  useEffect(() => {
    const waitingLive = pendingChat?.status === 'waiting' && pendingChat.delivery !== 'queued';
    if (!waitingLive && !needsPaBanner) {
      return undefined;
    }
    setNowTick(Date.now());
    const timer = window.setInterval(() => setNowTick(Date.now()), waitingLive ? 1000 : 30_000);
    return () => window.clearInterval(timer);
  }, [pendingChat?.status, pendingChat?.delivery, pendingChat?.createdAt, needsPaBanner]);

  const handleSend = async (overrideText?: string) => {
    const text = (overrideText ?? draft).trim();
    if (!text || composerDisabled || sending) return;
    const now = Date.now();
    if (lastSubmitRef.current.text === text && now - lastSubmitRef.current.at < 300) {
      return;
    }
    lastSubmitRef.current = { text, at: now };
    isNearBottomRef.current = true;
    setSendError('');
    setOptimisticText(text);
    setSending(true);
    if (!overrideText) onDraftChange('');
    try {
      await onSendMessage(text);
    } catch (err) {
      setSendError(err instanceof Error ? err.message : '发送失败，请检查服务器或 PA 连接');
      if (!overrideText && !draftRef.current.trim()) {
        onDraftChange(text);
      }
    } finally {
      setOptimisticText(null);
      setSending(false);
    }
  };

  const handleProposalAction = async (proposalId: string, kind: 'apply' | 'dismiss') => {
    if (busyProposalId) return;
    setBusyProposalId(proposalId);
    setSendError('');
    try {
      if (kind === 'apply') {
        await onApplyProposal(proposalId);
      } else {
        await onDismissProposal(proposalId);
      }
    } catch (err) {
      setSendError(err instanceof Error ? err.message : kind === 'apply' ? '应用提案失败' : '忽略提案失败');
    } finally {
      setBusyProposalId(null);
    }
  };

  const handleCopyPrompt = async () => {
    const text = isOutdatedServer
      ? buildServerUpdatePrompt(runtime?.serverUrl || 'http://127.0.0.1:47820')
      : buildPaConnectPrompt({
          serverUrl: runtime?.serverUrl || 'http://127.0.0.1:47820',
          adminToken: runtime?.localAdminToken,
          isLocal: runtime?.connectionMode === 'local',
        });
    if (onCopyText) {
      await onCopyText(text);
    } else if (navigator.clipboard) {
      await navigator.clipboard.writeText(text).catch(() => {});
    }
    if (!mountedRef.current) return;
    setCopiedPrompt(true);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      if (mountedRef.current) setCopiedPrompt(false);
    }, 1800);
  };

  const emergencyActive =
    emergency.phase === 'waiting' ||
    emergency.phase === 'approved' ||
    emergency.phase === 'auto_released';

  const isAgentTyping = Boolean(runtime?.agentTyping || agentBrain?.agentTyping);
  const liveActivity = runtime?.agentActivity || agentBrain?.agentActivity || '';

  const brainBadge = getBrainBadgeMeta(agentBrain, isRelayOnline, isLlmReady, isOutdatedServer);
  const hasStreamingText = Boolean(streamingReply?.text);
  const showWaiting =
    !hasStreamingText &&
    (sending || pendingChat?.status === 'waiting' || isAgentTyping || Boolean(liveActivity));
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
    pendingChat?.status === 'waiting' && pendingChat.delivery !== 'queued'
      ? Math.max(0, Math.floor((nowTick - pendingChat.createdAt) / 1000))
      : 0;
  const isPendingSeen = pendingUserMsg?.receipt === 'seen';
  const isStalled =
    !liveActivity &&
    !isAgentTyping &&
    pendingChat?.status === 'waiting' &&
    pendingChat.delivery !== 'queued' &&
    waitSeconds >= 45;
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
      : pendingChat?.status === 'waiting'
        ? pendingChat.delivery === 'queued'
          ? `${config.agentName} 当前离线，消息已排队，上线后自动送达`
          : isStalled
            ? isPendingSeen
              ? `${config.agentName} 已读，暂未回复（${waitSeconds}s）`
              : `已送达 ${config.agentName}，暂未读取（${waitSeconds}s）`
            : isPendingSeen
              ? `${config.agentName} 已读，正在回复…${waitSeconds >= 10 ? `（${waitSeconds}s）` : ''}`
              : `已送达 ${config.agentName}，等待读取…${waitSeconds >= 10 ? `（${waitSeconds}s）` : ''}`
        : `正在发送给 ${config.agentName}…`;

  return (
    <div className="chat-page-wrap">
      <section className="card chat-card-calm">
        <div className="chat-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, flexWrap: 'wrap' }}>
            <span className={`chat-agent-dot ${brainBadge.online ? '' : 'is-idle'}`} aria-hidden="true" />
            <strong style={{ fontSize: 15.5 }}>{config.agentName}</strong>
            <span style={{ fontSize: 12, color: 'var(--ink-tertiary)' }}>
              今日专注 {todayFocusMinutes}m · 拦截 {blockedAttemptsToday} 次
            </span>
            {onOpenSettings ? (
              <button
                type="button"
                className={`chip agent-mode-pill ${brainBadge.cls}`}
                onClick={onOpenSettings}
                title="管理 Personal Agent 接入方式"
              >
                {brainBadge.label}
              </button>
            ) : (
              <span className={`chip ${brainBadge.cls}`}>{brainBadge.label}</span>
            )}
          </div>

          <button
            type="button"
            className={`btn btn-sm ${emergencyActive ? 'btn-vermilion' : ''}`}
            onClick={onOpenEmergencyModal}
          >
            <AlertTriangle size={14} />
            {emergencyActive ? '应急通道进行中' : '紧急情况'}
          </button>
        </div>

        {usageSummary && (
          <div className="chat-usage-dock">
            <UsageCard
              usage={usageSummary}
              compact
              onReportDone={
                usageSummary.mode === 'curfew' || composerDisabled
                  ? undefined
                  : (item) => {
                      const clean = item.trim();
                      void handleSend(clean ? `【已完成】${clean}` : '【已完成】当前任务已完成');
                    }
              }
            />
          </div>
        )}

        <div
          className="chat-thread"
          ref={threadRef}
          role="log"
          aria-label="与数字家长的对话"
          onScroll={(e) => {
            const el = e.currentTarget;
            isNearBottomRef.current = el.scrollHeight - el.clientHeight - el.scrollTop < 48;
          }}
        >
          {messages.length === 0 && !optimisticText && !showWaiting && !hasStreamingText && (
            <div className="chat-setup-empty">
              {composerDisabled ? (
                <>
                  <strong>
                    {isOutdatedServer
                      ? '当前服务器仍为旧版本，需要先升级才能启用实时对话'
                      : '尚未配置数字家长，暂时无法开始对话'}
                  </strong>
                  <p>
                    {isOutdatedServer
                      ? `服务器 ${runtime?.serverUrl || ''} 缺少实时中继接口。更新服务端后即可启用对话。`
                      : '可在设置中直接填写 LLM API Key（或本机 Ollama）开箱即用，也可复制接入提示词连接自有 Personal Agent。'}
                  </p>
                  <div style={{ display: 'flex', gap: 10, justifyContent: 'center', flexWrap: 'wrap', marginTop: 4 }}>
                    {onOpenSettings && (
                      <button type="button" className="btn btn-primary btn-sm" onClick={onOpenSettings}>
                        <Settings size={14} />
                        去配置内置 LLM / PA
                      </button>
                    )}
                    <button type="button" className="btn btn-sm" onClick={() => void handleCopyPrompt()}>
                      {copiedPrompt ? <CheckCircle2 size={14} /> : <Copy size={14} />}
                      {copiedPrompt
                        ? '已复制 ✓'
                        : isOutdatedServer
                          ? '复制服务端升级提示词'
                          : '复制 PA 接入提示词'}
                    </button>
                  </div>
                </>
              ) : needsPaBanner ? (
                <>
                  <strong>{config.agentName} 尚未连入中继（可先排队发送）</strong>
                  <p>
                    守护服务端已在线。你可以先发消息留存在队列中，同时把接入提示词发给你的 Personal Agent，它连上后会自动上报名称并补推消息。
                  </p>
                  <div style={{ display: 'flex', gap: 10, justifyContent: 'center', flexWrap: 'wrap', marginTop: 4 }}>
                    <button type="button" className="btn btn-primary btn-sm" onClick={() => void handleCopyPrompt()}>
                      {copiedPrompt ? <CheckCircle2 size={14} /> : <Copy size={14} />}
                      {copiedPrompt ? '已复制 ✓' : '复制 PA 接入提示词'}
                    </button>
                    {onOpenSettings && (
                      <button type="button" className="btn btn-sm" onClick={onOpenSettings}>
                        <Settings size={14} />
                        查看接入步骤
                      </button>
                    )}
                  </div>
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

            const sigOpen = msg.proposal ? Boolean(expandedSigIds[msg.proposal.id]) : false;

            return (
              <Fragment key={msg.id}>
                {showDayDivider && (
                  <div className="chat-day-divider">
                    <span>{formatDayDividerLabel(msg.timestamp)}</span>
                  </div>
                )}
                <div className={`msg-row ${msg.role}`}>
                <div className="msg-bubble">{msg.text}</div>

                {msg.proposal && (
                  <div className="proposal-card">
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                      <strong style={{ fontSize: 13.5, display: 'flex', alignItems: 'center', gap: 6 }}>
                        <ShieldCheck size={15} style={{ color: 'var(--accent)' }} />
                        {msg.proposal.title}
                      </strong>
                      <span
                        className={`chip ${
                          msg.proposal.status === 'applied'
                            ? 'chip-emerald'
                            : msg.proposal.status === 'dismissed'
                              ? ''
                              : 'chip-brass'
                        }`}
                      >
                        {msg.proposal.status === 'applied'
                          ? '已生效'
                          : msg.proposal.status === 'dismissed'
                            ? '暂未应用'
                            : '待你确认'}
                      </span>
                    </div>

                    <div style={{ fontSize: 13, color: 'var(--ink-secondary)' }}>
                      {msg.proposal.summary}
                    </div>

                    {msg.proposal.action.type === 'edit_group' && (
                      <div className="proposal-diff">
                        <span>{msg.proposal.action.groupId}:</span>
                        <span style={{ color: 'var(--ink-tertiary)' }}>
                          {msg.proposal.action.before.minutes}m
                        </span>
                        <ArrowRight size={13} />
                        <strong style={{ color: 'var(--accent)' }}>
                          {msg.proposal.action.after.minutes}m
                        </strong>
                      </div>
                    )}

                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                      <button
                        type="button"
                        className="sig-pill-toggle"
                        aria-expanded={sigOpen}
                        onClick={() =>
                          setExpandedSigIds((prev) => ({
                            ...prev,
                            [msg.proposal!.id]: !sigOpen,
                          }))
                        }
                      >
                        {msg.proposal.signature && msg.proposal.digest ? '含签名凭证' : '查看详情'} ·{' '}
                        {sigOpen ? '收起' : '展开'}
                      </button>
                    </div>

                    {sigOpen && (
                      <div className="proposal-sig">
                        DIGEST: {msg.proposal.digest ? `${msg.proposal.digest.slice(0, 24)}…` : '无'} · SIG:{' '}
                        {msg.proposal.signature ? `${msg.proposal.signature.slice(0, 32)}…` : '无'}
                      </div>
                    )}

                    {msg.proposal.status === 'pending' && (
                      <div style={{ display: 'flex', gap: 8, marginTop: 2 }}>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          style={{ flex: 1 }}
                          disabled={busyProposalId !== null}
                          onClick={() => void handleProposalAction(msg.proposal!.id, 'apply')}
                        >
                          <CheckCircle2 size={14} />
                          {busyProposalId === msg.proposal.id ? '处理中…' : '确认生效'}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={busyProposalId !== null}
                          onClick={() => void handleProposalAction(msg.proposal!.id, 'dismiss')}
                        >
                          暂不需要
                        </button>
                      </div>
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

          {optimisticText && !messages.some((m) => m.role === 'user' && m.text === optimisticText && Date.now() - m.timestamp < 5000) && (
            <div className="msg-row user">
              <div className="msg-bubble">{optimisticText}</div>
              <div className="msg-meta">你 · 正在发送…</div>
            </div>
          )}

          {hasStreamingText && (
            <div className="msg-row guardian">
              <div className="msg-bubble is-streaming">
                {streamingReply!.text}
                <span className="stream-caret" aria-hidden="true" />
              </div>
              <div className="msg-meta">{config.agentName} · 正在回复…</div>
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
                    onClick={() => void handleSend(pendingChat.text)}
                  >
                    重发
                  </button>
                )}
              </div>
            </div>
          )}
        </div>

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

        {needsPaBanner && messages.length > 0 && (
          <div className="chat-offline-strip">
            <span>
              守护服务端在线，{config.agentName} 当前离线{paOfflineAgoText}（消息会先排队；急事可用 60s 本地应急放行）
            </span>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <button type="button" className="btn btn-sm" onClick={onOpenEmergencyModal}>
                <AlertTriangle size={13} />
                60s 应急放行
              </button>
              <button type="button" className="btn btn-sm" onClick={() => void handleCopyPrompt()}>
                {copiedPrompt ? <CheckCircle2 size={13} /> : <Copy size={13} />}
                {copiedPrompt ? '已复制 ✓' : '复制 PA 接入提示词'}
              </button>
              {onOpenSettings && (
                <button type="button" className="btn btn-sm" onClick={onOpenSettings}>
                  接入步骤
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
          <textarea
            ref={composerRef}
            rows={1}
            className="text-input chat-textarea"
            aria-label={`向 ${config.agentName} 发送消息`}
            disabled={composerDisabled}
            placeholder={
              isOutdatedServer
                ? '升级服务端并接入 PA 后即可对话'
                : isUnconfigured
                  ? '接入 Personal Agent 后即可直接对话'
                  : `向 ${config.agentName} 说明需要的调整或用途（Shift + Enter 换行）…`
            }
            value={draft}
            onChange={(e) => onDraftChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                void handleSend();
              }
            }}
          />
          <button
            type="submit"
            className="btn btn-primary"
            style={{ minHeight: 40, flexShrink: 0 }}
            disabled={composerDisabled || sending || !draft.trim()}
          >
            <Send size={15} />
            {needsPaBanner ? '排队发送' : '发送'}
          </button>
        </form>
      </section>
    </div>
  );
}
