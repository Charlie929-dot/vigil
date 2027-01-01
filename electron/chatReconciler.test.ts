import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatReconciler, insertMessageInOrder, type ChatSnapshotView } from './chatReconciler';

function makeSnapshot(overrides: Partial<ChatSnapshotView> = {}): ChatSnapshotView {
  return {
    messages: [],
    pendingChat: null,
    streamingReply: null,
    relayPresence: { agentTyping: false, agentActivity: '' },
    agentBrain: { agentTyping: false, agentActivity: '' },
    ...overrides,
  };
}

describe('ChatReconciler', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('optimistically appends user message, sets pendingChat, and deduplicates on retry', () => {
    let now = 1_700_000_000_000;
    let mono = 1_000;
    const reconciler = new ChatReconciler({ nowMs: () => now, nowMonoMs: () => mono });
    const snap = makeSnapshot();
    const sendWsFrame = vi.fn();

    reconciler.sendOptimisticWs({
      snapshot: snap,
      msgId: 'u-1',
      text: 'hello',
      agentOnline: true,
      sendWsFrame,
      fallbackHttp: async () => {},
      onFallbackError: () => {},
    });

    expect(sendWsFrame).toHaveBeenCalledTimes(1);
    expect(snap.messages).toEqual([
      { id: 'u-1', role: 'user', text: 'hello', timestamp: now, receipt: 'sending' },
    ]);
    expect(snap.pendingChat).toEqual({
      id: 'chat-u-1',
      userMessageId: 'u-1',
      text: 'hello',
      createdAt: now,
      status: 'waiting',
      delivery: 'delivered',
    });

    // Retry same message id updates in place without duplicating
    now += 1_000;
    mono += 1_000;
    snap.pendingChat!.status = 'stalled';
    reconciler.sendOptimisticWs({
      snapshot: snap,
      msgId: 'u-1',
      text: 'hello',
      retryMessageId: 'u-1',
      agentOnline: false,
      sendWsFrame,
      fallbackHttp: async () => {},
      onFallbackError: () => {},
    });

    expect(snap.messages).toHaveLength(1);
    expect(snap.pendingChat?.status).toBe('waiting');
    expect(snap.pendingChat?.delivery).toBe('queued');
    reconciler.clear();
  });

  it('triggers 5s HTTP fallback when ACK does not arrive, and cancels fallback when ACK arrives in time', async () => {
    vi.useFakeTimers();
    const reconciler = new ChatReconciler({ fallbackDelayMs: 5_000 });
    const snap = makeSnapshot();
    const fallbackHttp = vi.fn(async () => {});
    const onFallbackError = vi.fn();

    reconciler.sendOptimisticWs({
      snapshot: snap,
      msgId: 'u-ack',
      text: 'acked msg',
      agentOnline: true,
      sendWsFrame: () => {},
      fallbackHttp,
      onFallbackError,
    });

    const ackedNotices: string[] = [];
    expect(reconciler.handleAck(snap, { id: 'u-ack', delivered: true }, (id) => ackedNotices.push(id))).toBe(true);
    expect(ackedNotices).toEqual(['u-ack']);
    expect(snap.messages[0].receipt).toBe('delivered');

    await vi.advanceTimersByTimeAsync(6_000);
    expect(fallbackHttp).not.toHaveBeenCalled();

    // Now send another message without ACK -> 5s fallback triggers
    const fallbackErr = new Error('HTTP_503');
    const failingFallback = vi.fn(async () => {
      throw fallbackErr;
    });
    reconciler.sendOptimisticWs({
      snapshot: snap,
      msgId: 'u-timeout',
      text: 'no ack',
      agentOnline: true,
      sendWsFrame: () => {},
      fallbackHttp: failingFallback,
      onFallbackError,
    });

    await vi.advanceTimersByTimeAsync(4_999);
    expect(failingFallback).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(failingFallback).toHaveBeenCalledTimes(1);
    expect(onFallbackError).toHaveBeenCalledWith(fallbackErr);
    reconciler.clear();
  });

  it('clears timers and ignores stale fallback errors after clear() (lifecycle safety)', async () => {
    vi.useFakeTimers();
    const reconciler = new ChatReconciler({ fallbackDelayMs: 5_000 });
    const snap = makeSnapshot();
    let rejectDeferred!: (err: Error) => void;
    const deferredFallback = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectDeferred = reject;
        }),
    );
    const onFallbackError = vi.fn();

    // 1. Timer cleared before firing
    reconciler.sendOptimisticWs({
      snapshot: snap,
      msgId: 'u-cleared',
      text: 'cancel me',
      agentOnline: true,
      sendWsFrame: () => {},
      fallbackHttp: deferredFallback,
      onFallbackError,
    });
    reconciler.clear();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(deferredFallback).not.toHaveBeenCalled();

    // 2. Fallback already in flight when clear() is called -> late rejection ignored
    reconciler.sendOptimisticWs({
      snapshot: snap,
      msgId: 'u-inflight',
      text: 'in flight',
      agentOnline: true,
      sendWsFrame: () => {},
      fallbackHttp: deferredFallback,
      onFallbackError,
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(deferredFallback).toHaveBeenCalledTimes(1);

    reconciler.clear();
    rejectDeferred(new Error('late failure'));
    await Promise.resolve();
    expect(onFallbackError).not.toHaveBeenCalled();
  });

  it('reconciles recent WS messages, seen receipts, and pendingChat within 15s and prunes after 15s', () => {
    let now = 1_700_000_000_000;
    let mono = 10_000;
    const reconciler = new ChatReconciler({ nowMs: () => now, nowMonoMs: () => mono });
    const liveSnap = makeSnapshot();

    reconciler.sendOptimisticWs({
      snapshot: liveSnap,
      msgId: 'u-1',
      text: 'hi',
      agentOnline: true,
      sendWsFrame: () => {},
      fallbackHttp: async () => {},
      onFallbackError: () => {},
    });
    reconciler.handleAck(liveSnap, { id: 'u-1', delivered: true });
    reconciler.handleSeen(liveSnap, { id: 'u-1' });

    // Delayed HTTP snapshot 5s later misses u-1 -> reconciler restores u-1, seen receipt, and pendingChat
    mono += 5_000;
    now += 5_000;
    const delayedSnap = makeSnapshot({ messages: [] });
    reconciler.reconcileSnapshot(delayedSnap, null);
    expect(delayedSnap.messages).toHaveLength(1);
    expect(delayedSnap.messages[0]).toMatchObject({ id: 'u-1', receipt: 'seen' });
    expect(delayedSnap.pendingChat?.userMessageId).toBe('u-1');

    // WS reply arrives and clears pendingChat
    reconciler.handleReply(delayedSnap, { id: 'g-1', text: 'reply', replyTo: 'u-1', ts: now + 100 });
    expect(delayedSnap.pendingChat).toBeNull();

    // Another delayed snapshot still has pendingChat for u-1 -> cleared via recentWsClearedPendingIds
    mono += 2_000;
    const stalePendingSnap = makeSnapshot({
      messages: [{ id: 'u-1', role: 'user', text: 'hi', timestamp: now - 5_000, receipt: 'delivered' }],
      pendingChat: {
        id: 'chat-u-1',
        userMessageId: 'u-1',
        text: 'hi',
        createdAt: now - 5_000,
        status: 'waiting',
        delivery: 'delivered',
      },
    });
    reconciler.reconcileSnapshot(stalePendingSnap, null);
    expect(stalePendingSnap.pendingChat).toBeNull();
    expect(stalePendingSnap.messages.some((m) => m.id === 'g-1')).toBe(true);
    expect(stalePendingSnap.messages.find((m) => m.id === 'u-1')?.receipt).toBe('seen');

    // After >15s monotonic elapsed, optimistic caches are pruned
    mono += 20_000;
    const freshEmpty = makeSnapshot({ messages: [] });
    reconciler.reconcileSnapshot(freshEmpty, null);
    expect(freshEmpty.messages).toEqual([]);
    expect(freshEmpty.pendingChat).toBeNull();
    reconciler.clear();
  });

  it('reconciles streaming chunks, preserves done streams, expires stalled streams after 30s, and materializes finalized text', () => {
    let now = 1_700_000_000_000;
    let mono = 50_000;
    const reconciler = new ChatReconciler({ nowMs: () => now, nowMonoMs: () => mono });
    const snap = makeSnapshot({
      messages: [{ id: 'u-1', role: 'user', text: 'q', timestamp: now, receipt: 'delivered' }],
      pendingChat: {
        id: 'chat-u-1',
        userMessageId: 'u-1',
        text: 'q',
        createdAt: now,
        status: 'waiting',
        delivery: 'delivered',
      },
      relayPresence: { agentTyping: true, agentActivity: 'thinking' },
      agentBrain: { agentTyping: true, agentActivity: 'thinking' },
    });

    reconciler.handleReplyChunk(snap, { id: 's-1', delta: 'Hello ' });
    reconciler.handleReplyChunk(snap, { id: 's-1', delta: 'world' });
    expect(snap.streamingReply).toMatchObject({ id: 's-1', text: 'Hello world' });
    expect(snap.relayPresence?.agentTyping).toBe(false);
    expect(snap.agentBrain?.agentTyping).toBe(false);

    // Unrelated late reply does not clear active stream
    reconciler.handleReply(snap, { id: 'g-late', text: 'old', ts: now - 1000, late: true });
    expect(snap.streamingReply?.id).toBe('s-1');

    // Heartbeat within 30s preserves active stream
    mono += 10_000;
    const hb1 = makeSnapshot({ messages: [...snap.messages] });
    reconciler.reconcileSnapshot(hb1, snap.streamingReply);
    expect(hb1.streamingReply?.id).toBe('s-1');

    // Heartbeat after 30s without done expires active stream
    mono += 31_000;
    const hb2 = makeSnapshot({ messages: [...snap.messages] });
    reconciler.reconcileSnapshot(hb2, hb1.streamingReply);
    expect(hb2.streamingReply).toBeNull();

    // Finalized stream (done: true) survives >30s and materializes into messages on next turn
    reconciler.handleReplyChunk(hb2, { id: 's-2', delta: 'Final answer' });
    reconciler.handleReplyChunk(hb2, { id: 's-2', text: '', done: true });
    mono += 45_000;
    const hb3 = makeSnapshot({ messages: [...hb2.messages] });
    reconciler.reconcileSnapshot(hb3, hb2.streamingReply);
    expect(hb3.streamingReply).toMatchObject({ id: 's-2', text: 'Final answer', done: true });

    reconciler.materializeFinalizedStream(hb3);
    expect(hb3.streamingReply).toBeNull();
    expect(hb3.messages.some((m) => m.id === 's-2' && m.text === 'Final answer')).toBe(true);
    reconciler.clear();
  });

  it('inserts messages in chronological order while respecting replyTo parent ordering', () => {
    const base = [
      { id: 'u-1', timestamp: 1000 },
      { id: 'u-2', timestamp: 3000 },
    ];
    expect(insertMessageInOrder(base, { id: 'g-1', timestamp: 2000 }).map((m) => m.id)).toEqual([
      'u-1',
      'g-1',
      'u-2',
    ]);
    // Reply with slightly earlier clock than parent still appears after parent
    expect(
      insertMessageInOrder(base, { id: 'g-2', timestamp: 2500, replyTo: 'u-2' }).map((m) => m.id),
    ).toEqual(['u-1', 'u-2', 'g-2']);
  });
});
