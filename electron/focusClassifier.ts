import type { VerifiedServerSnapshot } from './sync';
import type { ExpectationClassifier } from '../src/engine/focusPresence';
import {
  PROTECTED_SYSTEM_PROCS,
  RECOGNIZED_BROWSERS,
  extractHostname,
  normalizeProcessName,
} from '../src/engine/policy';
import { resolveGoalExpectationAllowances } from '../src/engine/goalExpectationAllowances';
import { evaluatePolicyDesktop, runtimePolicyInput } from './policyEval';

export interface FocusClassifierDeps {
  getSnapshot: () => VerifiedServerSnapshot | null;
  getGoalIds: () => string[];
  serverOnline: () => boolean;
  isGraceActive: () => boolean;
  isBrowserConnected: (processName: string) => boolean;
  isOutageDegraded?: () => boolean;
  isAssistantContactVerified?: () => boolean;
}

export function activeGoalAllowanceFor(
  snapshot: VerifiedServerSnapshot | null | undefined,
  goalIds: string[],
): { apps: string[]; domains: string[] } | null {
  const resolved = resolveGoalExpectationAllowances(snapshot, goalIds);
  return resolved.active ? { apps: resolved.apps, domains: resolved.domains } : null;
}

export function createFocusClassifier(deps: FocusClassifierDeps): ExpectationClassifier {
  return (input) => {
    const proc = normalizeProcessName(input.process);
    if (!input.watcherReady || !proc || proc === 'unknown') return { kind: 'unavailable' };
    if (input.self || PROTECTED_SYSTEM_PROCS.has(proc)) return { kind: 'neutral' };
    const snap = deps.getSnapshot();
    if (
      !snap ||
      !snap.onboardingDone ||
      deps.isOutageDegraded?.() ||
      deps.isAssistantContactVerified?.() === false
    ) {
      return { kind: 'unavailable' };
    }
    const resolved = resolveGoalExpectationAllowances(snap, deps.getGoalIds());
    if (resolved.tooLarge) return { kind: 'unavailable' };
    const allowance = resolved.active ? { apps: resolved.apps, domains: resolved.domains } : null;
    const host = typeof input.host === 'string' ? extractHostname(input.host) : null;
    const { verdict } = evaluatePolicyDesktop(snap.policy, {
      ...runtimePolicyInput(snap, deps.serverOnline(), deps.isGraceActive(), allowance),
      processName: proc,
      url: host ?? undefined,
      windowTitle: input.title,
      browserConnected: deps.isBrowserConnected(proc),
    });
    if (verdict === 'ALLOW') return { kind: 'match' };
    if (RECOGNIZED_BROWSERS.has(proc)) {
      return { kind: 'offTarget', reason: host ? 'browser' : 'browser-unknown' };
    }
    return { kind: 'offTarget', reason: 'app' };
  };
}
