import type {
  AutoPauseReason,
  FocusExpectationRequest,
  FocusPresenceCurrent,
  FocusPresenceEvent,
  FocusPresenceSnapshot,
  FocusPresenceState,
} from '../types';
import { extractHostname, normalizeDomainList, normalizeProcessName } from './policy';
import {
  evaluateForeground,
  type ExpectationVerdict,
  type ForegroundInput,
} from './focusExpectation';
import { FOCUS_OFF_TARGET_GRACE_MS } from '../../server/limits.js';

type OffTargetDetail = 'app' | 'browser' | 'browser-unknown';

export type ExpectationClassifier = (
  input: ForegroundInput,
  expected: { processes: string[]; domains: string[] },
) => ExpectationVerdict;

interface CleanExpectation {
  active: boolean;
  processes: string[];
  domains: string[];
}

function cleanExpectation(expected: FocusExpectationRequest | null): CleanExpectation | null {
  if (!expected) return null;
  const processes = new Set<string>();
  for (const raw of Array.isArray(expected.processes) ? expected.processes : []) {
    const proc = normalizeProcessName(raw);
    if (proc) processes.add(proc);
  }
  const domains = normalizeDomainList(Array.isArray(expected.domains) ? expected.domains : []);
  if (processes.size === 0 && domains.length === 0) return null;
  return { active: true, processes: [...processes].sort(), domains: [...domains].sort() };
}

export class FocusPresenceMachine {
  private readonly graceMs: number;
  private readonly classify?: ExpectationClassifier;
  private expected: CleanExpectation | null = null;
  private token = 0;
  private offSince: number | null = null;
  private paused: AutoPauseReason | null = null;
  private systemPaused = false;
  private awaitingUnlock = false;
  private lastState: FocusPresenceState = 'inactive';
  private lastDetail?: OffTargetDetail;
  private lastCurrent?: FocusPresenceCurrent;
  private lastSig = '';

  constructor(options?: { graceMs?: number; classify?: ExpectationClassifier }) {
    const grace = options?.graceMs;
    this.graceMs = typeof grace === 'number' && Number.isFinite(grace) && grace >= 0
      ? grace
      : FOCUS_OFF_TARGET_GRACE_MS;
    this.classify = options?.classify;
  }

  register(expected: FocusExpectationRequest | null, at: number): FocusPresenceSnapshot {
    this.token += 1;
    this.expected = cleanExpectation(expected);
    this.offSince = null;
    this.paused = null;
    this.awaitingUnlock = false;
    this.lastCurrent = undefined;
    this.lastDetail = undefined;
    this.lastState = this.systemPaused ? 'devicePaused' : 'inactive';
    this.lastSig = this.signature(this.lastState, this.systemPaused ? 'device' : undefined, undefined, undefined);
    return this.getSnapshot(at, false);
  }

  systemChanged(paused: boolean, at: number, privacy: boolean): FocusPresenceEvent[] {
    if (paused) {
      if (this.systemPaused) return [];
      this.systemPaused = true;
      this.offSince = null;
      this.awaitingUnlock = false;
      this.paused = 'device';
      this.lastState = 'devicePaused';
      this.lastDetail = undefined;
      const current = privacy ? undefined : this.lastCurrent;
      this.lastSig = this.signature('devicePaused', 'device', undefined, current);
      return [{
        kind: 'pause',
        reason: 'device',
        at,
        token: this.expected ? this.token : 0,
        systemPaused: true,
        state: 'devicePaused',
        ...(current ? { current: { ...current } } : {}),
      }];
    }

    if (!this.systemPaused) return [];
    this.systemPaused = false;

    if (!this.expected) {
      this.paused = null;
      this.awaitingUnlock = false;
      this.offSince = null;
      this.lastState = 'inactive';
      this.lastDetail = undefined;
      this.lastSig = this.signature('inactive', undefined, undefined, undefined);
      return [{
        kind: 'resume',
        at,
        token: 0,
        systemPaused: false,
        state: 'inactive',
      }];
    }

    // Wait for the next foreground sample to decide resume vs stay paused.
    this.paused = 'device';
    this.awaitingUnlock = true;
    return [];
  }

  sample(input: ForegroundInput & { at: number; privacy: boolean }): FocusPresenceEvent[] {
    const { at, privacy } = input;
    const proc = normalizeProcessName(input.process);
    const host = typeof input.host === 'string' ? extractHostname(input.host) : null;
    const current: FocusPresenceCurrent | undefined = proc || host
      ? {
          ...(proc ? { process: proc } : {}),
          ...(host ? { host } : {}),
        }
      : undefined;
    if (current) this.lastCurrent = current;

    // Lock/suspend dominates: no off-target accumulation or resume events.
    if (this.systemPaused) return [];

    // No active expectation (unregistered, cleared, or empty set): stay inactive.
    if (!this.expected) return [];

    const outCurrent = privacy ? undefined : current;
    const verdict = this.classify
      ? this.classify(input, { processes: this.expected.processes, domains: this.expected.domains })
      : evaluateForeground(this.expected, input);
    const detail: OffTargetDetail | undefined = verdict.kind === 'offTarget' ? verdict.reason : undefined;

    if (this.awaitingUnlock) {
      this.awaitingUnlock = false;
      this.offSince = null;
      if (verdict.kind === 'offTarget') {
        // Unlock into off-target: remain paused without granting a new grace period.
        this.paused = 'offTarget';
        this.lastState = 'offTargetPaused';
        this.lastDetail = detail;
        this.lastSig = this.signature('offTargetPaused', 'offTarget', detail, outCurrent);
        return [this.event('state', at, {
          state: 'offTargetPaused', reason: 'offTarget', detail, current: outCurrent,
        })];
      }
      this.paused = null;
      this.lastState = verdict.kind;
      this.lastDetail = undefined;
      this.lastSig = this.signature(verdict.kind, undefined, undefined, outCurrent);
      return [this.event('resume', at, { state: verdict.kind, current: outCurrent })];
    }

    if (verdict.kind === 'offTarget') {
      if (this.paused === 'offTarget') {
        // Already paused: only surface detail/current changes, never a fresh grace.
        this.offSince = null;
        const sig = this.signature('offTargetPaused', 'offTarget', detail, outCurrent);
        if (sig === this.lastSig) return [];
        this.lastState = 'offTargetPaused';
        this.lastDetail = detail;
        this.lastSig = sig;
        return [this.event('state', at, {
          state: 'offTargetPaused', reason: 'offTarget', detail, current: outCurrent,
        })];
      }
      this.paused = null;
      if (this.offSince === null) this.offSince = at;
      const dueAt = this.offSince + this.graceMs;
      if (at >= dueAt) {
        this.paused = 'offTarget';
        this.offSince = null;
        this.lastState = 'offTargetPaused';
        this.lastDetail = detail;
        this.lastSig = this.signature('offTargetPaused', 'offTarget', detail, outCurrent);
        return [this.event('pause', dueAt, {
          state: 'offTargetPaused', reason: 'offTarget', detail, current: outCurrent,
        })];
      }
      const pendingSince = this.offSince;
      const sig = this.signature('offTargetPending', undefined, detail, outCurrent, pendingSince);
      if (sig === this.lastSig) return [];
      this.lastState = 'offTargetPending';
      this.lastDetail = detail;
      this.lastSig = sig;
      return [this.event('state', at, {
        state: 'offTargetPending', detail, pendingSince, current: outCurrent,
      })];
    }

    // match / neutral / unavailable all break any pending streak.
    this.offSince = null;
    const wasOffTargetPaused = this.paused === 'offTarget';
    this.paused = null;
    if (wasOffTargetPaused) {
      this.lastState = verdict.kind;
      this.lastDetail = undefined;
      this.lastSig = this.signature(verdict.kind, undefined, undefined, outCurrent);
      return [this.event('resume', at, { state: verdict.kind, current: outCurrent })];
    }
    const sig = this.signature(verdict.kind, undefined, undefined, outCurrent);
    if (sig === this.lastSig) return [];
    this.lastState = verdict.kind;
    this.lastDetail = undefined;
    this.lastSig = sig;
    return [this.event('state', at, { state: verdict.kind, current: outCurrent })];
  }

  getSnapshot(at: number, privacy: boolean): FocusPresenceSnapshot {
    const state: FocusPresenceState = this.systemPaused ? 'devicePaused' : this.lastState;
    const reason: AutoPauseReason | undefined = state === 'devicePaused'
      ? 'device'
      : state === 'offTargetPaused'
        ? 'offTarget'
        : undefined;
    const detail = state === 'offTargetPending' || state === 'offTargetPaused' ? this.lastDetail : undefined;
    const pendingSince = state === 'offTargetPending' && this.offSince !== null ? this.offSince : undefined;
    const current = privacy || state === 'inactive' ? undefined : this.lastCurrent;
    return {
      token: this.token,
      at,
      systemPaused: this.systemPaused,
      state,
      ...(reason ? { reason } : {}),
      ...(detail ? { detail } : {}),
      ...(pendingSince !== undefined ? { pendingSince } : {}),
      ...(current ? { current: { ...current } } : {}),
    };
  }

  private signature(
    state: FocusPresenceState,
    reason: AutoPauseReason | undefined,
    detail: OffTargetDetail | undefined,
    current: FocusPresenceCurrent | undefined,
    pendingSince?: number,
  ): string {
    return JSON.stringify([
      state,
      reason ?? '',
      detail ?? '',
      pendingSince ?? null,
      current?.process ?? '',
      current?.host ?? '',
    ]);
  }

  private event(
    kind: FocusPresenceEvent['kind'],
    at: number,
    extra: {
      state: FocusPresenceState;
      reason?: AutoPauseReason;
      detail?: OffTargetDetail;
      pendingSince?: number;
      current?: FocusPresenceCurrent;
    },
  ): FocusPresenceEvent {
    return {
      kind,
      at,
      token: this.token,
      systemPaused: false,
      state: extra.state,
      ...(extra.reason ? { reason: extra.reason } : {}),
      ...(extra.detail ? { detail: extra.detail } : {}),
      ...(extra.pendingSince !== undefined ? { pendingSince: extra.pendingSince } : {}),
      ...(extra.current ? { current: { ...extra.current } } : {}),
    };
  }
}
