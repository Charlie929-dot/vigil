import { describe, expect, it, vi } from 'vitest';
import type { AgentBrainInfo, AppGroup, GuardianMessage, PendingChatState, ProposalAction } from '../types';
import {
  buildChatScrollKey,
  canApplyProposalOnServer,
  clipProposalText,
  countActivePendingProposals,
  createClientMessageId,
  formatProposalActionDetails,
  getBrainBadgeMeta,
  getEffectiveProposalStatus,
  isPaTransientlyReconnecting,
  isPendingChatStalled,
  isProposalExpired,
  MAX_CHAT_TEXT_LENGTH,
  PA_RECONNECT_GRACE_MS,
  PROPOSAL_TTL_MS,
  shouldShowOptimisticMessage,
} from './chatHelpers';
import { createVigilClient } from './client';
import { generateGuardianIdentity, signPayload } from './crypto';
import { createEmptyPolicy, createFocusStudyPolicy } from './policy';

describe('Dialogue Audit Frontend Helpers', () => {
  it('changes auto-scroll key when message #81 replaces message #1 (capped at 80 messages)', () => {
    const baseTs = 1_700_000_000_000;
    const makeWindow = (startIdx: number): GuardianMessage[] =>
      Array.from({ length: 80 }, (_, i) => ({
        id: `m-${startIdx + i}`,
        role: i % 2 === 0 ? 'user' : 'guardian',
        text: `msg ${startIdx + i}`,
        timestamp: baseTs + (startIdx + i) * 1000,
      }));

    const msgs80 = makeWindow(1);
    const msgs81 = makeWindow(2);
    expect(msgs80).toHaveLength(80);
    expect(msgs81).toHaveLength(80);

    const key80 = buildChatScrollKey({ messages: msgs80, optimistic: null });
    const key81 = buildChatScrollKey({ messages: msgs81, optimistic: null });
    expect(key81).not.toBe(key80);

    // Streaming text and done state transitions also change the scroll key
    const kStream1 = buildChatScrollKey({
      messages: msgs81,
      optimistic: null,
      streamingReply: { id: 's1', text: '正在思考', updatedAt: baseTs, done: false },
    });
    const kStream2 = buildChatScrollKey({
      messages: msgs81,
      optimistic: null,
      streamingReply: { id: 's1', text: '正在思考，好的', updatedAt: baseTs + 500, done: false },
    });
    const kStreamDone = buildChatScrollKey({
      messages: msgs81,
      optimistic: null,
      streamingReply: { id: 's1', text: '正在思考，好的', updatedAt: baseTs + 900, done: true },
    });
    expect(kStream2).not.toBe(kStream1);
    expect(kStreamDone).not.toBe(kStream2);
  });

  it('respects serverOnline first and resolves conflicting Relay/LLM header badges', () => {
    const relayOfflineWithLlm: AgentBrainInfo = {
      mode: 'relay',
      relayOnline: false,
      webhookConfigured: false,
      webhookUrlMasked: '',
      llmConfigured: true,
    };

    // Unreachable server MUST NEVER show green online status
    const offlineBadge = getBrainBadgeMeta(relayOfflineWithLlm, true, true, false, false);
    expect(offlineBadge.online).toBe(false);
    expect(offlineBadge.label).toBe('服务端离线');
    expect(offlineBadge.cls).toBe('chip-crimson');

    // Relay mode with offline PA & configured LLM must match offline banner ("PA 离线 · 消息排队"), not "内置 LLM 就绪"
    const relayOfflineBadge = getBrainBadgeMeta(relayOfflineWithLlm, false, true, false, true);
    expect(relayOfflineBadge.online).toBe(false);
    expect(relayOfflineBadge.label).toBe('PA 离线 · 消息排队');
    expect(relayOfflineBadge.cls).toBe('chip-brass');

    // Explicit LLM mode shows "内置 LLM 就绪"
    const llmMode: AgentBrainInfo = {
      mode: 'llm',
      relayOnline: false,
      webhookConfigured: false,
      webhookUrlMasked: '',
      llmConfigured: true,
    };
    const llmBadge = getBrainBadgeMeta(llmMode, false, true, false, true);
    expect(llmBadge.online).toBe(true);
    expect(llmBadge.label).toBe('内置 LLM 就绪');

    // Webhook mode shows "Webhook 已接入"
    const webhookBadge = getBrainBadgeMeta(
      { mode: 'webhook', webhookConfigured: true, webhookUrlMasked: 'https://...', llmConfigured: false },
      false,
      false,
      false,
      true,
    );
    expect(webhookBadge.online).toBe(true);
    expect(webhookBadge.label).toBe('Webhook 已接入');

    // Outdated server shows brass upgrade notice
    const outdatedBadge = getBrainBadgeMeta(undefined, false, false, true, true);
    expect(outdatedBadge.online).toBe(false);
    expect(outdatedBadge.label).toBe('服务端需更新');
  });

  it('handles proposal expiry (15m TTL & expiresAt), unread badge counting, and external_pa applicability', () => {
    const t0 = 1_700_000_000_000;
    const baseProposal = {
      id: 'p1',
      title: '临时放行',
      summary: '放行 15 分钟',
      action: { type: 'allow_domain', domain: 'github.com' } as ProposalAction,
      signature: 'sig',
      digest: 'dig',
      status: 'pending' as const,
    };

    // Fresh before 15m TTL
    expect(isProposalExpired(baseProposal, t0, t0 + PROPOSAL_TTL_MS - 1000)).toBe(false);
    expect(getEffectiveProposalStatus(baseProposal, t0, t0 + PROPOSAL_TTL_MS - 1000)).toBe('pending');

    // Expired at 15m TTL
    expect(isProposalExpired(baseProposal, t0, t0 + PROPOSAL_TTL_MS)).toBe(true);
    expect(getEffectiveProposalStatus(baseProposal, t0, t0 + PROPOSAL_TTL_MS)).toBe('expired');

    // Respects explicit server expiresAt
    const withExplicitExpiry = { ...baseProposal, expiresAt: t0 + 60_000 };
    expect(isProposalExpired(withExplicitExpiry, t0, t0 + 59_000)).toBe(false);
    expect(isProposalExpired(withExplicitExpiry, t0, t0 + 60_000)).toBe(true);

    // Applied / dismissed proposals never flip to expired
    expect(getEffectiveProposalStatus({ ...baseProposal, status: 'applied' }, t0, t0 + PROPOSAL_TTL_MS * 2)).toBe('applied');
    expect(getEffectiveProposalStatus({ ...baseProposal, status: 'dismissed' }, t0, t0 + PROPOSAL_TTL_MS * 2)).toBe('dismissed');

    // Unread badge excludes expired, applied, dismissed proposals
    const msgs: GuardianMessage[] = [
      { id: 'm1', role: 'guardian', text: 'old', timestamp: t0, proposal: { ...baseProposal, id: 'p-old' } },
      { id: 'm2', role: 'guardian', text: 'fresh', timestamp: t0 + PROPOSAL_TTL_MS - 10_000, proposal: { ...baseProposal, id: 'p-fresh' } },
      { id: 'm3', role: 'guardian', text: 'server-expired', timestamp: t0 + PROPOSAL_TTL_MS - 5000, proposal: { ...baseProposal, id: 'p-exp', status: 'expired' } },
    ];
    expect(countActivePendingProposals(msgs, t0 + PROPOSAL_TTL_MS + 1000)).toBe(1);

    // external_pa / canServerSign capability
    expect(canApplyProposalOnServer({ applicable: undefined }, { authorityMode: 'external_pa' })).toBe(false);
    expect(canApplyProposalOnServer({ applicable: undefined }, { authorityMode: 'server', canServerSign: false })).toBe(false);
    expect(canApplyProposalOnServer({ applicable: false }, { authorityMode: 'server', canServerSign: true })).toBe(false);
    expect(canApplyProposalOnServer({ applicable: true }, { authorityMode: 'external_pa', canServerSign: false })).toBe(true);
    expect(canApplyProposalOnServer({ applicable: undefined }, { authorityMode: 'server', canServerSign: true })).toBe(true);
  });

  it('formats actual verified action parameters for all 10 proposal action types and clips untrusted text', () => {
    const groups: AppGroup[] = [
      {
        id: 'games',
        label: '娱乐分组',
        apps: ['steam'],
        start: '19:00',
        end: '22:00',
        minutes: 30,
        usedMinutes: 0,
        color: '#C85A32',
      },
    ];

    const actions: ProposalAction[] = [
      {
        type: 'edit_group',
        groupId: 'games',
        before: { minutes: 30, start: '19:00', end: '22:00' },
        after: { minutes: 45, start: '18:30', end: '22:00' },
        previewDigest: 'abc',
      },
      { type: 'group_grant', groupId: 'games', extraMinutes: 20, allowOutsideHours: true },
      { type: 'temp_grant', kind: 'domain', targets: ['bilibili.com', 'youtube.com'], minutes: 15 },
      { type: 'temp_grant', kind: 'app', targets: ['steam'], minutes: 25 },
      { type: 'bonus_grant', extraMinutes: 30, reason: '完成论文初稿' },
      { type: 'allow_domain', domain: 'arxiv.org' },
      { type: 'allow_app', processName: 'obsidian' },
      { type: 'set_curfew', enabled: true, weekdayStart: '23:30', weekendStart: '00:30', end: '06:30' },
      { type: 'legacy_unlock', minutes: 10 },
      { type: 'set_tasks', tasks: ['写完实验报告', '整理笔记'] },
      { type: 'revoke_grant', scope: 'all' },
    ];

    for (const action of actions) {
      const details = formatProposalActionDetails(action, groups);
      expect(details.badge.length).toBeGreaterThan(0);
      expect(details.rows.length).toBeGreaterThan(0);
    }

    expect(formatProposalActionDetails(actions[0], groups).rows[1].value).toContain('30m → 45m');
    expect(formatProposalActionDetails(actions[2], groups).rows[0].value).toContain('bilibili.com');
    expect(formatProposalActionDetails(actions[2], groups).rows[1].value).toBe('15 分钟');
    expect(formatProposalActionDetails(actions[5], groups).rows[0].value).toBe('arxiv.org');
    expect(formatProposalActionDetails(actions[6], groups).rows[0].value).toBe('obsidian');
    expect(formatProposalActionDetails(actions[10], groups).rows[0].value).toBe('全部临时授权');

    // Clipping untrusted title/summary
    const noisy = `超长标题\n\n${'A'.repeat(200)}`;
    const clipped = clipProposalText(noisy, 60);
    expect(clipped.length).toBeLessThanOrEqual(60);
    expect(clipped).not.toContain('\n');
    expect(clipped.endsWith('…')).toBe(true);

    // Defensive handling for external_pa raw fallback actions (missing before/after & unknown action.type)
    const rawEditGroup = formatProposalActionDetails(
      { type: 'edit_group', groupId: 'unknown', minutes: 45, start: '19:00', end: '22:00' } as Record<string, unknown>,
      groups,
    );
    expect(rawEditGroup.badge).toBe('修改分组规则');
    expect(rawEditGroup.rows).toEqual([
      { label: '应用组', value: 'unknown' },
      { label: '目标额度', value: '45m' },
      { label: '开放时段', value: '19:00–22:00' },
    ]);

    const rawEditGroupMinOnly = formatProposalActionDetails(
      { type: 'edit_group', groupId: 'games', minutes: 60 } as Record<string, unknown>,
      groups,
    );
    expect(rawEditGroupMinOnly.rows).toEqual([
      { label: '应用组', value: '娱乐分组 (games)' },
      { label: '目标额度', value: '60m' },
    ]);

    const unknownAction = formatProposalActionDetails({ type: 'custom_pa_action', foo: 'bar' }, groups);
    expect(unknownAction).toEqual({ badge: 'custom_pa_action', rows: [] });

    expect(formatProposalActionDetails(null, groups)).toEqual({ badge: '规则提案', rows: [] });
  });

  it('deduplicates optimistic bubbles by messageId in Privacy Mode and during >5s LLM calls', () => {
    const t0 = 1_700_000_000_000;
    const id = createClientMessageId();
    expect(id.startsWith('msg-')).toBe(true);
    expect(createClientMessageId()).not.toBe(id);
    expect(MAX_CHAT_TEXT_LENGTH).toBe(4000);

    const optimistic = {
      id,
      text: '帮我临时放行 https://docs.example.com/private/token=12345',
      createdAt: t0,
    };

    // Before server snapshot includes it -> show optimistic bubble
    expect(shouldShowOptimisticMessage(optimistic, [])).toBe(true);

    // Privacy Mode strips URL path from m.text AND LLM took 18 seconds -> still deduped by messageId!
    const redactedServerMsg: GuardianMessage = {
      id,
      role: 'user',
      text: '帮我临时放行 https://docs.example.com',
      timestamp: t0 + 18_000,
    };
    expect(shouldShowOptimisticMessage(optimistic, [redactedServerMsg])).toBe(false);

    // Fallback text match when an older server ignores client messageId (even past 5s)
    const legacyServerMsg: GuardianMessage = {
      id: 'server-gen-1',
      role: 'user',
      text: optimistic.text,
      timestamp: t0 + 12_000,
    };
    expect(shouldShowOptimisticMessage(optimistic, [legacyServerMsg])).toBe(false);
  });

  it('keeps stalled notice and retry state usable past 90s when server marks pendingChat stalled', () => {
    const t0 = 1_700_000_000_000;
    const waiting: PendingChatState = {
      id: 'pc-1',
      userMessageId: 'msg-1',
      text: '放行 15 分钟',
      createdAt: t0,
      status: 'waiting',
      delivery: 'delivered',
    };

    expect(isPendingChatStalled(waiting, t0 + 30_000)).toBe(false);
    expect(isPendingChatStalled(waiting, t0 + 45_000)).toBe(true);
    expect(isPendingChatStalled(waiting, t0 + 45_000, { isAgentTyping: true })).toBe(false);
    expect(isPendingChatStalled(waiting, t0 + 45_000, { sending: true })).toBe(false);
    expect(isPendingChatStalled({ ...waiting, delivery: 'queued' }, t0 + 120_000)).toBe(false);

    // Server transitions waiting -> stalled at 90s; UI keeps retry active past 90s (e.g. 180s)
    const stalled: PendingChatState = {
      ...waiting,
      status: 'stalled',
      stalledAt: t0 + 90_000,
    };
    expect(isPendingChatStalled(stalled, t0 + 180_000)).toBe(true);
  });

  it('forwards messageId/retryMessageId in remote WebVigilClient and hydrates snapshot on 410 PROPOSAL_EXPIRED', async () => {
    const serverId = await generateGuardianIdentity();
    const policy = createFocusStudyPolicy('RemotePA');
    const payloadV1 = JSON.stringify({ revision: 1, policy });
    const envV1 = await signPayload(serverId, payloadV1);
    const payloadV2 = JSON.stringify({ revision: 2, policy });
    const envV2 = await signPayload(serverId, payloadV2);

    const makeSnap = (env: typeof envV1, revision: number, extra: Record<string, unknown> = {}) => ({
      serverVersion: '2.2.0',
      serverFingerprint: serverId.fingerprint,
      serverPublicKeyPem: serverId.publicKeyPem,
      authorityMode: 'server',
      canServerSign: true,
      agentName: 'RemotePA',
      onboardingDone: true,
      policy: createEmptyPolicy('RemotePA'),
      signedPolicy: { ...env, revision },
      activeGrant: null,
      legacyUnlocked: false,
      legacyUnlockUntil: 0,
      emergency: { phase: 'idle', requestId: '', startedAt: 0, waitEndsAt: 0, releaseEndsAt: 0, reason: '' },
      messages: [],
      auditLog: [],
      recovery: { step: 'idle', challenge: '', candidateFingerprint: '', packageText: '', policyDigest: '', unlocksAt: 0, history: [] },
      sessions: [],
      stats: { todayFocusMinutes: 0, todayRounds: 0, streakDays: 0, trustScore: 70, blockedAttemptsToday: 0 },
      devices: [],
      ...extra,
    });

    const sentBodies: Array<Record<string, unknown>> = [];
    const origFetch = globalThis.fetch;
    try {
      let call = 0;
      globalThis.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
        call += 1;
        if (init?.body && typeof init.body === 'string') {
          sentBodies.push(JSON.parse(init.body) as Record<string, unknown>);
        }
        if (call === 1) {
          return new Response(
            JSON.stringify({ ok: true, deviceToken: 'tok-1', snapshot: makeSnap(envV1, 1) }),
            { status: 200 },
          );
        }
        if (call === 2) {
          return new Response(
            JSON.stringify({ ok: true, snapshot: makeSnap(envV1, 1) }),
            { status: 200 },
          );
        }
        // Call 3: 410 PROPOSAL_EXPIRED with updated snapshot
        return new Response(
          JSON.stringify({
            ok: false,
            code: 'PROPOSAL_EXPIRED',
            error: '提案已过期',
            snapshot: makeSnap(envV2, 2, {
              messages: [
                {
                  id: 'm-exp',
                  role: 'guardian',
                  text: '已过期',
                  timestamp: Date.now() - PROPOSAL_TTL_MS - 1000,
                  proposal: {
                    id: 'p-exp',
                    title: '过期提案',
                    summary: '已过期',
                    action: { type: 'allow_domain', domain: 'example.com' },
                    signature: 'sig',
                    digest: 'dig',
                    status: 'expired',
                  },
                },
              ],
            }),
          }),
          { status: 410 },
        );
      }) as unknown as typeof fetch;

      const client = createVigilClient();
      await client.resetLocalState();
      await client.pairRemoteServer('http://127.0.0.1:47820', '123456');

      const emitted: Array<unknown> = [];
      const unsub = client.subscribe?.({
        onSnapshot: (s) => emitted.push(s),
        onStatus: () => {},
      });

      await client.sendChat('重试消息', { messageId: 'msg-42', retryMessageId: 'msg-42' });
      expect(sentBodies[1]).toEqual({
        text: '重试消息',
        messageId: 'msg-42',
        retryMessageId: 'msg-42',
      });

      await expect(client.applyProposal('p-exp')).rejects.toThrow('提案已过期');
      // 410 response snapshot must have been hydrated & emitted immediately
      expect(emitted.length).toBeGreaterThanOrEqual(1);
      const snapAfter410 = await client.getSnapshot();
      expect(snapAfter410?.messages[0]?.proposal?.status).toBe('expired');

      unsub?.();
      await client.resetLocalState();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('shows a soft reconnecting state during brief PA VM swaps and escalates to offline after grace window', () => {
    const now = 1_797_580_000_000;
    const recentBrain: AgentBrainInfo = {
      mode: 'relay',
      relayOnline: false,
      lastAgentSeenAt: now - 90_000, // 90s ago
      webhookConfigured: false,
      webhookUrlMasked: '',
      llmConfigured: false,
    };
    expect(isPaTransientlyReconnecting(recentBrain, false, now)).toBe(true);
    expect(getBrainBadgeMeta(recentBrain, false, false, false, true, now).label).toBe('PA 重连中 · 自动排队');

    const staleBrain: AgentBrainInfo = {
      ...recentBrain,
      lastAgentSeenAt: now - PA_RECONNECT_GRACE_MS - 10_000,
    };
    expect(isPaTransientlyReconnecting(staleBrain, false, now)).toBe(false);
    expect(getBrainBadgeMeta(staleBrain, false, false, false, true, now).label).toBe('PA 离线 · 消息排队');
  });
});
