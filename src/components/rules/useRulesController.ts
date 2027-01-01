import { inThemeTools } from '../themeTools';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Clock, Globe, Layers } from 'lucide-react';
import { ruleChanges, rulePatch } from '../../engine/ruleChanges';
import { ruleSignPrompt } from '../RuleInbox';
import {
  formatAppLabel,
  isCurfewActiveAt,
  isValidDomainHost,
  normalizeProcessName,
  parseClockMinutes,
  PROTECTED_SYSTEM_PROCS,
  RECOGNIZED_BROWSERS,
} from '../../engine/policy';
import { normalizeDomainInput } from '../../engine/setupGuides';
import type { AppGroup, DetectedAppSource, PolicyConfig } from '../../types';
import {
  addAppToPolicyTarget,
  addDomainsToPolicy,
  computeSegments,
  getDirtyCategories,
  GROUP_COLOR_PALETTE,
  insertInOrder,
  isProtectedRestrictedApp,
  isSameTarget,
  isTargetInvalidForApp,
  normalizeMinutesInput,
  parseDomainBatch,
  parseDropZoneElement,
  QUICK_PICK_EXCLUDED_PROCS,
} from './rulesModel';
import { dropLift, liftChip, markLiftInvalid, moveLift, type DragLift } from './dragLift';
import type {
  ActiveDragState,
  AppContextMenuState,
  AppFilterTab,
  DetectedAppEntry,
  DragOrigin,
  DropTarget,
  RulesViewProps,
} from './rulesModel';

export function useRulesController(props: RulesViewProps) {
  const {
    config: live,
    remoteReadOnly,
    localGuardian,
    runtime,
    policyDigest,
    nowMs,
    onListWindows,
    onListInstalledApps,
    onUpdateConfig: sign,
    ruleDesk,
    onSubscribeVisitedHost,
    onSubscribeVisitedApp,
    requestedCategory,
    externalDraft,
    onExternalDraftConsumed,
    appChangesVersion,
    onModalOpenChange,
    onCopyText,
  } = props;

const nowDate = new Date(nowMs ?? Date.now());
  const realMinute = nowDate.getHours() * 60 + nowDate.getMinutes();
  const realDow = nowDate.getDay();

  const [category, setCategory] = useState(0);
  const [panelDir, setPanelDir] = useState<1 | -1>(1);
  const [showSimulator, setShowSimulator] = useState(false);
  const [simMinute, setSimMinute] = useState(realMinute);
  const [simDow, setSimDow] = useState(realDow);
  const [showAdvancedDomains, setShowAdvancedDomains] = useState(false);
  const [newAllowDomain, setNewAllowDomain] = useState('');
  const [newAssistantDomain, setNewAssistantDomain] = useState('');
  const [newBlockDomain, setNewBlockDomain] = useState('');
  const [recordingDomainTarget, setRecordingDomainTarget] = useState<'allowed' | 'assistant' | 'blocked' | null>(null);
  const [recordedDomains, setRecordedDomains] = useState<string[]>([]);
  const [recordingAppTarget, setRecordingAppTarget] = useState<
    { kind: 'allowed' } | { kind: 'patterns' } | { kind: 'group'; groupId: string } | null
  >(null);
  const [recordedApps, setRecordedApps] = useState<string[]>([]);

  // Editable app lists (local mode)
  const [newAllowedApp, setNewAllowedApp] = useState('');
  const [newPatternApp, setNewPatternApp] = useState('');
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [editSession, setEditSession] = useState<{ groupId: string; prevConfig: PolicyConfig } | null>(null);
  const [newGroupMemberApp, setNewGroupMemberApp] = useState('');

  // Always-visible detected apps state (hybrid: running windows + installed + system apps)
  const [detectedApps, setDetectedApps] = useState<DetectedAppEntry[]>([]);
  const [detectLoading, setDetectLoading] = useState(false);
  const [detectLoadedOnce, setDetectLoadedOnce] = useState(false);
  const [appFilterTab, setAppFilterTab] = useState<AppFilterTab>('all');
  const [appSearch, setAppSearch] = useState('');

  // New group modal form
  const [showNewGroupForm, setShowNewGroupForm] = useState(false);
  const [newGroupLabel, setNewGroupLabel] = useState('');
  const [newGroupApps, setNewGroupApps] = useState('');
  const [newGroupStart, setNewGroupStart] = useState('19:00');
  const [newGroupEnd, setNewGroupEnd] = useState('22:00');
  const [newGroupMinutes, setNewGroupMinutes] = useState('30');
  const [newGroupColor, setNewGroupColor] = useState<string>(GROUP_COLOR_PALETTE[0]);
  const [justCreatedGroupId, setJustCreatedGroupId] = useState<string | null>(null);
  const [appPoolCollapsed, setAppPoolCollapsed] = useState(false);

  const isRemoteManaged =
    runtime.authorityMode === 'external_pa' ||
    remoteReadOnly === true;
  const newGroupModalOpen = !isRemoteManaged && showNewGroupForm;
  useEffect(() => {
    onModalOpenChange?.(newGroupModalOpen);
  }, [newGroupModalOpen, onModalOpenChange]);
  useEffect(() => () => onModalOpenChange?.(false), [onModalOpenChange]);
  const [draft, setDraftState] = useState<{ digest?: string; base: PolicyConfig; steps: PolicyConfig[] }>();
  const draftRef = useRef(draft);
  const [review, setReview] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const pageRoot = useRef<HTMLDivElement>(null);
  const [chosenPeer, selectPeer] = useState('');
  const collaborators = ruleDesk?.data?.rulePartners ?? ruleDesk?.peers?.active.filter(p => p.rules) ?? [];
  const signer = collaborators.find(p => p.id === chosenPeer) ?? (collaborators.length === 1 ? collaborators[0] : undefined);
  const waiting = ruleDesk?.data?.ruleProposals?.some(p =>
    p.status === 'pending' && p.from === 'device' && p.peerId === signer?.id);
  const [signed, setSigned] = useState(false);
  const [autoCopiedProposal, setAutoCopiedProposal] = useState('');
  const [invalid, setInvalid] = useState<{ field: string; message: string }>();
  const [dragState, setDragState] = useState<ActiveDragState | null>(null);
  const [dragNotice, setDragNotice] = useState('');
  const [selectedApps, setSelectedApps] = useState<Set<string>>(() => new Set());
  const [brushMode, setBrushMode] = useState(false);
  const [brushingActive, setBrushingActive] = useState(false);
  const [contextMenu, setContextMenu] = useState<AppContextMenuState | null>(null);

  const reject = (field: string, message: string) => setInvalid({ field, message });
  

  useEffect(() => {
    if (!signed) return;
    const timer = window.setTimeout(() => setSigned(false), 3200);
    return () => window.clearTimeout(timer);
  }, [signed]);

  useEffect(() => {
    if (!dragNotice) return;
    const timer = window.setTimeout(() => setDragNotice(''), 2800);
    return () => window.clearTimeout(timer);
  }, [dragNotice]);

  const stale = draft && (draft.digest !== policyDigest || isRemoteManaged);
  const config = !stale && draft ? draft.steps[draft.steps.length - 1] : live;
  const changes = draft && !stale ? ruleChanges(draft.base, config) : [];
  const dirtyCategories: [boolean, boolean, boolean] =
    draft && !stale ? getDirtyCategories(draft.base, config) : [false, false, false];
  const canSign = Boolean(runtime.signatureValid && policyDigest && !stale && !saving && changes.length);

  // Refs for fresh state inside window pointer drag listeners
  const configRef = useRef(config);
  configRef.current = config;
  const syncDraft = useCallback(
    (next: typeof draft) => {
      draftRef.current = next;
      const nextStale = Boolean(next && (next.digest !== policyDigest || isRemoteManaged));
      configRef.current = !nextStale && next ? next.steps[next.steps.length - 1] : live;
      setDraftState(next);
    },
    [isRemoteManaged, live, policyDigest],
  );
  const isRemoteRef = useRef(isRemoteManaged);
  isRemoteRef.current = isRemoteManaged;
  const liftRef = useRef<DragLift | null>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const lastSelectedRef = useRef<string | null>(null);
  const selectedAppsRef = useRef(selectedApps);
  selectedAppsRef.current = selectedApps;
  const brushModeRef = useRef(brushMode);
  brushModeRef.current = brushMode;
  const filteredAppsRef = useRef<DetectedAppEntry[]>([]);
  const pendingBrushRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    mode: 'add' | 'remove';
    baseSelection: Set<string>;
    touched: Set<string>;
    startChip: string | null;
    shiftKey: boolean;
    active: boolean;
  } | null>(null);
  const pendingDragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    active: boolean;
    sourceEl: HTMLElement | null;
    apps: string[];
    primaryApp: string;
    label: string;
    origin: DragOrigin;
    protectedApp: boolean;
    allProtected: boolean;
    protectionReason: string;
    target: DropTarget | null;
    shiftKey: boolean;
    metaOrCtrl: boolean;
  } | null>(null);

  const resetDraft = useCallback(() => {
    setInvalid(undefined);
    syncDraft(undefined);
    setReview(false);
    setError('');
    setEditSession(null);
  }, [syncDraft]);

  const stage = useCallback(
    (next: PolicyConfig) => {
      const currentDraft = draftRef.current;
      const currentStale = Boolean(
        currentDraft && (currentDraft.digest !== policyDigest || isRemoteManaged),
      );
      if (saving || currentStale || isRemoteManaged) return;
      setInvalid(undefined);
      setSigned(false);
      const base = currentDraft?.base ?? live;
      if (!ruleChanges(base, next).length) {
        setInvalid(undefined);
        syncDraft(undefined);
        setReview(false);
        setError('');
        return;
      }
      setError('');
      syncDraft({
        base,
        digest: policyDigest,
        steps: [...(currentDraft?.steps ?? []).slice(-49), next],
      });
    },
    [isRemoteManaged, live, policyDigest, saving, syncDraft],
  );
  const stageRef = useRef(stage);
  stageRef.current = stage;

  const restoreConfig = useCallback(
    (target: PolicyConfig) => {
      const currentDraft = draftRef.current;
      const currentStale = Boolean(
        currentDraft && (currentDraft.digest !== policyDigest || isRemoteManaged),
      );
      if (!currentDraft || currentStale) return;
      setInvalid(undefined);
      setError('');
      if (!ruleChanges(currentDraft.base, target).length) {
        syncDraft(undefined);
        setReview(false);
        return;
      }
      syncDraft({
        base: currentDraft.base,
        digest: policyDigest,
        steps: [...currentDraft.steps.slice(-49), target],
      });
    },
    [isRemoteManaged, policyDigest, syncDraft],
  );

  // Detect both live running windows and installed/system apps automatically when viewing App Groups
  const refreshDetectedApps = useCallback(
    async (forceRefresh = false) => {
      if (!onListWindows && !onListInstalledApps) {
        setDetectedApps([]);
        setDetectLoadedOnce(true);
        return;
      }
      setDetectLoading(true);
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
        setDetectLoading(false);
        setDetectLoadedOnce(true);
      }
    },
    [onListWindows, onListInstalledApps],
  );

  useEffect(() => {
    if (category !== 1 || (!onListWindows && !onListInstalledApps)) return;
    void refreshDetectedApps(false);
  }, [category, onListWindows, onListInstalledApps, refreshDetectedApps]);

  const lastCategoryReqRef = useRef<number>(0);
  useEffect(() => {
    if (!requestedCategory || requestedCategory.id === lastCategoryReqRef.current) return;
    lastCategoryReqRef.current = requestedCategory.id;
    setCategory(requestedCategory.category);
  }, [requestedCategory]);

  const lastExternalDraftRef = useRef<string>('');
  useEffect(() => {
    if (!externalDraft || externalDraft.id === lastExternalDraftRef.current) return;
    lastExternalDraftRef.current = externalDraft.id;
    setCategory(1);
    syncDraft({
      base: live,
      digest: policyDigest,
      steps: [externalDraft.nextPolicy],
    });
    if (onListWindows || onListInstalledApps) {
      void refreshDetectedApps(true);
    }
    onExternalDraftConsumed?.();
  }, [externalDraft, live, policyDigest, onListWindows, onListInstalledApps, refreshDetectedApps, onExternalDraftConsumed, syncDraft]);

  useEffect(() => {
    if (!appChangesVersion || category !== 1 || (!onListWindows && !onListInstalledApps)) return;
    void refreshDetectedApps(true);
  }, [appChangesVersion, category, onListWindows, onListInstalledApps, refreshDetectedApps]);

  const appCounts = useMemo(() => {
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

  const filteredDetectedApps = useMemo(() => {
    const q = appSearch.trim().toLowerCase();
    return detectedApps.filter((entry) => {
      if (appFilterTab !== 'all' && !entry.sources.includes(appFilterTab)) return false;
      if (!q) return true;
      return (
        entry.label.toLowerCase().includes(q) ||
        entry.process.toLowerCase().includes(q) ||
        (entry.title && entry.title.toLowerCase().includes(q))
      );
    });
  }, [detectedApps, appFilterTab, appSearch]);
  filteredAppsRef.current = filteredDetectedApps;

  // Atomic batch move / reorder across detected pool, allowed, patterns, groups, or new-group
  const performMoveApps = useCallback(
    (rawApps: string[], origin: DragOrigin, target: DropTarget) => {
      if (isRemoteRef.current) return;
      const cleanList = Array.from(
        new Set(rawApps.map((a) => normalizeProcessName(a)).filter(Boolean)),
      );
      if (!cleanList.length) return;
      const cur = configRef.current;

      const splitProtected = (list: string[]) => {
        const valid: string[] = [];
        const skipped: string[] = [];
        for (const a of list) {
          if (isProtectedRestrictedApp(a).protectedApp) skipped.push(a);
          else valid.push(a);
        }
        return { valid, skipped };
      };

      const notifySkipped = (skipped: string[], destLabel: string) => {
        if (!skipped.length) return;
        const firstReason = isProtectedRestrictedApp(skipped[0]).reason;
        setDragNotice(
          skipped.length === 1
            ? `${formatAppLabel(skipped[0])}（${firstReason}），不能加入${destLabel}`
            : `已跳过 ${skipped.length} 个受保护进程（浏览器/系统），不能加入${destLabel}`,
        );
      };

      if (target.kind === 'detected') {
        if (origin.kind === 'detected' && cleanList.length === 1) return;
        const removeSet = new Set(cleanList);
        if (origin.kind === 'allowed') {
          stageRef.current({
            ...cur,
            allowed: cur.allowed.filter((a) => !removeSet.has(normalizeProcessName(a))),
          });
        } else if (origin.kind === 'patterns') {
          stageRef.current({
            ...cur,
            patterns: cur.patterns.filter((p) => !removeSet.has(normalizeProcessName(p))),
          });
        } else if (origin.kind === 'group') {
          const nextGroups = cur.appGroups.map((g) =>
            g.id === origin.groupId
              ? { ...g, apps: g.apps.filter((a) => !removeSet.has(normalizeProcessName(a))) }
              : g,
          );
          const stillInAnyGroup = new Set(
            nextGroups.flatMap((g) => g.apps.map((a) => normalizeProcessName(a))),
          );
          stageRef.current({
            ...cur,
            patterns: cur.patterns.filter((p) => {
              const c = normalizeProcessName(p);
              return !removeSet.has(c) || stillInAnyGroup.has(c);
            }),
            appGroups: nextGroups,
          });
        } else {
          // Removing batch from detected pool removes them from allowed, patterns, and all groups
          const nextGroups = cur.appGroups.map((g) => ({
            ...g,
            apps: g.apps.filter((a) => !removeSet.has(normalizeProcessName(a))),
          }));
          stageRef.current({
            ...cur,
            allowed: cur.allowed.filter((a) => !removeSet.has(normalizeProcessName(a))),
            patterns: cur.patterns.filter((p) => !removeSet.has(normalizeProcessName(p))),
            appGroups: nextGroups,
          });
        }
        setSelectedApps(new Set());
        return;
      }

      if (target.kind === 'new-group') {
        const { valid, skipped } = splitProtected(cleanList);
        notifySkipped(skipped, '受限应用组');
        if (!valid.length) return;
        setShowNewGroupForm(true);
        setNewGroupApps((prev) => {
          const existing = prev
            .split(/[,，;；\r\n]+/)
            .map((s) => normalizeProcessName(s))
            .filter(Boolean);
          const merged = Array.from(new Set([...existing, ...valid]));
          return merged.join(', ');
        });
        setSelectedApps(new Set());
        return;
      }

      if (target.kind === 'allowed') {
        const moveSet = new Set(cleanList);
        let nextAllowed = [...cur.allowed];
        if (cleanList.length === 1 && target.beforeApp) {
          nextAllowed = insertInOrder(nextAllowed, cleanList[0], target.beforeApp);
        } else {
          for (const a of cleanList) {
            if (!nextAllowed.some((x) => normalizeProcessName(x) === a)) {
              nextAllowed.push(a);
            }
          }
        }
        stageRef.current({
          ...cur,
          allowed: nextAllowed,
          patterns: cur.patterns.filter((p) => !moveSet.has(normalizeProcessName(p))),
          appGroups: cur.appGroups.map((g) => ({
            ...g,
            apps: g.apps.filter((a) => !moveSet.has(normalizeProcessName(a))),
          })),
        });
        setSelectedApps(new Set());
        return;
      }

      if (target.kind === 'patterns') {
        const { valid, skipped } = splitProtected(cleanList);
        notifySkipped(skipped, '受限清单');
        if (!valid.length) return;
        const moveSet = new Set(valid);
        let nextPatterns = [...cur.patterns];
        if (valid.length === 1 && target.beforeApp) {
          nextPatterns = insertInOrder(nextPatterns, valid[0], target.beforeApp);
        } else {
          for (const a of valid) {
            if (!nextPatterns.some((x) => normalizeProcessName(x) === a)) {
              nextPatterns.push(a);
            }
          }
        }
        stageRef.current({
          ...cur,
          allowed: cur.allowed.filter((a) => !moveSet.has(normalizeProcessName(a))),
          patterns: nextPatterns,
        });
        setSelectedApps(new Set());
        return;
      }

      if (target.kind === 'group') {
        const { valid, skipped } = splitProtected(cleanList);
        notifySkipped(skipped, '受限应用组');
        if (!valid.length) return;
        const exists = cur.appGroups.some((g) => g.id === target.groupId);
        if (!exists) return;
        const moveSet = new Set(valid);
        stageRef.current({
          ...cur,
          allowed: cur.allowed.filter((a) => !moveSet.has(normalizeProcessName(a))),
          appGroups: cur.appGroups.map((g) => {
            if (g.id !== target.groupId) {
              return { ...g, apps: g.apps.filter((a) => !moveSet.has(normalizeProcessName(a))) };
            }
            if (valid.length === 1 && target.beforeApp) {
              return { ...g, apps: insertInOrder(g.apps, valid[0], target.beforeApp) };
            }
            const nextApps = [...g.apps];
            for (const a of valid) {
              if (!nextApps.some((x) => normalizeProcessName(x) === a)) {
                nextApps.push(a);
              }
            }
            return { ...g, apps: nextApps };
          }),
        });
        setSelectedApps(new Set());
      }
    },
    [],
  );

  // Toggle / range-select helper for clicking chips in the detected apps library
  const toggleChipSelection = useCallback((app: string, shiftKey: boolean) => {
    const clean = normalizeProcessName(app);
    if (!clean) return;
    const list = filteredAppsRef.current;
    if (shiftKey && lastSelectedRef.current) {
      const startIdx = list.findIndex((x) => x.process === lastSelectedRef.current);
      const endIdx = list.findIndex((x) => x.process === clean);
      if (startIdx >= 0 && endIdx >= 0) {
        const [lo, hi] = startIdx < endIdx ? [startIdx, endIdx] : [endIdx, startIdx];
        const next = new Set(selectedAppsRef.current);
        for (let i = lo; i <= hi; i++) {
          next.add(list[i].process);
        }
        setSelectedApps(next);
        lastSelectedRef.current = clean;
        return;
      }
    }
    const next = new Set(selectedAppsRef.current);
    if (next.has(clean)) next.delete(clean);
    else next.add(clean);
    setSelectedApps(next);
    lastSelectedRef.current = clean;
  }, []);

  // Global pointer listeners for lifting the chip itself, marquee lasso select, & hit testing
  const finishDrag = useCallback(
    (cancelled: boolean) => {
      const p = pendingDragRef.current;
      pendingDragRef.current = null;
      document.body.classList.remove('rule-is-dragging');
      const lift = liftRef.current;
      liftRef.current = null;
      if (p) {
        if (p.active) {
          if (!cancelled && p.target) {
            performMoveApps(p.apps, p.origin, p.target);
          }
        } else if (!cancelled && p.origin.kind === 'detected') {
          toggleChipSelection(p.primaryApp, p.shiftKey);
        }
      }
      if (lift) {
        const accepted = Boolean(!cancelled && p?.target && !isTargetInvalidForApp(p.allProtected, p.target));
        if (accepted) {
          window.requestAnimationFrame(() => dropLift(lift));
        } else {
          dropLift(lift);
        }
      }
      setDragState(null);
    },
    [performMoveApps, toggleChipSelection],
  );

  const finishBrush = useCallback(
    (cancelled: boolean) => {
      const b = pendingBrushRef.current;
      pendingBrushRef.current = null;
      document.body.classList.remove('rule-is-dragging');
      if (b) {
        if (cancelled && b.active) {
          setSelectedApps(b.baseSelection);
        } else if (!cancelled && !b.active && b.startChip) {
          toggleChipSelection(b.startChip, b.shiftKey);
        }
      }
      setBrushingActive(false);
    },
    [toggleChipSelection],
  );

  useEffect(() => {
    const hitTest = (x: number, y: number): DropTarget | null => {
      const stack = document.elementsFromPoint(x, y);

      for (const el of stack) {
        if (
          el.closest?.('.rule-drag-lift') ||
          el.classList?.contains('rule-drop-banner') ||
          el.closest?.('.rule-context-menu')
        ) {
          continue;
        }
        const chipApp = el.getAttribute?.('data-drop-app');
        const chipZone = el.getAttribute?.('data-drop-app-zone');
        if (chipApp && chipZone) {
          const parsedChipZone =
            chipZone === 'allowed'
              ? ({ kind: 'allowed', beforeApp: chipApp } as DropTarget)
              : chipZone === 'patterns'
                ? ({ kind: 'patterns', beforeApp: chipApp } as DropTarget)
                : chipZone.startsWith('group:')
                  ? ({ kind: 'group', groupId: chipZone.slice(6), beforeApp: chipApp } as DropTarget)
                  : null;
          if (parsedChipZone) {
            return parsedChipZone;
          }
        }
        const zoneEl = el.getAttribute?.('data-drop-zone') ? el : el.closest?.('[data-drop-zone]');
        if (zoneEl) {
          const zone = parseDropZoneElement(zoneEl);
          if (zone) return zone;
        }
      }

      // Fallback: bounding-rect check in case nested/animated layers obscured elementsFromPoint
      const allZones = document.querySelectorAll<HTMLElement>('[data-drop-zone]');
      let fallbackDetected: DropTarget | null = null;
      for (const z of allZones) {
        const r = z.getBoundingClientRect();
        if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
          const parsed = parseDropZoneElement(z);
          if (!parsed) continue;
          if (parsed.kind === 'detected') fallbackDetected = parsed;
          else return parsed;
        }
      }
      return fallbackDetected;
    };

    const onPointerMove = (e: PointerEvent) => {
      // 1. Brush / paint selection inside detected apps grid (never clears previously clicked items)
      const b = pendingBrushRef.current;
      if (b && e.pointerId === b.pointerId) {
        const dx = e.clientX - b.startX;
        const dy = e.clientY - b.startY;
        if (!b.active) {
          if (Math.hypot(dx, dy) < 5) return;
          b.active = true;
          document.body.classList.add('rule-is-dragging');
          setBrushingActive(true);
          if (b.startChip) {
            b.touched.add(b.startChip);
          }
        }
        const gridEl = gridRef.current;
        if (gridEl) {
          // Sample points along pointer segment so fast brush sweeps never skip chips
          const segDist = Math.hypot(e.clientX - b.lastX, e.clientY - b.lastY);
          const steps = Math.max(1, Math.ceil(segDist / 12));
          let changed = b.touched.size > 0;
          for (let i = 0; i <= steps; i++) {
            const t = i / steps;
            const px = b.lastX + (e.clientX - b.lastX) * t;
            const py = b.lastY + (e.clientY - b.lastY) * t;
            const stack = document.elementsFromPoint(px, py);
            for (const el of stack) {
              const chip = el.getAttribute?.('data-app-chip')
                ? el
                : el.closest?.('[data-app-chip]');
              if (chip && gridEl.contains(chip)) {
                const proc = chip.getAttribute('data-app-chip');
                if (proc && !b.touched.has(proc)) {
                  b.touched.add(proc);
                  changed = true;
                }
                break;
              }
            }
          }
          b.lastX = e.clientX;
          b.lastY = e.clientY;
          if (changed) {
            const next = new Set(b.baseSelection);
            for (const proc of b.touched) {
              if (b.mode === 'add') next.add(proc);
              else next.delete(proc);
            }
            setSelectedApps(next);
          }
        }
        return;
      }

      // 2. Dragging app chip(s)
      const p = pendingDragRef.current;
      if (!p || e.pointerId !== p.pointerId) return;

      const dx = e.clientX - p.startX;
      const dy = e.clientY - p.startY;
      if (!p.active) {
        if (Math.hypot(dx, dy) < 5) return;
        p.active = true;
        document.body.classList.add('rule-is-dragging');
        setDragNotice('');
        setContextMenu(null);
        setDragState({
          apps: p.apps,
          label: p.label,
          origin: p.origin,
          protectedApp: p.protectedApp,
          allProtected: p.allProtected,
          protectionReason: p.protectionReason,
          target: null,
        });
        if (liftRef.current) dropLift(liftRef.current);
        const companions = p.apps.length > 1 && gridRef.current
          ? Array.from(gridRef.current.querySelectorAll<HTMLElement>('[data-app-chip]')).filter(
              (el) => el !== p.sourceEl && p.apps.includes(el.getAttribute('data-app-chip') ?? ''),
            )
          : [];
        liftRef.current = p.sourceEl?.isConnected ? liftChip(p.sourceEl, companions, p.apps.length) : null;
      }
      if (liftRef.current) moveLift(liftRef.current, dx, dy);

      // Gentle edge auto-scroll when dragging near top/bottom of viewport
      const edge = 96;
      if (e.clientY < edge) {
        window.scrollBy({ top: -16, behavior: 'instant' as ScrollBehavior });
      } else if (e.clientY > window.innerHeight - edge) {
        window.scrollBy({ top: 16, behavior: 'instant' as ScrollBehavior });
      }

      const nextTarget = hitTest(e.clientX, e.clientY);
      if (!isSameTarget(p.target, nextTarget)) {
        p.target = nextTarget;
        if (liftRef.current) markLiftInvalid(liftRef.current, isTargetInvalidForApp(p.allProtected, nextTarget));
        setDragState((prev) => (prev ? { ...prev, target: nextTarget } : null));
      }
    };

    const onPointerUp = (e: PointerEvent) => {
      const b = pendingBrushRef.current;
      if (b && e.pointerId === b.pointerId) {
        finishBrush(false);
        return;
      }
      const p = pendingDragRef.current;
      if (!p || e.pointerId !== p.pointerId) return;
      if (p.active) {
        p.target = hitTest(e.clientX, e.clientY) ?? p.target;
      }
      finishDrag(false);
    };

    const onPointerCancel = (e: PointerEvent) => {
      const b = pendingBrushRef.current;
      if (b && e.pointerId === b.pointerId) {
        finishBrush(true);
        return;
      }
      const p = pendingDragRef.current;
      if (!p || e.pointerId !== p.pointerId) return;
      finishDrag(true);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || document.querySelector('dialog[open], [aria-modal=true]')) return;
      if (pendingBrushRef.current) {
        e.preventDefault();
        finishBrush(true);
      } else if (pendingDragRef.current) {
        e.preventDefault();
        finishDrag(true);
      } else if (contextMenuRef.current) {
        setContextMenu(null);
      } else if (selectedAppsRef.current.size > 0) {
        setSelectedApps(new Set());
      }
    };

    window.addEventListener('pointermove', onPointerMove, true);
    window.addEventListener('pointerup', onPointerUp, true);
    window.addEventListener('pointercancel', onPointerCancel, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('pointermove', onPointerMove, true);
      window.removeEventListener('pointerup', onPointerUp, true);
      window.removeEventListener('pointercancel', onPointerCancel, true);
      window.removeEventListener('keydown', onKeyDown, true);
      document.body.classList.remove('rule-is-dragging');
      if (liftRef.current) dropLift(liftRef.current);
      liftRef.current = null;
    };
  }, [finishDrag, finishBrush]);

  // Dismiss context menu on outside click, scroll, or resize
  useEffect(() => {
    if (!contextMenu) return;
    const onDown = (e: PointerEvent) => {
      if (contextMenuRef.current && contextMenuRef.current.contains(e.target as Node)) return;
      if (inThemeTools(e.target)) return;
      setContextMenu(null);
    };
    const onDismiss = (e?: Event) => { if (!inThemeTools(e?.target ?? null)) setContextMenu(null); };
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('scroll', onDismiss, true);
    window.addEventListener('resize', onDismiss);
    return () => {
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('scroll', onDismiss, true);
      window.removeEventListener('resize', onDismiss);
    };
  }, [contextMenu]);

  const startBrushSelect = (e: React.PointerEvent) => {
    if (isRemoteManaged || saving || Boolean(stale)) return;
    if (e.button !== 0) return;
    if ((e.target as HTMLElement | null)?.closest('[data-app-chip], button')) return;
    e.preventDefault();
    pendingBrushRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      mode: 'add',
      baseSelection: new Set(selectedAppsRef.current),
      touched: new Set(),
      startChip: null,
      shiftKey: e.shiftKey,
      active: false,
    };
    setContextMenu(null);
  };

  const openAppContextMenuAt = (
    clientX: number,
    clientY: number,
    app: string,
    origin: DragOrigin,
    triggerEl?: HTMLElement | null,
  ) => {
    if (isRemoteManaged || saving || Boolean(stale)) return;
    const clean = normalizeProcessName(app);
    if (!clean) return;
    const useBatch =
      origin.kind === 'detected' &&
      selectedAppsRef.current.has(clean) &&
      selectedAppsRef.current.size > 1;
    const targetApps = useBatch ? Array.from(selectedAppsRef.current) : [clean];
    const detectedMatch = detectedApps.find((d) => d.process === clean);
    const primaryLabel = detectedMatch?.label || formatAppLabel(clean);
    const label = useBatch ? `${primaryLabel} 等 ${targetApps.length} 个应用` : primaryLabel;
    const menuW = 236;
    const estimatedH = Math.min(380, 175 + configRef.current.appGroups.length * 34);
    const x = Math.max(8, Math.min(clientX, window.innerWidth - menuW - 8));
    const y = Math.max(8, Math.min(clientY, window.innerHeight - estimatedH - 8));
    setContextMenu({ x, y, apps: targetApps, label, origin, triggerEl: triggerEl ?? null });
  };

  const openAppContextMenu = (e: React.MouseEvent, app: string, origin: DragOrigin) => {
    if (isRemoteManaged || saving || Boolean(stale)) return;
    e.preventDefault();
    e.stopPropagation();
    openAppContextMenuAt(e.clientX, e.clientY, app, origin, e.currentTarget as HTMLElement);
  };

  const openAppContextMenuFromElement = (el: HTMLElement, app: string, origin: DragOrigin) => {
    const rect = el.getBoundingClientRect();
    openAppContextMenuAt(rect.left + Math.min(rect.width, 40), rect.bottom + 4, app, origin, el);
  };

  const startChipDrag = (e: React.PointerEvent, app: string, origin: DragOrigin) => {
    if (isRemoteManaged || saving || Boolean(stale)) return;
    if (e.button !== 0) return;
    // Ignore pointer down on action buttons (e.g. X remove button) inside a chip
    if ((e.target as HTMLElement | null)?.closest('button')) return;
    const clean = normalizeProcessName(app);
    if (!clean) return;
    // Prevent native HTML drag / text selection from stealing pointermove & pointerup
    e.preventDefault();
    e.stopPropagation();

    // When brush-select mode is active in the detected pool, sweeping on any chip paints add/remove
    if (origin.kind === 'detected' && brushModeRef.current) {
      pendingBrushRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        lastX: e.clientX,
        lastY: e.clientY,
        mode: selectedAppsRef.current.has(clean) ? 'remove' : 'add',
        baseSelection: new Set(selectedAppsRef.current),
        touched: new Set(),
        startChip: clean,
        shiftKey: e.shiftKey,
        active: false,
      };
      setContextMenu(null);
      return;
    }

    const isSelectedBatch =
      origin.kind === 'detected' &&
      selectedAppsRef.current.has(clean) &&
      selectedAppsRef.current.size > 1;
    const apps = isSelectedBatch ? Array.from(selectedAppsRef.current) : [clean];
    const protStates = apps.map((a) => isProtectedRestrictedApp(a));
    const allProtected = protStates.every((s) => s.protectedApp);
    const anyProtected = protStates.some((s) => s.protectedApp);
    const firstProtReason = protStates.find((s) => s.protectedApp)?.reason || '';
    const detectedMatch = detectedApps.find((d) => d.process === clean);
    const primaryLabel = detectedMatch?.label || formatAppLabel(clean);
    const label = apps.length > 1 ? `${primaryLabel} 等 ${apps.length} 个应用` : primaryLabel;

    pendingDragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      active: false,
      sourceEl: e.currentTarget as HTMLElement,
      apps,
      primaryApp: clean,
      label,
      origin,
      protectedApp: anyProtected,
      allProtected,
      protectionReason: firstProtReason,
      target: null,
      shiftKey: e.shiftKey,
      metaOrCtrl: e.ctrlKey || e.metaKey,
    };
  };

  async function commit() {
    if (!canSign) return;
    setSaving(true);
    setError('');
    try {
      if (localGuardian) {
        if (!draft || !ruleDesk?.request || !signer || ruleDesk.busy || waiting) return;
        const input = { action: 'propose_rules', baseDigest: draft.digest, peerId: signer.id,
          patch: rulePatch(draft.base, config) };
        let proposalId = '';
        await ruleDesk.run(() => ruleDesk.request!(input), result => {
          const row = result.ruleProposals?.find(row => row.from === 'device' && row.peerId === signer.id && row.status === 'pending');
          if (!row) {
            throw new Error('未确认提案状态，请刷新后核对。草稿已保留。');
          }
          proposalId = row.id;
          pageRoot.current?.scrollIntoView({ block: 'start', behavior: 'instant' });
          resetDraft();
          setEditingGroupId(null);
        });
        if (proposalId) {
          setAutoCopiedProposal('');
          await onCopyText(ruleSignPrompt(proposalId)).then(
            () => setAutoCopiedProposal(proposalId),
            () => undefined,
          );
        }
      } else {
        await sign(config, '守护规则已重新签名', changes.join(' · '));
        resetDraft();
        setEditingGroupId(null);
        setSigned(true);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : '签名失败，请重试';
      setError(
        runtime.connectionMode === 'remote' && message.includes('远程数字家长托管')
          ? '当前规则受保护，草稿已保留。'
          : message,
      );
    } finally {
      setSaving(false);
    }
  }

  const appPlacementMap = useMemo(() => {
    const map = new Map<string, { kind: 'allowed' | 'patterns' | 'group'; label: string; color?: string }>();
    for (const a of config.allowed) {
      map.set(normalizeProcessName(a), { kind: 'allowed', label: '不限时' });
    }
    for (const g of config.appGroups) {
      for (const a of g.apps) {
        map.set(normalizeProcessName(a), { kind: 'group', label: g.label, color: g.color });
      }
    }
    for (const p of config.patterns) {
      const key = normalizeProcessName(p);
      if (!map.has(key)) {
        map.set(key, { kind: 'patterns', label: '受限' });
      }
    }
    return map;
  }, [config.allowed, config.appGroups, config.patterns]);

  const inspectMinute = showSimulator ? simMinute : realMinute;
  const inspectDow = showSimulator ? simDow : realDow;
  const curfewEndMin = parseClockMinutes(config.curfew.end);
  const curfewEveDow =
    curfewEndMin >= 0 && inspectMinute < curfewEndMin ? (inspectDow + 6) % 7 : inspectDow;
  const isWeekend = curfewEveDow === 5 || curfewEveDow === 6;
  const curfewActive = isCurfewActiveAt(config.curfew, inspectMinute, inspectDow);
  const needlePercent = (inspectMinute / 1440) * 100;
  const curfewStartDisplay = isWeekend ? config.curfew.weekendStart : config.curfew.weekdayStart;
  const curfewSegments = config.curfew.enabled
    ? computeSegments(curfewStartDisplay, config.curfew.end)
    : [];

  const handleGroupMinutesSet = (group: AppGroup, minutes: number) => {
    const nextMins = Math.max(0, Math.min(1440, Math.round(minutes)));
    if (nextMins === group.minutes) return;
    stage({
      ...config,
      appGroups: config.appGroups.map((g) => (g.id === group.id ? { ...g, minutes: nextMins } : g)),
    });
  };

  const handleGroupMinutesChange = (group: AppGroup, delta: number) => {
    handleGroupMinutesSet(group, group.minutes + delta);
  };

  const handleGroupMetaChange = (group: AppGroup, patch: { label?: string; color?: string }) => {
    const nextLabel = patch.label !== undefined ? patch.label.trim() : group.label;
    const nextColor = patch.color !== undefined ? patch.color : group.color;
    if (!nextLabel || (nextLabel === group.label && nextColor === group.color)) return;
    stage({
      ...config,
      appGroups: config.appGroups.map((g) =>
        g.id === group.id ? { ...g, label: nextLabel, color: nextColor } : g,
      ),
    });
  };

  const closeNewGroupModal = () => {
    setShowNewGroupForm(false);
    setInvalid(undefined);
  };

  const assistantDomains = config.assistantDomains ?? [];

  const applyDomainsToTarget = useCallback(
    (target: 'allowed' | 'assistant' | 'blocked', domains: string[]): string[] => {
      const { policy, added } = addDomainsToPolicy(configRef.current, target, domains);
      if (!added.length) return [];
      stageRef.current(policy);
      return added;
    },
    [],
  );

  const adoptCandidateDomain = useCallback(
    (target: 'allowed' | 'assistant' | 'blocked', rawDomain: string) => {
      setInvalid(undefined);
      const clean = normalizeDomainInput(rawDomain);
      if (!clean || !clean.includes('.') || !isValidDomainHost(clean)) {
        setInvalid({ field: target, message: '候选站点格式无效，无法加入规则' });
        return;
      }
      const added = applyDomainsToTarget(target, [clean]);
      if (added.length === 0) {
        setInvalid({
          field: target,
          message:
            target === 'allowed'
              ? '该站点已在「始终允许」清单中'
              : target === 'assistant'
                ? '该站点已在「助手联络域名」清单中'
                : '该站点已在「专注期间暂缓」清单中',
        });
      }
    },
    [applyDomainsToTarget],
  );

  useEffect(() => {
    if (!recordingDomainTarget || !onSubscribeVisitedHost || isRemoteManaged || saving || Boolean(stale)) {
      return;
    }
    return onSubscribeVisitedHost((rawHost) => {
      const clean = normalizeDomainInput(rawHost);
      if (!clean || !clean.includes('.') || !isValidDomainHost(clean)) return;
      if (clean === 'localhost' || clean === '127.0.0.1' || clean === '::1') return;
      const added = applyDomainsToTarget(recordingDomainTarget, [clean]);
      if (added.length > 0) {
        setRecordedDomains((prev) => (prev.includes(clean) ? prev : [...prev, clean]));
      }
    });
  }, [recordingDomainTarget, onSubscribeVisitedHost, isRemoteManaged, saving, stale, applyDomainsToTarget]);

  useEffect(() => {
    if (category !== 2 || isRemoteManaged || saving || Boolean(stale)) {
      setRecordingDomainTarget(null);
      setRecordedDomains([]);
    }
  }, [category, isRemoteManaged, saving, stale]);

  const toggleDomainRecording = (target: 'allowed' | 'assistant' | 'blocked') => {
    setInvalid(undefined);
    setRecordedDomains([]);
    setRecordingDomainTarget((prev) => (prev === target ? null : target));
  };

  const applyAppToRecordedTarget = useCallback(
    (target: { kind: 'allowed' } | { kind: 'patterns' } | { kind: 'group'; groupId: string }, proc: string): boolean => {
      const { policy, added } = addAppToPolicyTarget(configRef.current, target, proc);
      if (!added) return false;
      stageRef.current(policy);
      return true;
    },
    [],
  );

  useEffect(() => {
    if (!recordingAppTarget || !onSubscribeVisitedApp || isRemoteManaged || saving || Boolean(stale)) {
      return;
    }
    return onSubscribeVisitedApp((rawProc) => {
      const clean = normalizeProcessName(rawProc);
      if (!clean) return;
      if (applyAppToRecordedTarget(recordingAppTarget, clean)) {
        setRecordedApps((prev) => (prev.includes(clean) ? prev : [...prev, clean]));
      }
    });
  }, [recordingAppTarget, onSubscribeVisitedApp, isRemoteManaged, saving, stale, applyAppToRecordedTarget]);

  useEffect(() => {
    if (category !== 1 || isRemoteManaged || saving || Boolean(stale)) {
      setRecordingAppTarget(null);
      setRecordedApps([]);
    }
  }, [category, isRemoteManaged, saving, stale]);

  const toggleAppRecording = (target: { kind: 'allowed' } | { kind: 'patterns' } | { kind: 'group'; groupId: string }) => {
    setInvalid(undefined);
    setRecordedApps([]);
    setRecordingAppTarget((prev) => {
      if (!prev || prev.kind !== target.kind) return target;
      if (prev.kind === 'group' && target.kind === 'group' && prev.groupId !== target.groupId) return target;
      return null;
    });
  };

  const handleAddDomain = (target: 'allowed' | 'assistant' | 'blocked', raw: string) => {
    const { valid, invalid: badTokens } = parseDomainBatch(raw);
    if (!valid.length) {
      return reject(target, '请输入有效域名，例如 example.com（多个可用空格或逗号分隔）');
    }
    const added = applyDomainsToTarget(target, valid);
    const setInput =
      target === 'allowed'
        ? setNewAllowDomain
        : target === 'assistant'
          ? setNewAssistantDomain
          : setNewBlockDomain;
    if (!added.length) {
      if (badTokens.length > 0) {
        setInput(badTokens.join(', '));
        return reject(target, `已有域名已跳过，以下格式无效：${badTokens.slice(0, 3).join('、')}`);
      }
      return reject(target, valid.length > 1 ? '输入的域名均已在此清单中' : '该域名已在此清单中');
    }
    if (badTokens.length > 0) {
      setInput(badTokens.join(', '));
      return reject(target, `已添加 ${added.length} 个，以下格式无效：${badTokens.slice(0, 3).join('、')}`);
    }
    setInput('');
  };

  const handleRemoveDomain = (target: 'allowed' | 'assistant' | 'blocked', domain: string) => {
    if (target === 'allowed') {
      stage({ ...config, allowedDomains: config.allowedDomains.filter((d) => d !== domain) });
    } else if (target === 'assistant') {
      stage({ ...config, assistantDomains: assistantDomains.filter((d) => d !== domain) });
    } else {
      stage({ ...config, blockedDomains: config.blockedDomains.filter((d) => d !== domain) });
    }
  };

  const handleCreateGroup = () => {
    const label = newGroupLabel.trim();
    const apps = Array.from(
      new Set(
        newGroupApps
          .split(/[,，;；\r\n]+/)
          .map((s) => normalizeProcessName(s))
          .filter(Boolean),
      ),
    );
    if (!label) return reject('label', '请填写应用组名称');
    if (!apps.length) return reject('members', '请至少输入一个应用进程名，例如 steam');
    const protectedApp = apps.find((p) => RECOGNIZED_BROWSERS.has(p) || PROTECTED_SYSTEM_PROCS.has(p));
    if (protectedApp) return reject('members', `请移除 ${protectedApp}，浏览器和系统进程不能加入受限组`);
    const appSet = new Set(apps);
    const id = `grp-${Date.now().toString(36)}`;
    const nextGroup: AppGroup = {
      id,
      label,
      apps,
      start: newGroupStart,
      end: newGroupEnd,
      minutes: normalizeMinutesInput(newGroupMinutes, 30),
      usedMinutes: 0,
      color: newGroupColor || GROUP_COLOR_PALETTE[config.appGroups.length % GROUP_COLOR_PALETTE.length],
    };
    stage({
      ...config,
      allowed: config.allowed.filter((a) => !appSet.has(normalizeProcessName(a))),
      appGroups: [
        ...config.appGroups.map((g) => ({
          ...g,
          apps: g.apps.filter((a) => !appSet.has(normalizeProcessName(a))),
        })),
        nextGroup,
      ],
    });
    setNewGroupLabel('');
    setNewGroupApps('');
    setNewGroupMinutes('30');
    setNewGroupColor(GROUP_COLOR_PALETTE[(config.appGroups.length + 1) % GROUP_COLOR_PALETTE.length]);
    setShowNewGroupForm(false);
    setJustCreatedGroupId(id);
    window.setTimeout(() => {
      document.querySelector(`[data-group-card-id="${id}"]`)?.scrollIntoView({ behavior: 'instant', block: 'center' });
    }, 60);
    window.setTimeout(() => {
      setJustCreatedGroupId((curr) => (curr === id ? null : curr));
    }, 2200);
  };

  const handleDeleteGroup = (group: AppGroup) => {
    const remainingGroups = config.appGroups.filter((g) => g.id !== group.id);
    const stillInOtherGroup = new Set(
      remainingGroups.flatMap((g) => g.apps.map((a) => normalizeProcessName(a))),
    );
    const removedApps = new Set(group.apps.map((a) => normalizeProcessName(a)));
    const nextConfig: PolicyConfig = {
      ...config,
      patterns: config.patterns.filter((p) => {
        const clean = normalizeProcessName(p);
        return !removedApps.has(clean) || stillInOtherGroup.has(clean);
      }),
      appGroups: remainingGroups,
    };
    if (editingGroupId === group.id) {
      setEditingGroupId(null);
      setEditSession(null);
    }
    stage(nextConfig);
  };

  const handleStartEditGroup = (group: AppGroup) => {
    setEditSession({ groupId: group.id, prevConfig: structuredClone(config) });
    setEditingGroupId(group.id);
    setNewGroupMemberApp('');
    setInvalid(undefined);
  };

  const handleFinishEditGroup = () => {
    setEditingGroupId(null);
    setEditSession(null);
    setNewGroupMemberApp('');
    setInvalid(undefined);
  };

  const handleCancelEditGroup = (group: AppGroup) => {
    if (editSession && editSession.groupId === group.id) {
      if (ruleChanges(editSession.prevConfig, config).length > 0) {
        restoreConfig(editSession.prevConfig);
      }
    }
    setEditingGroupId(null);
    setEditSession(null);
    setNewGroupMemberApp('');
    setInvalid(undefined);
  };

  const handleAddAllowedApp = (raw: string) => {
    const clean = normalizeProcessName(raw);
    if (!clean) return reject('allowApp', '请输入进程名，例如 obsidian');
    const alreadyAllowed = config.allowed.some((a) => normalizeProcessName(a) === clean);
    const inAnyGroup = config.appGroups.some((g) => g.apps.some((a) => normalizeProcessName(a) === clean));
    const inPatterns = config.patterns.some((p) => normalizeProcessName(p) === clean);
    if (alreadyAllowed && !inAnyGroup && !inPatterns) return reject('allowApp', '该应用已在不限时清单中');
    stage({
      ...config,
      allowed: alreadyAllowed ? config.allowed : [...config.allowed, clean],
      patterns: config.patterns.filter((p) => normalizeProcessName(p) !== clean),
      appGroups: config.appGroups.map((g) => ({
        ...g,
        apps: g.apps.filter((a) => normalizeProcessName(a) !== clean),
      })),
    });
    setNewAllowedApp('');
  };

  const handleRemoveAllowedApp = (app: string) => {
    stage({ ...config, allowed: config.allowed.filter((a) => a !== app) });
  };

  const handleAddPatternApp = (raw: string) => {
    const clean = normalizeProcessName(raw);
    if (!clean) return reject('pattern', '请输入进程名，例如 steam');
    if (RECOGNIZED_BROWSERS.has(clean) || PROTECTED_SYSTEM_PROCS.has(clean)) {
      return reject('pattern', '浏览器和系统进程不能加入受限清单');
    }
    if (config.patterns.some((p) => normalizeProcessName(p) === clean)) {
      return reject('pattern', '该应用已在清单中');
    }
    stage({
      ...config,
      allowed: config.allowed.filter((a) => normalizeProcessName(a) !== clean),
      patterns: [...config.patterns, clean],
    });
    setNewPatternApp('');
  };

  const handleRemovePatternApp = (app: string) => {
    stage({ ...config, patterns: config.patterns.filter((p) => p !== app) });
  };

  const handleAddGroupApp = (group: AppGroup, raw: string) => {
    const clean = normalizeProcessName(raw);
    if (!clean) return reject('member', '请输入进程名，例如 steam');
    if (RECOGNIZED_BROWSERS.has(clean) || PROTECTED_SYSTEM_PROCS.has(clean)) {
      return reject('member', '浏览器和系统进程不能加入受限清单');
    }
    if (group.apps.some((p) => normalizeProcessName(p) === clean)) {
      return reject('member', '该应用已在清单中');
    }
    stage({
      ...config,
      allowed: config.allowed.filter((a) => normalizeProcessName(a) !== clean),
      appGroups: config.appGroups.map((g) =>
        g.id === group.id
          ? { ...g, apps: [...g.apps, clean] }
          : { ...g, apps: g.apps.filter((a) => normalizeProcessName(a) !== clean) },
      ),
    });
    setNewGroupMemberApp('');
  };

  const handleRemoveGroupApp = (group: AppGroup, app: string) => {
    const cleanRemoved = normalizeProcessName(app);
    const nextGroups = config.appGroups.map((g) =>
      g.id === group.id ? { ...g, apps: g.apps.filter((a) => a !== app) } : g,
    );
    const stillInAnyGroup = nextGroups.some((g) =>
      g.apps.some((a) => normalizeProcessName(a) === cleanRemoved),
    );
    stage({
      ...config,
      patterns: stillInAnyGroup
        ? config.patterns
        : config.patterns.filter((p) => normalizeProcessName(p) !== cleanRemoved),
      appGroups: nextGroups,
    });
  };

  const handleGroupWindowChange = (group: AppGroup, field: 'start' | 'end', value: string) => {
    if (parseClockMinutes(value) < 0) return;
    const nextStart = field === 'start' ? value : group.start;
    const nextEnd = field === 'end' ? value : group.end;
    stage({
      ...config,
      appGroups: config.appGroups.map((g) =>
        g.id === group.id ? { ...g, start: nextStart, end: nextEnd } : g,
      ),
    });
  };

  const switchCategory = (next: number) => {
    if (next === category) return;
    setPanelDir(next > category ? 1 : -1);
    setCategory(next);
    setInvalid(undefined);
  };

  const jumpToGroup = (groupId: string) => {
    const grp = config.appGroups.find((g) => g.id === groupId);
    if (!grp) return;
    switchCategory(1);
    if (!isRemoteManaged) handleStartEditGroup(grp);
    window.setTimeout(() => {
      document.querySelector(`[data-group-card-id="${groupId}"]`)?.scrollIntoView({ behavior: 'instant', block: 'center' });
    }, 80);
  };

  const success = signed && !draft && runtime.signatureValid && Boolean(policyDigest);
  const expanded = Boolean(review && !stale && draft);
  const categories = [
    ['时间安排', Clock],
    ['应用分组', Layers],
    ['网站访问', Globe],
  ] as const;

  const isDragging = Boolean(dragState);
  const dragInvalid = Boolean(dragState && isTargetInvalidForApp(dragState.allProtected, dragState.target));
  const isOverZone = (match: (t: DropTarget) => boolean) => Boolean(dragState?.target && match(dragState.target));
  const panelAnimClass = panelDir === 1 ? 'rule-panel-next' : 'rule-panel-prev';

  const dropZoneProps = (zoneKey: string, matcher: (t: DropTarget) => boolean, invalidZone = false) => {
    const over = isOverZone(matcher);
    const active = isDragging;
    return {
      'data-drop-zone': zoneKey,
      'data-drop-active': active ? 'true' : undefined,
      'data-drop-over': over && !invalidZone ? 'true' : undefined,
      'data-drop-invalid': over && invalidZone ? 'true' : undefined,
    };
  };

  const isChipDragging = (app: string, originKind: DragOrigin['kind'], groupId?: string) => {
    if (!dragState) return false;
    if (!dragState.apps.includes(normalizeProcessName(app))) return false;
    if (dragState.origin.kind !== originKind) return false;
    if (originKind === 'group' && dragState.origin.kind === 'group') {
      return dragState.origin.groupId === groupId;
    }
    return true;
  };

  const isDropBefore = (zone: DropTarget['kind'], app: string, groupId?: string) => {
    const t = dragState?.target;
    if (!t || t.kind !== zone) return false;
    if (t.kind === 'group' && t.groupId !== groupId) return false;
    if ('beforeApp' in t && t.beforeApp) {
      return normalizeProcessName(t.beforeApp) === normalizeProcessName(app);
    }
    return false;
  };

  
  return {
    ...props,
    nowDate, realMinute, realDow, category,
    setCategory, panelDir, setPanelDir, showSimulator,
    setShowSimulator, simMinute, setSimMinute, simDow,
    setSimDow, showAdvancedDomains, setShowAdvancedDomains, newAllowDomain,
    setNewAllowDomain, newAssistantDomain, setNewAssistantDomain, newBlockDomain,
    setNewBlockDomain, recordingDomainTarget, setRecordingDomainTarget, recordedDomains,
    setRecordedDomains, recordingAppTarget, setRecordingAppTarget, recordedApps,
    setRecordedApps, newAllowedApp, setNewAllowedApp, newPatternApp,
    setNewPatternApp, editingGroupId, setEditingGroupId, editSession,
    setEditSession, newGroupMemberApp, setNewGroupMemberApp, detectedApps,
    setDetectedApps, detectLoading, setDetectLoading, detectLoadedOnce,
    setDetectLoadedOnce, appFilterTab, setAppFilterTab, appSearch,
    setAppSearch, showNewGroupForm, setShowNewGroupForm, newGroupLabel,
    setNewGroupLabel, newGroupApps, setNewGroupApps, newGroupStart,
    setNewGroupStart, newGroupEnd, setNewGroupEnd, newGroupMinutes,
    setNewGroupMinutes, newGroupColor, setNewGroupColor, justCreatedGroupId,
    setJustCreatedGroupId, appPoolCollapsed, setAppPoolCollapsed, isRemoteManaged,
    draft, setDraft: syncDraft, review, setReview,
    saving, setSaving, error, setError,
    pageRoot, chosenPeer, selectPeer, collaborators,
    signer, waiting, signed, setSigned, autoCopiedProposal,
    invalid, setInvalid, dragState, setDragState,
    dragNotice, setDragNotice, selectedApps, setSelectedApps,
    brushMode, setBrushMode, brushingActive, setBrushingActive,
    contextMenu, setContextMenu, reject, stale,
    config, changes, dirtyCategories, canSign, configRef,
    isRemoteRef, gridRef, contextMenuRef,
    lastSelectedRef, selectedAppsRef, brushModeRef, filteredAppsRef,
    pendingBrushRef, pendingDragRef, resetDraft, stage,
    stageRef, restoreConfig, refreshDetectedApps, lastCategoryReqRef,
    lastExternalDraftRef, appCounts, filteredDetectedApps, performMoveApps,
    toggleChipSelection, finishDrag, finishBrush, startBrushSelect,
    openAppContextMenu, openAppContextMenuFromElement, startChipDrag, commit, appPlacementMap,
    inspectMinute, inspectDow, curfewEndMin, curfewEveDow,
    isWeekend, curfewActive, needlePercent, curfewStartDisplay,
    curfewSegments, handleGroupMinutesChange, handleGroupMinutesSet, handleGroupMetaChange, closeNewGroupModal, jumpToGroup, assistantDomains, applyDomainsToTarget,
    adoptCandidateDomain,
    toggleDomainRecording, applyAppToRecordedTarget, toggleAppRecording, handleAddDomain,
    handleRemoveDomain, handleCreateGroup, handleDeleteGroup, handleStartEditGroup,
    handleFinishEditGroup, handleCancelEditGroup, handleAddAllowedApp, handleRemoveAllowedApp,
    handleAddPatternApp, handleRemovePatternApp, handleAddGroupApp, handleRemoveGroupApp,
    handleGroupWindowChange, switchCategory, success, expanded,
    categories, isDragging, dragInvalid, isOverZone,
    panelAnimClass, dropZoneProps, isChipDragging, isDropBefore

  };
}

export type RulesController = ReturnType<typeof useRulesController>;
