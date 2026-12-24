import type {
  FocusExpectationRequest,
  FocusPresenceEvent,
  FocusPresenceSnapshot,
} from '../src/types';
import { FocusPresenceMachine } from '../src/engine/focusPresence';
import {
  extractHostname,
  isValidDomainHost,
  isValidGrantApp,
  normalizeProcessName,
} from '../server/policy';
import {
  FOCUS_EXPECTED_MAX_DOMAINS,
  FOCUS_EXPECTED_MAX_PROCESSES,
  GOAL_EXPECTED_DOMAIN_MAX_LENGTH,
} from '../server/limits.js';

const INVALID_SHAPE = '预期设置格式无效';
const INVALID_PROCESS = '预期应用名称无效';
const INVALID_DOMAIN = '预期网站域名无效';

function cleanFocusProcesses(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new Error(INVALID_SHAPE);
  if (raw.length > FOCUS_EXPECTED_MAX_PROCESSES) {
    throw new Error(`预期应用过多（最多 ${FOCUS_EXPECTED_MAX_PROCESSES} 个）`);
  }
  const processes = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string' || /[\x00-\x1f\x7f]/.test(item)) throw new Error(INVALID_PROCESS);
    const proc = normalizeProcessName(item);
    if (!proc || !isValidGrantApp(proc)) throw new Error(INVALID_PROCESS);
    processes.add(proc);
  }
  return [...processes].sort();
}

function cleanFocusDomains(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new Error(INVALID_SHAPE);
  if (raw.length > FOCUS_EXPECTED_MAX_DOMAINS) {
    throw new Error(`预期网站过多（最多 ${FOCUS_EXPECTED_MAX_DOMAINS} 个）`);
  }
  const domains = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') throw new Error(INVALID_DOMAIN);
    const trimmed = item.trim();
    if (
      !trimmed ||
      (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) && !/^https?:\/\//i.test(trimmed))
    ) {
      throw new Error(INVALID_DOMAIN);
    }
    const extracted = extractHostname(trimmed) || trimmed.replace(/^\.+|\.+$/g, '').toLowerCase();
    const candidate = extracted.replace(/^www\.(?=[^.]+\.)/, '');
    if (
      !candidate ||
      !candidate.includes('.') ||
      candidate.length > GOAL_EXPECTED_DOMAIN_MAX_LENGTH ||
      !isValidDomainHost(candidate)
    ) {
      throw new Error(INVALID_DOMAIN);
    }
    domains.add(candidate);
  }
  return [...domains].sort();
}

export function sanitizeFocusExpectation(input: unknown): FocusExpectationRequest | null {
  if (input === null) return null;
  if (typeof input !== 'object' || Array.isArray(input)) throw new Error(INVALID_SHAPE);
  const record = input as Record<string, unknown>;
  return {
    processes: cleanFocusProcesses(record.processes),
    domains: cleanFocusDomains(record.domains),
  };
}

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
