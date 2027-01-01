import fs from 'node:fs';
import path from 'node:path';
import { unresolvedAppChanges } from '../src/engine/appChangeRules';
import type { PolicyConfig } from '../src/types';
import { listInstalledApps } from './installedApps';
import { normalizeProcessName } from './policyEval';
import type { AppChangeEvent, DetectedAppInfo } from './sharedTypes';

const BASELINE_VERSION = 1;
const MAX_PENDING_EVENTS = 50;
const FS_DEBOUNCE_MS = 4_000;
const POLL_INTERVAL_MS = 60_000;
const INITIAL_SCAN_DELAY_MS = 8_000;
const RECHECK_DELAY_MS = 3_500;

export interface BaselineRecord {
  version: number;
  updatedAt: number;
  apps: DetectedAppInfo[];
  pendingEvents: AppChangeEvent[];
}

export interface DiffInstalledAppsResult {
  installed: AppChangeEvent[];
  uninstalled: AppChangeEvent[];
  suspiciousDrop: boolean;
}

function normalizeInstalledMap(apps: DetectedAppInfo[]): Map<string, DetectedAppInfo> {
  const map = new Map<string, DetectedAppInfo>();
  for (const app of Array.isArray(apps) ? apps : []) {
    if (!app || app.source !== 'installed') continue;
    const proc = normalizeProcessName(app.process || '');
    if (!proc) continue;
    if (!map.has(proc)) {
      map.set(proc, {
        ...app,
        process: proc,
        label: String(app.label || proc).trim() || proc,
      });
    }
  }
  return map;
}

export function diffInstalledApps(
  prev: DetectedAppInfo[],
  next: DetectedAppInfo[],
  nowMs = Date.now(),
): DiffInstalledAppsResult {
  const prevMap = normalizeInstalledMap(prev);
  const nextMap = normalizeInstalledMap(next);

  if (prevMap.size > 0 && nextMap.size === 0) {
    return { installed: [], uninstalled: [], suspiciousDrop: true };
  }
  if (prevMap.size >= 10 && nextMap.size < Math.ceil(prevMap.size * 0.3)) {
    return { installed: [], uninstalled: [], suspiciousDrop: true };
  }

  const installed: AppChangeEvent[] = [];
  const uninstalled: AppChangeEvent[] = [];

  for (const [proc, app] of nextMap.entries()) {
    if (!prevMap.has(proc)) {
      installed.push({
        id: `ins-${proc}-${nowMs}`,
        kind: 'installed',
        process: proc,
        label: app.label,
        source: app.source,
        path: app.path,
        detectedAt: nowMs,
      });
    }
  }

  for (const [proc, app] of prevMap.entries()) {
    if (!nextMap.has(proc)) {
      uninstalled.push({
        id: `unins-${proc}-${nowMs}`,
        kind: 'uninstalled',
        process: proc,
        label: app.label,
        source: app.source,
        path: app.path,
        detectedAt: nowMs,
      });
    }
  }

  return { installed, uninstalled, suspiciousDrop: false };
}

export function mergePendingAppChanges(
  existing: AppChangeEvent[],
  incoming: AppChangeEvent[],
): AppChangeEvent[] {
  const byProc = new Map<string, AppChangeEvent>();
  for (const ev of Array.isArray(existing) ? existing : []) {
    const proc = normalizeProcessName(ev?.process || '');
    if (!proc) continue;
    byProc.set(proc, { ...ev, process: proc });
  }

  for (const ev of Array.isArray(incoming) ? incoming : []) {
    const proc = normalizeProcessName(ev?.process || '');
    if (!proc) continue;
    const prev = byProc.get(proc);
    if (prev && prev.kind !== ev.kind) {
      // Opposite change (installed -> uninstalled or uninstalled -> installed) cancels out
      byProc.delete(proc);
    } else {
      byProc.set(proc, { ...ev, process: proc });
    }
  }

  return Array.from(byProc.values())
    .sort((a, b) => b.detectedAt - a.detectedAt)
    .slice(0, MAX_PENDING_EVENTS);
}

export function summarizeMatchedRules(
  policy: PolicyConfig | null | undefined,
  processes: string[],
): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  if (!policy) return result;
  const allowedSet = new Set((policy.allowed || []).map((p) => normalizeProcessName(p)).filter(Boolean));
  const patternSet = new Set((policy.patterns || []).map((p) => normalizeProcessName(p)).filter(Boolean));
  const groups = Array.isArray(policy.appGroups) ? policy.appGroups : [];

  for (const rawProc of processes) {
    const proc = normalizeProcessName(rawProc || '');
    if (!proc) continue;
    const matches: string[] = [];
    if (allowedSet.has(proc)) matches.push('常驻放行');
    if (patternSet.has(proc)) matches.push('受控拦截');
    for (const g of groups) {
      const apps = Array.isArray(g.apps) ? g.apps : [];
      if (apps.some((a) => normalizeProcessName(a) === proc)) {
        matches.push(`规则组「${g.label || g.id}」`);
      }
    }
    if (matches.length > 0) {
      result[proc] = matches;
    }
  }
  return result;
}

export interface AppChangeMonitorOptions {
  userDataDir: string;
  enabled?: boolean;
  scanner?: () => Promise<DetectedAppInfo[]>;
  watchDirs?: string[];
  onChange?: (newEvents: AppChangeEvent[], allPending: AppChangeEvent[]) => void;
  getPolicy?: () => PolicyConfig | null | undefined;
  now?: () => number;
}

export class AppChangeMonitor {
  private baselinePath: string;
  private enabled: boolean;
  private scanner: () => Promise<DetectedAppInfo[]>;
  private watchDirs: string[];
  private onChange?: (newEvents: AppChangeEvent[], allPending: AppChangeEvent[]) => void;
  private now: () => number;
  private getPolicy?: () => PolicyConfig | null | undefined;

  private baseline: BaselineRecord | null = null;
  private watchers: fs.FSWatcher[] = [];
  private initialTimer: NodeJS.Timeout | null = null;
  private debounceTimer: NodeJS.Timeout | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private recheckTimer: NodeJS.Timeout | null = null;
  private scanning = false;
  private scanGeneration = 0;
  private started = false;

  constructor(opts: AppChangeMonitorOptions) {
    this.baselinePath = path.join(opts.userDataDir, 'installed-apps-baseline.json');
    this.enabled = opts.enabled !== false;
    this.scanner = opts.scanner ?? (() => listInstalledApps({ forceRefresh: true }));
    this.watchDirs =
      opts.watchDirs ??
      [
        path.join(process.env.ProgramData || 'C:\\ProgramData', 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
        path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
      ].filter((d) => Boolean(d));
    this.onChange = opts.onChange;
    this.getPolicy = opts.getPolicy;
    this.now = opts.now ?? (() => Date.now());
    this.baseline = this.loadBaseline();
  }

  private loadBaseline(): BaselineRecord | null {
    try {
      if (!fs.existsSync(this.baselinePath)) return null;
      const raw = JSON.parse(fs.readFileSync(this.baselinePath, 'utf8')) as Partial<BaselineRecord>;
      if (!raw || !Array.isArray(raw.apps)) return null;
      return {
        version: BASELINE_VERSION,
        updatedAt: Number(raw.updatedAt) || 0,
        apps: raw.apps,
        pendingEvents: Array.isArray(raw.pendingEvents) ? raw.pendingEvents : [],
      };
    } catch {
      return null;
    }
  }

  private saveBaseline(record: BaselineRecord): void {
    this.baseline = record;
    try {
      fs.mkdirSync(path.dirname(this.baselinePath), { recursive: true });
      fs.writeFileSync(this.baselinePath, JSON.stringify(record, null, 2), 'utf8');
    } catch {
      // best-effort persistence
    }
  }

  public start(): void {
    if (this.started) return;
    this.started = true;
    if (!this.enabled) return;
    this.startWatchers();
    this.initialTimer = setTimeout(() => {
      this.initialTimer = null;
      void this.scanNow();
    }, INITIAL_SCAN_DELAY_MS);
    this.initialTimer.unref?.();

    this.pollTimer = setInterval(() => {
      void this.scanNow();
    }, POLL_INTERVAL_MS);
    this.pollTimer.unref?.();
  }

  public stop(): void {
    this.scanGeneration++;
    this.started = false;
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.recheckTimer) {
      clearTimeout(this.recheckTimer);
      this.recheckTimer = null;
    }
    for (const w of this.watchers) {
      try {
        w.close();
      } catch {
        // ignore
      }
    }
    this.watchers = [];
  }

  public setEnabled(enabled: boolean): void {
    const next = Boolean(enabled);
    if (this.enabled === next) return;
    this.enabled = next;
    if (!next) {
      const wasStarted = this.started;
      this.stop();
      this.started = wasStarted;
    } else if (this.started) {
      this.started = false;
      this.start();
    }
  }

  private startWatchers(): void {
    for (const dir of this.watchDirs) {
      try {
        if (!fs.existsSync(dir)) continue;
        const watcher = fs.watch(dir, { recursive: true }, () => {
          this.scheduleDebouncedScan();
        });
        watcher.on('error', () => {
          // ignore transient FS watch errors
        });
        this.watchers.push(watcher);
      } catch {
        // ignore unwatched directories
      }
    }
  }

  private scheduleDebouncedScan(): void {
    if (!this.enabled) return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.scanNow();
    }, FS_DEBOUNCE_MS);
    this.debounceTimer.unref?.();
  }

  public getPendingEvents(): AppChangeEvent[] {
    return [...(this.baseline?.pendingEvents ?? [])];
  }

  public dismissEvents(ids?: string[]): AppChangeEvent[] {
    if (!this.baseline) return [];
    const nextPending =
      !ids || ids.length === 0
        ? []
        : this.baseline.pendingEvents.filter((ev) => !ids.includes(ev.id));
    this.saveBaseline({
      ...this.baseline,
      pendingEvents: nextPending,
    });
    return [...nextPending];
  }

  /** Drops pending events the current policy already handles; returns the remaining list only when something changed. */
  public pruneResolved(policy: PolicyConfig | null | undefined): AppChangeEvent[] | null {
    if (!this.baseline || !policy) return null;
    const nextPending = unresolvedAppChanges(policy, this.baseline.pendingEvents);
    if (nextPending.length === this.baseline.pendingEvents.length) return null;
    this.saveBaseline({ ...this.baseline, pendingEvents: nextPending });
    return [...nextPending];
  }

  public async scanNow(opts?: { isRecheck?: boolean }): Promise<AppChangeEvent[]> {
    if (!this.enabled || this.scanning) return this.getPendingEvents();
    const generation = this.scanGeneration;
    this.scanning = true;
    try {
      const scanned = await this.scanner();
      if (!this.enabled || generation !== this.scanGeneration) return this.getPendingEvents();
      const installedOnly = (Array.isArray(scanned) ? scanned : []).filter(
        (a) => a && a.source === 'installed' && normalizeProcessName(a.process || ''),
      );
      const ts = this.now();

      // First run: establish silent baseline without firing notifications.
      if (!this.baseline) {
        if (installedOnly.length > 0) {
          this.saveBaseline({
            version: BASELINE_VERSION,
            updatedAt: ts,
            apps: installedOnly,
            pendingEvents: [],
          });
        }
        return [];
      }

      const diff = diffInstalledApps(this.baseline.apps, installedOnly, ts);
      if (diff.suspiciousDrop) {
        if (!opts?.isRecheck && !this.recheckTimer) {
          this.recheckTimer = setTimeout(() => {
            this.recheckTimer = null;
            void this.scanNow({ isRecheck: true });
          }, RECHECK_DELAY_MS);
          this.recheckTimer.unref?.();
        }
        return this.getPendingEvents();
      }

      const policy = this.getPolicy?.();
      const rawEvents = [...diff.installed, ...diff.uninstalled];
      const newEvents = unresolvedAppChanges(policy, rawEvents);
      const prevPending = this.baseline.pendingEvents;
      // Merge raw events so a covered reinstall still cancels its pending uninstall.
      const mergedPending =
        rawEvents.length > 0
          ? unresolvedAppChanges(policy, mergePendingAppChanges(prevPending, rawEvents))
          : prevPending;

      this.saveBaseline({
        version: BASELINE_VERSION,
        updatedAt: ts,
        apps: installedOnly,
        pendingEvents: mergedPending,
      });

      if (newEvents.length > 0 || mergedPending.length !== prevPending.length) {
        this.onChange?.(newEvents, mergedPending);
      }
      return [...mergedPending];
    } catch {
      return this.getPendingEvents();
    } finally {
      this.scanning = false;
    }
  }
}
