import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AppChangeMonitor,
  diffInstalledApps,
  mergePendingAppChanges,
  summarizeMatchedRules,
} from './appChangeMonitor';
import type { DetectedAppInfo } from './sharedTypes';
import { createEmptyPolicy } from '../src/engine/policy';

const tempDirs: string[] = [];
function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-appchg-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe('AppChangeMonitor & pure diff helpers', () => {
  it.each(['disable', 'restart', 'stop'])('discards a scan interrupted by %s', async (action) => {
    const apps: DetectedAppInfo[] = [{ process: 'steam', label: 'Steam', source: 'installed' }];
    const emitted: string[] = [];
    const monitor = new AppChangeMonitor({
      userDataDir: makeTempDir(),
      watchDirs: [],
      scanner: async () => apps,
      onChange: events => emitted.push(...events.map(event => event.process)),
    });
    await monitor.scanNow();
    apps.push({ process: 'discord', label: 'Discord', source: 'installed' });
    const pending = monitor.scanNow();
    if (action === 'stop') monitor.stop();
    else monitor.setEnabled(false);
    if (action === 'restart') monitor.setEnabled(true);
    expect(await pending).toEqual([]);
    expect(emitted).toEqual([]);
    monitor.setEnabled(true);
    await monitor.scanNow();
    expect(emitted).toEqual(['discord']);
  });

  it('detects installed/uninstalled apps, ignores system source, and protects against empty or sudden drops', () => {
    const prev: DetectedAppInfo[] = [
      { process: 'steam', label: 'Steam', source: 'installed' },
      { process: 'discord', label: 'Discord', source: 'installed' },
      { process: 'notepad', label: 'Notepad', source: 'system' },
    ];
    const next: DetectedAppInfo[] = [
      { process: 'steam', label: 'Steam', source: 'installed' },
      { process: 'notion', label: 'Notion', source: 'installed' },
      { process: 'calc', label: 'Calculator', source: 'system' },
    ];

    const diff = diffInstalledApps(prev, next, 1000);
    expect(diff.suspiciousDrop).toBe(false);
    expect(diff.installed.map((e) => e.process)).toEqual(['notion']);
    expect(diff.uninstalled.map((e) => e.process)).toEqual(['discord']);

    // Empty scan protection
    const emptyDiff = diffInstalledApps(prev, [], 2000);
    expect(emptyDiff.suspiciousDrop).toBe(true);
    expect(emptyDiff.uninstalled).toHaveLength(0);

    // >70% sudden drop protection when baseline >= 10
    const largePrev: DetectedAppInfo[] = Array.from({ length: 12 }, (_, i) => ({
      process: `app${i}`,
      label: `App ${i}`,
      source: 'installed',
    }));
    const tinyNext = largePrev.slice(0, 2);
    const dropDiff = diffInstalledApps(largePrev, tinyNext, 3000);
    expect(dropDiff.suspiciousDrop).toBe(true);
    expect(dropDiff.uninstalled).toHaveLength(0);
  });

  it('cancels opposite pending events and keeps newest first', () => {
    const first = mergePendingAppChanges([], [
      { id: '1', kind: 'installed', process: 'steam', label: 'Steam', source: 'installed', detectedAt: 100 },
      { id: '2', kind: 'uninstalled', process: 'vlc', label: 'VLC', source: 'installed', detectedAt: 200 },
    ]);
    expect(first.map((e) => e.process)).toEqual(['vlc', 'steam']);

    const afterCancel = mergePendingAppChanges(first, [
      { id: '3', kind: 'uninstalled', process: 'steam', label: 'Steam', source: 'installed', detectedAt: 300 },
    ]);
    expect(afterCancel.map((e) => e.process)).toEqual(['vlc']);
  });

  it('summarizes matched rules across allowed, patterns, and appGroups', () => {
    const policy = createEmptyPolicy('Test');
    policy.allowed = ['code'];
    policy.patterns = ['steam'];
    policy.appGroups = [
      {
        id: 'g1',
        label: '游戏',
        apps: ['genshin'],
        start: '19:00',
        end: '22:00',
        minutes: 30,
        usedMinutes: 0,
        color: '#2B5B53',
      },
    ];
    const summary = summarizeMatchedRules(policy, ['code', 'steam', 'genshin', 'unknown']);
    expect(summary).toEqual({
      code: ['常驻放行'],
      steam: ['受控拦截'],
      genshin: ['规则组「游戏」'],
    });
  });

  it('silently establishes baseline on first scan and emits persisted events on second scan', async () => {
    const dir = makeTempDir();
    let currentApps: DetectedAppInfo[] = [
      { process: 'steam', label: 'Steam', source: 'installed' },
      { process: 'code', label: 'VS Code', source: 'installed' },
    ];
    const emitted: string[] = [];
    const monitor = new AppChangeMonitor({
      userDataDir: dir,
      watchDirs: [],
      scanner: async () => currentApps,
      onChange: (newEvents) => {
        for (const ev of newEvents) emitted.push(`${ev.kind}:${ev.process}`);
      },
      now: () => 5000,
    });

    // First scan creates baseline silently
    const first = await monitor.scanNow();
    expect(first).toEqual([]);
    expect(emitted).toEqual([]);
    expect(fs.existsSync(path.join(dir, 'installed-apps-baseline.json'))).toBe(true);

    // Second scan detects install + uninstall
    currentApps = [
      { process: 'code', label: 'VS Code', source: 'installed' },
      { process: 'figma', label: 'Figma', source: 'installed' },
    ];
    const second = await monitor.scanNow();
    expect(emitted).toEqual(['installed:figma', 'uninstalled:steam']);
    expect(second.map((e) => `${e.kind}:${e.process}`).sort()).toEqual([
      'installed:figma',
      'uninstalled:steam',
    ]);

    // Dismiss one event and verify persistence
    const afterDismiss = monitor.dismissEvents([second.find((e) => e.process === 'figma')!.id]);
    expect(afterDismiss.map((e) => e.process)).toEqual(['steam']);
  });

  it('drops install events once the signed policy already covers the app', async () => {
    const dir = makeTempDir();
    const policy = createEmptyPolicy('Test');
    let currentApps: DetectedAppInfo[] = [{ process: 'code', label: 'VS Code', source: 'installed' }];
    const emitted: string[] = [];
    const monitor = new AppChangeMonitor({
      userDataDir: dir,
      watchDirs: [],
      scanner: async () => currentApps,
      getPolicy: () => policy,
      onChange: (newEvents) => emitted.push(...newEvents.map((ev) => ev.process)),
    });
    await monitor.scanNow();
    currentApps = [
      ...currentApps,
      { process: 'Cursor.exe', label: 'Grok Build', source: 'installed' },
      { process: 'steam', label: 'Steam', source: 'installed' },
    ];
    policy.patterns = ['steam'];
    const pending = await monitor.scanNow();
    expect(pending.map((e) => e.process)).toEqual(['cursor']);
    expect(emitted).toEqual(['cursor']);

    expect(monitor.pruneResolved(policy)).toBeNull();
    const signed = { ...policy, appGroups: [{ id: 'g', label: 'AGENTS', apps: ['cursor'], start: '19:00', end: '22:30', minutes: 75, usedMinutes: 0, color: '#C85A32' }] };
    expect(monitor.pruneResolved(signed)).toEqual([]);
    expect(new AppChangeMonitor({ userDataDir: dir, watchDirs: [] }).getPendingEvents()).toEqual([]);
  });

  it('keeps uninstall events even when the app is no longer referenced', () => {
    const dir = makeTempDir();
    fs.writeFileSync(path.join(dir, 'installed-apps-baseline.json'), JSON.stringify({
      version: 1, updatedAt: 1, apps: [],
      pendingEvents: [{ id: 'u', kind: 'uninstalled', process: 'vlc', label: 'VLC', source: 'installed', detectedAt: 1 }],
    }));
    const monitor = new AppChangeMonitor({ userDataDir: dir, watchDirs: [] });
    expect(monitor.pruneResolved(createEmptyPolicy('Test'))).toBeNull();
    expect(monitor.getPendingEvents().map((e) => e.process)).toEqual(['vlc']);
  });
});
