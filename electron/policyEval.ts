import type { VerifiedServerSnapshot } from './sync';
import { GLOBAL_EMERGENCY_TARGET } from '../server/policy.js';

export type {
  AppGroup,
  BonusGrant,
  CurfewConfig,
  GroupGrant,
  PolicyConfig,
  PolicyEvaluation,
  TempGrant,
  UsageSummaryModel,
} from '../src/types';
export * from '../server/policy';
export { evaluatePolicy as evaluatePolicyDesktop } from '../server/policy';

// All desktop consumers use the same instant, including when cached passes expire offline.
export function runtimePolicyInput(
  snap: VerifiedServerSnapshot,
  serverOnline: boolean,
  graceActive: boolean,
  goalAllowance?: { apps: string[]; domains: string[] } | null,
) {
  const now = new Date();
  const emergencyActive = snap.emergency?.releaseEndsAt > now.getTime() &&
    (snap.emergency.phase === 'approved' || snap.emergency.phase === 'auto_released');
  const goalApps = Array.isArray(goalAllowance?.apps) ? goalAllowance.apps : [];
  const goalDomains = Array.isArray(goalAllowance?.domains) ? goalAllowance.domains : [];
  return {
    minuteOfDay: now.getHours() * 60 + now.getMinutes(),
    dayOfWeek: now.getDay(),
    nowMs: now.getTime(),
    offline: !serverOnline,
    emergencyActive,
    emergencyTarget: emergencyActive
      ? snap.emergency.selfGranted ? snap.emergency.target : GLOBAL_EMERGENCY_TARGET
      : undefined,
    curfewPass: Boolean(snap.curfewPassActive && (snap.curfewPassUntil || 0) > now.getTime()),
    graceActive,
    activeGrant: snap.activeGrant,
    bonusGrant: snap.bonusGrant || null,
    tempGrants: snap.tempGrants || [],
    ...(goalApps.length || goalDomains.length
      ? { goalExpectationAllowances: { apps: [...goalApps], domains: [...goalDomains] } }
      : {}),
    policyDigest: snap.signedPolicy?.digest,
  };
}

export interface ScreenRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Compute overlay window bounds for SHIELD (full target window coverage) vs CURFEW (full workArea curtain).
 */
export function computeShieldBounds(params: {
  verdict: 'SHIELD' | 'CURFEW';
  windowRect: ScreenRect;
  workArea: ScreenRect;
}): ScreenRect {
  const wx = Math.round(params.workArea.x);
  const wy = Math.round(params.workArea.y);
  const ww = Math.max(1, Math.round(params.workArea.width));
  const wh = Math.max(1, Math.round(params.workArea.height));

  if (params.verdict === 'CURFEW') {
    return { x: wx, y: wy, width: ww, height: wh };
  }

  const rx = Math.round(params.windowRect.x);
  const ry = Math.round(params.windowRect.y);
  const rw = Math.max(1, Math.round(params.windowRect.width));
  const rh = Math.max(1, Math.round(params.windowRect.height));

  const x1 = Math.max(wx, rx);
  const y1 = Math.max(wy, ry);
  const x2 = Math.min(wx + ww, rx + rw);
  const y2 = Math.min(wy + wh, ry + rh);
  const visW = Math.max(0, x2 - x1);
  const visH = Math.max(0, y2 - y1);

  const minW = Math.min(640, ww);
  const minH = Math.min(460, wh);

  if (visW >= minW && visH >= minH) {
    return { x: x1, y: y1, width: visW, height: visH };
  }

  const w = Math.min(ww, Math.max(visW, minW));
  const h = Math.min(wh, Math.max(visH, minH));
  const cx = rx + rw / 2;
  const cy = ry + rh / 2;
  const clampedX = Math.max(wx, Math.min(wx + ww - w, Math.round(cx - w / 2)));
  const clampedY = Math.max(wy, Math.min(wy + wh - h, Math.round(cy - h / 2)));

  return { x: clampedX, y: clampedY, width: w, height: h };
}
