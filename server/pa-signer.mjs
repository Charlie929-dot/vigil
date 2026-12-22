import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createSignedHandoverPackage,
  ensureKeyPairIdentity,
  formatFingerprint,
  signBonusGrant,
  signEmergencyVerdict,
  signDiscipline,
  signGroupGrant,
  signPolicyEnvelope,
  signQuitPass,
  signRecoveryVeto,
  signRevokeToken,
  signTempGrant,
  signTimedToken,
} from './crypto.mjs';

export function getDefaultPaKeysDir() {
  return process.env.VIGIL_PA_KEYS_DIR || path.join(os.homedir(), '.vigil', 'pa-keys');
}

export function ensurePaIdentity(keysDir = getDefaultPaKeysDir()) {
  return ensureKeyPairIdentity(keysDir);
}

export function createPaSigner(keysDir = getDefaultPaKeysDir()) {
  const identity = ensurePaIdentity(keysDir);
  return {
    identity,
    keysDir,
    publicKeyPem: identity.publicKeyPem,
    fingerprint: identity.fingerprint,
    signPolicy(policy, revision) {
      return signPolicyEnvelope(identity, policy, revision);
    },
    signGroupGrant({ configDigest, groupId, extraMinutes, allowOutsideHours }) {
      return signGroupGrant(identity, {
        configDigest,
        groupId,
        extraMinutes,
        allowOutsideHours,
      });
    },
    signTempGrant({ kind, targets, minutes = 30 }) {
      return signTempGrant(identity, { kind, targets, minutes });
    },
    signBonusGrant({ extraMinutes, reason = '' }) {
      return signBonusGrant(identity, { extraMinutes, reason });
    },
    signRevoke(scope = 'all') {
      return signRevokeToken(identity, scope);
    },
    discipline(args) { return signDiscipline(identity,args); },
    signEmergency({ requestId, target, decision, minutes = 15 }) {
      const nowSec = Math.floor(Date.now() / 1000);
      const releaseEndsAtSec =
        decision === 'deny'
          ? nowSec
          : nowSec + Math.max(5, Math.min(60, Number(minutes || 15))) * 60;
      return signEmergencyVerdict(identity, {
        requestId,
        decision, target,
        releaseEndsAtSec,
      });
    },
    signEmergencyVerdict(args) {
      return this.signEmergency(args);
    },
    signCurfewPass(minutes = 30) {
      const mins = Math.max(5, Math.min(240, Number(minutes || 30)));
      return signTimedToken(identity, 'curfew1', Math.floor((Date.now() + mins * 60_000) / 1000));
    },
    signLegacyUnlock(minutes = 15) {
      const mins = Math.max(5, Math.min(180, Number(minutes || 15)));
      return signTimedToken(identity, 'unlock1', Math.floor((Date.now() + mins * 60_000) / 1000));
    },
    signQuitPass(minutes = 10) {
      return signQuitPass(identity, minutes);
    },
    createHandover(challenge) {
      return createSignedHandoverPackage(challenge, identity);
    },
    signVeto(challenge, candidateFingerprint) {
      return signRecoveryVeto(identity, challenge, candidateFingerprint);
    },
  };
}

const isDirectEntry =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectEntry) {
  const cmd = process.argv[2] || 'info';
  const signer = createPaSigner();
  if (cmd === 'info' || cmd === 'init' || cmd === 'fingerprint') {
    console.log(
      JSON.stringify(
        {
          keysDir: signer.keysDir,
          fingerprint: signer.identity.fingerprint,
          fingerprintFormatted: formatFingerprint(signer.identity.fingerprint),
          publicKeyPem: signer.identity.publicKeyPem,
        },
        null,
        2,
      ),
    );
  } else if (cmd === 'handover') {
    const challenge = process.argv[3];
    if (!challenge) {
      console.error('Usage: node server/pa-signer.mjs handover <challengeId:currentFingerprint>');
      process.exit(2);
    }
    console.log(JSON.stringify(signer.createHandover(challenge), null, 2));
  } else if (cmd === 'veto') {
    const challenge = process.argv[3];
    const candidateFp = process.argv[4];
    if (!challenge || !candidateFp) {
      console.error('Usage: node server/pa-signer.mjs veto <challenge> <candidateFingerprint>');
      process.exit(2);
    }
    console.log(signer.signVeto(challenge, candidateFp));
  } else if (cmd === 'quit') {
    const mins = process.argv[3] ? Number(process.argv[3]) : 10;
    console.log(signer.signQuitPass(mins));
  } else {
    console.error(`Unknown command: ${cmd}`);
    process.exit(2);
  }
}
