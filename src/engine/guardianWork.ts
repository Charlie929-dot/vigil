import type { CompanionStatus, GuardianOverview } from '../types';
import { formatAppLabel } from './policy';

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
  const pendingRows = rows.filter((r) => r.decision === 'pending' && r.expires > now);
  const pending = busy || pendingRows.length > 0;
  const pairing = peers?.pending.filter((r) => r.status === 'pending' && r.expires > now) ?? [];
  return { awaiting, confirming, missing, pendingRows, pending, pairing };
}

export function targetLabel(target: string) {
  return target.startsWith('web:') ? target.slice(4) : formatAppLabel(target);
}
