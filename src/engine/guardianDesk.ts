import { useCallback, useEffect, useRef, useState } from 'react';
import type { PolicyConfig, GuardianOverview, CompanionStatus, TempGrant } from '../types';
import { guardianEligibleDomain, listGuardianTargets, normalizeProcessName } from './policy';
import { createClientMessageId } from './chatHelpers';
import type { Entry } from './guardianWork';

export { guardianWork, targetLabel } from './guardianWork';
export type { Entry, GuardianWork } from './guardianWork';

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
  const queued = useRef(false);
  const refresh = useCallback(async function readOverview() {
    if (!scope || !request) return;
    if (pending.current || reading.current) {
      queued.current = true;
      return;
    }
    queued.current = false;
    reading.current = true;
    const seq = ++sequence.current;
    try {
      const result = await request({ action: 'overview' });
      if (seq !== sequence.current) return;
      setData(compatibleOverview(result));
      fail('');
    } catch {
      if (seq === sequence.current) fail('审批数据读取失败，显示内容可能已过期');
    } finally {
      if (seq === sequence.current) {
        reading.current = false;
        if (queued.current) void readOverview();
      }
    }
  }, [scope, request]);
  useEffect(() => {
    setData(undefined);
    setPeers(undefined);
    peerRevision.current = -1;
    fail('');
    mark(false);
    pending.current = reading.current = queued.current = false;
    if (!scope) return;
    let stopped = false;
    let timer: number | undefined;
    let revision: number | undefined;
    let version: string | undefined;
    let connected = false;
    let fallback: number | undefined;
    const scheduleFallback = (delay: number) => {
      window.clearInterval(fallback);
      fallback = window.setInterval(() => void refresh(), delay);
    };
    async function watch() {
      if (!manage || stopped) return;
      try {
        const started = Date.now();
        const next = await manage({ action: 'list', includeGoals: true, assistantProtocol: 1, waitMs: 20000,
          ...(revision !== undefined && { since: revision }) });
        if (stopped) return;
        const previous = revision;
        revision = next.revision;
        const restarted = previous !== undefined && revision !== undefined && revision < previous;
        if (restarted) peerRevision.current = -1;
        applyPeers(next);
        const marker = revision === undefined ? undefined : next.overviewVersion;
        if (!connected || restarted || marker !== version) {
          // Old services and browser simulations lack change notifications.
          if (!connected || Boolean(marker) !== Boolean(version)) scheduleFallback(marker ? 30000 : 5000);
          connected = true;
          version = marker;
          void refresh();
        }
        const delay = revision === undefined ? 5000 :
          previous === revision && Date.now() - started < 100 ? 1000 : 0;
        timer = window.setTimeout(watch, delay);
      } catch {
        if (stopped) return;
        connected = false;
        revision = undefined;
        peerRevision.current = -1;
        setPeers(undefined);
        timer = window.setTimeout(watch, 5000);
      }
    }
    const focus = () => void refresh();
    window.addEventListener('focus', focus);
    scheduleFallback(5000);
    if (manage) void watch();
    else void refresh();
    const cache = drafts.current;
    return () => {
      stopped = true;
      ++epoch.current;
      ++sequence.current;
      cache.clear();
      choose();
      window.clearTimeout(timer);
      window.clearInterval(fallback);
      window.removeEventListener('focus', focus);
    };
  }, [scope, refresh, choose, manage, applyPeers]);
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
          if (queued.current) void refresh();
        }
      }
    },
    [refresh],
  );
  return { data, peers, failure, selection, choose, refresh, busy, run, drafts, request };
}
export type Desk = ReturnType<typeof useGuardianDesk>;
