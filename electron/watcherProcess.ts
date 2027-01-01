import { spawn, type ChildProcessByStdio } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { app } from 'electron';
import type { Layer } from './backgroundShield';
import { DEFAULT_CRASH_BREAKER_COUNT, DEFAULT_CRASH_WINDOW_MS } from './outageGuard';
import type { ForegroundWindowInfo, VisibleWindowInfo } from './sharedTypes';

export interface WatcherProcessCallbacks {
  nowMonoMs: () => number;
  onForeground: (fg: ForegroundWindowInfo) => void;
  onLayout: (layers: Layer[], atMonoMs: number) => void;
  onDown: () => void;
  onStateChange: () => void;
  onCrash: () => void;
  onRecovered: () => void;
}

/**
 * Supervises the native VigilWinWatcher.exe child process, parses validated JSON lines,
 * manages crash-breaker respawns, window-list RPCs, and background mask commands.
 */
export class WatcherProcess {
  public static readonly SAMPLE_TIMEOUT_MS = 3500;

  private readonly cb: WatcherProcessCallbacks;
  private watcher: ChildProcessByStdio<Writable, Readable, null> | null = null;
  private watcherRl: readline.Interface | null = null;
  private watcherGeneration = 0;
  private respawnTimer: NodeJS.Timeout | null = null;
  private watcherFailures = 0;
  private healthySince: number | null = null;
  public lastSampleMs = 0;
  private pendingWindowsResolvers: Array<(list: VisibleWindowInfo[]) => void> = [];

  public ready = false;
  public layers: Layer[] = [];
  public layoutAt = 0;

  constructor(cb: WatcherProcessCallbacks) {
    this.cb = cb;
  }

  public getExePath(): string {
    if (app.isPackaged) {
      return path.join(process.resourcesPath, 'dist-native', 'VigilWinWatcher.exe');
    }
    return path.join(app.getAppPath(), 'dist-native', 'VigilWinWatcher.exe');
  }

  public hasBinary(): boolean {
    try {
      return fs.existsSync(this.getExePath());
    } catch {
      return false;
    }
  }

  private resolvePendingWindows(list: VisibleWindowInfo[]): void {
    if (this.pendingWindowsResolvers.length === 0) return;
    const resolvers = this.pendingWindowsResolvers.splice(0);
    for (const r of resolvers) {
      try {
        r(list);
      } catch {
        // ignore
      }
    }
  }

  public cleanupHandles(): void {
    this.ready = false;
    this.healthySince = null;
    this.layers = [];
    this.layoutAt = 0;
    if (this.watcherRl) {
      try {
        this.watcherRl.close();
      } catch {
        // ignore
      }
      this.watcherRl = null;
    }
    if (this.watcher) {
      const child = this.watcher;
      this.watcher = null;
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
      if (!child.killed) {
        try {
          child.kill();
        } catch {
          // ignore
        }
      }
    }
    this.resolvePendingWindows([]);
  }

  public start(): void {
    this.watcherFailures = 0;
    this.spawnWatcher();
  }

  public restart(): boolean {
    this.watcherGeneration += 1;
    if (this.respawnTimer) {
      clearTimeout(this.respawnTimer);
      this.respawnTimer = null;
    }
    this.cleanupHandles();
    this.watcherFailures = 0;
    this.spawnWatcher();
    this.cb.onStateChange();
    return this.ready;
  }

  public stop(): void {
    this.watcherGeneration += 1;
    if (this.respawnTimer) {
      clearTimeout(this.respawnTimer);
      this.respawnTimer = null;
    }
    this.cleanupHandles();
  }

  public isSampleStale(nowMonoMs: number): boolean {
    return nowMonoMs - this.lastSampleMs > WatcherProcess.SAMPLE_TIMEOUT_MS;
  }

  public markStaleIfTimedOut(nowMonoMs: number): boolean {
    if (!this.isSampleStale(nowMonoMs)) return false;
    if (this.ready) {
      this.ready = false;
      this.cb.onStateChange();
    }
    return true;
  }

  private spawnWatcher(): void {
    const exe = this.getExePath();
    if (!fs.existsSync(exe)) {
      this.ready = false;
      this.cb.onStateChange();
      return;
    }

    const gen = ++this.watcherGeneration;
    let exited = false;
    const child = spawn(exe, [], {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    this.watcher = child;
    this.ready = false;

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.watcherRl = rl;

    const handleDown = () => {
      if (exited || gen !== this.watcherGeneration) return;
      exited = true;
      try {
        rl.close();
      } catch {
        // ignore
      }
      if (this.watcherRl === rl) this.watcherRl = null;
      if (this.watcher === child) this.watcher = null;
      this.resolvePendingWindows([]);
      this.ready = false;
      this.layers = [];
      this.layoutAt = 0;
      if (!app.isQuitting) {
        this.cb.onCrash();
      }
      this.cb.onDown();
      this.cb.onStateChange();
      // A short-lived process can emit a valid sample before crashing.
      if (!app.isQuitting && gen === this.watcherGeneration &&
          ++this.watcherFailures < DEFAULT_CRASH_BREAKER_COUNT) {
        this.respawnTimer = setTimeout(() => {
          this.respawnTimer = null;
          if (!app.isQuitting && gen === this.watcherGeneration) this.spawnWatcher();
        }, 2500);
      }
    };

    rl.on('line', (line) => {
      if (exited || gen !== this.watcherGeneration) return;
      try {
        const msg = JSON.parse(line);
        if (msg.type === 'foreground') {
          if (!Number.isSafeInteger(msg.hwnd) || !Number.isSafeInteger(msg.pid) ||
              typeof msg.process !== 'string' || typeof msg.title !== 'string' ||
              typeof msg.minimized !== 'boolean' || !(msg.host === null || typeof msg.host === 'string') ||
              ![msg.rect?.x, msg.rect?.y, msg.rect?.width, msg.rect?.height].every(Number.isFinite)) return;
          const now = this.cb.nowMonoMs();
          if (!this.ready || now - this.lastSampleMs > WatcherProcess.SAMPLE_TIMEOUT_MS) this.healthySince = now;
          this.lastSampleMs = now;
          if (this.healthySince !== null && now - this.healthySince >= DEFAULT_CRASH_WINDOW_MS) {
            this.watcherFailures = 0;
            this.healthySince = null;
          }
          const becameReady = !this.ready;
          if (becameReady) {
            this.ready = true;
            this.cb.onRecovered();
          }
          this.cb.onForeground(msg as ForegroundWindowInfo);
          if (becameReady) {
            this.cb.onStateChange();
          }
        } else if (msg.type === 'layout' && Array.isArray(msg.windows)) {
          this.layers = msg.windows.slice(0, 128);
          this.layoutAt = this.cb.nowMonoMs();
          this.cb.onLayout(this.layers, this.layoutAt);
        } else if (msg.type === 'windows') {
          this.resolvePendingWindows((msg.windows || []) as VisibleWindowInfo[]);
        }
      } catch {
        // ignore malformed lines
      }
    });

    child.on('error', () => {
      try {
        if (!child.killed) child.kill();
      } catch {
        // ignore
      }
      handleDown();
    });
    child.stdin.on('error', () => { /* closed watcher pipe */ });
    child.on('close', handleDown);
  }

  public sendCommand(obj: unknown): boolean {
    if (!this.watcher || this.watcher.killed || !this.watcher.stdin.writable) return false;
    try {
      this.watcher.stdin.write(`${JSON.stringify(obj)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  public async listVisibleWindows(): Promise<VisibleWindowInfo[]> {
    if (!this.watcher || !this.ready) return [];
    return new Promise((resolve) => {
      const resolver = (list: VisibleWindowInfo[]) => {
        clearTimeout(timer);
        resolve(list);
      };
      const timer = setTimeout(() => {
        const idx = this.pendingWindowsResolvers.indexOf(resolver);
        if (idx >= 0) this.pendingWindowsResolvers.splice(idx, 1);
        resolve([]);
      }, 1500);
      const shouldSend = this.pendingWindowsResolvers.length === 0;
      this.pendingWindowsResolvers.push(resolver);
      if (shouldSend) {
        this.sendCommand({ cmd: 'list_windows' });
      }
    });
  }
}
