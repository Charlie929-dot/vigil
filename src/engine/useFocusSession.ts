import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  AutoPauseReason,
  DesktopRuntimeStatus,
  FocusExpectationRequest,
  FocusPresenceEvent,
  FocusPresenceSnapshot,
  FocusTask,
  GoalExpectationCredential,
  VerdictToastItem,
} from '../types';
import type { VigilClient } from './client';
import {
  advanceTimer,
  autoPauseTimer,
  autoResumeTimer,
  changeTimer,
  deadlineTimer,
  freshTimer,
  hasProgress,
  isCountUp,
  loadTimerDurations,
  MAX_SESSION_SECONDS,
  playSoftChime,
  saveTimerDurations,
  timerDue,
  type Timer,
  type TimerAction,
  type TimerDurations,
} from './focusTimer';
import { liveRoundMembers, resolveRoundExpectation, type ResolvedExpectation } from './focusExpectation';
import { buildRoundFocusView, focusStatusFromPresence, type FocusUiStatus, type RoundFocusView } from './focusStatus';
import { describeGoalAllowance } from './goalExpectationAllowances';
import {
  computeLiveGoalTotals,
  createFocusLedger,
  deriveRoundGoalIds,
  deriveRoundTaskName,
  freezeLedgerSegment,
  markLedgerFlushed,
  snapshotLiveRound,
  type ActiveFocusLedger,
} from './focusLedger';
import { creditIds, selection } from './goalTree';
import type { LauncherControl } from './launcher';
import { leaveRound, roundSeconds } from './roundChange';
import type { TimerThoughtNotice } from './thoughts';
import { preferences } from './tourFrame';
import { useAutoDay, type useGoals } from './useGoals';
import { useSecondsLeft } from '../components/TimerControls';

export interface FocusPresenceGuardCallbacks {
  pauseDevice: (at: number) => void;
  pauseOffTarget: (at: number) => void;
  resumeAny: (at: number) => void;
  resumeDeviceOnly: (at: number) => void;
  resumeOffTargetOnly: (at: number) => void;
  resumeIfAutoPaused: (at: number) => void;
  handleUnlockOffTarget: (at: number, keepPaused: boolean) => void;
  setStatus: (updater: FocusUiStatus | ((prev: FocusUiStatus) => FocusUiStatus)) => void;
}

export interface FocusPresenceGuardState {
  token: number;
  tokenFloor: number;
  registration: { key: string } | null;
  pending: { key: string; attempt: number; minToken: number; since: number } | null;
  attempt: number;
  order: number;
  clientEpoch: number;
  ignoreBefore: number;
  systemPaused: boolean;
  systemPausedAt: number;
}

type SetFocusExpectationFn = (input: FocusExpectationRequest | null) => Promise<FocusPresenceSnapshot>;

/**
 * Pure out-of-order and stale-event guard for desktop/simulated focus presence.
 * Encapsulates all 10 presence coordination fields so race-condition behavior is
 * deterministic and directly unit-testable.
 */
export class FocusPresenceGuard {
  token = -1;
  tokenFloor = 0;
  registration: { key: string } | null = null;
  pending: { key: string; attempt: number; minToken: number; since: number } | null = null;
  attempt = 0;
  order = 0;
  clientEpoch = 0;
  ignoreBefore = 0;
  systemPaused = false;
  systemPausedAt = 0;

  snapshotState(): FocusPresenceGuardState {
    return {
      token: this.token,
      tokenFloor: this.tokenFloor,
      registration: this.registration ? { ...this.registration } : null,
      pending: this.pending ? { ...this.pending } : null,
      attempt: this.attempt,
      order: this.order,
      clientEpoch: this.clientEpoch,
      ignoreBefore: this.ignoreBefore,
      systemPaused: this.systemPaused,
      systemPausedAt: this.systemPausedAt,
    };
  }

  noteMachineToken(token: unknown): void {
    if (typeof token === 'number' && Number.isFinite(token) && token > this.tokenFloor) {
      this.tokenFloor = token;
    }
  }

  applySystemSnapshot(
    snap: FocusPresenceSnapshot | null | undefined,
    callbacks: Pick<FocusPresenceGuardCallbacks, 'pauseDevice'>,
  ): void {
    if (!snap) return;
    this.order += 1;
    this.systemPaused = snap.systemPaused === true;
    if (typeof snap.at === 'number' && Number.isFinite(snap.at)) {
      this.systemPausedAt = snap.at;
    }
    this.noteMachineToken(snap.token);
    if (snap.systemPaused === true) {
      const at = this.systemPausedAt || Date.now();
      callbacks.pauseDevice(at);
    }
  }

  handleFocusEvent(
    ev: FocusPresenceEvent,
    ctx: {
      focusing: boolean;
      activeTimer: Timer;
      roundExpectedActive: boolean;
    },
    callbacks: FocusPresenceGuardCallbacks,
  ): void {
    if (!ev || typeof ev !== 'object') return;
    const at = typeof ev.at === 'number' && Number.isFinite(ev.at) ? ev.at : Date.now();
    if (at < this.ignoreBefore) return;
    const wasSystemPaused = this.systemPaused;
    const paused = ev.systemPaused === true;
    this.order += 1;
    this.systemPaused = paused;
    this.systemPausedAt = at;
    if (!ctx.focusing) return;

    const token = typeof ev.token === 'number' && Number.isFinite(ev.token) ? ev.token : -1;
    const updateStatus = () => {
      callbacks.setStatus(focusStatusFromPresence({
        state: ev.state,
        detail: ev.detail,
        pendingSince: ev.pendingSince,
        current: ev.current,
        systemPaused: ev.systemPaused,
      }));
    };

    if (ev.kind === 'pause' && ev.reason === 'device') {
      const active = ctx.activeTimer;
      if (active.mode === 'focus' && (active.endsAt || active.autoPaused)) {
        callbacks.pauseDevice(at);
        updateStatus();
      }
      return;
    }

    let matched = token > 0 && this.token > 0 && token === this.token;
    if (matched) this.noteMachineToken(token);
    const pending = this.pending;
    if (
      !matched &&
      token > 0 &&
      pending &&
      pending.attempt === this.attempt &&
      this.token < 0 &&
      token > pending.minToken &&
      token > this.tokenFloor &&
      at >= pending.since
    ) {
      // The new registration's events can arrive before its invoke response resolves.
      this.token = token;
      this.tokenFloor = token;
      matched = true;
    }

    if (ev.kind === 'resume' && !paused) {
      if (token === 0) {
        // Release only a device hold; a token-0 resume never resumes an off-target hold.
        callbacks.resumeDeviceOnly(at);
        if (!this.registration && !this.pending) updateStatus();
        return;
      }
      if (matched) {
        callbacks.resumeAny(at);
        updateStatus();
        return;
      }
      // An unmatched positive-token resume may still be an unlock racing an invalidated token;
      // it can only release a device hold, never a mismatched off-target hold.
      callbacks.resumeDeviceOnly(at);
      return;
    }

    if (!matched) {
      // Unlock-to-off-target that races an invalidated token: keep paused under an active
      // expectation; only release the device hold when no expectation is active or pending.
      if (!paused && wasSystemPaused && ev.kind === 'state' && ev.reason === 'offTarget') {
        const keepPaused = ctx.roundExpectedActive || this.registration !== null || this.pending !== null;
        callbacks.handleUnlockOffTarget(at, keepPaused);
      }
      return;
    }

    if (ev.kind === 'pause') {
      if (ev.reason !== 'offTarget') return;
      callbacks.pauseOffTarget(at);
      updateStatus();
      return;
    }
    if (ev.kind === 'state') {
      if (!paused) {
        if (ev.reason === 'offTarget') {
          callbacks.pauseOffTarget(at);
        } else if (ev.state === 'match' || ev.state === 'neutral' || ev.state === 'unavailable') {
          // A fresh registration can surface a matching sample as a state instead of a resume.
          callbacks.resumeIfAutoPaused(at);
        }
      }
      updateStatus();
    }
  }

  syncRegistration(
    params: {
      focusing: boolean;
      expected: ResolvedExpectation | null;
      goalIds: string[];
      holding: boolean;
      autoPaused: AutoPauseReason | undefined;
      focusApi: SetFocusExpectationFn | undefined;
      hasEventApi: boolean;
      now?: number;
    },
    callbacks: Pick<
      FocusPresenceGuardCallbacks,
      'pauseDevice' | 'resumeOffTargetOnly' | 'resumeIfAutoPaused' | 'setStatus'
    >,
  ): void {
    const { focusing, expected, goalIds, holding, autoPaused, focusApi, hasEventApi } = params;
    const now = params.now ?? Date.now();
    const active = Boolean(expected?.active && expected.key);
    const key = active && expected ? JSON.stringify([expected.key, goalIds]) : '';
    const wanted = focusing && active && holding;
    const clientEpoch = this.clientEpoch;

    if (typeof focusApi !== 'function' || !hasEventApi) {
      this.attempt += 1;
      this.pending = null;
      this.registration = null;
      this.token = -1;
      callbacks.setStatus({ state: 'unavailable' });
      return;
    }

    if (!wanted) {
      const resumeOffTarget =
        focusing && Boolean(expected) && !expected?.active && autoPaused === 'offTarget' && !this.systemPaused;
      this.attempt += 1;
      const attempt = this.attempt;
      this.pending = null;
      this.registration = null;
      this.token = -1;
      const order = ++this.order;
      if (resumeOffTarget) {
        callbacks.resumeOffTargetOnly(now);
      }
      callbacks.setStatus((prev) => (prev.state === 'inactive' ? prev : { state: 'inactive' }));
      try {
        const pendingNull = focusApi(null);
        if (pendingNull && typeof pendingNull.then === 'function') {
          void pendingNull
            .then((snapshot) => {
              if (!snapshot) return;
              if (this.clientEpoch !== clientEpoch) return;
              this.noteMachineToken(snapshot.token);
              if (this.attempt !== attempt) return;
              if (this.order !== order) return;
              this.applySystemSnapshot(snapshot, callbacks);
            })
            .catch(() => {});
        }
      } catch {
        // Unregistering is best-effort cleanup.
      }
      return;
    }

    if (this.registration?.key === key) return;
    if (this.pending && this.pending.key === key && this.pending.attempt === this.attempt) return;

    if (autoPaused === 'offTarget' && !this.systemPaused) {
      callbacks.resumeOffTargetOnly(now);
    }

    this.attempt += 1;
    const attempt = this.attempt;
    this.registration = null;
    // Invalidate the previous token immediately while the replacement is in flight.
    this.token = -1;
    const order = ++this.order;
    this.pending = { key, attempt, minToken: this.tokenFloor, since: now };

    let request: Promise<FocusPresenceSnapshot>;
    try {
      request = focusApi({
        processes: expected!.processes,
        domains: expected!.domains,
        goalIds,
      });
    } catch {
      this.pending = null;
      this.token = -1;
      callbacks.setStatus({ state: 'unavailable' });
      return;
    }

    void request
      .then((snapshot) => {
        if (!snapshot) return;
        if (this.clientEpoch !== clientEpoch) return;
        this.noteMachineToken(snapshot.token);
        if (this.attempt !== attempt) return;
        this.pending = null;
        if (typeof snapshot.token !== 'number' || !Number.isFinite(snapshot.token) || snapshot.token <= 0) {
          this.registration = null;
          this.token = -1;
          callbacks.setStatus({ state: 'unavailable' });
          return;
        }
        this.token = snapshot.token;
        this.tokenFloor = Math.max(this.tokenFloor, snapshot.token);
        this.registration = { key };
        // If an event arrived while this request was in flight, it already applied newer state.
        if (this.order !== order) return;
        this.applySystemSnapshot(snapshot, callbacks);
        callbacks.setStatus(focusStatusFromPresence(snapshot));
        const present =
          snapshot.state === 'match' ||
          snapshot.state === 'neutral' ||
          snapshot.state === 'unavailable' ||
          snapshot.state === 'offTargetPending';
        if (!snapshot.systemPaused && present) {
          const at =
            (typeof snapshot.at === 'number' && Number.isFinite(snapshot.at) ? snapshot.at : Date.now()) || Date.now();
          callbacks.resumeIfAutoPaused(at);
        }
      })
      .catch(() => {
        if (this.attempt !== attempt) return;
        this.pending = null;
        this.registration = null;
        this.token = -1;
        callbacks.setStatus({ state: 'unavailable' });
      });
  }

  reset(now: number, focusApi?: SetFocusExpectationFn): void {
    this.clientEpoch += 1;
    this.attempt += 1;
    this.pending = null;
    this.registration = null;
    this.token = -1;
    this.tokenFloor = 0;
    this.order += 1;
    this.ignoreBefore = now;
    this.systemPaused = false;
    this.systemPausedAt = 0;
    this.unregisterBestEffort(focusApi);
  }

  cleanup(focusApi?: SetFocusExpectationFn): void {
    this.clientEpoch += 1;
    this.attempt += 1;
    this.pending = null;
    this.registration = null;
    this.token = -1;
    this.tokenFloor = 0;
    this.order += 1;
    this.ignoreBefore = 0;
    this.unregisterBestEffort(focusApi);
  }

  private unregisterBestEffort(focusApi?: SetFocusExpectationFn): void {
    try {
      const result = focusApi?.(null);
      if (result && typeof result.catch === 'function') void result.catch(() => {});
    } catch {
      // Best-effort cleanup when client cannot unregister.
    }
  }
}

export interface FlushLedgerOptions {
  at?: number;
  finalize?: boolean;
  submitServer?: boolean;
  timerOverride?: Timer;
  minSeconds?: number;
  autoPauseCount?: number;
}

export interface FlushLedgerDeps {
  currentTimer: Timer;
  tasks: FocusTask[];
  fallbackTaskName: string;
  defaultAutoPauseCount: number;
  dispatchRound: (payload: {
    roundId: string;
    startedAt: number;
    inProgress: boolean;
    seconds: number;
    ids: string[];
    credits: Map<string, number>;
    name: string;
  }) => void;
  onSubmitServer: (mins: number, taskName: string, autoPauseCount: number, goalIds: string[]) => void;
}

export interface FlushLedgerResult {
  flushed: boolean;
  finalized: boolean;
  submittedServer: boolean;
}

/**
 * Checkpoints or finalizes an active focus ledger into local goal totals and
 * (when finalized and >= 60s) submits the completed round once to the server.
 */
export function flushFocusLedger(
  ledger: ActiveFocusLedger | null,
  opts: FlushLedgerOptions,
  deps: FlushLedgerDeps,
): FlushLedgerResult {
  if (!ledger) return { flushed: false, finalized: false, submittedServer: false };
  const activeTimer = opts.timerOverride ?? deps.currentTimer;
  const at = opts.at ?? Date.now();
  const elapsed = Math.max(opts.minSeconds ?? 0, roundSeconds(activeTimer, at));
  const snap = snapshotLiveRound(ledger, elapsed);
  const hasNewSeconds =
    snap.seconds > ledger.flushedSeconds ||
    [...snap.credits.entries()].some(([id, sec]) => sec > (ledger.flushedCredits.get(id) ?? 0));

  let flushed = false;
  let submittedServer = false;
  if (snap.seconds > 0 && (opts.finalize || hasNewSeconds)) {
    const taskName = deriveRoundTaskName(snap, deps.tasks, ledger.memberNames, deps.fallbackTaskName);
    const goalIds = deriveRoundGoalIds(snap);
    markLedgerFlushed(ledger, snap);
    deps.dispatchRound({
      roundId: ledger.roundId,
      startedAt: ledger.startedAt,
      inProgress: !opts.finalize,
      seconds: snap.seconds,
      ids: snap.ids,
      credits: snap.credits,
      name: taskName,
    });
    flushed = true;
    if (opts.submitServer && !ledger.serverSubmitted && snap.seconds >= 60) {
      ledger.serverSubmitted = true;
      submittedServer = true;
      deps.onSubmitServer(
        Math.max(1, Math.round(snap.seconds / 60)),
        taskName,
        opts.autoPauseCount ?? deps.defaultAutoPauseCount,
        goalIds,
      );
    }
  }
  return { flushed, finalized: Boolean(opts.finalize), submittedServer };
}

export function applyOrbControlToTimer(
  action: LauncherControl,
  currentTimer: Timer,
  setTimer: (updater: (prev: Timer) => Timer) => void,
  actOnTimer: (action: TimerAction) => void,
  now = Date.now(),
): void {
  if (action === 'earlier' || action === 'later') {
    setTimer((prev) => {
      if (!prev.deadlineAt || hasProgress(prev)) return prev;
      const at = prev.deadlineAt + (action === 'later' ? 1 : -1) * 300000;
      return at > now && at - now <= MAX_SESSION_SECONDS * 1000
        ? deadlineTimer(at, now, prev.returnToFlow)
        : prev;
    });
    return;
  }
  if ((action === 'flow' || action === 'pomodoro' || action === 'deadline') && hasProgress(currentTimer)) return;
  actOnTimer(action);
}

export interface UseFocusSessionOptions {
  client: VigilClient;
  goals: ReturnType<typeof useGoals>;
  goalExpectationCredentials?: GoalExpectationCredential[];
  runtime: DesktopRuntimeStatus;
  pushToast: (tone: VerdictToastItem['tone'], title: string, detail?: string, undo?: () => void) => void;
  onCelebrate: (durationMs: number) => void;
  onTimerThought: (notice: TimerThoughtNotice | null) => void;
}

export interface FocusSessionController {
  timer: Timer;
  timerSecondsLeft: number;
  timerDurations: Required<TimerDurations>;
  cycleCompleted: number;
  focusing: boolean;
  selectedName: string;
  roundName: string | undefined;
  roundTasks: FocusTask[];
  roundFocus: RoundFocusView;
  liveGoalTotals: Map<string, number>;
  activeRoundGoalIds: Set<string>;
  roundPrompt: boolean;
  closeRoundPrompt: () => void;
  actOnTimer: (action: TimerAction) => void;
  handleOrbControl: (action: LauncherControl) => void;
  advancePreviewTimer: () => void;
  updateTimerDurations: (next: TimerDurations) => void;
  setDeadline: (at: number) => void;
  skipTimerPhase: () => void;
  canJoinRound: (id: string) => boolean;
  addToRound: (task: FocusTask) => Promise<void>;
  leaveCurrentRound: (task: FocusTask, action: 'complete' | 'remove' | 'reminder') => Promise<boolean>;
  changeRound: (task: FocusTask, action: 'add' | 'remove' | 'complete') => Promise<void>;
  reset: () => void;
}

export function useFocusSession({
  client,
  goals,
  goalExpectationCredentials,
  runtime,
  pushToast,
  onCelebrate,
  onTimerThought,
}: UseFocusSessionOptions): FocusSessionController {
  const { tasks, dispatch: dispatchGoal } = goals;
  const onCelebrateRef = useRef(onCelebrate);
  onCelebrateRef.current = onCelebrate;
  const onTimerThoughtRef = useRef(onTimerThought);
  onTimerThoughtRef.current = onTimerThought;

  // Lifted wall-clock Pomodoro timer state (persists across tab switches & snapshot updates)
  const [timerDurations, setTimerDurations] = useState<Required<TimerDurations>>(() => loadTimerDurations());
  const timerDurationsRef = useRef<Required<TimerDurations>>(timerDurations);
  timerDurationsRef.current = timerDurations;

  const [cycleCompleted, setCycleCompleted] = useState(0);
  const [timer, setTimer] = useState(() => {
    const initial = freshTimer('focus', timerDurationsRef.current);
    const saved = preferences.getItem('vigil.timer.lastMode');
    return saved === 'flow' || saved === 'deadline' || saved === 'short' || saved === 'long'
      ? changeTimer(initial, saved, Date.now(), timerDurationsRef.current)
      : initial;
  });
  const timerSecondsLeft = useSecondsLeft(timer);
  const currentTimer = useRef(timer);
  useLayoutEffect(() => {
    currentTimer.current = timer;
  }, [timer]);

  const flushLedgerRef = useRef<(opts?: FlushLedgerOptions) => void>(() => {});

  const actOnTimer = useCallback((action: TimerAction) => {
    const now = Date.now();
    const prev = currentTimer.current;
    if (
      prev.mode === 'focus' &&
      hasProgress(prev, timerDurationsRef.current) &&
      (action === 'reset' ||
        action === 'pomodoro' ||
        action === 'flow' ||
        action === 'deadline' ||
        action === 'short' ||
        action === 'long')
    ) {
      flushLedgerRef.current({ at: now, finalize: true, submitServer: true, timerOverride: prev });
    }
    if (['pomodoro', 'focus', 'flow', 'deadline', 'short', 'long'].includes(action)) {
      preferences.setItem('vigil.timer.lastMode', action);
    }
    setTimer((cur) => changeTimer(cur, action, now, timerDurationsRef.current));
  }, []);

  const handleOrbControl = useCallback(
    (action: LauncherControl) => {
      applyOrbControlToTimer(action, currentTimer.current, setTimer, actOnTimer);
    },
    [actOnTimer],
  );

  const advancePreviewTimer = useCallback(() => {
    const now = Date.now();
    setTimer((prev) => {
      if (!prev.endsAt || timerDue(prev, now)) return prev;
      const jump = isCountUp(prev)
        ? Math.min(25 * 60000, prev.endsAt - now)
        : Math.max(0, prev.endsAt - now - 3000);
      return {
        ...prev,
        endsAt: prev.endsAt - jump,
        deadlineAt: prev.deadlineAt ? prev.deadlineAt - jump : undefined,
        activeSince: prev.activeSince === undefined ? undefined : prev.activeSince - jump,
      };
    });
  }, []);

  const updateTimerDurations = useCallback((next: TimerDurations) => {
    const saved = saveTimerDurations(next);
    setTimerDurations(saved);
    timerDurationsRef.current = saved;
    setTimer((prev) => (prev.endsAt || prev.kind ? prev : freshTimer(prev.mode, saved)));
  }, []);

  const setDeadline = useCallback((at: number) => {
    const now = Date.now();
    setTimer((prev) =>
      prev.kind === 'deadline' && !hasProgress(prev) ? deadlineTimer(at, now, prev.returnToFlow) : prev,
    );
  }, []);

  const skipTimerPhase = useCallback(() => {
    const now = Date.now();
    if (timerDue(timer, now)) return;
    if (timer.mode === 'focus' && hasProgress(timer, timerDurationsRef.current)) {
      flushLedgerRef.current({ at: now, finalize: true, submitServer: true, timerOverride: timer });
    }
    const { next, cycle } = advanceTimer(timer, cycleCompleted, timerDurationsRef.current, now, true);
    setCycleCompleted(cycle);
    setTimer(next);
  }, [timer, cycleCompleted]);

  const lastCompletedRef = useRef<Timer | null>(null);
  const chosenGoals = goals.state ? selection(goals.state) : null;
  const selectedName = chosenGoals?.name ?? '自由专注';
  const [roundTasks, setRoundTasks] = useState<FocusTask[]>([]);
  const roundTasksRef = useRef<FocusTask[]>([]);
  const roundLiveKey = useMemo(() => {
    const ids = new Set(liveRoundMembers(roundTasks, tasks).map((task) => task.id));
    return JSON.stringify(
      tasks.filter((task) => ids.has(task.id)).map((task) => [task.id, task.expectedApps, task.expectedDomains]),
    );
  }, [roundTasks, tasks]);

  const authorizedRoundKey = useMemo(() => {
    const ids = new Set(liveRoundMembers(roundTasks, tasks).map((task) => task.id));
    return JSON.stringify(
      tasks
        .filter((task) => ids.has(task.id) && describeGoalAllowance(task, goalExpectationCredentials) === 'authorized')
        .map((task) => task.id),
    );
  }, [roundTasks, tasks, goalExpectationCredentials]);

  const setRound = useCallback((next: FocusTask[]) => {
    roundTasksRef.current = next;
    setRoundTasks(next);
  }, []);

  const [roundPrompt, setRoundPrompt] = useState(false);
  useEffect(() => {
    if (timer.endsAt) setRoundPrompt(false);
  }, [timer.endsAt]);

  const wasFocusing = useRef(false);
  const roundToken = useRef<symbol | null>(null);
  const ledgerRef = useRef<ActiveFocusLedger | null>(null);
  const selectedTaskNameRef = useRef(selectedName);
  const autoPauseCountRef = useRef(0);
  const prevAutoPausedRef = useRef<AutoPauseReason | undefined>(undefined);
  const prevRunningRef = useRef(false);

  const focusing = timer.mode === 'focus' && hasProgress(timer, timerDurations);
  useAutoDay(goals, focusing);

  useLayoutEffect(() => {
    roundToken.current = focusing ? Symbol() : null;
    return () => {
      roundToken.current = null;
    };
  }, [focusing]);

  const focusingRef = useRef(focusing);
  focusingRef.current = focusing;
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;

  const activeRoundGoalIds = useMemo(
    () => (focusing ? new Set(creditIds(tasks, roundTasks)) : new Set<string>()),
    [focusing, tasks, roundTasks],
  );
  const liveGoalTotals = useMemo(
    () =>
      computeLiveGoalTotals(
        goals.state?.totals,
        focusing ? ledgerRef.current : null,
        focusing ? roundSeconds(timer, Date.now()) : 0,
      ),
    [goals.state?.totals, focusing, timer, timerSecondsLeft, roundTasks],
  );

  const [roundExpected, setRoundExpected] = useState<ResolvedExpectation | null>(null);
  const roundExpectedRef = useRef<ResolvedExpectation | null>(null);
  const [focusStatus, setFocusStatus] = useState<FocusUiStatus>({ state: 'inactive' });

  const guardRef = useRef<FocusPresenceGuard | null>(null);
  if (!guardRef.current) guardRef.current = new FocusPresenceGuard();
  const guard = guardRef.current;

  const presenceCallbacks = useMemo<FocusPresenceGuardCallbacks>(
    () => ({
      pauseDevice: (at) => {
        setTimer((prev) => {
          if (prev.mode !== 'focus') return prev;
          if (!prev.endsAt && !prev.autoPaused) return prev;
          return autoPauseTimer(prev, 'device', at, timerDurationsRef.current);
        });
      },
      pauseOffTarget: (at) => {
        setTimer((prev) =>
          prev.mode === 'focus' ? autoPauseTimer(prev, 'offTarget', at, timerDurationsRef.current) : prev,
        );
      },
      resumeAny: (at) => {
        setTimer((prev) => (prev.mode === 'focus' ? autoResumeTimer(prev, at, timerDurationsRef.current) : prev));
      },
      resumeDeviceOnly: (at) => {
        setTimer((prev) =>
          prev.mode === 'focus' && prev.autoPaused === 'device'
            ? autoResumeTimer(prev, at, timerDurationsRef.current)
            : prev,
        );
      },
      resumeOffTargetOnly: (at) => {
        setTimer((prev) =>
          prev.mode === 'focus' && prev.autoPaused === 'offTarget'
            ? autoResumeTimer(prev, at, timerDurationsRef.current)
            : prev,
        );
      },
      resumeIfAutoPaused: (at) => {
        setTimer((prev) =>
          prev.mode === 'focus' && prev.autoPaused ? autoResumeTimer(prev, at, timerDurationsRef.current) : prev,
        );
      },
      handleUnlockOffTarget: (at, keepPaused) => {
        setTimer((prev) => {
          if (prev.mode !== 'focus' || prev.autoPaused !== 'device') return prev;
          return keepPaused
            ? autoPauseTimer(prev, 'offTarget', at, timerDurationsRef.current)
            : autoResumeTimer(prev, at, timerDurationsRef.current);
        });
      },
      setStatus: setFocusStatus,
    }),
    [],
  );

  // A remote rename or rollback must not relabel a running or paused round.
  useLayoutEffect(() => {
    if (!focusing || !wasFocusing.current) {
      selectedTaskNameRef.current = selectedName;
    }
    if (focusing && !wasFocusing.current) {
      const initialMembers = chosenGoals?.chosen ?? [];
      const initialIds = chosenGoals?.ids ?? [];
      ledgerRef.current = createFocusLedger(crypto.randomUUID(), Date.now(), initialIds, initialMembers);
      autoPauseCountRef.current = 0;
      prevAutoPausedRef.current = undefined;
      setRound(initialMembers);
    }
    if (!focusing && wasFocusing.current) {
      setRound([]);
      setRoundPrompt(false);
      autoPauseCountRef.current = 0;
      prevAutoPausedRef.current = undefined;
    }
    wasFocusing.current = focusing;
  }, [focusing, selectedName, goals.state, setRound]);

  // Count each auto-pause episode once; reason upgrades/downgrades stay in the same episode.
  useLayoutEffect(() => {
    const prev = prevAutoPausedRef.current;
    const curr = timer.autoPaused;
    if (curr && !prev && focusing && timer.mode === 'focus') autoPauseCountRef.current += 1;
    prevAutoPausedRef.current = curr;
  }, [timer, focusing]);

  // Fixed round snapshot: resolve only at focus start and round member changes, never on policy edits.
  // Member changes re-resolve every member from the latest stored fields by id (snapshot fallback).
  useLayoutEffect(() => {
    if (!focusing) {
      roundExpectedRef.current = null;
      setRoundExpected(null);
      return;
    }
    const next = resolveRoundExpectation(liveRoundMembers(roundTasksRef.current, tasksRef.current), tasksRef.current);
    roundExpectedRef.current = next;
    setRoundExpected(next);
  }, [focusing, roundTasks, roundLiveKey]);

  const handleFocusEvent = useCallback(
    (ev: FocusPresenceEvent) => {
      guard.handleFocusEvent(
        ev,
        {
          focusing: focusingRef.current,
          activeTimer: currentTimer.current,
          roundExpectedActive: Boolean(roundExpectedRef.current?.active),
        },
        presenceCallbacks,
      );
    },
    [guard, presenceCallbacks],
  );

  // Subscribe to unified focus events and read the initial system pause state.
  useEffect(() => {
    const hasListener = typeof client.onFocusEvent === 'function';
    const hasGetter = typeof client.getFocusState === 'function';
    if (!hasListener && !hasGetter) return;
    let active = true;
    const clientEpoch = guard.clientEpoch;
    const order = ++guard.order;
    const off = hasListener ? client.onFocusEvent!(handleFocusEvent) : undefined;
    if (hasGetter) {
      void Promise.resolve()
        .then(() => client.getFocusState!())
        .then((snapshot) => {
          if (!snapshot) return;
          if (guard.clientEpoch !== clientEpoch) return;
          guard.noteMachineToken(snapshot.token);
          if (!active || guard.order !== order) return;
          guard.applySystemSnapshot(snapshot, presenceCallbacks);
          setFocusStatus((prev) => (prev.state === 'unavailable' ? prev : focusStatusFromPresence(snapshot)));
        })
        .catch(() => {});
    }
    return () => {
      active = false;
      off?.();
    };
  }, [client, guard, handleFocusEvent, presenceCallbacks]);

  // Register the round expectation while running or auto-paused; explicit branches keep
  // auto-paused registrations alive across endsAt/autoPaused toggles.
  useEffect(() => {
    const goalIds: string[] = focusing ? JSON.parse(authorizedRoundKey) : [];
    guard.syncRegistration(
      {
        focusing,
        expected: roundExpectedRef.current,
        goalIds,
        holding: Boolean(timer.endsAt) || Boolean(timer.autoPaused),
        autoPaused: timer.autoPaused,
        focusApi: client.setFocusExpectation,
        hasEventApi: typeof client.onFocusEvent === 'function',
      },
      presenceCallbacks,
    );
  }, [
    client,
    guard,
    presenceCallbacks,
    focusing,
    roundExpected?.key,
    roundExpected?.active,
    Boolean(timer.endsAt),
    Boolean(timer.autoPaused),
    roundTasks,
    roundLiveKey,
    authorizedRoundKey,
  ]);

  // Unmount / client-change cleanup.
  useEffect(() => {
    return () => {
      guard.cleanup(client.setFocusExpectation);
    };
  }, [client, guard]);

  // System lock/suspend holds a running or off-target-paused focus round at lock time.
  useEffect(() => {
    if (!focusing || !guard.systemPaused) return;
    const held = currentTimer.current;
    if (!held.endsAt && !held.autoPaused) return;
    if (held.autoPaused === 'device') return;
    const at = guard.systemPausedAt || Date.now();
    setTimer((prev) => {
      if (prev.mode !== 'focus') return prev;
      if (!prev.endsAt && !prev.autoPaused) return prev;
      if (prev.autoPaused === 'device') return prev;
      return autoPauseTimer(prev, 'device', at, timerDurationsRef.current);
    });
  }, [focusing, timer, focusStatus.state, guard]);

  const handleCompleteFocusRound = useCallback(
    async (mins: number, taskName: string, autoPauseCount = 0, goalIds?: string[]) => {
      try {
        await client.completeFocusRound(mins, taskName, goalIds);
        onCelebrateRef.current(6500);
        const detail =
          autoPauseCount > 0
            ? `已计入「${taskName}」 · 本轮自动暂停 ${autoPauseCount} 次，偏离/锁屏时间未计入`
            : `已计入「${taskName}」`;
        pushToast('emerald', `专注完成 · +${mins} 分钟`, detail);
      } catch (err) {
        pushToast('crimson', '记录专注轮次失败', err instanceof Error ? err.message : undefined);
      }
    },
    [client, pushToast],
  );

  const flushActiveLedger = useCallback(
    (opts: FlushLedgerOptions = {}) => {
      const result = flushFocusLedger(ledgerRef.current, opts, {
        currentTimer: currentTimer.current,
        tasks: tasksRef.current,
        fallbackTaskName: selectedTaskNameRef.current,
        defaultAutoPauseCount: autoPauseCountRef.current,
        dispatchRound: (payload) => {
          void dispatchGoal({
            type: 'tree',
            op: 'round',
            ...payload,
          });
        },
        onSubmitServer: (mins, taskName, autoPauseCount, goalIds) => {
          void handleCompleteFocusRound(mins, taskName, autoPauseCount, goalIds);
        },
      });
      if (result.finalized) {
        ledgerRef.current = null;
      }
    },
    [dispatchGoal, handleCompleteFocusRound],
  );
  flushLedgerRef.current = flushActiveLedger;

  // Periodic real-time checkpoint every 15s while running so crashes/aborts never lose focus time.
  useEffect(() => {
    if (!focusing || !timer.endsAt) return;
    const id = window.setInterval(() => {
      flushLedgerRef.current({ finalize: false });
    }, 15_000);
    return () => window.clearInterval(id);
  }, [focusing, Boolean(timer.endsAt)]);

  // Flush immediately whenever a running focus round pauses (manually or automatically).
  useEffect(() => {
    const running = focusing && Boolean(timer.endsAt);
    if (prevRunningRef.current && !running && focusing) {
      flushLedgerRef.current({ finalize: false });
    }
    prevRunningRef.current = running;
  }, [focusing, Boolean(timer.endsAt)]);

  // Best-effort flush on window close/refresh.
  useEffect(() => {
    const onHide = () => {
      if (focusingRef.current) flushLedgerRef.current({ finalize: false });
    };
    window.addEventListener('pagehide', onHide);
    return () => window.removeEventListener('pagehide', onHide);
  }, []);

  // Only this window records completions, including when the countdown was started from the ball.
  useEffect(() => {
    const now = Date.now();
    if (!timerDue(timer, now) || lastCompletedRef.current === timer) return;
    lastCompletedRef.current = timer;
    const { next, cycle, focusSeconds } = advanceTimer(timer, cycleCompleted, timerDurationsRef.current, now);
    if (!timer.finished) {
      playSoftChime();
      const minutes = Math.max(1, Math.round(focusSeconds / 60));
      const text =
        timer.mode === 'focus'
          ? focusSeconds >= 60
            ? `专注完成 · ${minutes} 分钟`
            : '本轮专注不足 1 分钟'
          : timer.mode === 'long'
            ? '长休结束 · 开启新一轮循环'
            : timer.kind === 'flow'
              ? '休息结束 · 准备进入心流'
              : '短休结束 · 准备回到专注';
      onTimerThoughtRef.current({
        id: `timer:done:${now}`,
        kind: 'timer',
        text,
        action: 'today',
      });
    }
    setCycleCompleted(cycle);
    setTimer(next);
    if (timer.mode !== 'focus') {
      pushToast(
        'emerald',
        timer.kind === 'flow'
          ? '休息结束 · 准备进入心流'
          : timer.mode === 'long'
            ? '长休结束 · 开启新一轮循环'
            : '短休结束 · 准备回到专注',
      );
    } else if (focusSeconds >= 60) {
      const autoPauseCount = autoPauseCountRef.current;
      flushLedgerRef.current({
        at: now,
        finalize: true,
        submitServer: true,
        timerOverride: timer,
        minSeconds: focusSeconds,
        autoPauseCount,
      });
    } else {
      flushLedgerRef.current({ at: now, finalize: true, submitServer: false, timerOverride: timer });
      pushToast('amber', '本次专注不足 1 分钟，未计入回顾');
    }
  }, [timer, timerSecondsLeft, cycleCompleted, handleCompleteFocusRound, pushToast]);

  const applyRoundMembers = useCallback(
    (next: FocusTask[], active: Timer, at: number) => {
      const elapsed = roundSeconds(active, at);
      const nextIds = creditIds(tasksRef.current, next);
      if (ledgerRef.current) {
        freezeLedgerSegment(ledgerRef.current, elapsed, nextIds, next);
        flushActiveLedger({ at, finalize: false, timerOverride: active });
      }
      setRound(next);
      setRoundPrompt(!next.length);
      if (!next.length) {
        // Clearing the round is an ordinary pause. Adding a goal must not restart it.
        setTimer((prev) => (prev.mode === 'focus' ? changeTimer(prev, 'pause', at, timerDurationsRef.current) : prev));
      }
    },
    [flushActiveLedger, setRound],
  );

  const canJoinRound = useCallback(
    (id: string) =>
      focusing &&
      !timerDue(timer, Date.now()) &&
      goals.calendar.eligible.has(id) &&
      roundTasksRef.current.length < 32 &&
      !roundTasksRef.current.some((task) => task.id === id),
    [focusing, timer, goals.calendar.eligible],
  );

  const addToRound = useCallback(
    async (task: FocusTask) => {
      if (!canJoinRound(task.id)) return;
      applyRoundMembers([...roundTasksRef.current, task], currentTimer.current, Date.now());
      const previous = selectedTaskNameRef.current;
      selectedTaskNameRef.current = previous === '自由专注' ? task.name : (previous + '、' + task.name).slice(0, 500);
    },
    [canJoinRound, applyRoundMembers],
  );

  const leaveCurrentRound = useCallback(
    (task: FocusTask, action: 'complete' | 'remove' | 'reminder') =>
      leaveRound(
        task.id,
        action,
        () => ({
          token: roundToken.current,
          members: roundTasksRef.current,
          timer: currentTimer.current,
        }),
        dispatchGoal,
        applyRoundMembers,
      ),
    [dispatchGoal, applyRoundMembers],
  );

  const changeRound = useCallback(
    async (task: FocusTask, action: 'add' | 'remove' | 'complete') => {
      if (action === 'add') await addToRound(task);
      else await leaveCurrentRound(task, action);
    },
    [addToRound, leaveCurrentRound],
  );

  const closeRoundPrompt = useCallback(() => setRoundPrompt(false), []);

  /**
   * Single source of truth for resetting all focus session state (presence guard,
   * timer, ledger, round membership, completion markers, and thought notice).
   */
  const reset = useCallback(() => {
    guard.reset(Date.now(), client.setFocusExpectation);
    roundExpectedRef.current = null;
    setRoundExpected(null);
    setFocusStatus({ state: 'inactive' });
    autoPauseCountRef.current = 0;
    prevAutoPausedRef.current = undefined;
    prevRunningRef.current = false;
    ledgerRef.current = null;
    lastCompletedRef.current = null;
    roundToken.current = null;
    wasFocusing.current = false;
    selectedTaskNameRef.current = '自由专注';
    setRound([]);
    setRoundPrompt(false);
    setCycleCompleted(0);
    onTimerThoughtRef.current(null);
    const fresh = freshTimer('focus', timerDurationsRef.current);
    currentTimer.current = fresh;
    setTimer(fresh);
  }, [client, guard, setRound]);

  const roundFocus = buildRoundFocusView({
    expected: roundExpected,
    status: focusStatus,
    privacy: Boolean(runtime.privacyMode),
    watcherReady: Boolean(runtime.watcherReady && client.setFocusExpectation),
    timerActive: focusing,
    pausedReason: timer.autoPaused,
    now: Date.now(),
  });

  const roundName = focusing ? roundTasks.map((t) => t.name).join('、') || '自由专注' : undefined;

  return {
    timer,
    timerSecondsLeft,
    timerDurations,
    cycleCompleted,
    focusing,
    selectedName,
    roundName,
    roundTasks,
    roundFocus,
    liveGoalTotals,
    activeRoundGoalIds,
    roundPrompt: roundPrompt && !timer.endsAt,
    closeRoundPrompt,
    actOnTimer,
    handleOrbControl,
    advancePreviewTimer,
    updateTimerDurations,
    setDeadline,
    skipTimerPhase,
    canJoinRound,
    addToRound,
    leaveCurrentRound,
    changeRound,
    reset,
  };
}
