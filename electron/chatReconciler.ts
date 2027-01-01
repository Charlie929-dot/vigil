import crypto from 'node:crypto';

export interface SendChatOptions {
  messageId?: string;
  retryMessageId?: string;
}

export interface ChatSnapshotView {
  messages: any[];
  pendingChat?: {
    id: string;
    userMessageId: string;
    text: string;
    createdAt: number;
    status: 'waiting' | 'stalled' | 'error';
    delivery?: 'delivered' | 'queued';
    stalledAt?: number;
    error?: string;
  } | null;
  streamingReply?: {
    id: string;
    text: string;
    updatedAt: number;
    done?: boolean;
  } | null;
  relayPresence?: {
    agentTyping: boolean;
    agentActivity: string;
    [key: string]: any;
  };
  agentBrain?: {
    agentTyping?: boolean;
    agentActivity?: string;
    [key: string]: any;
  };
}

export interface WsAckEvent {
  id?: string;
  messageId?: string;
  delivered?: boolean;
  late?: boolean;
  error?: string;
}

export interface WsSeenEvent {
  id?: string;
  ids?: string[];
}

export interface WsReplyChunkEvent {
  id?: string;
  delta?: string;
  text?: string;
  done?: boolean;
  replyTo?: string;
  reply_to?: string;
}

export interface WsReplyEvent {
  id?: string;
  text?: string;
  message?: any;
  ts?: number;
  replyTo?: string;
  reply_to?: string;
  seenIds?: string[];
  late?: boolean;
  clearPending?: boolean;
}

export function insertMessageInOrder<T extends { id?: string; timestamp?: number; replyTo?: string }>(
  messages: T[],
  incoming: T,
): T[] {
  if (!incoming) return [...messages];
  if (incoming.id && messages.some((m) => m.id === incoming.id)) {
    return [...messages];
  }
  const out = [...messages];
  const ts = Number(incoming.timestamp);
  if (!Number.isFinite(ts) || ts <= 0) {
    out.push(incoming);
    return out;
  }
  let minIdx = 0;
  if (incoming.replyTo) {
    const parentIdx = out.findIndex((m) => m.id === incoming.replyTo);
    if (parentIdx >= 0) {
      minIdx = parentIdx + 1;
    }
  }
  let insertAt = out.length;
  for (let i = minIdx; i < out.length; i++) {
    const mTs = Number(out[i]?.timestamp);
    if (Number.isFinite(mTs) && mTs > ts) {
      insertAt = i;
      break;
    }
  }
  out.splice(insertAt, 0, incoming);
  return out;
}

export function isNonClearingGuardianNotice(msg: any, frame?: any): boolean {
  return Boolean(
    frame?.clearPending === false ||
      msg?.clearPending === false ||
      msg?.proactive === true ||
      msg?.systemNotice === true,
  );
}

const OPTIMISTIC_WINDOW_MS = 15_000;
const STREAM_ALIVE_WINDOW_MS = 30_000;
const WS_FALLBACK_DELAY_MS = 5_000;

export class ChatReconciler {
  private readonly nowMs: () => number;
  private readonly nowMonoMs: () => number;
  private readonly fallbackDelayMs: number;
  private generation = 0;

  private inflightWsMessages = new Map<
    string,
    { msg: any; sentAt: number; sentAtMono: number; fallbackTimer: NodeJS.Timeout | null }
  >();
  private recentWsSent = new Map<string, { msg: any; sentAt: number; sentAtMono: number }>();
  private recentWsReplies = new Map<string, { msg: any; receivedAtMono: number }>();
  private recentWsSeenIds = new Map<string, number>();
  private recentWsClearedPendingIds = new Map<string, number>();
  private activeStreamMeta: {
    id: string;
    replyTo: string;
    baselineGuardianIds: Set<string>;
    startedAtMono: number;
    updatedAtMono: number;
    done: boolean;
  } | null = null;

  constructor(opts?: {
    nowMs?: () => number;
    nowMonoMs?: () => number;
    fallbackDelayMs?: number;
  }) {
    this.nowMs = opts?.nowMs ?? (() => Date.now());
    this.nowMonoMs = opts?.nowMonoMs ?? (() => Number(process.hrtime.bigint() / 1_000_000n));
    this.fallbackDelayMs = opts?.fallbackDelayMs ?? WS_FALLBACK_DELAY_MS;
  }

  public clear(): void {
    this.generation += 1;
    for (const entry of this.inflightWsMessages.values()) {
      if (entry.fallbackTimer) clearTimeout(entry.fallbackTimer);
    }
    this.inflightWsMessages.clear();
    this.recentWsSent.clear();
    this.recentWsReplies.clear();
    this.recentWsSeenIds.clear();
    this.recentWsClearedPendingIds.clear();
    this.activeStreamMeta = null;
  }

  public handleAck(
    snapshot: ChatSnapshotView | null,
    ack: WsAckEvent,
    onAckNotice?: (targetId: string) => void,
  ): boolean {
    const targetId = String(ack?.messageId || ack?.id || '').trim();
    if (!targetId) return false;
    const inflight = this.inflightWsMessages.get(targetId);
    if (inflight) {
      if (inflight.fallbackTimer) clearTimeout(inflight.fallbackTimer);
      this.inflightWsMessages.delete(targetId);
    }
    if (ack.error) {
      this.recentWsSent.delete(targetId);
      if (snapshot) {
        if (snapshot.pendingChat && snapshot.pendingChat.userMessageId === targetId) {
          snapshot.pendingChat = {
            ...snapshot.pendingChat,
            status: 'error',
            error: String(ack.error),
          };
        }
        return true;
      }
      return false;
    }
    const nextReceipt = ack.delivered ? 'delivered' : 'queued';
    const recent = this.recentWsSent.get(targetId);
    if (recent?.msg) {
      recent.msg.receipt = nextReceipt;
    }
    onAckNotice?.(targetId);
    if (snapshot?.messages) {
      const msg = snapshot.messages.find((m) => m.id === targetId);
      if (msg && msg.role === 'user') {
        msg.receipt = nextReceipt;
        if (snapshot.pendingChat && snapshot.pendingChat.userMessageId === targetId) {
          snapshot.pendingChat.delivery = nextReceipt;
          if (snapshot.pendingChat.status === 'stalled') {
            snapshot.pendingChat.status = 'waiting';
            snapshot.pendingChat.stalledAt = undefined;
          }
        }
        return true;
      }
    }
    return false;
  }

  public handleSeen(snapshot: ChatSnapshotView | null, evt: WsSeenEvent): boolean {
    if (!snapshot?.messages) return false;
    const rawIds =
      Array.isArray(evt?.ids) && evt.ids.length > 0
        ? evt.ids.map((x) => String(x || '').trim()).filter(Boolean)
        : evt?.id
          ? [String(evt.id).trim()]
          : [];
    const targetIds = new Set<string>();
    if (rawIds.length > 0) {
      for (const id of rawIds) {
        const m = snapshot.messages.find((msg) => msg.id === id);
        if (m && m.role === 'user' && m.receipt !== 'queued') {
          targetIds.add(m.id);
        }
      }
    } else {
      const latest = [...snapshot.messages]
        .reverse()
        .find((m) => m.role === 'user' && m.receipt !== 'queued');
      if (latest) targetIds.add(latest.id);
    }
    if (targetIds.size === 0) return false;

    const monoNow = this.nowMonoMs();
    for (const id of targetIds) {
      this.recentWsSeenIds.set(id, monoNow);
      const recent = this.recentWsSent.get(id);
      if (recent?.msg) {
        recent.msg.receipt = 'seen';
      }
    }
    snapshot.messages = snapshot.messages.map((m) =>
      targetIds.has(m.id) ? { ...m, receipt: 'seen' } : m,
    );
    return true;
  }

  public handleReplyChunk(snapshot: ChatSnapshotView | null, evt: WsReplyChunkEvent): boolean {
    if (!snapshot) return false;
    const now = this.nowMs();
    const monoNow = this.nowMonoMs();
    const isDone = Boolean(evt?.done);
    const streamId = String(evt?.id || snapshot.streamingReply?.id || 'stream');
    const sameStream = Boolean(snapshot.streamingReply && snapshot.streamingReply.id === streamId);
    const prev = sameStream ? snapshot.streamingReply!.text : '';
    const hasExplicitText =
      typeof evt?.text === 'string' && (evt.text.length > 0 || !isDone || !prev);
    const nextText = hasExplicitText ? evt.text! : `${prev}${String(evt?.delta || '')}`;

    if (!nextText) {
      snapshot.streamingReply = null;
      this.activeStreamMeta = null;
    } else {
      const explicitReplyTo = String(evt?.replyTo || evt?.reply_to || '').trim();
      if (!this.activeStreamMeta || this.activeStreamMeta.id !== streamId) {
        this.activeStreamMeta = {
          id: streamId,
          replyTo: explicitReplyTo || snapshot.pendingChat?.userMessageId || '',
          baselineGuardianIds: new Set(
            (snapshot.messages || []).filter((m) => m.role === 'guardian' && m.id).map((m) => m.id),
          ),
          startedAtMono: monoNow,
          updatedAtMono: monoNow,
          done: isDone,
        };
      } else {
        this.activeStreamMeta.updatedAtMono = monoNow;
        if (explicitReplyTo) this.activeStreamMeta.replyTo = explicitReplyTo;
        if (isDone) this.activeStreamMeta.done = true;
      }
      snapshot.streamingReply = {
        id: streamId,
        text: nextText,
        updatedAt: now,
        ...(this.activeStreamMeta.done ? { done: true } : {}),
      };
    }
    if (snapshot.relayPresence) {
      snapshot.relayPresence.agentTyping = false;
      snapshot.relayPresence.agentActivity = '';
    }
    if (snapshot.agentBrain) {
      snapshot.agentBrain.agentTyping = false;
      snapshot.agentBrain.agentActivity = '';
    }
    return true;
  }

  public handleReply(
    snapshot: ChatSnapshotView | null,
    evt: WsReplyEvent,
  ): { updated: boolean; hasProposal: boolean } {
    const now = this.nowMs();
    const monoNow = this.nowMonoMs();
    const isLate = Boolean(evt?.late);
    const fallbackReplyTo = String(evt?.replyTo || evt?.reply_to || '').trim();
    const replyMsg = evt.message || {
      id: evt.id || `g-rel-${now}-${crypto.randomBytes(4).toString('hex')}`,
      role: 'guardian',
      text: String(evt.text || ''),
      timestamp: evt.ts || now,
      ...(fallbackReplyTo ? { replyTo: fallbackReplyTo } : {}),
      ...(evt?.clearPending === false ? { clearPending: false } : {}),
    };
    const explicitReplyTo = String(
      replyMsg?.replyTo || replyMsg?.reply_to || fallbackReplyTo || '',
    ).trim();
    const nonClearingNotice = isNonClearingGuardianNotice(replyMsg, evt);

    if (replyMsg.text) {
      this.recentWsReplies.set(replyMsg.id, { msg: replyMsg, receivedAtMono: monoNow });
    }

    if (!snapshot) {
      return { updated: false, hasProposal: Boolean(replyMsg?.proposal) };
    }

    const currentPendingId = String(snapshot.pendingChat?.userMessageId || '').trim();
    let seenTargetIdx = -1;
    if (!nonClearingNotice) {
      if (explicitReplyTo) {
        seenTargetIdx = snapshot.messages.findIndex(
          (m) => m.role === 'user' && m.id === explicitReplyTo && m.receipt !== 'queued',
        );
      } else if (!isLate && currentPendingId) {
        seenTargetIdx = snapshot.messages.findIndex(
          (m) => m.role === 'user' && m.id === currentPendingId && m.receipt !== 'queued',
        );
      } else if (!isLate) {
        let lastGuardianIdx = -1;
        for (let i = snapshot.messages.length - 1; i >= 0; i--) {
          const m = snapshot.messages[i];
          if (m.role === 'guardian' && !isNonClearingGuardianNotice(m)) {
            lastGuardianIdx = i;
            break;
          }
        }
        for (let i = snapshot.messages.length - 1; i > lastGuardianIdx; i--) {
          const m = snapshot.messages[i];
          if (m.role === 'user' && m.receipt !== 'queued') {
            seenTargetIdx = i;
            break;
          }
        }
      }
    }

    const seenIdSet = new Set<string>();
    if (!nonClearingNotice && seenTargetIdx >= 0) {
      for (let i = seenTargetIdx; i >= 0; i--) {
        const m = snapshot.messages[i];
        if (m.role === 'guardian' && !isNonClearingGuardianNotice(m)) {
          break;
        }
        if (m.role === 'user' && m.receipt !== 'queued' && m.id) {
          seenIdSet.add(m.id);
        }
      }
    }
    if (!nonClearingNotice && Array.isArray(evt?.seenIds)) {
      for (const rawId of evt.seenIds) {
        const id = String(rawId || '').trim();
        if (!id) continue;
        const matched = snapshot.messages.find(
          (m) => m.role === 'user' && m.id === id && m.receipt !== 'queued',
        );
        if (matched) seenIdSet.add(matched.id);
      }
    }

    for (const seenId of seenIdSet) {
      this.recentWsSeenIds.set(seenId, monoNow);
      const recent = this.recentWsSent.get(seenId);
      if (recent?.msg) recent.msg.receipt = 'seen';
      const inflight = this.inflightWsMessages.get(seenId);
      if (inflight) {
        if (inflight.fallbackTimer) clearTimeout(inflight.fallbackTimer);
        this.inflightWsMessages.delete(seenId);
      }
    }

    let nextMessages = snapshot.messages.map((m) =>
      seenIdSet.has(m.id) && m.receipt !== 'seen' ? { ...m, receipt: 'seen' } : m,
    );
    if (replyMsg.text) {
      const existingIdx = nextMessages.findIndex((m) => m.id === replyMsg.id);
      if (existingIdx >= 0) {
        if (replyMsg.proposal && !nextMessages[existingIdx].proposal) {
          nextMessages = nextMessages.map((m, i) => (i === existingIdx ? replyMsg : m));
        }
      } else {
        nextMessages = insertMessageInOrder(nextMessages, replyMsg);
      }
    }
    snapshot.messages = nextMessages;

    const shouldClearPending =
      !nonClearingNotice &&
      Boolean(currentPendingId) &&
      (explicitReplyTo ? explicitReplyTo === currentPendingId : !isLate);

    if (shouldClearPending) {
      this.recentWsClearedPendingIds.set(currentPendingId, monoNow);
      snapshot.pendingChat = null;
    } else if (!nonClearingNotice && explicitReplyTo) {
      this.recentWsClearedPendingIds.set(explicitReplyTo, monoNow);
    }

    const curStream = snapshot.streamingReply;
    if (curStream) {
      const streamMatches =
        replyMsg.id === curStream.id ||
        Boolean(explicitReplyTo && this.activeStreamMeta?.replyTo === explicitReplyTo) ||
        (!isLate && !explicitReplyTo && !nonClearingNotice);
      if (streamMatches) {
        snapshot.streamingReply = null;
        this.activeStreamMeta = null;
      } else if (this.activeStreamMeta && replyMsg.id) {
        // Ensure an unrelated/late reply doesn't later trick reconcileSnapshot
        // into thinking it resolved the newer active stream.
        this.activeStreamMeta.baselineGuardianIds.add(replyMsg.id);
      }
    }

    if (!isLate && !nonClearingNotice) {
      if (snapshot.relayPresence) {
        snapshot.relayPresence.agentTyping = false;
        snapshot.relayPresence.agentActivity = '';
      }
      if (snapshot.agentBrain) {
        snapshot.agentBrain.agentTyping = false;
        snapshot.agentBrain.agentActivity = '';
      }
    }

    return { updated: true, hasProposal: Boolean(replyMsg?.proposal) };
  }

  public materializeFinalizedStream(snapshot: ChatSnapshotView | null): void {
    if (!snapshot?.streamingReply?.done || !snapshot.streamingReply.text) return;
    const finalized = snapshot.streamingReply;
    const alreadyPresent = snapshot.messages.some(
      (m) => m.role === 'guardian' && m.id === finalized.id,
    );
    if (!alreadyPresent) {
      const fallbackMsg = {
        id: finalized.id,
        role: 'guardian' as const,
        text: finalized.text,
        timestamp: finalized.updatedAt || this.nowMs(),
        ...(this.activeStreamMeta?.replyTo ? { replyTo: this.activeStreamMeta.replyTo } : {}),
      };
      snapshot.messages = insertMessageInOrder(snapshot.messages, fallbackMsg);
      this.recentWsReplies.set(fallbackMsg.id, {
        msg: fallbackMsg,
        receivedAtMono: this.nowMonoMs(),
      });
    }
    snapshot.streamingReply = null;
    this.activeStreamMeta = null;
  }

  public sendOptimisticWs(params: {
    snapshot: ChatSnapshotView;
    msgId: string;
    text: string;
    retryMessageId?: string;
    agentOnline: boolean;
    sendWsFrame: () => void;
    fallbackHttp: () => Promise<void>;
    onFallbackError: (err: unknown) => void;
  }): void {
    const { snapshot, msgId, text, retryMessageId, agentOnline, sendWsFrame, fallbackHttp, onFallbackError } = params;
    const now = this.nowMs();
    const monoNow = this.nowMonoMs();
    const gen = this.generation;

    if (retryMessageId) {
      this.recentWsClearedPendingIds.delete(msgId);
      this.recentWsSeenIds.delete(msgId);
    }

    const existingIdx = snapshot.messages.findIndex((m) => m.role === 'user' && m.id === msgId);
    const userMsg =
      existingIdx >= 0
        ? {
            ...snapshot.messages[existingIdx],
            text,
            receipt: 'sending' as const,
          }
        : {
            id: msgId,
            role: 'user' as const,
            text,
            timestamp: now,
            receipt: 'sending' as const,
          };

    if (existingIdx >= 0) {
      snapshot.messages = snapshot.messages.map((m, i) => (i === existingIdx ? userMsg : m));
    } else {
      snapshot.messages = [...snapshot.messages, userMsg];
    }
    snapshot.pendingChat = {
      id: `chat-${msgId}`,
      userMessageId: msgId,
      text,
      createdAt: now,
      status: 'waiting',
      delivery: agentOnline ? 'delivered' : 'queued',
    };

    const prevInflight = this.inflightWsMessages.get(msgId);
    if (prevInflight?.fallbackTimer) {
      clearTimeout(prevInflight.fallbackTimer);
    }

    sendWsFrame();

    const fallbackTimer = setTimeout(() => {
      if (gen !== this.generation) return;
      const pending = this.inflightWsMessages.get(msgId);
      if (!pending) return;
      this.inflightWsMessages.delete(msgId);
      void fallbackHttp().catch((err) => {
        if (gen !== this.generation) return;
        onFallbackError(err);
      });
    }, this.fallbackDelayMs);
    fallbackTimer.unref?.();

    this.inflightWsMessages.set(msgId, { msg: userMsg, sentAt: now, sentAtMono: monoNow, fallbackTimer });
    this.recentWsSent.set(msgId, { msg: userMsg, sentAt: now, sentAtMono: monoNow });
  }

  public reconcileSnapshot(
    incomingSnap: ChatSnapshotView,
    previousStreamingReply: ChatSnapshotView['streamingReply'],
  ): void {
    const monoNow = this.nowMonoMs();
    for (const [id, entry] of this.recentWsSent.entries()) {
      if (monoNow - entry.sentAtMono > OPTIMISTIC_WINDOW_MS) {
        this.recentWsSent.delete(id);
      }
    }
    for (const [id, entry] of this.recentWsReplies.entries()) {
      if (monoNow - entry.receivedAtMono > OPTIMISTIC_WINDOW_MS) {
        this.recentWsReplies.delete(id);
      }
    }
    for (const [id, tsMono] of this.recentWsSeenIds.entries()) {
      if (monoNow - tsMono > OPTIMISTIC_WINDOW_MS) {
        this.recentWsSeenIds.delete(id);
      }
    }
    for (const [id, tsMono] of this.recentWsClearedPendingIds.entries()) {
      if (monoNow - tsMono > OPTIMISTIC_WINDOW_MS) {
        this.recentWsClearedPendingIds.delete(id);
      }
    }

    let mergedMessages = Array.isArray(incomingSnap.messages) ? [...incomingSnap.messages] : [];
    const existingIds = new Set(mergedMessages.map((m) => m.id));
    let newestMissingSent: { msg: any; sentAt: number; sentAtMono: number } | null = null;
    for (const [id, entry] of this.inflightWsMessages.entries()) {
      if (!existingIds.has(id)) {
        mergedMessages = insertMessageInOrder(mergedMessages, entry.msg);
        existingIds.add(id);
        if (!newestMissingSent || entry.sentAtMono > newestMissingSent.sentAtMono) {
          newestMissingSent = entry;
        }
      }
    }
    for (const [id, entry] of this.recentWsSent.entries()) {
      if (!existingIds.has(id)) {
        mergedMessages = insertMessageInOrder(mergedMessages, entry.msg);
        existingIds.add(id);
        if (!newestMissingSent || entry.sentAtMono > newestMissingSent.sentAtMono) {
          newestMissingSent = entry;
        }
      }
    }
    for (const [id, entry] of this.recentWsReplies.entries()) {
      if (!existingIds.has(id)) {
        mergedMessages = insertMessageInOrder(mergedMessages, entry.msg);
        existingIds.add(id);
      }
    }
    for (const m of mergedMessages) {
      if (m.role === 'user' && m.receipt !== 'queued' && this.recentWsSeenIds.has(m.id)) {
        m.receipt = 'seen';
      }
    }
    incomingSnap.messages = mergedMessages;

    // Never compare local Date.now() against remote server timestamps or let arbitrary
    // guardian notices clear pendingChat. Only clear via tracked WS reply IDs or explicit replyTo.
    if (
      incomingSnap.pendingChat &&
      (incomingSnap.pendingChat.status === 'waiting' || incomingSnap.pendingChat.status === 'stalled')
    ) {
      const pendingUserId = String(incomingSnap.pendingChat.userMessageId || '').trim();
      const clearedByWs = Boolean(pendingUserId && this.recentWsClearedPendingIds.has(pendingUserId));
      const answeredByReplyTo = Boolean(
        pendingUserId &&
          mergedMessages.some(
            (m) =>
              m.role === 'guardian' &&
              !isNonClearingGuardianNotice(m) &&
              m.replyTo === pendingUserId,
          ),
      );
      if (clearedByWs || answeredByReplyTo) {
        incomingSnap.pendingChat = null;
      }
    }
    if (!incomingSnap.pendingChat && newestMissingSent) {
      const missingId = String(newestMissingSent.msg?.id || '').trim();
      const alreadyCleared = Boolean(missingId && this.recentWsClearedPendingIds.has(missingId));
      const alreadyAnswered = Boolean(
        missingId &&
          mergedMessages.some(
            (m) =>
              m.role === 'guardian' &&
              !isNonClearingGuardianNotice(m) &&
              m.replyTo === missingId,
          ),
      );
      if (!alreadyCleared && !alreadyAnswered) {
        incomingSnap.pendingChat = {
          id: `chat-${newestMissingSent.msg.id}`,
          userMessageId: newestMissingSent.msg.id,
          text: newestMissingSent.msg.text,
          createdAt: newestMissingSent.sentAt,
          status: 'waiting',
          delivery: newestMissingSent.msg.receipt === 'queued' ? 'queued' : 'delivered',
        };
      }
    }

    const prevStream = previousStreamingReply;
    const streamMeta =
      prevStream && this.activeStreamMeta && this.activeStreamMeta.id === prevStream.id
        ? this.activeStreamMeta
        : null;
    const streamResolvedInMessages = prevStream
      ? mergedMessages.some((m) => {
          if (m.role !== 'guardian' || isNonClearingGuardianNotice(m)) return false;
          if (m.id === prevStream.id) return true;
          if (streamMeta?.replyTo && m.replyTo && m.replyTo === streamMeta.replyTo) return true;
          if (streamMeta && !streamMeta.baselineGuardianIds.has(m.id)) {
            if (!m.replyTo || !streamMeta.replyTo || m.replyTo === streamMeta.replyTo) {
              return true;
            }
          }
          return false;
        })
      : false;
    const streamStillAlive = prevStream
      ? Boolean(prevStream.done) ||
        (streamMeta
          ? monoNow - streamMeta.updatedAtMono < STREAM_ALIVE_WINDOW_MS
          : this.nowMs() - prevStream.updatedAt < STREAM_ALIVE_WINDOW_MS)
      : false;
    if (prevStream && !streamResolvedInMessages && streamStillAlive) {
      incomingSnap.streamingReply = prevStream;
    } else {
      incomingSnap.streamingReply = null;
      if (!prevStream || streamResolvedInMessages || !streamStillAlive) {
        this.activeStreamMeta = null;
      }
    }
  }
}
