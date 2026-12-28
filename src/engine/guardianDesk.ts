import { useCallback, useEffect, useRef, useState } from 'react';
import type { PolicyConfig, GuardianOverview, CompanionStatus, TempGrant } from '../types';
import { formatAppLabel, guardianEligibleDomain, listGuardianTargets, normalizeProcessName } from './policy';
import { createClientMessageId } from './chatHelpers';

export type Entry = GuardianOverview['history'][number];

export type GuardianWork = {
  awaiting: number;
  confirming: boolean;
  missing: Entry[];
  pendingRows: Entry[];
  pending: boolean;
  pairing: CompanionStatus['pending'];
};

/** Shared count/selection rules for the main status and launcher thoughts. */
export function guardianWork(
  data?: GuardianOverview,
  peers?: CompanionStatus,
  busy = false,
  now = Date.now(),
): GuardianWork {
  const rows = data?.history ?? [];
  const awaiting = data?.ruleProposals?.filter((r) => r.status === 'pending' && r.from === 'agent').length ?? 0;
  const confirming = rows.some((r) => r.own && r.decision === 'need_info' && (r.confirmExpiresAt ?? 0) > now);
  const missing = rows.filter(
    (r) => r.own && !r.supplementedAt && r.decision === 'need_info' && r.expires > now,
  );
  const pendingRows = rows.filter((r) => r.decision === 'pending');
  const pending = busy || pendingRows.length > 0;
  const pairing = peers?.pending.filter((r) => r.status === 'pending' && r.expires > now) ?? [];
  return { awaiting, confirming, missing, pendingRows, pending, pairing };
}
export type Draft = { reason: string; preset: string; custom: string; id: string };
export const decisions = {
  approved: '已批准',
  partial: '部分批准',
  denied: '已拒绝',
  need_info: '待补充',
  pending: '审批中',
};
export function decisionLabel(r: Entry, now: number) {
  if (r.decision === 'need_info' && r.confirmExpiresAt && !r.error)
    return now < r.confirmExpiresAt ? '待助手确认' : '确认已过期';
  return r.error
    ? '审批异常'
    : r.decision === 'need_info' && now >= r.expires
      ? '补充已过期'
      : decisions[r.decision];
}
export function grantLabel(r: Entry, grants: TempGrant[], now: number, ready: boolean) {
  if (r.revokedAt) return '已收回';
  if (!r.minutes) return '未签发';
  if (!r.grantUntil || !r.grantId) return '旧记录 · 有效期未知';
  if (r.grantUntil <= now) return '授权已到期';
  if (
    !grants.some(
      (g) =>
        g.id === r.grantId && g.kind === (r.kind ?? 'app') && g.targets.includes(r.app) && g.expiresAt === r.grantUntil,
    )
  )
    return '未检测到对应有效许可';
  return ready ? '本机已验签 · 仍受宵禁限制' : '已签发 · 执行器未就绪';
}
export function requestTargets(policy: PolicyConfig) {
  const { apps, domains } = listGuardianTargets(policy);
  return [...apps.sort(), ...domains.filter(d => guardianEligibleDomain(policy, d)).map(d => 'web:' + d)];
}
export function targetLabel(target: string) {
  return target.startsWith('web:') ? target.slice(4) : formatAppLabel(target);
}
function normalizeTarget(target: string) {
  return target.startsWith('web:') ? target : normalizeProcessName(target);
}
export function draftKey(app: string, record?: string) {
  return record ? 'supplement:' + record : 'new:' + normalizeTarget(app);
}
export function createDraft(): Draft {
  return { preset: '15', custom: '', reason: '', id: createClientMessageId() };
}
export function matchRecord(r: Entry, query: string, now: number) {
  const hay = [r.app, r.kind === 'domain' ? '网站' : r.app + '.exe', r.source, r.id, decisionLabel(r, now)].join(' ').toLowerCase();
  return query
    .toLowerCase()
    .trim()
    .split(/\s+/)
    .every((term) => hay.includes(term));
}
// A running independent service can predate the desktop update. Keep old
// records selectable without treating a supplement deadline as a grant.
export function compatibleOverview(value: GuardianOverview): GuardianOverview {
  return {
    ...value,
    history: value.history.map((r, i) => ({
      ...r,
      key: r.key || (r.own ? 'device:' + r.id : 'legacy:' + r.id + ':' + (value.history.length - i)),
      source: r.source || (r.own ? '本设备' : '其他入口'),
      createdAt: r.createdAt ?? r.expires - 300000,
    })),
  };
}
export function useGuardianDesk(
  scope: string,
  request?: (input: unknown) => Promise<GuardianOverview>,
  manage?: (input: unknown) => Promise<CompanionStatus>,
) {
  const [data, setData] = useState<GuardianOverview>();
  const [peers, setPeers] = useState<CompanionStatus>();
  const [failure, fail] = useState('');
  const [busy, mark] = useState(false);
  const [selection, select] = useState({ app: '', key: '' });
  const drafts = useRef(new Map<string, Draft>());
  const epoch = useRef(0);
  const sequence = useRef(0);
  const pending = useRef(false);
  const reading = useRef(false);
  const peerRevision = useRef(-1);
  const applyPeers = useCallback((next?: CompanionStatus) => {
    if (!next) return;
    if (typeof next.revision === 'number') {
      if (next.revision < peerRevision.current) return;
      peerRevision.current = next.revision;
    }
    setPeers(next);
  }, []);
  const choose = useCallback((app = '', key = '') => select({ app: normalizeTarget(app), key }), []);
  const refresh = useCallback(async () => {
    if (!scope || !request || pending.current || reading.current) return;
    reading.current = true;
    const seq = ++sequence.current;
    const next = await Promise.allSettled([request({ action: 'overview' }), manage?.({ action: 'list', includeGoals: true, assistantProtocol: 1 })]);
    if (seq !== sequence.current) return;
    reading.current = false;
    if (next[0].status === 'fulfilled') {
      setData(compatibleOverview(next[0].value));
      fail('');
    } else fail('审批服务未连接，显示内容可能已过期');
    if (next[1].status === 'fulfilled') applyPeers(next[1].value);
    else setPeers(undefined);
  }, [scope, request, manage, applyPeers]);
  useEffect(() => {
    setData(undefined);
    setPeers(undefined);
    peerRevision.current = -1;
    fail('');
    mark(false);
    pending.current = false;
    reading.current = false;
    if (!scope) return;
    const interval = setInterval(() => void refresh(), 5000);
    const focus = () => void refresh();
    window.addEventListener('focus', focus);
    void refresh();
    const cache = drafts.current;
    return () => {
      ++epoch.current;
      ++sequence.current;
      cache.clear();
      choose();
      clearInterval(interval);
      window.removeEventListener('focus', focus);
    };
  }, [scope, refresh, choose]);
  useEffect(() => {
    if (!scope || !manage) return;
    let stopped = false;
    let timer: number | undefined;
    let revision: number | undefined;
    async function watch() {
      try {
        const started = Date.now();
        const next = await manage!({ action: 'list', includeGoals: true, assistantProtocol: 1, waitMs: 20000,
          ...(revision !== undefined && { since: revision }) });
        if (stopped) return;
        if (typeof next.revision !== 'number') {
          applyPeers(next);
          timer = window.setTimeout(() => void watch(), 5000);
          return;
        }
        const previous = revision;
        revision = next.revision;
        if (previous !== undefined && revision < previous) peerRevision.current = -1;
        applyPeers(next);
        if (previous === revision && Date.now() - started < 100) {
          timer = window.setTimeout(() => void watch(), 1000);
          return;
        }
        void watch();
      } catch {
        if (stopped) return;
        timer = window.setTimeout(() => void watch(), 5000);
      }
    }
    void watch();
    return () => {
      stopped = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [scope, manage, applyPeers]);
  const run = useCallback(
    async (work: () => Promise<GuardianOverview>, onResult: (result: GuardianOverview) => void) => {
      if (pending.current) return;
      pending.current = true;
      reading.current = false;
      sequence.current++;
      mark(true);
      const current = epoch.current;
      try {
        const result = compatibleOverview(await work());
        if (current !== epoch.current) return;
        setData(result);
        fail('');
        onResult(result);
      } finally {
        if (current === epoch.current) {
          pending.current = false;
          mark(false);
        }
      }
    },
    [],
  );
  return { data, peers, failure, selection, choose, refresh, busy, run, drafts, request };
}
export type Desk = ReturnType<typeof useGuardianDesk>;
