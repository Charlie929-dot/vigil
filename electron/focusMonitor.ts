import type { FocusPresenceEvent, FocusPresenceSnapshot } from '../src/types';
import { FocusPresenceMachine } from '../src/engine/focusPresence';
import { sanitizeFocusExpectation } from '../src/engine/focusExpectation';

export { sanitizeFocusExpectation };

export interface FocusMonitorDeps {
  readForeground: () => { watcherReady: boolean; process: string; host: string | null; self: boolean };
  isPrivacy: () => boolean;
  onChange: (events: FocusPresenceEvent[]) => void;
  now?: () => number;
  graceMs?: number;
}

export class FocusMonitor {
  private readonly deps: FocusMonitorDeps;
  private readonly now: () => number;
  private readonly machine: FocusPresenceMachine;

  constructor(deps: FocusMonitorDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.machine = new FocusPresenceMachine({ graceMs: deps.graceMs });
  }

  setExpectation(input: unknown): FocusPresenceSnapshot {
    const expected = sanitizeFocusExpectation(input);
    const at = this.now();
    this.machine.register(expected, at);
    this.sample(at);
    return this.machine.getSnapshot(at, this.deps.isPrivacy());
  }

  getState(): FocusPresenceSnapshot {
    return this.machine.getSnapshot(this.now(), this.deps.isPrivacy());
  }

  setSystemPaused(paused: boolean): void {
    const at = this.now();
    this.emit(this.machine.systemChanged(Boolean(paused), at, this.deps.isPrivacy()));
    if (!paused) this.sample(at);
  }

  tick(at?: number): void {
    this.sample(at ?? this.now());
  }

  clear(): void {
    this.machine.register(null, this.now());
  }

  private sample(at: number): void {
    const fg = this.deps.readForeground();
    const events = this.machine.sample({
      watcherReady: Boolean(fg?.watcherReady),
      process: typeof fg?.process === 'string' ? fg.process : '',
      host: typeof fg?.host === 'string' ? fg.host : null,
      self: Boolean(fg?.self),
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
