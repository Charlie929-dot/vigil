import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { formatAppLabel, normalizeProcessName } from '../../engine/policy';
import type { DetectedAppInfo, DetectedAppSource, VisibleWindowInfo } from '../../types';
import { isProtectedRestrictedApp, QUICK_PICK_EXCLUDED_PROCS } from './rulesModel';
import type { AppFilterTab, DetectedAppEntry } from './rulesModel';

export interface UseDetectedAppsOptions {
  active: boolean;
  appChangesVersion?: number;
  onListWindows?: () => Promise<VisibleWindowInfo[]>;
  onListInstalledApps?: (forceRefresh?: boolean) => Promise<DetectedAppInfo[]>;
}

export function useDetectedApps(options: UseDetectedAppsOptions) {
  const { active, appChangesVersion, onListWindows, onListInstalledApps } = options;

  const [detectedApps, setDetectedApps] = useState<DetectedAppEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [filterTab, setFilterTab] = useState<AppFilterTab>('all');
  const [search, setSearch] = useState('');

  const refresh = useCallback(
    async (forceRefresh = false) => {
      if (!onListWindows && !onListInstalledApps) {
        setDetectedApps([]);
        setLoadedOnce(true);
        return;
      }
      setLoading(true);
      try {
        const [winList, instList] = await Promise.all([
          onListWindows ? onListWindows().catch(() => []) : Promise.resolve([]),
          onListInstalledApps ? onListInstalledApps(forceRefresh).catch(() => []) : Promise.resolve([]),
        ]);
        const map = new Map<string, DetectedAppEntry>();

        for (const item of instList) {
          const proc = normalizeProcessName(item.process);
          if (!proc || QUICK_PICK_EXCLUDED_PROCS.has(proc)) continue;
          const prot = isProtectedRestrictedApp(proc);
          const itemSources: DetectedAppSource[] = item.sources?.length ? [...item.sources] : [item.source];
          const existing = map.get(proc);
          if (!existing) {
            const friendly = item.label && item.label.trim() ? item.label.trim() : formatAppLabel(proc);
            map.set(proc, {
              process: proc,
              label: friendly,
              title: item.title || '',
              path: item.path,
              source: item.source,
              sources: itemSources,
              protectedApp: prot.protectedApp,
              protectionReason: prot.reason,
            });
          } else {
            const mergedSources = new Set<DetectedAppSource>([...existing.sources, ...itemSources]);
            existing.sources = Array.from(mergedSources);
            if (!existing.path && item.path) existing.path = item.path;
          }
        }

        for (const w of winList) {
          const proc = normalizeProcessName(w.process);
          if (!proc || QUICK_PICK_EXCLUDED_PROCS.has(proc)) continue;
          const existing = map.get(proc);
          if (!existing) {
            const prot = isProtectedRestrictedApp(proc);
            map.set(proc, {
              process: proc,
              label: formatAppLabel(proc),
              title: w.title || '',
              source: 'running',
              sources: ['running'],
              protectedApp: prot.protectedApp,
              protectionReason: prot.reason,
            });
          } else {
            if (!existing.sources.includes('running')) {
              existing.sources = ['running', ...existing.sources];
            }
            existing.source = 'running';
            if (w.title) existing.title = w.title;
          }
        }

        const prio = (s: DetectedAppSource) => (s === 'running' ? 0 : s === 'installed' ? 1 : 2);
        const entries = Array.from(map.values()).sort((a, b) => {
          const diff = prio(a.source) - prio(b.source);
          if (diff !== 0) return diff;
          return a.label.localeCompare(b.label, 'zh-CN');
        });
        setDetectedApps(entries);
      } catch {
        setDetectedApps([]);
      } finally {
        setLoading(false);
        setLoadedOnce(true);
      }
    },
    [onListWindows, onListInstalledApps],
  );

  useEffect(() => {
    if (!active || (!onListWindows && !onListInstalledApps)) return;
    void refresh(false);
  }, [active, onListWindows, onListInstalledApps, refresh]);

  useEffect(() => {
    if (!appChangesVersion || !active || (!onListWindows && !onListInstalledApps)) return;
    void refresh(true);
  }, [appChangesVersion, active, onListWindows, onListInstalledApps, refresh]);

  const counts = useMemo(() => {
    let running = 0;
    let installed = 0;
    let system = 0;
    for (const a of detectedApps) {
      if (a.sources.includes('running')) running++;
      if (a.sources.includes('installed')) installed++;
      if (a.sources.includes('system')) system++;
    }
    return { all: detectedApps.length, running, installed, system };
  }, [detectedApps]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return detectedApps.filter((entry) => {
      if (filterTab !== 'all' && !entry.sources.includes(filterTab)) return false;
      if (!q) return true;
      return (
        entry.label.toLowerCase().includes(q) ||
        entry.process.toLowerCase().includes(q) ||
        (entry.title && entry.title.toLowerCase().includes(q))
      );
    });
  }, [detectedApps, filterTab, search]);

  const filteredRef = useRef<DetectedAppEntry[]>(filtered);
  filteredRef.current = filtered;

  return {
    items: detectedApps,
    loading,
    loadedOnce,
    filterTab,
    setFilterTab,
    search,
    setSearch,
    counts,
    filtered,
    filteredRef,
    refresh,
  };
}

export type DetectedAppsController = ReturnType<typeof useDetectedApps>;
