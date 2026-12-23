import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { getTrayQuitPolicy } from './enforcer';
import {
  DEFAULT_OUTAGE_THRESHOLD_MS,
  ExtensionDisconnectMonitor,
  OutageGuard,
  probeInternetConnectivity,
} from './outageGuard';

describe('OutageGuard (30m online-only auto-degrade, auto-recovery, and crash breaker)', () => {
  it('pauses outage accumulation while offline (no internet) so pulling the cable never bypasses protection', () => {
    const guard = new OutageGuard({ thresholdMs: DEFAULT_OUTAGE_THRESHOLD_MS });
    let t = 1_000_000;
    guard.update({ onboardingDone: true, internetOnline: false, serviceHealthy: false, nowMonoMs: t });

    // Simulate 2 hours completely offline (120 steps of 60s)
    for (let i = 0; i < 120; i++) {
      t += 60_000;
      const st = guard.update({
        onboardingDone: true,
        internetOnline: false,
        serviceHealthy: false,
        nowMonoMs: t,
      });
      expect(st.degraded).toBe(false);
      expect(st.outageAccumulatedMs).toBe(0);
    }
  });

  it('auto-degrades after 30 minutes of online service/agent outage and auto-recovers immediately when healthy', () => {
    const guard = new OutageGuard({ thresholdMs: 30 * 60_000 });
    let t = 10_000;
    guard.update({ onboardingDone: true, internetOnline: true, serviceHealthy: false, nowMonoMs: t });

    // 29 minutes online & unhealthy -> still enforcing
    for (let i = 0; i < 29; i++) {
      t += 60_000;
      const st = guard.update({
        onboardingDone: true,
        internetOnline: true,
        serviceHealthy: false,
        nowMonoMs: t,
      });
      expect(st.degraded).toBe(false);
    }

    // 30th minute -> auto-degrades
    t += 60_000;
    const degraded = guard.update({
      onboardingDone: true,
      internetOnline: true,
      serviceHealthy: false,
      nowMonoMs: t,
    });
    expect(degraded.degraded).toBe(true);
    expect(degraded.reason).toBe('online_outage_30m');
    expect(degraded.canUninstallOrBypass).toBe(true);

    // Service/agent recovers -> immediately restores full enforcement
    t += 15_000;
    const recovered = guard.update({
      onboardingDone: true,
      internetOnline: true,
      serviceHealthy: true,
      nowMonoMs: t,
    });
    expect(recovered.degraded).toBe(false);
    expect(recovered.reason).toBe('none');
    expect(recovered.outageAccumulatedMs).toBe(0);
  });

  it('trips local crash circuit-breaker on 3 consecutive crashes within 2 minutes and resets on recovery', () => {
    const guard = new OutageGuard();
    expect(guard.recordLocalCrash(10_000).degraded).toBe(false);
    expect(guard.recordLocalCrash(40_000).degraded).toBe(false);
    const tripped = guard.recordLocalCrash(70_000);
    expect(tripped.degraded).toBe(true);
    expect(tripped.reason).toBe('local_crash_breaker');
    expect(tripped.canUninstallOrBypass).toBe(true);

    const cleared = guard.recordLocalRecovered();
    expect(cleared.degraded).toBe(false);
    expect(cleared.reason).toBe('none');
  });

  it('unlocks tray quit & clean uninstall in getTrayQuitPolicy when outageDegraded is true', () => {
    const { publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const snap: any = {
      onboardingDone: true,
      agentName: '数字家长',
      serverPublicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      policy: { agentName: '数字家长', curfew: { enabled: false } },
      emergency: { phase: 'idle', releaseEndsAt: 0, waitEndsAt: 0 },
    };
    const policy = getTrayQuitPolicy(snap, Date.now(), { outageDegraded: true });
    expect(policy).toMatchObject({
      allowImmediateQuit: false,
      requireSignature: false,
      outageDegraded: true,
      reason: 'service_outage_degraded',
    });
  });

  it('allows immediate tray quit in self-discipline mode when assistant contact is unverified', () => {
    const snap: any = {
      onboardingDone: true,
      agentName: '数字家长',
      policy: { agentName: '数字家长', curfew: { enabled: true, weekdayStart: '00:00', weekendStart: '00:00', end: '23:59' } },
      emergency: { phase: 'idle', releaseEndsAt: 0, waitEndsAt: 0 },
    };
    const policy = getTrayQuitPolicy(snap, Date.now(), { assistantUnavailable: true, shieldActive: true });
    expect(policy).toMatchObject({
      allowImmediateQuit: true,
      requireSignature: false,
      requireConfirm: false,
      notifyParentOnQuit: false,
      shieldActive: false,
      reason: 'assistant_unavailable',
    });
    expect(policy.headline).toContain('仅自律模式');
  });
});

describe('probeInternetConnectivity DNS-first with direct TCP fallback', () => {
  it('returns true immediately when DNS resolves without running TCP fallback', async () => {
    let tcpCalls = 0;
    const ok = await probeInternetConnectivity(2000, {
      lookup: async () => ({ address: '127.0.0.1' }),
      tcpProbe: async () => {
        tcpCalls++;
        return false;
      },
    });
    expect(ok).toBe(true);
    expect(tcpCalls).toBe(0);
  });

  it('falls back to direct TCP endpoints when all DNS lookups fail', async () => {
    const probed: Array<{ host: string; port: number; timeoutMs: number }> = [];
    const ok = await probeInternetConnectivity(2000, {
      lookup: async () => {
        throw new Error('dns unavailable');
      },
      tcpProbe: async (host, port, timeoutMs) => {
        probed.push({ host, port, timeoutMs });
        return host === '1.1.1.1' && port === 53;
      },
    });
    expect(ok).toBe(true);
    expect(probed.map((item) => item.host).sort()).toEqual(['1.1.1.1', '223.5.5.5']);
    expect(probed.every((item) => item.port === 53 && item.timeoutMs > 0 && item.timeoutMs <= 2000)).toBe(true);
  });

  it('returns false when both DNS and direct TCP probes fail', async () => {
    const ok = await probeInternetConnectivity(500, {
      lookup: async () => {
        throw new Error('dns unavailable');
      },
      tcpProbe: async () => false,
    });
    expect(ok).toBe(false);
  });
});

describe('ExtensionDisconnectMonitor (60s browser-active disconnect alert with 15m cooldown)', () => {
  it('alerts once after 60s of foreground browser usage without extension, respects cooldown, and resets on reconnect', () => {
    const mon = new ExtensionDisconnectMonitor({ thresholdMs: 60_000, cooldownMs: 15 * 60_000 });
    let t = 5_000;

    // Initial tick
    expect(
      mon.tick({ onboardingDone: true, browserForeground: true, browserName: 'chrome', extensionConnected: false, nowMonoMs: t })
        .shouldAlert,
    ).toBe(false);

    // 45s elapsed -> not yet
    for (let i = 0; i < 3; i++) {
      t += 15_000;
      expect(
        mon.tick({ onboardingDone: true, browserForeground: true, browserName: 'chrome', extensionConnected: false, nowMonoMs: t })
          .shouldAlert,
      ).toBe(false);
    }

    // 60s elapsed -> alerts!
    t += 15_000;
    const hit = mon.tick({
      onboardingDone: true,
      browserForeground: true,
      browserName: 'chrome',
      extensionConnected: false,
      nowMonoMs: t,
    });
    expect(hit.shouldAlert).toBe(true);
    expect(hit.browserName).toBe('chrome');
    expect(hit.disconnectedSeconds).toBe(60);

    // Subsequent tick inside cooldown -> suppressed
    t += 15_000;
    expect(
      mon.tick({ onboardingDone: true, browserForeground: true, browserName: 'chrome', extensionConnected: false, nowMonoMs: t })
        .shouldAlert,
    ).toBe(false);

    // Extension reconnects -> resets accumulated time
    t += 15_000;
    expect(
      mon.tick({ onboardingDone: true, browserForeground: true, browserName: 'chrome', extensionConnected: true, nowMonoMs: t })
        .disconnectedSeconds,
    ).toBe(0);
  });
});
