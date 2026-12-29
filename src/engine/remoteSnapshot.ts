import { goalSetPayload } from '../../server/goal-expectation.js';
import type { GoalExpectationCredential, PolicyConfig, TempGrant, VerifiedServerSnapshot } from '../types';
import { GOAL_ALLOWANCE_MAX_GRANTS, GOAL_ALLOWANCE_MAX_TARGETS } from '../../server/limits.js';
import {
  sha256Hex,
  verifyBonusGrantWeb,
  verifyEmergencyVerdictWeb,
  verifyGoalExpectationCredentialWeb,
  verifyGroupGrantWeb,
  verifyServerEnvelope,
  verifyTempGrantWeb,
  verifyTimedTokenWeb,
} from './crypto';

export async function verifyGoalExpectationCredentials(
  publicKeyPem: string,
  raw: unknown,
): Promise<GoalExpectationCredential[]> {
  const verified: GoalExpectationCredential[] = [];
  if (!publicKeyPem || !Array.isArray(raw)) return verified;
  let targetCount = 0;
  for (const item of raw) {
    if (verified.length >= GOAL_ALLOWANCE_MAX_GRANTS) break;
    const token = typeof item === 'string'
      ? item
      : item && typeof item === 'object' && typeof (item as { token?: unknown }).token === 'string'
        ? (item as { token: string }).token
        : '';
    if (!token) continue;
    const cred = await verifyGoalExpectationCredentialWeb(publicKeyPem, token);
    if (!cred || verified.some((existing) => existing.id === cred.id)) continue;
    const count = cred.apps.length + cred.domains.length;
    if (targetCount + count > GOAL_ALLOWANCE_MAX_TARGETS) continue;
    targetCount += count;
    verified.push(cred);
  }
  return verified;
}

export async function verifyAndHydrateRemoteSnapshot(
  snap: VerifiedServerSnapshot,
  publicKeyPem: string,
  lastVerifiedRevision?: number,
): Promise<VerifiedServerSnapshot> {
  if (!publicKeyPem || !snap?.signedPolicy?.payload || !snap?.signedPolicy?.signature) {
    throw new Error('服务端缺少策略签名信封');
  }

  const computedDigest = await sha256Hex(snap.signedPolicy.payload);
  if (snap.signedPolicy.digest && snap.signedPolicy.digest !== computedDigest) {
    throw new Error('服务端策略摘要校验失败');
  }

  const sigOk = await verifyServerEnvelope(
    publicKeyPem,
    snap.signedPolicy.payload,
    snap.signedPolicy.signature,
  );
  if (!sigOk) {
    throw new Error('服务端签名校验失败');
  }

  let decoded: { revision?: number; policy?: PolicyConfig };
  try {
    decoded = JSON.parse(snap.signedPolicy.payload) as { revision?: number; policy?: PolicyConfig };
  } catch {
    throw new Error('策略签名载荷不是合法 JSON');
  }

  if (
    !decoded ||
    typeof decoded.revision !== 'number' ||
    !Number.isFinite(decoded.revision) ||
    !decoded.policy ||
    typeof decoded.policy !== 'object'
  ) {
    throw new Error('策略签名载荷结构无效');
  }

  if (
    typeof lastVerifiedRevision === 'number' &&
    decoded.revision < lastVerifiedRevision
  ) {
    throw new Error('检测到策略版本回滚，已拒绝覆盖');
  }

  const serverRuntimePolicy = snap.policy;
  const serverUsage = snap.usage;
  const verifiedPolicy = structuredClone(decoded.policy);
  if (snap.agentName && snap.agentName.trim()) {
    verifiedPolicy.agentName = snap.agentName.trim();
  }
  const today = new Date().toLocaleDateString('sv-SE');
  if (serverUsage && serverUsage.date === today) {
    verifiedPolicy.graceUsedToday = serverUsage.graceUsedToday;
    verifiedPolicy.legacyUsedMinutes = serverUsage.legacyUsedMinutes;
    verifiedPolicy.appGroups = verifiedPolicy.appGroups.map((g) => ({
      ...g,
      usedMinutes: Number(serverUsage.groupUsed?.[g.id] ?? g.usedMinutes ?? 0),
    }));
  } else if (serverRuntimePolicy) {
    verifiedPolicy.graceUsedToday = serverRuntimePolicy.graceUsedToday;
    verifiedPolicy.legacyUsedMinutes = serverRuntimePolicy.legacyUsedMinutes;
    verifiedPolicy.appGroups = verifiedPolicy.appGroups.map((g, idx) => ({
      ...g,
      usedMinutes: Number(
        serverRuntimePolicy.appGroups?.find((sg) => sg.id === g.id)?.usedMinutes ??
          serverRuntimePolicy.appGroups?.[idx]?.usedMinutes ??
          g.usedMinutes ??
          0,
      ),
    }));
  }

  snap.policy = verifiedPolicy;
  snap.signedPolicy.digest = computedDigest;
  snap.signedPolicy.revision = decoded.revision;
  snap.signedPolicy.verified = true;

  const nowMs = Date.now();
  // Independently verify all signed grants and timed tokens
  snap.activeGrant = await verifyGroupGrantWeb(publicKeyPem, snap.activeGrant, computedDigest, nowMs);
  snap.bonusGrant = await verifyBonusGrantWeb(publicKeyPem, snap.bonusGrant);

  const verifiedTemps: TempGrant[] = [];
  for (const item of Array.isArray(snap.tempGrants) ? snap.tempGrants : []) {
    const tg = await verifyTempGrantWeb(publicKeyPem, item?.token, nowMs);
    if (tg && !verifiedTemps.some((x) => x.id === tg.id)) {
      verifiedTemps.push(tg);
    }
  }
  snap.tempGrants = verifiedTemps;

  const envelope = snap.goalSet;
  const payload = envelope && goalSetPayload(envelope.revision, envelope.revocations, snap.goalExpectationCredentials ?? [], envelope.challenge);
  if (!envelope || !payload || !await verifyServerEnvelope(publicKeyPem, payload, envelope.signature)) {
    delete snap.goalSet;
    snap.goalExpectationCredentials = [];
  }
  snap.goalExpectationCredentials = await verifyGoalExpectationCredentials(
    publicKeyPem,
    snap.goalExpectationCredentials,
  );

  if (snap.curfewPassToken) {
    const until = await verifyTimedTokenWeb(publicKeyPem, 'curfew1', snap.curfewPassToken, nowMs);
    snap.curfewPassActive = until > nowMs;
    snap.curfewPassUntil = until;
  } else {
    snap.curfewPassActive = false;
    snap.curfewPassUntil = 0;
  }

  delete snap.discipline; // Offline confirmation requires the local desktop vault.
  const em = snap.emergency;
  if (em && em.phase !== 'idle') {
    const signed = await verifyEmergencyVerdictWeb(publicKeyPem, snap.emergencyDecisionToken || '', em.requestId, nowMs);
    if (!signed || signed.target !== em.target || signed.at < em.startedAt) {
      em.phase = em.phase === 'waiting' ? 'waiting' : 'idle';
      em.waitEndsAt = em.releaseEndsAt = 0;
      delete em.receivedAt;
    } else if (signed.decision === 'receive') {
      em.receivedAt = signed.at;
      em.waitEndsAt = signed.at + 60000;
      const expiry = em.waitEndsAt + 1800000;
      em.phase = nowMs < em.waitEndsAt ? 'waiting' : nowMs < expiry ? 'auto_released' : 'idle';
      em.releaseEndsAt = em.phase === 'auto_released' ? expiry : 0;
    } else {
      em.phase = signed.decision === 'deny' ? 'denied' : 'approved';
      em.releaseEndsAt = signed.releaseEndsAt;
      em.decidedBy = 'guardian';
    }
  }

  return snap;
}
