import type {
  FocusExpectationRequest,
  FocusPresenceEvent,
  FocusPresenceSnapshot,
} from '../types';
import { FocusPresenceMachine, type ExpectationClassifier } from './focusPresence';
import { sanitizeFocusExpectation } from './focusExpectation';
import { normalizeDomainList, normalizeProcessName } from './policy';

export interface SimulatedForeground {
  process: string;
  host?: string | null;
  self?: boolean;
}

export interface SimulatedForegroundInput {
  watcherReady: boolean;
  process: string;
  host: string | null;
  self: boolean;
}

export type MockApp = 'clean' | 'vscode' | 'bilibili' | 'mooc';

export const DEFAULT_MOCK_APP: MockApp = 'vscode';

export interface MockStageResetState {
  mockApp: MockApp;
  mockWinMinimized: boolean;
  simSystemPaused: boolean;
}

export function resetMockStageState(): MockStageResetState {
  return { mockApp: DEFAULT_MOCK_APP, mockWinMinimized: false, simSystemPaused: false };
}

export const MOCK_APP_FOREGROUNDS: Record<MockApp, SimulatedForeground> = {
  vscode: { process: 'code', host: null },
  bilibili: { process: 'chrome', host: 'www.bilibili.com' },
  mooc: { process: 'chrome', host: 'mooc.example' },
  clean: { process: 'explorer' },
};

export function foregroundForMockApp(app: MockApp): SimulatedForeground {
  const foreground = MOCK_APP_FOREGROUNDS[app] ?? MOCK_APP_FOREGROUNDS.clean;
  return { ...foreground };
}

export interface SimulatedFocusDeps {
  readForeground: () => SimulatedForegroundInput;
  isPrivacy: () => boolean;
  onChange: (events: FocusPresenceEvent[]) => void;
  classify?: ExpectationClassifier;
  now?: () => number;
  graceMs?: number;
}

// Mirrors electron/focusMonitor.ts (same FocusPresenceMachine semantics) without any Electron APIs.
export class SimulatedFocusMonitor {
  private readonly deps: SimulatedFocusDeps;
  private readonly now: () => number;
  private readonly machine: FocusPresenceMachine;

  constructor(deps: SimulatedFocusDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.machine = new FocusPresenceMachine({ graceMs: deps.graceMs, classify: deps.classify });
  }

  setExpectation(input: unknown, at = this.now()): FocusPresenceSnapshot {
    // Validate before register so malformed input leaves the previous registration untouched.
    const expected = sanitizeFocusExpectation(input);
    this.machine.register(expected, at);
    this.sample(at);
    return this.machine.getSnapshot(at, this.deps.isPrivacy());
  }

  getState(at = this.now()): FocusPresenceSnapshot {
    return this.machine.getSnapshot(at, this.deps.isPrivacy());
  }

  setSystemPaused(paused: boolean, at = this.now()): void {
    this.emit(this.machine.systemChanged(Boolean(paused), at, this.deps.isPrivacy()));
  }

  tick(at = this.now()): void {
    this.sample(at);
  }

  clear(at = this.now()): void {
    this.machine.register(null, at);
  }

  private sample(at: number): void {
    const foreground = this.deps.readForeground();
    const events = this.machine.sample({
      watcherReady: Boolean(foreground?.watcherReady),
      process: typeof foreground?.process === 'string' ? foreground.process : '',
      host: typeof foreground?.host === 'string' ? foreground.host : null,
      self: Boolean(foreground?.self),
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

export function hasFocusExpectationTargets(input: FocusExpectationRequest | null | undefined): boolean {
  if (!input) return false;
  const processes = Array.isArray(input.processes) ? input.processes : [];
  const domains = Array.isArray(input.domains) ? input.domains : [];
  if (processes.some((raw) => Boolean(normalizeProcessName(raw)))) return true;
  return normalizeDomainList(domains).length > 0;
}
