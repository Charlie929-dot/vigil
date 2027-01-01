import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type { FocusPresenceEvent, FocusPresenceSnapshot, FocusTask } from '../types';
import { createFocusLedger } from './focusLedger';
import { changeTimer, deadlineTimer, freshTimer, loadTimerDurations, type Timer } from './focusTimer';
import type { FocusUiStatus } from './focusStatus';
import {
  applyOrbControlToTimer,
  flushFocusLedger,
  FocusPresenceGuard,
  type FocusPresenceGuardCallbacks,
} from './useFocusSession';

function makeCallbacks() {
  const calls: Array<string> = [];
  let status: FocusUiStatus = { state: 'inactive' };
  const callbacks: FocusPresenceGuardCallbacks = {
    pauseDevice: (at) => calls.push(`pauseDevice:${at}`),
    pauseOffTarget: (at) => calls.push(`pauseOffTarget:${at}`),
    resumeAny: (at) => calls.push(`resumeAny:${at}`),
    resumeDeviceOnly: (at) => calls.push(`resumeDeviceOnly:${at}`),
    resumeOffTargetOnly: (at) => calls.push(`resumeOffTargetOnly:${at}`),
    resumeIfAutoPaused: (at) => calls.push(`resumeIfAutoPaused:${at}`),
    handleUnlockOffTarget: (at, keepPaused) => calls.push(`unlockOffTarget:${at}:${keepPaused}`),
    setStatus: (updater) => {
      status = typeof updater === 'function' ? updater(status) : updater;
      calls.push(`status:${status.state}`);
    },
  };
  return { calls, callbacks, getStatus: () => status };
}

function makeRunningFocusTimer(now: number): Timer {
  const durations = loadTimerDurations();
  return changeTimer(freshTimer('focus', durations), 'start', now, durations);
}

describe('FocusPresenceGuard', () => {
  it('adopts an early event arriving before setFocusExpectation resolves and rejects older tokens', async () => {
    const guard = new FocusPresenceGuard();
    const { calls, callbacks } = makeCallbacks();
    let resolveReg!: (snap: FocusPresenceSnapshot) => void;
    const focusApi = vi.fn(
      () =>
        new Promise<FocusPresenceSnapshot>((resolve) => {
          resolveReg = resolve;
        }),
    );

    const expected = { active: true, key: 'code', processes: ['code'], domains: [], tooLarge: false };
    guard.syncRegistration(
      {
        focusing: true,
        expected,
        goalIds: ['g1'],
        holding: true,
        autoPaused: undefined,
        focusApi,
        hasEventApi: true,
        now: 1000,
      },
      callbacks,
    );

    expect(guard.token).toBe(-1);
    expect(guard.pending?.key).toBe(JSON.stringify(['code', ['g1']]));

    // Early event for token 5 arrives before invoke resolves.
    const activeTimer = makeRunningFocusTimer(1000);
    const earlyEv: FocusPresenceEvent = {
      kind: 'pause',
      reason: 'offTarget',
      state: 'offTargetPaused',
      token: 5,
      at: 1050,
      systemPaused: false,
    };
    guard.handleFocusEvent(
      earlyEv,
      { focusing: true, activeTimer, roundExpectedActive: true },
      callbacks,
    );
    expect(guard.token).toBe(5);
    expect(guard.tokenFloor).toBe(5);
    expect(calls).toContain('pauseOffTarget:1050');

    // Now the registration promise resolves with an older snapshot; because an event already
    // bumped guard.order while in flight, it must NOT overwrite the newer state.
    const callsBeforeResolve = calls.length;
    resolveReg({ token: 5, at: 1010, systemPaused: false, state: 'match' });
    await Promise.resolve();
    expect(guard.registration?.key).toBe(JSON.stringify(['code', ['g1']]));
    expect(calls.length).toBe(callsBeforeResolve);

    // Stale event from an old token (token 3) must be ignored.
    guard.handleFocusEvent(
      { kind: 'resume', token: 3, at: 1100, systemPaused: false, state: 'match' },
      { focusing: true, activeTimer, roundExpectedActive: true },
      callbacks,
    );
    // Unmatched positive-token resume only releases a device hold, never offTarget.
    expect(calls.at(-1)).toBe('resumeDeviceOnly:1100');
  });

  it('ignores stale events predating reset() and clears all guard fields atomically', async () => {
    const guard = new FocusPresenceGuard();
    const { calls, callbacks } = makeCallbacks();
    const throwingApi = vi.fn(() => {
      throw new Error('bridge disconnected');
    });

    guard.token = 9;
    guard.tokenFloor = 9;
    guard.registration = { key: 'k1' };
    guard.pending = { key: 'k2', attempt: 3, minToken: 4, since: 500 };
    guard.systemPaused = true;
    guard.systemPausedAt = 900;
    const prevEpoch = guard.clientEpoch;
    const prevAttempt = guard.attempt;
    const prevOrder = guard.order;

    expect(() => guard.reset(2000, throwingApi)).not.toThrow();
    expect(throwingApi).toHaveBeenCalledWith(null);

    const state = guard.snapshotState();
    expect(state).toEqual({
      token: -1,
      tokenFloor: 0,
      registration: null,
      pending: null,
      attempt: prevAttempt + 1,
      order: prevOrder + 1,
      clientEpoch: prevEpoch + 1,
      ignoreBefore: 2000,
      systemPaused: false,
      systemPausedAt: 0,
    });

    // Event timestamped before reset (at 1999) is completely ignored.
    guard.handleFocusEvent(
      { kind: 'pause', reason: 'device', token: 9, at: 1999, systemPaused: true },
      { focusing: true, activeTimer: makeRunningFocusTimer(2000), roundExpectedActive: true },
      callbacks,
    );
    expect(calls).toEqual([]);
    expect(guard.systemPaused).toBe(false);
  });

  it('handles unlock-to-offTarget racing an invalidated token by preserving pause under active expectation', () => {
    const guard = new FocusPresenceGuard();
    const { calls, callbacks } = makeCallbacks();
    guard.systemPaused = true;
    guard.token = -1;

    guard.handleFocusEvent(
      { kind: 'state', reason: 'offTarget', state: 'offTargetPaused', token: 2, at: 3000, systemPaused: false },
      { focusing: true, activeTimer: makeRunningFocusTimer(1000), roundExpectedActive: true },
      callbacks,
    );
    expect(calls).toEqual(['unlockOffTarget:3000:true']);

    guard.systemPaused = true;
    guard.handleFocusEvent(
      { kind: 'state', reason: 'offTarget', state: 'offTargetPaused', token: 2, at: 3100, systemPaused: false },
      { focusing: true, activeTimer: makeRunningFocusTimer(1000), roundExpectedActive: false },
      callbacks,
    );
    expect(calls.at(-1)).toBe('unlockOffTarget:3100:false');
  });

  it('rejects stale registration promise after reset() bumps clientEpoch', async () => {
    const guard = new FocusPresenceGuard();
    const { callbacks } = makeCallbacks();
    let resolveReg!: (snap: FocusPresenceSnapshot) => void;
    const focusApi = vi.fn(
      () =>
        new Promise<FocusPresenceSnapshot>((resolve) => {
          resolveReg = resolve;
        }),
    );

    guard.syncRegistration(
      {
        focusing: true,
        expected: { active: true, key: 'k', processes: ['code'], domains: [], tooLarge: false },
        goalIds: [],
        holding: true,
        autoPaused: undefined,
        focusApi,
        hasEventApi: true,
        now: 1000,
      },
      callbacks,
    );

    guard.reset(2000);
    resolveReg({ token: 7, at: 1500, systemPaused: false, state: 'match' });
    await Promise.resolve();

    expect(guard.token).toBe(-1);
    expect(guard.tokenFloor).toBe(0);
    expect(guard.registration).toBeNull();
  });
});

describe('flushFocusLedger', () => {
  const sampleTask: FocusTask = {
    id: 'goal-1',
    name: '写单元测试',
    done: false,
    createdAt: 1000,
  };

  it('checkpoints incrementally without duplicate dispatches and submits to server once on finalize', () => {
    const startAt = 10_000;
    const durations = loadTimerDurations();
    const timer = changeTimer(freshTimer('focus', durations), 'start', startAt, durations);
    const ledger = createFocusLedger('round-1', startAt, ['goal-1'], [sampleTask]);

    const dispatchRound = vi.fn();
    const onSubmitServer = vi.fn();

    // Checkpoint at +15s
    const r1 = flushFocusLedger(
      ledger,
      { at: startAt + 15_000, finalize: false },
      {
        currentTimer: timer,
        tasks: [sampleTask],
        fallbackTaskName: '自由专注',
        defaultAutoPauseCount: 0,
        dispatchRound,
        onSubmitServer,
      },
    );
    expect(r1).toEqual({ flushed: true, finalized: false, submittedServer: false });
    expect(dispatchRound).toHaveBeenCalledTimes(1);
    expect(dispatchRound.mock.calls[0][0]).toMatchObject({
      roundId: 'round-1',
      inProgress: true,
      seconds: 15,
      ids: ['goal-1'],
      name: '写单元测试',
    });
    expect(onSubmitServer).not.toHaveBeenCalled();

    // Calling again at the same timestamp must NOT re-dispatch.
    const rDup = flushFocusLedger(
      ledger,
      { at: startAt + 15_000, finalize: false },
      {
        currentTimer: timer,
        tasks: [sampleTask],
        fallbackTaskName: '自由专注',
        defaultAutoPauseCount: 0,
        dispatchRound,
        onSubmitServer,
      },
    );
    expect(rDup).toEqual({ flushed: false, finalized: false, submittedServer: false });
    expect(dispatchRound).toHaveBeenCalledTimes(1);

    // Finalize at +120s with autoPauseCount = 2
    const rFinal = flushFocusLedger(
      ledger,
      { at: startAt + 120_000, finalize: true, submitServer: true, autoPauseCount: 2 },
      {
        currentTimer: timer,
        tasks: [sampleTask],
        fallbackTaskName: '自由专注',
        defaultAutoPauseCount: 0,
        dispatchRound,
        onSubmitServer,
      },
    );
    expect(rFinal).toEqual({ flushed: true, finalized: true, submittedServer: true });
    expect(dispatchRound).toHaveBeenCalledTimes(2);
    expect(dispatchRound.mock.calls[1][0]).toMatchObject({
      inProgress: false,
      seconds: 120,
    });
    expect(onSubmitServer).toHaveBeenCalledTimes(1);
    expect(onSubmitServer).toHaveBeenCalledWith(2, '写单元测试', 2, ['goal-1']);

    // Second finalize attempt on the same ledger must NOT double-submit to server.
    const rFinalAgain = flushFocusLedger(
      ledger,
      { at: startAt + 120_000, finalize: true, submitServer: true },
      {
        currentTimer: timer,
        tasks: [sampleTask],
        fallbackTaskName: '自由专注',
        defaultAutoPauseCount: 0,
        dispatchRound,
        onSubmitServer,
      },
    );
    expect(rFinalAgain.submittedServer).toBe(false);
    expect(onSubmitServer).toHaveBeenCalledTimes(1);
  });

  it('does not submit rounds shorter than 60 seconds to the server', () => {
    const startAt = 10_000;
    const durations = loadTimerDurations();
    const timer = changeTimer(freshTimer('focus', durations), 'start', startAt, durations);
    const ledger = createFocusLedger('round-short', startAt, ['goal-1'], [sampleTask]);
    const dispatchRound = vi.fn();
    const onSubmitServer = vi.fn();

    const res = flushFocusLedger(
      ledger,
      { at: startAt + 45_000, finalize: true, submitServer: true },
      {
        currentTimer: timer,
        tasks: [sampleTask],
        fallbackTaskName: '自由专注',
        defaultAutoPauseCount: 0,
        dispatchRound,
        onSubmitServer,
      },
    );
    expect(res).toEqual({ flushed: true, finalized: true, submittedServer: false });
    expect(onSubmitServer).not.toHaveBeenCalled();
  });
});

describe('applyOrbControlToTimer', () => {
  it('shifts deadline by 5 minutes on earlier/later and blocks mode switch while running', () => {
    const now = 1_000_000;
    let state = deadlineTimer(now + 30 * 60_000, now, false);
    const setTimer = (updater: (prev: Timer) => Timer) => {
      state = updater(state);
    };
    const actOnTimer = vi.fn();

    applyOrbControlToTimer('later', state, setTimer, actOnTimer, now);
    expect(state.deadlineAt).toBe(now + 35 * 60_000);
    expect(actOnTimer).not.toHaveBeenCalled();

    applyOrbControlToTimer('earlier', state, setTimer, actOnTimer, now);
    expect(state.deadlineAt).toBe(now + 30 * 60_000);

    // Once running, mode-switch controls are blocked.
    const running = makeRunningFocusTimer(now);
    applyOrbControlToTimer('flow', running, setTimer, actOnTimer, now);
    expect(actOnTimer).not.toHaveBeenCalled();

    // Pause is allowed while running.
    applyOrbControlToTimer('pause', running, setTimer, actOnTimer, now);
    expect(actOnTimer).toHaveBeenCalledWith('pause');
  });
});

describe('useFocusSession single reset() completeness', () => {
  it('encapsulates a single reset() clearing all focus/timer/round/ledger/presence state', () => {
    const src = readFileSync(new URL('./useFocusSession.ts', import.meta.url), 'utf8');
    const start = src.indexOf('const reset = useCallback(() => {');
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf('}, [client, guard, setRound]);', start);
    expect(end).toBeGreaterThan(start);
    const body = src.slice(start, end);

    for (const token of [
      'guard.reset(Date.now(), client.setFocusExpectation)',
      'roundExpectedRef.current = null',
      'setRoundExpected(null)',
      "setFocusStatus({ state: 'inactive' })",
      'autoPauseCountRef.current = 0',
      'prevAutoPausedRef.current = undefined',
      'prevRunningRef.current = false',
      'ledgerRef.current = null',
      'lastCompletedRef.current = null',
      'roundToken.current = null',
      'wasFocusing.current = false',
      "selectedTaskNameRef.current = '自由专注'",
      'setRound([])',
      'setRoundPrompt(false)',
      'setCycleCompleted(0)',
      'onTimerThoughtRef.current(null)',
      "const fresh = freshTimer('focus', timerDurationsRef.current)",
      'currentTimer.current = fresh',
      'setTimer(fresh)',
    ]) {
      expect(body, token).toContain(token);
    }
  });
});
