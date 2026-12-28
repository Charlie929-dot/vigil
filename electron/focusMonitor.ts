import type { FocusPresenceEvent, FocusPresenceSnapshot } from '../src/types';
import { FocusPresenceMachine, type ExpectationClassifier } from '../src/engine/focusPresence';
import { sanitizeFocusExpectation } from '../src/engine/focusExpectation';

export { sanitizeFocusExpectation };

export interface FocusMonitorDeps {
  readForeground: () => {
    watcherReady: boolean;
    process: string;
    host: string | null;
    self: boolean;
    title?: string;
  };
  isPrivacy: () => boolean;
  onChange: (events: FocusPresenceEvent[]) => void;
  now?: () => number;
  graceMs?: number;
  classify?: ExpectationClassifier;
}

export class FocusMonitor {
  private readonly deps: FocusMonitorDeps;
  private readonly now: () => number;
  private readonly machine: FocusPresenceMachine;
  private goalIds: string[] = [];
  private lastTargetsKey = '';

  constructor(deps: FocusMonitorDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.machine = new FocusPresenceMachine({ graceMs: deps.graceMs, classify: deps.classify });
  }

  setExpectation(input: unknown): FocusPresenceSnapshot {
    const expected = sanitizeFocusExpectation(input);
    const hasTargets = Boolean(expected && (expected.processes.length > 0 || expected.domains.length > 0));
    this.goalIds = hasTargets ? (expected?.goalIds ?? []) : [];
    const targetsKey = hasTargets ? JSON.stringify([expected!.processes, expected!.domains]) : '';
    if (hasTargets && targetsKey === this.lastTargetsKey) {
      return this.machine.getSnapshot(this.now(), this.deps.isPrivacy());
    }
    this.lastTargetsKey = hasTargets ? targetsKey : '';
    const at = this.now();
    this.machine.register(expected, at);
    this.sample(at);
    return this.machine.getSnapshot(at, this.deps.isPrivacy());
  }

  getGoalIds(): string[] {
    return [...this.goalIds];
  }

  getState(): FocusPresenceSnapshot {
    return this.machine.getSnapshot(this.now(), this.deps.isPrivacy());
  }

  setSystemPaused(paused: boolean): void {
    const at = this.now();
    this.emit(this.machine.systemChanged(Boolean(paused), at, this.deps.isPrivacy()));
  }

  tick(at?: number): void {
    this.sample(at ?? this.now());
  }

  clear(): void {
    this.goalIds = [];
    this.lastTargetsKey = '';
    this.machine.register(null, this.now());
  }

  private sample(at: number): void {
    const fg = this.deps.readForeground();
    const events = this.machine.sample({
      watcherReady: Boolean(fg?.watcherReady),
      process: typeof fg?.process === 'string' ? fg.process : '',
      host: typeof fg?.host === 'string' ? fg.host : null,
      self: Boolean(fg?.self),
      ...(typeof fg?.title === 'string' ? { title: fg.title } : {}),
      at,
      privacy: this.deps.isPrivacy(),
    });
    this.emit(events);
  }

  private emit(events: FocusPresenceEvent[]): void {
    if (events.length === 0) return;
    this.deps.onChange(events);
  }
}
