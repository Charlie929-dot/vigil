import dns from 'node:dns/promises';
import net from 'node:net';

export const DEFAULT_OUTAGE_THRESHOLD_MS = 30 * 60_000; // 30 minutes of online outage
export const DEFAULT_CRASH_BREAKER_COUNT = 3;
export const DEFAULT_CRASH_WINDOW_MS = 2 * 60_000; // 2 minutes

export interface OutageStatus {
  degraded: boolean;
  reason: 'none' | 'online_outage_30m' | 'local_crash_breaker';
  internetOnline: boolean;
  serviceHealthy: boolean;
  outageAccumulatedMs: number;
  thresholdMs: number;
  remainingMs: number;
  consecutiveLocalCrashes: number;
  canUninstallOrBypass: boolean;
}

export interface OutageProbeInput {
  onboardingDone: boolean;
  internetOnline: boolean;
  serviceHealthy: boolean;
  nowMonoMs?: number;
}

const DNS_PROBE_HOSTS = ['www.baidu.com', 'connectivitycheck.gstatic.com', 'dns.alidns.com'];
const TCP_PROBE_ENDPOINTS = [
  { host: '223.5.5.5', port: 53 },
  { host: '1.1.1.1', port: 53 },
];

export interface InternetProbeDeps {
  lookup?: (host: string) => Promise<unknown>;
  tcpProbe?: (host: string, port: number, timeoutMs: number) => Promise<boolean>;
}

function tcpConnectProbe(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const socket = net.connect({ host, port });
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(Math.max(100, timeoutMs), () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

function resolveWithin<T>(promise: Promise<T>, fallback: T, timeoutMs: number): Promise<T> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => done(fallback), Math.max(1, timeoutMs));
    timer.unref?.();
    promise.then(done, () => done(fallback));
  });
}

export async function probeInternetConnectivity(
  timeoutMs = 2500,
  deps: InternetProbeDeps = {},
): Promise<boolean> {
  const lookup = deps.lookup ?? ((host: string) => dns.lookup(host));
  const tcpProbe = deps.tcpProbe ?? tcpConnectProbe;
  const deadline = Date.now() + Math.max(100, timeoutMs);

  // 1) Fast DNS resolution check (no HTTP payload, zero tracking)
  const dnsOk = await resolveWithin(
    Promise.any(DNS_PROBE_HOSTS.map((h) => lookup(h))).then(() => true),
    false,
    deadline - Date.now(),
  );
  if (dnsOk) return true;

  // 2) Fallback: direct TCP reachability to public DNS endpoints when DNS itself fails/times out
  const remaining = deadline - Date.now();
  if (remaining <= 0) return false;
  return resolveWithin(
    Promise.any(
      TCP_PROBE_ENDPOINTS.map(({ host, port }) =>
        tcpProbe(host, port, remaining).then((ok) => {
          if (!ok) throw new Error('unreachable');
          return true;
        }),
      ),
    ).then(() => true).catch(() => false),
    false,
    remaining,
  );
}

/**
 * Automatic Service / Agent Outage Guard (strictly separate from manual 60s Emergency).
 *
 * Key invariants:
 * - Local machine offline (no internet): keeps local rules active and PAUSES outage accumulation
 *   so pulling the ethernet cable / disabling Wi-Fi cannot bypass protection or play offline games.
 * - Local machine ONLINE, yet VIGIL Server or Digital Parent Agent is unreachable for >= 30 min:
 *   automatically degrades enforcement and unlocks emergency exit / one-click clean uninstall.
 * - Auto-recovery: the moment server & agent become healthy again, outage accumulation resets to 0
 *   and full enforcement resumes automatically.
 * - Local crash circuit-breaker: if local core components (watcher / local server) crash >= 3 times
 *   within 2 minutes, immediately degrades so a broken local runtime never locks out the user.
 */
export class OutageGuard {
  private readonly thresholdMs: number;
  private readonly crashBreakerCount: number;
  private readonly crashWindowMs: number;

  private internetOnline = true;
  private serviceHealthy = true;
  private outageAccumulatedMs = 0;
  private lastTickMonoMs: number | null = null;
  private localCrashTimestamps: number[] = [];
  private circuitBroken = false;

  constructor(opts?: {
    thresholdMs?: number;
    crashBreakerCount?: number;
    crashWindowMs?: number;
  }) {
    this.thresholdMs = Math.max(10_000, opts?.thresholdMs ?? DEFAULT_OUTAGE_THRESHOLD_MS);
    this.crashBreakerCount = Math.max(2, opts?.crashBreakerCount ?? DEFAULT_CRASH_BREAKER_COUNT);
    this.crashWindowMs = Math.max(10_000, opts?.crashWindowMs ?? DEFAULT_CRASH_WINDOW_MS);
  }

  private nowMonoMs(): number {
    return Number(process.hrtime.bigint() / 1_000_000n);
  }

  public recordLocalCrash(nowMonoMs = this.nowMonoMs()): OutageStatus {
    const cutoff = nowMonoMs - this.crashWindowMs;
    this.localCrashTimestamps = this.localCrashTimestamps.filter((t) => t >= cutoff);
    this.localCrashTimestamps.push(nowMonoMs);
    if (this.localCrashTimestamps.length >= this.crashBreakerCount) {
      this.circuitBroken = true;
    }
    return this.getStatus();
  }

  public recordLocalRecovered(): OutageStatus {
    this.localCrashTimestamps = [];
    this.circuitBroken = false;
    return this.getStatus();
  }

  public update(input: OutageProbeInput): OutageStatus {
    const nowMono = input.nowMonoMs ?? this.nowMonoMs();
    const prevMono = this.lastTickMonoMs;
    this.lastTickMonoMs = nowMono;

    this.internetOnline = Boolean(input.internetOnline);
    this.serviceHealthy = Boolean(input.serviceHealthy);

    if (!input.onboardingDone) {
      this.outageAccumulatedMs = 0;
      this.circuitBroken = false;
      this.localCrashTimestamps = [];
      return this.getStatus();
    }

    if (this.serviceHealthy) {
      // Auto-recover immediately once server & agent are healthy again!
      this.outageAccumulatedMs = 0;
      return this.getStatus();
    }

    // Only accumulate outage duration when the local machine HAS internet access.
    // Offline (no internet) pauses accumulation without resetting or degrading.
    if (this.internetOnline && prevMono !== null && nowMono > prevMono) {
      const deltaMs = Math.min(nowMono - prevMono, 120_000); // clamp suspend/sleep jumps
      this.outageAccumulatedMs = Math.min(this.thresholdMs, this.outageAccumulatedMs + deltaMs);
    }

    return this.getStatus();
  }

  public getStatus(): OutageStatus {
    const onlineOutageDegraded = !this.serviceHealthy && this.outageAccumulatedMs >= this.thresholdMs;
    const degraded = this.circuitBroken || onlineOutageDegraded;
    const reason: OutageStatus['reason'] = this.circuitBroken
      ? 'local_crash_breaker'
      : onlineOutageDegraded
        ? 'online_outage_30m'
        : 'none';
    return {
      degraded,
      reason,
      internetOnline: this.internetOnline,
      serviceHealthy: this.serviceHealthy,
      outageAccumulatedMs: this.outageAccumulatedMs,
      thresholdMs: this.thresholdMs,
      remainingMs: Math.max(0, this.thresholdMs - this.outageAccumulatedMs),
      consecutiveLocalCrashes: this.localCrashTimestamps.length,
      canUninstallOrBypass: degraded,
    };
  }
}

export const DEFAULT_EXT_DISCONNECT_THRESHOLD_MS = 60_000; // 60s of browser usage without extension
export const DEFAULT_EXT_ALERT_COOLDOWN_MS = 15 * 60_000; // 15 min between repeated alerts

/**
 * Detects when a recognized browser is actively used in the foreground while the
 * VIGIL browser extension is disconnected (e.g. disabled or uninstalled), and fires
 * a throttled security alert to the Digital Parent.
 */
export class ExtensionDisconnectMonitor {
  private readonly thresholdMs: number;
  private readonly cooldownMs: number;
  private disconnectedAccumulatedMs = 0;
  private lastTickMonoMs: number | null = null;
  private lastAlertMonoMs: number | null = null;

  constructor(opts?: { thresholdMs?: number; cooldownMs?: number }) {
    this.thresholdMs = Math.max(5_000, opts?.thresholdMs ?? DEFAULT_EXT_DISCONNECT_THRESHOLD_MS);
    this.cooldownMs = Math.max(10_000, opts?.cooldownMs ?? DEFAULT_EXT_ALERT_COOLDOWN_MS);
  }

  public tick(input: {
    onboardingDone: boolean;
    browserForeground: boolean;
    browserName?: string;
    extensionConnected: boolean;
    nowMonoMs?: number;
  }): { shouldAlert: boolean; browserName: string; disconnectedSeconds: number } {
    const nowMono = input.nowMonoMs ?? Number(process.hrtime.bigint() / 1_000_000n);
    const prevMono = this.lastTickMonoMs;
    this.lastTickMonoMs = nowMono;

    if (!input.onboardingDone || input.extensionConnected) {
      this.disconnectedAccumulatedMs = 0;
      return { shouldAlert: false, browserName: input.browserName || '', disconnectedSeconds: 0 };
    }

    if (input.browserForeground && prevMono !== null && nowMono > prevMono) {
      const deltaMs = Math.min(nowMono - prevMono, 15_000);
      this.disconnectedAccumulatedMs += deltaMs;
    }

    const disconnectedSeconds = Math.floor(this.disconnectedAccumulatedMs / 1000);
    if (this.disconnectedAccumulatedMs >= this.thresholdMs) {
      const cooldownOk =
        this.lastAlertMonoMs === null || nowMono - this.lastAlertMonoMs >= this.cooldownMs;
      if (cooldownOk) {
        this.lastAlertMonoMs = nowMono;
        return {
          shouldAlert: true,
          browserName: input.browserName || 'browser',
          disconnectedSeconds,
        };
      }
    }

    return { shouldAlert: false, browserName: input.browserName || '', disconnectedSeconds };
  }
}
