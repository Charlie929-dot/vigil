import { goalSetPayload } from '../server/goal-expectation';
import {
  GOAL_ALLOWANCE_MAX_GRANTS,
  GOAL_ALLOWANCE_MAX_TARGETS,
} from '../server/limits';
import type { GoalExpectationCredential } from '../src/types';
import type { BonusGrant, GroupGrant, TempGrant } from './policyEval';
import {
  type LocalEmergencyRecord,
  type TrustStore,
  verifyBonusGrantLocally,
  verifyEcdsaText,
  verifyGoalExpectationCredentialLocally,
  verifyGroupGrantLocally,
  verifyQuitTokenLocally,
  verifyRevokeTokenLocally,
  verifyTempGrantLocally,
  verifyTimedTokenLocally,
} from './trustStore';

export interface RevokeCleanupTarget {
  activeGrant?: GroupGrant | null;
  bonusGrant?: BonusGrant | null;
  tempGrants?: TempGrant[];
  goalExpectationCredentials?: GoalExpectationCredential[];
  curfewPassActive?: boolean;
  curfewPassUntil?: number;
  curfewPassToken?: string;
  quitPassActive?: boolean;
  quitPassUntil?: number;
  quitPassToken?: string;
  emergency?: LocalEmergencyRecord;
}

export interface TokenSnapshotView extends RevokeCleanupTarget {
  signedPolicy?: {
    digest: string;
    [key: string]: any;
  };
  goalSet?: {
    challenge?: string;
    revision: number;
    revocations: string[];
    signature: string;
  };
  disciplineToken?: string;
  disciplineRevocations?: string[];
  emergencyDecisionToken?: string;
}

export function applyRevokeScopeCleanup(
  scope: string,
  target: RevokeCleanupTarget,
  opts?: {
    resetEmergency?: boolean;
    clearTimedPasses?: boolean;
    clearActiveGrant?: boolean;
  },
): void {
  const targetId = scope.startsWith('id:') ? scope.slice(3) : '';
  if (opts?.clearActiveGrant && (scope === 'all' || scope === 'groups')) {
    target.activeGrant = null;
  }
  if (scope === 'all' || scope === 'bonus') {
    target.bonusGrant = null;
  }
  if (scope === 'all' || scope === 'temp') {
    target.tempGrants = [];
  } else if (targetId) {
    target.tempGrants = (target.tempGrants || []).filter((g) => g.id !== targetId);
  }
  if (scope === 'all') {
    target.goalExpectationCredentials = [];
  } else if (targetId) {
    target.goalExpectationCredentials = (target.goalExpectationCredentials || []).filter(
      (cred) => cred.id !== targetId,
    );
  }
  if (opts?.clearTimedPasses && scope === 'all') {
    target.curfewPassActive = false;
    target.curfewPassUntil = 0;
    target.curfewPassToken = '';
    target.quitPassActive = false;
    target.quitPassUntil = 0;
    target.quitPassToken = '';
  }
  if (opts?.resetEmergency && scope === 'all') {
    target.emergency = {
      phase: 'idle',
      requestId: '',
      startedAt: 0,
      waitEndsAt: 0,
      releaseEndsAt: 0,
      reason: '',
      decidedBy: 'guardian',
    };
  }
}

const WS_RETENTION_WINDOW_MS = 15_000;

export class SignedTokenApplier {
  private readonly resolveTrustStore: () => TrustStore;
  private readonly recentWsTempGrants = new Map<string, { grant: TempGrant; addedAt: number }>();
  private lastWsBonusAt = 0;

  constructor(trustStore: TrustStore | (() => TrustStore)) {
    this.resolveTrustStore = typeof trustStore === 'function' ? trustStore : () => trustStore;
  }

  public clearTransientState(): void {
    this.recentWsTempGrants.clear();
    this.lastWsBonusAt = 0;
  }

  private getRevokeFloorMs(trustStore: TrustStore): number {
    return (trustStore.data.lastRevokeEpoch || 0) * 1000;
  }

  private verifyGroupGrant(
    pem: string,
    grant: (GroupGrant & { token?: string }) | null | undefined,
    policyDigest: string,
    revokeMs: number,
    now: number,
  ): GroupGrant | null {
    const rawGrant = verifyGroupGrantLocally(pem, grant, policyDigest, now);
    if (!rawGrant) return null;
    if (rawGrant.expiresAt === undefined && rawGrant.issuedAt < revokeMs) return null;
    return rawGrant;
  }

  private verifyBonusGrant(
    pem: string,
    token: string | undefined,
    revokeMs: number,
  ): BonusGrant | null {
    const rawBonus = verifyBonusGrantLocally(pem, token);
    if (!rawBonus || rawBonus.issuedAt < revokeMs) return null;
    return rawBonus;
  }

  private applyCurfewToken(
    target: TokenSnapshotView,
    pem: string,
    token: string | undefined,
    now: number,
    preserveExistingOnInvalid: boolean,
  ): boolean {
    const until = token ? verifyTimedTokenLocally(pem, 'curfew1', token, now) : 0;
    if (until > now && token) {
      target.curfewPassToken = token;
      target.curfewPassUntil = until;
      target.curfewPassActive = true;
      return true;
    }
    if (!preserveExistingOnInvalid) {
      target.curfewPassActive = false;
      target.curfewPassUntil = 0;
    }
    return false;
  }

  private applyQuitToken(
    target: TokenSnapshotView,
    pem: string,
    token: string | undefined,
    now: number,
    preserveExistingOnInvalid: boolean,
  ): boolean {
    const until = token ? verifyQuitTokenLocally(pem, token, now) : 0;
    if (until > now && token) {
      target.quitPassToken = token;
      target.quitPassUntil = until;
      target.quitPassActive = true;
      return true;
    }
    if (!preserveExistingOnInvalid) {
      target.quitPassActive = false;
      target.quitPassUntil = 0;
    }
    return false;
  }

  private clearTransientRevokedState(scope: string): void {
    if (scope === 'all' || scope === 'temp') {
      this.recentWsTempGrants.clear();
    } else if (scope.startsWith('id:')) {
      this.recentWsTempGrants.delete(scope.slice(3));
    }
    if (scope === 'all' || scope === 'bonus') {
      this.lastWsBonusAt = 0;
    }
  }

  public applyWsVerdict(
    rawToken: string,
    pubPem: string,
    snapshot: TokenSnapshotView | null,
    now = Date.now(),
  ): boolean {
    const token = String(rawToken || '').trim();
    if (!token || !pubPem) return false;
    const trustStore = this.resolveTrustStore();
    const revokeMs = this.getRevokeFloorMs(trustStore);

    if (token.startsWith('emergency2:')) {
      return trustStore.applySignedEmergencyVerdict(token);
    }
    if (token.startsWith('veto1:')) {
      return trustStore.vetoLocalRecovery(token, now);
    }
    if (token.startsWith('temp1:')) {
      const tg = verifyTempGrantLocally(pubPem, token, now);
      if (!tg) return false;
      trustStore.addVerifiedTempGrant(tg, now);
      this.recentWsTempGrants.set(tg.id, { grant: tg, addedAt: now });
      if (snapshot) {
        const rest = (snapshot.tempGrants || []).filter((g) => g.expiresAt > now && g.id !== tg.id);
        snapshot.tempGrants = [...rest, tg];
      }
      return true;
    }
    if (token.startsWith('bonus1:')) {
      const bg = this.verifyBonusGrant(pubPem, token, revokeMs);
      if (!bg) return false;
      this.lastWsBonusAt = now;
      trustStore.setVerifiedBonusGrant(bg);
      if (snapshot) snapshot.bonusGrant = bg;
      return true;
    }
    if (/^group[12]:/.test(token)) {
      const digest = snapshot?.signedPolicy?.digest;
      if (!snapshot || !digest) return false;
      const g = this.verifyGroupGrant(pubPem, { token } as any, digest, revokeMs, now);
      if (!g) return false;
      snapshot.activeGrant = g;
      return true;
    }
    if (token.startsWith('curfew1:')) {
      if (!snapshot) return false;
      return this.applyCurfewToken(snapshot, pubPem, token, now, true);
    }
    if (token.startsWith('quit1:')) {
      if (!snapshot) return false;
      return this.applyQuitToken(snapshot, pubPem, token, now, true);
    }
    if (token.startsWith('revoke1:')) {
      const rev = verifyRevokeTokenLocally(pubPem, token);
      if (!rev || !trustStore.applyLocalRevoke(rev.scope, rev.issuedSec, token)) {
        return false;
      }
      this.clearTransientRevokedState(rev.scope);
      if (snapshot) {
        applyRevokeScopeCleanup(rev.scope, snapshot, {
          clearActiveGrant: true,
          clearTimedPasses: true,
        });
      }
      return true;
    }
    return false;
  }

  public applySnapshotTokens(params: {
    rawSnap: TokenSnapshotView;
    pem: string;
    policyDigest: string;
    currentSnapshot: TokenSnapshotView | null;
    isPairing: boolean;
    goalChallenge?: string;
    now?: number;
  }): void {
    const { rawSnap, pem, policyDigest, currentSnapshot, isPairing, goalChallenge } = params;
    const now = params.now ?? Date.now();
    const trustStore = this.resolveTrustStore();
    const revokeMs = this.getRevokeFloorMs(trustStore);

    // A delayed heartbeat may predate a grant. A newer signed policy (including lock-now)
    // replaces the digest and revokes all grants that were bound to the previous policy.
    const grant = this.verifyGroupGrant(pem, rawSnap.activeGrant, policyDigest, revokeMs, now);
    const local = currentSnapshot?.activeGrant;
    const retain =
      !isPairing &&
      local &&
      local.expiresAt === undefined &&
      local.issuedAt >= revokeMs &&
      local.configDigest === policyDigest &&
      (!grant || grant.issuedAt < local.issuedAt);
    rawSnap.activeGrant = retain ? local : grant;

    // Independently verify scoped temp grants and preserve freshly relay-delivered grants across delayed heartbeats
    const verifiedTemps: TempGrant[] = [];
    for (const item of Array.isArray(rawSnap.tempGrants) ? rawSnap.tempGrants : []) {
      const tg = verifyTempGrantLocally(pem, item?.token, now);
      if (tg && !verifiedTemps.some((x) => x.id === tg.id)) verifiedTemps.push(tg);
    }
    if (!isPairing) {
      for (const [id, entry] of this.recentWsTempGrants.entries()) {
        if (entry.grant.expiresAt <= now || now - entry.addedAt > WS_RETENTION_WINDOW_MS) {
          this.recentWsTempGrants.delete(id);
          continue;
        }
        if (entry.addedAt >= revokeMs && !verifiedTemps.some((x) => x.id === id)) {
          verifiedTemps.push(entry.grant);
        }
      }
      trustStore.setVerifiedTempGrants(verifiedTemps, now);
    }
    rawSnap.tempGrants = verifiedTemps;

    // Independently verify goal expectation credentials; unverifiable or over-limit entries are discarded.
    const envelope = rawSnap.goalSet;
    const vault = trustStore.data;
    const payload =
      envelope &&
      goalSetPayload(
        envelope.revision,
        envelope.revocations,
        rawSnap.goalExpectationCredentials ?? [],
        envelope.challenge,
      );
    const trusted =
      envelope &&
      payload &&
      verifyEcdsaText(pem, payload, envelope.signature) &&
      (isPairing ||
        (envelope.revision >= vault.goalSetRevision &&
          ((goalChallenge && envelope.challenge === goalChallenge) ||
            vault.pendingGoalRevokes.every((hash) => envelope.revocations.includes(hash)))));
    if (!trusted) {
      rawSnap.goalExpectationCredentials = [];
      delete rawSnap.goalSet;
    } else if (!isPairing) {
      vault.goalSetRevision = envelope.revision;
      vault.pendingGoalRevokes = [];
    }
    const verifiedGoalCredentials: GoalExpectationCredential[] = [];
    let goalTargetCount = 0;
    for (const item of Array.isArray(rawSnap.goalExpectationCredentials)
      ? rawSnap.goalExpectationCredentials
      : []) {
      if (verifiedGoalCredentials.length >= GOAL_ALLOWANCE_MAX_GRANTS) break;
      const cred = verifyGoalExpectationCredentialLocally(pem, item?.token);
      if (!cred || verifiedGoalCredentials.some((existing) => existing.id === cred.id)) continue;
      const count = cred.apps.length + cred.domains.length;
      if (goalTargetCount + count > GOAL_ALLOWANCE_MAX_TARGETS) continue;
      goalTargetCount += count;
      verifiedGoalCredentials.push(cred);
    }
    if (!isPairing) {
      trustStore.setVerifiedGoalExpectationCredentials(verifiedGoalCredentials);
    }
    rawSnap.goalExpectationCredentials = verifiedGoalCredentials;

    // Independently verify metered bonus grant (rejecting any bonus issued before lastRevokeEpoch)
    const verifiedBonus = this.verifyBonusGrant(pem, rawSnap.bonusGrant?.token, revokeMs);
    const localBonus =
      currentSnapshot?.bonusGrant && currentSnapshot.bonusGrant.issuedAt >= revokeMs
        ? currentSnapshot.bonusGrant
        : null;
    const retainBonus =
      !isPairing &&
      localBonus &&
      (verifiedBonus
        ? localBonus.issuedAt > verifiedBonus.issuedAt
        : now - this.lastWsBonusAt < WS_RETENTION_WINDOW_MS && this.lastWsBonusAt >= revokeMs);
    rawSnap.bonusGrant = retainBonus ? localBonus : verifiedBonus;
    if (!isPairing) trustStore.setVerifiedBonusGrant(rawSnap.bonusGrant || null);

    // Independently verify curfew pass token (never trust unsigned flags or unauthenticated rawSnap.authorityMode)
    this.applyCurfewToken(rawSnap, pem, rawSnap.curfewPassToken, now, false);

    // Independently verify signed tray quit pass token
    this.applyQuitToken(rawSnap, pem, rawSnap.quitPassToken, now, false);

    if (rawSnap.disciplineToken === '' && trustStore.data.disciplineToken) {
      delete trustStore.data.disciplineToken;
      trustStore.save();
    }
    if (rawSnap.disciplineToken) {
      trustStore.receivePulse(rawSnap.disciplineToken, policyDigest, rawSnap.disciplineRevocations);
    }

    // Independently verify signed emergency decision token if present
    if (rawSnap.emergencyDecisionToken) {
      trustStore.applySignedEmergencyVerdict(rawSnap.emergencyDecisionToken);
    }
  }
}
