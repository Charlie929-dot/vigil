import { BackgroundShieldExample } from './BackgroundShieldExample';
import {RuleGuide,ModePreview,agentLabel} from './RuleGuide';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  FilePenLine,
  Globe,
  GripVertical,
  Layers,
  LoaderCircle,
  Lock,
  MessageSquare,
  Monitor,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import '../styles/ruleEditor.css';
import type { Desk } from '../engine/guardianDesk';
import { RuleInbox } from './RuleInbox';
import { ruleChanges, rulePatch } from '../engine/ruleChanges';
import type {
  AppGroup,
  DesktopRuntimeStatus,
  DetectedAppInfo,
  DetectedAppSource,
  GroupGrant,
  PolicyConfig,
  VisibleWindowInfo,
} from '../types';
import {
  formatAppLabel,
  formatClockMinutes,
  groupBudget,
  isCurfewActiveAt,
  isValidDomainHost,
  isWindowCovering,
  normalizeProcessName,
  parseClockMinutes,
  PROTECTED_SYSTEM_PROCS,
  RECOGNIZED_BROWSERS,
} from '../engine/policy';
import { normalizeDomainInput } from '../engine/setupGuides';

interface RulesViewProps {
  config: PolicyConfig;
  runtime: DesktopRuntimeStatus;
  activeGrant: GroupGrant | null;
  policyDigest?: string;
  revision?: number;
  remoteReadOnly?: boolean;
  localGuardian?: boolean;
  nowMs?: number;
  onListWindows?: () => Promise<VisibleWindowInfo[]>;
  onListInstalledApps?: (forceRefresh?: boolean) => Promise<DetectedAppInfo[]>;
  onUpdateConfig: (next: PolicyConfig, auditTitle: string, auditDetail: string) => Promise<void>;
  onAskGuardian: (prefill: string, appHint?: string) => void;
  ruleDesk?: Desk;
  onCopyText: (text: string) => Promise<void>;
  onOpenCompanions?: () => void;
  onSubscribeVisitedHost?: (cb: (host: string) => void) => () => void;
  onSubscribeVisitedApp?: (cb: (processName: string) => void) => () => void;
  requestedCategory?: { id: number; category: number } | null;
  externalDraft?: { id: string; nextPolicy: PolicyConfig } | null;
  onExternalDraftConsumed?: () => void;
  appChangesVersion?: number;
}

export function parseDomainBatch(raw: string): { valid: string[]; invalid: string[] } {
  const tokens = String(raw || '')
    .split(/[\s,，;；、\r\n]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  const valid: string[] = [];
  const invalid: string[] = [];
  const seenValid = new Set<string>();
  const seenInvalid = new Set<string>();
  for (const token of tokens) {
    const clean = normalizeDomainInput(token);
    if (clean && clean.includes('.') && isValidDomainHost(clean)) {
      if (!seenValid.has(clean)) {
        seenValid.add(clean);
        valid.push(clean);
      }
    } else if (!seenInvalid.has(token)) {
      seenInvalid.add(token);
      invalid.push(token);
    }
  }
  return { valid, invalid };
}

const QUICK_PICK_EXCLUDED_PROCS = new Set(['vigil', 'electron']);

type DragOrigin =
  | { kind: 'detected' }
  | { kind: 'allowed' }
  | { kind: 'patterns' }
  | { kind: 'group'; groupId: string };

type DropTarget =
  | { kind: 'detected' }
  | { kind: 'allowed'; beforeApp?: string }
  | { kind: 'patterns'; beforeApp?: string }
  | { kind: 'group'; groupId: string; beforeApp?: string }
  | { kind: 'new-group' };

interface ActiveDragState {
  apps: string[];
  label: string;
  origin: DragOrigin;
  protectedApp: boolean;
  allProtected: boolean;
  protectionReason: string;
  target: DropTarget | null;
}

interface AppContextMenuState {
  x: number;
  y: number;
  apps: string[];
  label: string;
  origin: DragOrigin;
}

interface DetectedAppEntry {
  process: string;
  label: string;
  title: string;
  path?: string;
  source: DetectedAppSource;
  sources: DetectedAppSource[];
  protectedApp: boolean;
  protectionReason: string;
}

type AppFilterTab = 'all' | 'running' | 'installed' | 'system';

function isProtectedRestrictedApp(proc: string): { protectedApp: boolean; reason: string } {
  const clean = normalizeProcessName(proc);
  if (RECOGNIZED_BROWSERS.has(clean)) {
    return { protectedApp: true, reason: '浏览器 · 请在网站访问管控' };
  }
  if (PROTECTED_SYSTEM_PROCS.has(clean)) {
    return { protectedApp: true, reason: '系统受保护进程' };
  }
  return { protectedApp: false, reason: '' };
}

function insertInOrder(list: string[], item: string, beforeItem?: string): string[] {
  const cleanItem = normalizeProcessName(item);
  const filtered = list.filter((a) => normalizeProcessName(a) !== cleanItem);
  if (beforeItem) {
    const cleanBefore = normalizeProcessName(beforeItem);
    if (cleanBefore !== cleanItem) {
      const idx = filtered.findIndex((a) => normalizeProcessName(a) === cleanBefore);
      if (idx >= 0) {
        return [...filtered.slice(0, idx), cleanItem, ...filtered.slice(idx)];
      }
    }
  }
  return [...filtered, cleanItem];
}

function isSameTarget(a: DropTarget | null, b: DropTarget | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.kind !== b.kind) return false;
  if (a.kind === 'group' && b.kind === 'group') {
    return a.groupId === b.groupId && a.beforeApp === b.beforeApp;
  }
  if ((a.kind === 'allowed' && b.kind === 'allowed') || (a.kind === 'patterns' && b.kind === 'patterns')) {
    return a.beforeApp === b.beforeApp;
  }
  return true;
}

function parseDropZoneElement(el: Element): DropTarget | null {
  const raw = el.getAttribute('data-drop-zone');
  if (!raw) return null;
  if (raw === 'detected') return { kind: 'detected' };
  if (raw === 'allowed') return { kind: 'allowed' };
  if (raw === 'patterns') return { kind: 'patterns' };
  if (raw === 'new-group') return { kind: 'new-group' };
  if (raw.startsWith('group:')) {
    const groupId = raw.slice('group:'.length);
    return groupId ? { kind: 'group', groupId } : null;
  }
  return null;
}

function isTargetInvalidForApp(protectedApp: boolean, target: DropTarget | null): boolean {
  if (!protectedApp || !target) return false;
  return target.kind === 'patterns' || target.kind === 'group' || target.kind === 'new-group';
}

function computeSegments(startStr: string, endStr: string): { left: number; width: number }[] {
  const s = parseClockMinutes(startStr);
  const e = parseClockMinutes(endStr);
  if (s < 0 || e < 0) return [];
  if (s === e) return [{ left: 0, width: 100 }];
  if (s < e) {
    return [{ left: (s / 1440) * 100, width: ((e - s) / 1440) * 100 }];
  }
  return [
    { left: (s / 1440) * 100, width: ((1440 - s) / 1440) * 100 },
    { left: 0, width: (e / 1440) * 100 },
  ];
}

export function RulesView({
  config: live,
  revision,
  remoteReadOnly,
  localGuardian,
  runtime,
  activeGrant,
  policyDigest,
  nowMs,
  onListWindows,
  onListInstalledApps,
  onUpdateConfig: sign,
  onAskGuardian,
  ruleDesk,
  onCopyText,
  onOpenCompanions,
  onSubscribeVisitedHost,
  onSubscribeVisitedApp,
  requestedCategory,
  externalDraft,
  onExternalDraftConsumed,
  appChangesVersion,
}: RulesViewProps) {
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
  const [newGroupMinutes, setNewGroupMinutes] = useState(30);
  const [newGroupColor, setNewGroupColor] = useState('#2B6E5C');
  const [justCreatedGroupId, setJustCreatedGroupId] = useState<string | null>(null);
  const [appPoolCollapsed, setAppPoolCollapsed] = useState(false);

  const isRemoteManaged =
    runtime.authorityMode === 'external_pa' ||
    remoteReadOnly === true;
  const [draft, setDraft] = useState<{ digest?: string; base: PolicyConfig; steps: PolicyConfig[] }>();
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
  const [invalid, setInvalid] = useState<{ field: string; message: string }>();
  const [dragState, setDragState] = useState<ActiveDragState | null>(null);
  const [dragNotice, setDragNotice] = useState('');
  const [selectedApps, setSelectedApps] = useState<Set<string>>(() => new Set());
  const [brushMode, setBrushMode] = useState(false);
  const [brushingActive, setBrushingActive] = useState(false);
  const [contextMenu, setContextMenu] = useState<AppContextMenuState | null>(null);

  const reject = (field: string, message: string) => setInvalid({ field, message });
  const feedback = (field: string) =>
    invalid?.field === field && (
      <span className="rule-feedback" id="rule-feedback" role="alert">
        {invalid.message}
      </span>
    );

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
  const canSign = Boolean(runtime.signatureValid && policyDigest && !stale && !saving && changes.length);

  // Refs for fresh state inside window pointer drag listeners
  const configRef = useRef(config);
  configRef.current = config;
  const isRemoteRef = useRef(isRemoteManaged);
  isRemoteRef.current = isRemoteManaged;
  const ghostRef = useRef<HTMLDivElement>(null);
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
    setDraft(undefined);
    setReview(false);
    setError('');
    setEditSession(null);
  }, []);

  const stage = useCallback(
    (next: PolicyConfig) => {
      if (saving || stale || isRemoteManaged) return;
      setInvalid(undefined);
      setSigned(false);
      const base = draft?.base ?? live;
      if (!ruleChanges(base, next).length) {
        setInvalid(undefined);
        setDraft(undefined);
        setReview(false);
        setError('');
        return;
      }
      setError('');
      setDraft({ base, digest: policyDigest, steps: [...(draft?.steps ?? []).slice(-49), next] });
    },
    [draft, isRemoteManaged, live, policyDigest, saving, stale],
  );
  const stageRef = useRef(stage);
  stageRef.current = stage;

  const restoreConfig = useCallback(
    (target: PolicyConfig) => {
      if (!draft || stale) return;
      setInvalid(undefined);
      setError('');
      if (!ruleChanges(draft.base, target).length) {
        setDraft(undefined);
        setReview(false);
        return;
      }
      setDraft({
        base: draft.base,
        digest: policyDigest,
        steps: [...draft.steps.slice(-49), target],
      });
    },
    [draft, policyDigest, stale],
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
    setDraft({
      base: live,
      digest: policyDigest,
      steps: [externalDraft.nextPolicy],
    });
    if (onListWindows || onListInstalledApps) {
      void refreshDetectedApps(true);
    }
    onExternalDraftConsumed?.();
  }, [externalDraft, live, policyDigest, onListWindows, onListInstalledApps, refreshDetectedApps, onExternalDraftConsumed]);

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

  // Global pointer listeners for 60fps custom drag ghost, marquee lasso select, & hit testing
  const finishDrag = useCallback(
    (cancelled: boolean) => {
      const p = pendingDragRef.current;
      pendingDragRef.current = null;
      document.body.classList.remove('rule-is-dragging');
      if (p) {
        if (p.active) {
          if (!cancelled && p.target) {
            performMoveApps(p.apps, p.origin, p.target);
          }
        } else if (!cancelled && p.origin.kind === 'detected') {
          toggleChipSelection(p.primaryApp, p.shiftKey);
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
    const updateGhostPosition = (x: number, y: number) => {
      if (ghostRef.current) {
        ghostRef.current.style.transform = `translate3d(${Math.round(x + 12)}px, ${Math.round(y - 18)}px, 0) scale(1.06) rotate(-1.5deg)`;
      }
    };

    const hitTest = (x: number, y: number): DropTarget | null => {
      const stack = document.elementsFromPoint(x, y);

      for (const el of stack) {
        if (
          el.classList?.contains('rule-drag-ghost') ||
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
        window.requestAnimationFrame(() => updateGhostPosition(e.clientX, e.clientY));
      } else {
        updateGhostPosition(e.clientX, e.clientY);
      }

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
      if (e.defaultPrevented || document.querySelector('dialog[open], [aria-modal=true]')) return;
      if (e.key === 'Escape') {
        if (pendingBrushRef.current) {
          finishBrush(true);
        } else if (pendingDragRef.current) {
          finishDrag(true);
        } else if (contextMenuRef.current) {
          setContextMenu(null);
        } else if (selectedAppsRef.current.size > 0) {
          setSelectedApps(new Set());
        }
      }
    };

    window.addEventListener('pointermove', onPointerMove, true);
    window.addEventListener('pointerup', onPointerUp, true);
    window.addEventListener('pointercancel', onPointerCancel, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointermove', onPointerMove, true);
      window.removeEventListener('pointerup', onPointerUp, true);
      window.removeEventListener('pointercancel', onPointerCancel, true);
      window.removeEventListener('keydown', onKeyDown);
      document.body.classList.remove('rule-is-dragging');
    };
  }, [finishDrag, finishBrush]);

  // Dismiss context menu on outside click, scroll, or resize
  useEffect(() => {
    if (!contextMenu) return;
    const onDown = (e: PointerEvent) => {
      if (contextMenuRef.current && contextMenuRef.current.contains(e.target as Node)) return;
      setContextMenu(null);
    };
    const onDismiss = () => setContextMenu(null);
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

  const openAppContextMenu = (e: React.MouseEvent, app: string, origin: DragOrigin) => {
    if (isRemoteManaged || saving || Boolean(stale)) return;
    e.preventDefault();
    e.stopPropagation();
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

    // Clamp position inside viewport
    const menuW = 236;
    const estimatedH = Math.min(380, 175 + configRef.current.appGroups.length * 34);
    const x = Math.max(8, Math.min(e.clientX, window.innerWidth - menuW - 8));
    const y = Math.max(8, Math.min(e.clientY, window.innerHeight - estimatedH - 8));
    setContextMenu({ x, y, apps: targetApps, label, origin });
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
        await ruleDesk.run(() => ruleDesk.request!(input), result => {
          if (!result.ruleProposals?.some(row => row.from === 'device' && row.peerId === signer.id && row.status === 'pending')) {
            throw new Error('未确认提案状态，请刷新后核对。草稿已保留。');
          }
          pageRoot.current?.scrollIntoView({ block: 'start', behavior: 'smooth' });
          resetDraft();
          setEditingGroupId(null);
        });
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

  const handleGroupMinutesChange = (group: AppGroup, delta: number) => {
    const nextMins = Math.max(0, Math.min(1440, group.minutes + delta));
    stage({
      ...config,
      appGroups: config.appGroups.map((g) => (g.id === group.id ? { ...g, minutes: nextMins } : g)),
    });
  };

  const assistantDomains = config.assistantDomains ?? [];

  const applyDomainsToTarget = useCallback(
    (target: 'allowed' | 'assistant' | 'blocked', domains: string[]): string[] => {
      const cur = configRef.current;
      const curAssistant = cur.assistantDomains ?? [];
      if (target === 'allowed') {
        const added = domains.filter((d) => !cur.allowedDomains.includes(d));
        if (!added.length) return [];
        const addSet = new Set(added);
        stageRef.current({
          ...cur,
          blockedDomains: cur.blockedDomains.filter((d) => !addSet.has(d)),
          allowedDomains: [...cur.allowedDomains, ...added],
        });
        return added;
      }
      if (target === 'assistant') {
        const added = domains.filter((d) => !curAssistant.includes(d));
        if (!added.length) return [];
        const addSet = new Set(added);
        stageRef.current({
          ...cur,
          blockedDomains: cur.blockedDomains.filter((d) => !addSet.has(d)),
          assistantDomains: [...curAssistant, ...added],
        });
        return added;
      }
      const added = domains.filter((d) => !cur.blockedDomains.includes(d));
      if (!added.length) return [];
      const addSet = new Set(added);
      stageRef.current({
        ...cur,
        allowedDomains: cur.allowedDomains.filter((d) => !addSet.has(d)),
        assistantDomains: curAssistant.filter((d) => !addSet.has(d)),
        blockedDomains: [...cur.blockedDomains, ...added],
      });
      return added;
    },
    [],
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
      const clean = normalizeProcessName(proc);
      if (!clean || QUICK_PICK_EXCLUDED_PROCS.has(clean)) return false;
      const cur = configRef.current;
      if (target.kind === 'allowed') {
        if (cur.allowed.some((a) => normalizeProcessName(a) === clean)) return false;
        stageRef.current({
          ...cur,
          allowed: [...cur.allowed, clean],
          patterns: cur.patterns.filter((p) => normalizeProcessName(p) !== clean),
          appGroups: cur.appGroups.map((g) => ({
            ...g,
            apps: g.apps.filter((a) => normalizeProcessName(a) !== clean),
          })),
        });
        return true;
      }
      if (isProtectedRestrictedApp(clean).protectedApp) return false;
      if (target.kind === 'patterns') {
        if (cur.patterns.some((p) => normalizeProcessName(p) === clean)) return false;
        stageRef.current({
          ...cur,
          allowed: cur.allowed.filter((a) => normalizeProcessName(a) !== clean),
          patterns: [...cur.patterns, clean],
        });
        return true;
      }
      const grp = cur.appGroups.find((g) => g.id === target.groupId);
      if (!grp || grp.apps.some((a) => normalizeProcessName(a) === clean)) return false;
      stageRef.current({
        ...cur,
        allowed: cur.allowed.filter((a) => normalizeProcessName(a) !== clean),
        appGroups: cur.appGroups.map((g) =>
          g.id === target.groupId
            ? { ...g, apps: [...g.apps, clean] }
            : { ...g, apps: g.apps.filter((a) => normalizeProcessName(a) !== clean) },
        ),
      });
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
    const palette = ['#2B6E5C', '#C85A32', '#4E6B8A', '#7D5A8B', '#8E7340', '#B03A3A'];
    const id = `grp-${Date.now().toString(36)}`;
    const parsedMinutes = Number(newGroupMinutes);
    const nextGroup: AppGroup = {
      id,
      label,
      apps,
      start: newGroupStart,
      end: newGroupEnd,
      minutes: Math.max(0, Math.min(1440, Number.isFinite(parsedMinutes) ? Math.round(parsedMinutes) : 30)),
      usedMinutes: 0,
      color: newGroupColor || palette[config.appGroups.length % palette.length],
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
    setNewGroupColor(palette[(config.appGroups.length + 1) % palette.length]);
    setShowNewGroupForm(false);
    setJustCreatedGroupId(id);
    window.setTimeout(() => {
      document.querySelector(`[data-group-card-id="${id}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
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

  return (
    <div ref={pageRoot} className="rule-pages" onDragStart={(e) => e.preventDefault()}>
      <header className="rule-console" data-signed={success}>
        <div className="rule-status">
          <div className="rule-identity" role="status">
            <span className="rule-seal" key={success ? 'signed' : 'status'}>
              {saving ? (
                <LoaderCircle className="rule-spin" />
              ) : isRemoteManaged ? (
                <Lock />
              ) : draft || !runtime.signatureValid ? (
                <FilePenLine />
              ) : (
                <ShieldCheck />
              )}
            </span>
            <div>
              <strong>
                {saving
                  ? localGuardian ? '正在提交提案…' : '正在签名并验证…'
                  : stale
                    ? '规则已更新，请重新编辑'
                    : success
                      ? '已签名并生效'
                      : draft
                        ? `草稿 · ${changes.length} 项变更`
                        : isRemoteManaged
                          ? localGuardian
                            ? '守护者保护中'
                            : '当前规则只读保护'
                          : '编辑守护规则'}
              </strong>
              <small>
                {!runtime.signatureValid || !policyDigest
                  ? '签名未验证，暂时无法提交'
                  : draft && !stale
                    ? `签名前仍执行第 ${revision} 版`
                    : `已验签 · 第 ${revision} 版 · ${policyDigest.slice(0, 10)}`}
              </small>
            </div>
          </div>
          {draft ? (
            <div className="rule-actions">
              {!stale && (
                <button
                  className="btn btn-sm"
                  disabled={saving}
                  onClick={() => {
                    if (draft.steps.length === 1) return resetDraft();
                    setDraft({ ...draft, steps: draft.steps.slice(0, -1) });
                    setError('');
                  }}
                >
                  <Undo2 size={14} />
                  撤销
                </button>
              )}
              <button className="btn btn-ghost btn-sm" disabled={saving} onClick={resetDraft}>
                放弃草稿
              </button>
              {!stale && (
                <button
                  className="btn btn-primary btn-sm"
                  disabled={saving}
                  aria-expanded={expanded}
                  aria-controls="rule-review"
                  onClick={() => setReview(!review)}
                >
                  {review ? '继续编辑' : '核对变更'}
                  <ChevronDown size={14} />
                </button>
              )}
            </div>
          ) : isRemoteManaged ? (
            <div className="rule-actions">
              <button
                className="btn btn-primary btn-sm"
                onClick={() => onAskGuardian('我想调整一下应用组或休息时段，可以帮我看下吗？')}
              >
                <MessageSquare size={14} />
                {localGuardian ? '申请额外时长' : '申请调整'}
              </button>
            </div>
          ) : (
            <span className="rule-hint">
              {localGuardian ? '核对变更后，交给助手签署' : '可跨分类编辑，核对后统一签名生效'}
            </span>
          )}
        </div>
        <div className="rule-fold" id="rule-review" data-open={expanded} inert={!expanded}>
          <div className="rule-review">
            <ol>
              {changes.map((line, i) => (
                <li key={i}>{line}</li>
              ))}
            </ol>
            {activeGrant && <p>重新签名会结束当前应用组加时。</p>}
            {error && <p role="alert">{error}</p>}
            <div className="rule-actions">
              {localGuardian && collaborators.length > 1 && (
                <select aria-label="签署助手" className="text-input" value={signer?.id ?? ''}
                  onChange={e => selectPeer(e.target.value)}>
                  <option value="">选择签署助手</option>
                  {collaborators.map(p => <option key={p.id} value={p.id}>{agentLabel(p.id, p.name)} · {p.id.slice(0, 8)}</option>)}
                </select>
              )}
              {localGuardian && !collaborators.length ? (
                onOpenCompanions ? <button className="btn btn-primary" onClick={onOpenCompanions}>设置外部助手</button>
                  : <p>请先在本机桌面端开启规则协作</p>
              ) : (
                <button className="btn btn-primary" disabled={!canSign || !!(localGuardian &&
                  (!signer || waiting || ruleDesk?.busy || ruleDesk?.failure))} onClick={commit}>
                  <ShieldCheck size={16} />
                  {localGuardian ? waiting ? '已有提案待签署' : signer ? '交给 ' + agentLabel(signer.id, signer.name) + ' 签署' : '提交提案'
                    : saving ? '正在签名…' : '签名并应用'}
                </button>
              )}
            </div>
          </div>
        </div>
      </header>

      {ruleDesk && <RuleInbox desk={ruleDesk} copy={onCopyText} hasDraft={!!draft} onSetup={onOpenCompanions} now={nowDate.getTime()} />}

      <div className="rule-body" onInput={() => setInvalid(undefined)} inert={saving || Boolean(stale)}>
        <nav className="rule-selector" aria-label="规则类别" data-tour="rules-tabs">
          <span
            className="rule-cursor"
            aria-hidden="true"
            style={{ transform: `translateX(calc(${category * 100}% + ${category * 6}px))` }}
          />
          {categories.map(([label, Icon], i) => (
            <button key={label} data-tour={`rules-tab-${i}`} aria-pressed={category === i} onClick={() => switchCategory(i)}>
              <Icon size={17} />
              {label}
            </button>
          ))}
        </nav>

        {/* 1. Curfew & Schedule */}
        {category === 0 && (
          <section className={`card ${panelAnimClass}`} key="cat-schedule" data-tour="rules-curfew">
            <div className="card-header">
              <h2 className="card-title">
                <Clock size={17} />
                夜间休息
              </h2>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span
                  className={`chip ${curfewActive ? 'chip-crimson' : config.curfew.enabled ? 'chip-emerald' : ''}`}
                >
                  {curfewActive
                    ? '夜间休息时段'
                    : config.curfew.enabled
                      ? '日间守护运行'
                      : '夜间宵禁未开启'}{' '}
                  · {formatClockMinutes(inspectMinute)}
                </span>
                {!isRemoteManaged && (
                  <label
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 6,
                      fontSize: 12.5,
                      color: 'var(--ink-secondary)',
                      cursor: 'pointer',
                    }}
                  >
                    <input
                      type="checkbox"
                      className="switch-input"
                      checked={config.curfew.enabled}
                      onChange={(e) =>
                        stage({ ...config, curfew: { ...config.curfew, enabled: e.target.checked } })
                      }
                    />
                    <span>夜间宵禁</span>
                  </label>
                )}
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  aria-expanded={showSimulator}
                  onClick={() => {
                    setShowSimulator((v) => !v);
                    setSimMinute(realMinute);
                    setSimDow(realDow);
                  }}
                >
                  <SlidersHorizontal size={13} />
                  {showSimulator ? '收起推演' : '推演其他时段'}
                </button>
              </div>
            </div>

            {!isRemoteManaged && (
              <div className="rule-fold" data-open={config.curfew.enabled} inert={!config.curfew.enabled}>
                <div className="rule-fold-inner">
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 10,
                      padding: '4px 4px 10px',
                      flexWrap: 'wrap',
                      fontSize: 12.5,
                      color: 'var(--ink-secondary)',
                    }}
                  >
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      <span>工作日每晚</span>
                      <input
                        type="time"
                        aria-label="工作日宵禁开始时间"
                        className="text-input mono"
                        style={{ height: 34, fontSize: 12.5 }}
                        value={config.curfew.weekdayStart}
                        onChange={(e) => {
                          if (parseClockMinutes(e.target.value) < 0) return;
                          stage({ ...config, curfew: { ...config.curfew, weekdayStart: e.target.value } });
                        }}
                      />
                    </label>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      <span>周末每晚</span>
                      <input
                        type="time"
                        aria-label="周末宵禁开始时间"
                        className="text-input mono"
                        style={{ height: 34, fontSize: 12.5 }}
                        value={config.curfew.weekendStart}
                        onChange={(e) => {
                          if (parseClockMinutes(e.target.value) < 0) return;
                          stage({ ...config, curfew: { ...config.curfew, weekendStart: e.target.value } });
                        }}
                      />
                    </label>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      <span>至次日</span>
                      <input
                        type="time"
                        aria-label="夜间宵禁结束时间"
                        className="text-input mono"
                        style={{ height: 34, fontSize: 12.5 }}
                        value={config.curfew.end}
                        onChange={(e) => {
                          if (parseClockMinutes(e.target.value) < 0) return;
                          stage({ ...config, curfew: { ...config.curfew, end: e.target.value } });
                        }}
                      />
                    </label>
                  </div>
                </div>
              </div>
            )}

            <div className="ribbon-wrapper">
              <div className="ribbon-ticks" style={{ paddingLeft: 108 }}>
                <span>00:00</span>
                <span>06:00</span>
                <span>12:00</span>
                <span>18:00</span>
                <span>24:00</span>
              </div>

              <div className="ribbon-lanes">
                <div className="ribbon-lane">
                  <div className="ribbon-lane-label" style={{ color: 'var(--crimson)' }}>
                    夜间休息
                    <small>{config.curfew.enabled ? `${curfewStartDisplay}–${config.curfew.end}` : '未开启'}</small>
                  </div>
                  <div className="ribbon-track">
                    {curfewSegments.map((seg, i) => (
                      <div
                        key={i}
                        className="ribbon-segment"
                        style={{ left: `${seg.left}%`, width: `${seg.width}%`, background: 'var(--crimson)' }}
                      />
                    ))}
                    <div className="ribbon-needle" style={{ left: `${needlePercent}%` }} />
                  </div>
                </div>

                {config.appGroups.map((group) => {
                  const segs = computeSegments(group.start, group.end);
                  const inWin = isWindowCovering(group.start, group.end, inspectMinute) && !curfewActive;
                  return (
                    <div key={group.id} className="ribbon-lane">
                      <div className="ribbon-lane-label" title={group.label}>
                        {group.label}
                        <small>
                          {group.start}–{group.end}
                        </small>
                        <small>每日 {group.minutes} 分钟</small>
                      </div>
                      <div className="ribbon-track">
                        {segs.map((seg, i) => (
                          <div
                            key={i}
                            className="ribbon-segment"
                            style={{
                              left: `${seg.left}%`,
                              width: `${seg.width}%`,
                              background: group.color,
                              opacity: inWin ? 0.92 : 0.42,
                            }}
                          />
                        ))}
                        <div className="ribbon-needle" style={{ left: `${needlePercent}%` }} />
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="rule-fold" data-open={showSimulator} inert={!showSimulator}>
                <div className="rule-fold-inner">
                  <div className="scrubber-controls">
                    <input
                      type="range"
                      min={0}
                      max={1439}
                      step={5}
                      value={simMinute}
                      aria-label="模拟时间推演滑块"
                      className="range-slider"
                      onChange={(e) => setSimMinute(Number(e.target.value))}
                    />
                    <button type="button" className="btn btn-sm" onClick={() => setSimDow(isWeekend ? 3 : 5)}>
                      {isWeekend ? '周末作息' : '工作日作息'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => {
                        setSimMinute(realMinute);
                        setSimDow(realDow);
                      }}
                    >
                      <RotateCcw size={13} />
                      回到此刻
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </section>
        )}

        {/* 2. App Window Control */}
        {category === 1 && (
          <section className={`card ${panelAnimClass}`} key="cat-apps" data-tour="rules-apps">
            <div className="card-header">
              <h2 className="card-title">
                <Layers size={17} />
                应用窗口管控
              </h2>
              {!isRemoteManaged && (
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    aria-expanded={showNewGroupForm}
                    onClick={() => setShowNewGroupForm((v) => !v)}
                  >
                    {showNewGroupForm ? <X size={13} /> : <Plus size={13} />}
                    {showNewGroupForm ? '收起' : '新建应用组'}
                  </button>
                  <ModePreview config={config} apply={()=>stage({...config,mode:config.mode==='whitelist'?'blacklist':'whitelist'})}/>
                </div>
              )}
            </div>

            <RuleGuide config={config}/>
            <BackgroundShieldExample />
            {/* Detected Apps Pool (hybrid: running + installed + system apps) */}
            <div
              className="detected-apps-card"
              {...dropZoneProps('detected', (t) => t.kind === 'detected', false)}
            >
              <div className="detected-apps-head">
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <span className="detected-apps-title">
                    <Monitor size={14} />
                    应用库（{appCounts.all} 个）
                  </span>
                  {!isRemoteManaged && (
                    <span className="detected-apps-hint">
                      {isDragging
                        ? '拖放至此处可从原分组/清单移出'
                        : '已聚合运行中、已安装与系统应用，可搜索并自由拖放'}
                    </span>
                  )}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  {(onListWindows || onListInstalledApps) && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={detectLoading}
                      onClick={() => void refreshDetectedApps(true)}
                    >
                      <RefreshCw size={12} className={detectLoading ? 'rule-spin' : ''} />
                      {detectLoading ? '扫描中…' : '刷新'}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => setAppPoolCollapsed((v) => !v)}
                  >
                    {appPoolCollapsed ? '展开应用库' : '收起'}
                  </button>
                </div>
              </div>

              {!appPoolCollapsed && detectedApps.length > 0 && (
                <div className="detected-apps-toolbar">
                  <div className="detected-source-tabs" role="tablist" aria-label="应用来源筛选">
                    {(
                      [
                        ['all', `全部 ${appCounts.all}`],
                        ['running', `运行中 ${appCounts.running}`],
                        ['installed', `已安装 ${appCounts.installed}`],
                        ['system', `系统应用 ${appCounts.system}`],
                      ] as const
                    ).map(([id, text]) => (
                      <button
                        key={id}
                        type="button"
                        role="tab"
                        aria-selected={appFilterTab === id}
                        className={`pill-choice sm ${appFilterTab === id ? 'active' : ''}`}
                        onClick={() => setAppFilterTab(id)}
                      >
                        {text}
                      </button>
                    ))}
                  </div>
                  {!isRemoteManaged && (
                    <button
                      type="button"
                      className={`pill-choice sm ${brushMode ? 'active' : ''}`}
                      aria-pressed={brushMode}
                      title="开启后可直接在应用上按住涂抹多选或取消选中"
                      onClick={() => setBrushMode((v) => !v)}
                    >
                      <Pencil size={11} />
                      {brushMode ? '涂抹多选中' : '涂抹多选'}
                    </button>
                  )}
                  <div className="detected-search-wrap">
                    <Search size={13} className="detected-search-icon" />
                    <input
                      type="text"
                      className="text-input detected-search-input"
                      aria-label="搜索应用名或进程名"
                      placeholder="搜索应用名或进程名…"
                      value={appSearch}
                      onChange={(e) => setAppSearch(e.target.value)}
                    />
                    {appSearch && (
                      <button
                        type="button"
                        className="detected-search-clear"
                        aria-label="清除搜索"
                        onClick={() => setAppSearch('')}
                      >
                        <X size={12} />
                      </button>
                    )}
                  </div>
                </div>
              )}

              {!appPoolCollapsed && (
              <div
                ref={gridRef}
                className="detected-apps-grid"
                data-brush-mode={brushMode ? 'true' : undefined}
                data-brushing={brushingActive ? 'true' : undefined}
                onPointerDown={startBrushSelect}
              >
                {detectedApps.length === 0 ? (
                  <span className="detected-app-empty">
                    {(!onListWindows && !onListInstalledApps) || !runtime.isDesktop
                      ? '当前非桌面端环境，暂无法扫描本机应用；下方已配置的应用仍可自由拖拽。'
                      : detectLoading
                        ? '正在扫描运行中、已安装与系统应用…'
                        : detectLoadedOnce
                          ? '暂未检测到应用，可点击“刷新”重新扫描。'
                          : '正在准备应用扫描…'}
                  </span>
                ) : filteredDetectedApps.length === 0 ? (
                  <span className="detected-app-empty">
                    当前筛选或搜索下没有匹配的应用
                  </span>
                ) : (
                  filteredDetectedApps.map((entry, idx) => {
                    const placement = appPlacementMap.get(entry.process);
                    const draggingSelf = isChipDragging(entry.process, 'detected');
                    const isSelected = selectedApps.has(entry.process);
                    const isRunning = entry.sources.includes('running');
                    const isSystemOnly = entry.sources.includes('system') && !entry.sources.includes('installed');
                    return (
                      <div
                        key={entry.process}
                        className="rule-drag-chip"
                        style={
                          {
                            '--chip-i': Math.min(idx, 14),
                            ...(placement?.color ? { '--chip-color': placement.color } : {}),
                          } as React.CSSProperties
                        }
                        data-app-chip={entry.process}
                        data-selected={isSelected ? 'true' : undefined}
                        data-dragging={draggingSelf ? 'true' : undefined}
                        data-placed={placement?.kind}
                        data-protected={entry.protectedApp ? 'true' : undefined}
                        title={
                          [
                            entry.label !== entry.process ? `${entry.label} (${entry.process})` : entry.process,
                            isRunning ? '运行中' : isSystemOnly ? '系统应用' : '已安装',
                            entry.title ? `窗口：${entry.title}` : '',
                            entry.path ? `路径：${entry.path}` : '',
                            entry.protectedApp ? entry.protectionReason : '',
                            !isRemoteManaged
                              ? brushMode
                                ? '按住涂抹多选/取消 · 右键设置分组'
                                : '点击多选 · 空白处涂抹累加 · 右键设置分组 · 拖拽移动'
                              : '',
                          ]
                            .filter(Boolean)
                            .join(' · ')
                        }
                        onPointerDown={(e) => startChipDrag(e, entry.process, { kind: 'detected' })}
                        onContextMenu={(e) => openAppContextMenu(e, entry.process, { kind: 'detected' })}
                      >
                        {isSelected ? (
                          <Check size={12} className="rule-select-check" />
                        ) : (
                          !isRemoteManaged && <GripVertical size={12} className="rule-grip" />
                        )}
                        {isRunning && <span className="rule-live-dot" aria-label="运行中" />}
                        <span>{entry.label}</span>
                        {entry.protectedApp ? (
                          <span className="rule-chip-tag">
                            {RECOGNIZED_BROWSERS.has(entry.process) ? '浏览器' : '系统'}
                          </span>
                        ) : placement ? (
                          <span className="rule-chip-tag">{placement.label}</span>
                        ) : isSystemOnly ? (
                          <span className="rule-chip-tag">系统</span>
                        ) : (
                          <span className="rule-chip-tag">未分配</span>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
              )}

              {!isRemoteManaged && (
                <div className="rule-fold" data-open={selectedApps.size > 0} inert={selectedApps.size === 0}>
                  <div className="rule-fold-inner">
                    <div className="rule-batch-bar">
                      <span className="rule-batch-count">
                        已选 <strong>{selectedApps.size}</strong> 个应用
                      </span>
                      <div className="rule-batch-actions">
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() =>
                            performMoveApps(Array.from(selectedApps), { kind: 'detected' }, { kind: 'allowed' })
                          }
                        >
                          设为不限时
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() =>
                            performMoveApps(Array.from(selectedApps), { kind: 'detected' }, { kind: 'patterns' })
                          }
                        >
                          加入受限
                        </button>
                        {config.appGroups.map((g) => (
                          <button
                            key={g.id}
                            type="button"
                            className="btn btn-sm"
                            onClick={() =>
                              performMoveApps(
                                Array.from(selectedApps),
                                { kind: 'detected' },
                                { kind: 'group', groupId: g.id },
                              )
                            }
                          >
                            <span className="group-swatch" style={{ background: g.color }} />
                            移至 {g.label}
                          </button>
                        ))}
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() =>
                            performMoveApps(Array.from(selectedApps), { kind: 'detected' }, { kind: 'new-group' })
                          }
                        >
                          <Plus size={12} />
                          新建分组
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => {
                            const next = new Set(selectedApps);
                            for (const e of filteredDetectedApps) next.add(e.process);
                            setSelectedApps(next);
                          }}
                        >
                          全选当前
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => setSelectedApps(new Set())}
                        >
                          取消选择
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {dragNotice && (
                <span className="rule-feedback" role="alert">
                  {dragNotice}
                </span>
              )}
            </div>

            {config.mode === 'whitelist' ? (
              <div
                className="app-list-editor-card"
                {...dropZoneProps('allowed', (t) => t.kind === 'allowed', false)}
              >
                <div className="app-list-editor-head">
                  <div style={{ minWidth: 0 }}>
                    <strong style={{ fontSize: 13.5 }}>
                      其他应用与网站每天共享 {config.dailyLimitMinutes} 分钟
                    </strong>
                  </div>
                  {!isRemoteManaged && (
                    <div style={{ display: 'flex', gap: 5, flexShrink: 0 }}>
                      {[-5, 5].map((delta) => (
                        <button
                          key={delta}
                          type="button"
                          className="btn btn-sm"
                          onClick={() => {
                            const dailyLimitMinutes = Math.min(
                              1440,
                              Math.max(0, config.dailyLimitMinutes + delta),
                            );
                            stage({ ...config, dailyLimitMinutes });
                          }}
                        >
                          {delta > 0 ? '+5m' : '-5m'}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {recordingAppTarget && (
                  <div className="domain-record-banner" role="status">
                    <span className="domain-record-dot" aria-hidden="true" />
                    <span>
                      正在录制应用到「
                      {recordingAppTarget.kind === 'allowed'
                        ? '不限时白名单'
                        : recordingAppTarget.kind === 'patterns'
                          ? '受限应用列表'
                          : config.appGroups.find((g) => g.id === recordingAppTarget.groupId)?.label || '应用组'}
                      」· 切换到对应应用窗口即可自动添加，完成后点击悬浮球返回
                      {recordedApps.length > 0
                        ? `（已录 ${recordedApps.length} 个，最新：${formatAppLabel(recordedApps[recordedApps.length - 1])}）`
                        : ''}
                    </span>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => {
                        setRecordingAppTarget(null);
                        setRecordedApps([]);
                      }}
                    >
                      停止录制
                    </button>
                  </div>
                )}

                <div className="app-list-subhead">
                  <span className="field-label">
                    不限时应用白名单（{config.allowed.length} 个）
                  </span>
                  {!isRemoteManaged && (
                    <span className="detected-apps-hint">拖入此处即可不限时（夜间宵禁仍优先，需签名后生效）</span>
                  )}
                  {runtime.isDesktop && !isRemoteManaged && onSubscribeVisitedApp && (
                    <button
                      type="button"
                      className={`pill-choice sm ${recordingAppTarget?.kind === 'allowed' ? 'active domain-record-btn-on' : ''}`}
                      onClick={() => toggleAppRecording({ kind: 'allowed' })}
                    >
                      {recordingAppTarget?.kind === 'allowed' ? '● 停止录制' : '● 录制应用'}
                    </button>
                  )}
                </div>

                <div className="domain-list-wrap">
                  {config.allowed.length === 0 && (
                    <span style={{ fontSize: 12, color: 'var(--ink-tertiary)' }}>
                      暂未添加不限时应用（可将上方应用拖入此处）
                    </span>
                  )}
                  {config.allowed.map((app) => (
                    <span
                      key={app}
                      className="domain-pill allow rule-drag-chip"
                      title={`${app}${!isRemoteManaged ? ' · 可拖拽排序或移至其他分组' : ''}`}
                      data-drop-app={app}
                      data-drop-app-zone="allowed"
                      data-dragging={isChipDragging(app, 'allowed') ? 'true' : undefined}
                      data-drop-before={isDropBefore('allowed', app) ? 'true' : undefined}
                      onPointerDown={(e) => startChipDrag(e, app, { kind: 'allowed' })}
                      onContextMenu={(e) => openAppContextMenu(e, app, { kind: 'allowed' })}
                    >
                      {!isRemoteManaged && <GripVertical size={11} className="rule-grip" />}
                      {formatAppLabel(app)}
                      {!isRemoteManaged && (
                        <button
                          type="button"
                          aria-label={`移除不限时应用 ${app}`}
                          onClick={() => handleRemoveAllowedApp(app)}
                        >
                          <X size={11} />
                        </button>
                      )}
                    </span>
                  ))}
                </div>

                {!isRemoteManaged && (
                  <form
                    style={{ display: 'flex', gap: 8 }}
                    onSubmit={(e) => {
                      e.preventDefault();
                      handleAddAllowedApp(newAllowedApp);
                    }}
                  >
                    <input
                      className="text-input mono"
                      style={{ height: 32, fontSize: 12 }}
                      placeholder="添加不限时进程名，例如 obsidian、notion"
                      aria-invalid={invalid?.field === 'allowApp'}
                      aria-describedby={invalid?.field === 'allowApp' ? 'rule-feedback' : undefined}
                      value={newAllowedApp}
                      onChange={(e) => setNewAllowedApp(e.target.value)}
                    />
                    <button type="submit" className="btn btn-sm" style={{ height: 32 }}>
                      <Plus size={13} />
                      添加
                    </button>
                    {feedback('allowApp')}
                  </form>
                )}
              </div>
            ) : (
              <div
                className="app-list-editor-card"
                {...dropZoneProps(
                  'patterns',
                  (t) => t.kind === 'patterns',
                  Boolean(dragState?.allProtected),
                )}
              >
                <div className="app-list-subhead">
                  <span className="field-label">
                    受限应用列表（黑名单模式 · {config.patterns.length} 个）
                  </span>
                  {!isRemoteManaged && (
                    <span className="detected-apps-hint">拖入此处即可加入受限清单</span>
                  )}
                  {runtime.isDesktop && !isRemoteManaged && onSubscribeVisitedApp && (
                    <button
                      type="button"
                      className={`pill-choice sm ${recordingAppTarget?.kind === 'patterns' ? 'active domain-record-btn-on' : ''}`}
                      onClick={() => toggleAppRecording({ kind: 'patterns' })}
                    >
                      {recordingAppTarget?.kind === 'patterns' ? '● 停止录制' : '● 录制应用'}
                    </button>
                  )}
                </div>

                <div className="domain-list-wrap">
                  {config.patterns.length === 0 && (
                    <span style={{ fontSize: 12, color: 'var(--ink-tertiary)' }}>
                      暂未添加受限应用（可将上方应用拖入此处）
                    </span>
                  )}
                  {config.patterns.map((app) => (
                    <span
                      key={app}
                      className="domain-pill block rule-drag-chip"
                      title={`${app}${!isRemoteManaged ? ' · 可拖拽排序或移至其他分组' : ''}`}
                      data-drop-app={app}
                      data-drop-app-zone="patterns"
                      data-dragging={isChipDragging(app, 'patterns') ? 'true' : undefined}
                      data-drop-before={isDropBefore('patterns', app) ? 'true' : undefined}
                      onPointerDown={(e) => startChipDrag(e, app, { kind: 'patterns' })}
                      onContextMenu={(e) => openAppContextMenu(e, app, { kind: 'patterns' })}
                    >
                      {!isRemoteManaged && <GripVertical size={11} className="rule-grip" />}
                      {formatAppLabel(app)}
                      {!isRemoteManaged && (
                        <button
                          type="button"
                          aria-label={`移除受限应用 ${app}`}
                          onClick={() => handleRemovePatternApp(app)}
                        >
                          <X size={11} />
                        </button>
                      )}
                    </span>
                  ))}
                </div>

                {!isRemoteManaged && (
                  <form
                    style={{ display: 'flex', gap: 8 }}
                    onSubmit={(e) => {
                      e.preventDefault();
                      handleAddPatternApp(newPatternApp);
                    }}
                  >
                    <input
                      className="text-input mono"
                      style={{ height: 32, fontSize: 12 }}
                      placeholder="添加受限进程名，例如 steam、discord"
                      aria-invalid={invalid?.field === 'pattern'}
                      aria-describedby={invalid?.field === 'pattern' ? 'rule-feedback' : undefined}
                      value={newPatternApp}
                      onChange={(e) => setNewPatternApp(e.target.value)}
                    />
                    <button type="submit" className="btn btn-sm" style={{ height: 32 }}>
                      <Plus size={13} />
                      添加
                    </button>
                    {feedback('pattern')}
                  </form>
                )}
              </div>
            )}

            <div className="rule-groups-section-head">
              <strong>应用管控分组（{config.appGroups.length}）</strong>
              {!isRemoteManaged && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => setShowNewGroupForm(true)}
                >
                  <Plus size={13} />
                  新建应用组
                </button>
              )}
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {config.appGroups.length === 0 && (
                <div className="empty-subtle-box">
                  <span>尚未配置任何应用管控分组</span>
                  {!isRemoteManaged && (
                    <button type="button" className="btn btn-sm" onClick={() => setShowNewGroupForm(true)}>
                      <Plus size={13} />
                      添加应用组
                    </button>
                  )}
                </div>
              )}

              {config.appGroups.map((group) => {
                const { cap, used, balance } = groupBudget(group, activeGrant, policyDigest);
                const pct = cap > 0 ? Math.min(100, Math.round((used / cap) * 100)) : 100;
                const isEditing = !isRemoteManaged && editingGroupId === group.id;
                const groupZoneKey = `group:${group.id}`;

                return (
                  <div
                    key={group.id}
                    data-group-card-id={group.id}
                    data-just-created={justCreatedGroupId === group.id ? 'true' : undefined}
                    className="group-item rule-group-card-enter"
                    data-editing={isEditing ? 'true' : undefined}
                    {...dropZoneProps(
                      groupZoneKey,
                      (t) => t.kind === 'group' && t.groupId === group.id,
                      Boolean(dragState?.allProtected),
                    )}
                  >
                    <div className="group-top">
                      <div className="group-name">
                        <span className="group-swatch" style={{ background: group.color }} />
                        <span>{group.label}</span>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        {runtime.isDesktop && !isRemoteManaged && onSubscribeVisitedApp && (
                          <button
                            type="button"
                            className={`pill-choice sm ${recordingAppTarget?.kind === 'group' && recordingAppTarget.groupId === group.id ? 'active domain-record-btn-on' : ''}`}
                            onClick={() => toggleAppRecording({ kind: 'group', groupId: group.id })}
                          >
                            {recordingAppTarget?.kind === 'group' && recordingAppTarget.groupId === group.id
                              ? '● 停止录制'
                              : '● 录制应用'}
                          </button>
                        )}
                        <span className="mono" style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>
                          {group.start}–{group.end} · {Math.floor(used)}/{cap}m
                          {balance > 0 && ` · 加时余 ${Math.ceil(balance)}m`}
                        </span>
                      </div>
                    </div>

                    <div className="group-bar-track">
                      <div className="group-bar-fill" style={{ width: `${pct}%`, background: group.color }} />
                    </div>

                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        flexWrap: 'wrap',
                      }}
                    >
                      <div className="group-apps-row">
                        {group.apps.length === 0 && (
                          <span style={{ fontSize: 12, color: 'var(--ink-tertiary)' }}>
                            分组内暂无应用（可直接拖入）
                          </span>
                        )}
                        {group.apps.map((app) => (
                          <span
                            key={app}
                            className="code-tag code-tag-editable rule-drag-chip rule-drag-chip-code"
                            title={`${app}${!isRemoteManaged ? ' · 可拖拽排序或拖入其他分组' : ''}`}
                            data-drop-app={app}
                            data-drop-app-zone={groupZoneKey}
                            data-dragging={isChipDragging(app, 'group', group.id) ? 'true' : undefined}
                            data-drop-before={isDropBefore('group', app, group.id) ? 'true' : undefined}
                            onPointerDown={(e) =>
                              startChipDrag(e, app, { kind: 'group', groupId: group.id })
                            }
                            onContextMenu={(e) =>
                              openAppContextMenu(e, app, { kind: 'group', groupId: group.id })
                            }
                          >
                            {!isRemoteManaged && <GripVertical size={10} className="rule-grip" />}
                            <span>{formatAppLabel(app)}</span>
                            {!isRemoteManaged && (
                              <button
                                type="button"
                                aria-label={`从 ${group.label} 移除 ${app}`}
                                onClick={() => handleRemoveGroupApp(group, app)}
                              >
                                <X size={10} />
                              </button>
                            )}
                          </span>
                        ))}
                      </div>

                      {isRemoteManaged ? (
                        <button
                          className="btn btn-sm"
                          onClick={() => onAskGuardian(`我想申请调整「${group.label}」的使用时间`, group.apps[0])}
                        >
                          申请调整
                        </button>
                      ) : (
                        <div className="rule-group-actions">
                          {isEditing ? (
                            <div className="rule-edit-pair">
                              <button
                                type="button"
                                className="btn btn-sm btn-primary"
                                title="完成编辑并保留更改到草稿"
                                onClick={handleFinishEditGroup}
                              >
                                <Check size={12} />
                                完成
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm btn-ghost"
                                title="取消本次编辑并还原"
                                onClick={() => handleCancelEditGroup(group)}
                              >
                                取消
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              className="btn btn-sm"
                              title="编辑分组应用与时段"
                              onClick={() => handleStartEditGroup(group)}
                            >
                              <Pencil size={12} />
                              编辑
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => handleGroupMinutesChange(group, -5)}
                          >
                            -5m
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => handleGroupMinutesChange(group, 5)}
                          >
                            +5m
                          </button>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            title="删除应用组"
                            aria-label={`删除应用组 ${group.label}`}
                            onClick={() => handleDeleteGroup(group)}
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                      )}
                    </div>

                    {!isRemoteManaged && (
                      <div className="rule-fold" data-open={isEditing} inert={!isEditing}>
                        <div className="rule-fold-inner">
                          <div className="group-inline-editor">
                            <label className="rule-budget">
                              每日额度
                              <input
                                type="range"
                                min={0}
                                max={1440}
                                step={5}
                                value={group.minutes}
                                onChange={(e) =>
                                  handleGroupMinutesChange(group, Number(e.target.value) - group.minutes)
                                }
                              />
                              <output>{group.minutes} 分钟</output>
                            </label>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                              <span style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>允许时段</span>
                              <input
                                type="time"
                                aria-label={`${group.label} 允许开始时间`}
                                className="text-input mono"
                                style={{ height: 34, fontSize: 12.5 }}
                                value={group.start}
                                onChange={(e) => handleGroupWindowChange(group, 'start', e.target.value)}
                              />
                              <span style={{ color: 'var(--ink-tertiary)' }}>–</span>
                              <input
                                type="time"
                                aria-label={`${group.label} 允许结束时间`}
                                className="text-input mono"
                                style={{ height: 34, fontSize: 12.5 }}
                                value={group.end}
                                onChange={(e) => handleGroupWindowChange(group, 'end', e.target.value)}
                              />
                            </div>

                            <form
                              style={{ display: 'flex', gap: 8 }}
                              onSubmit={(e) => {
                                e.preventDefault();
                                handleAddGroupApp(group, newGroupMemberApp);
                              }}
                            >
                              <input
                                className="text-input mono"
                                style={{ height: 32, fontSize: 12 }}
                                placeholder="输入进程名加入该分组，例如 discord"
                                aria-invalid={invalid?.field === 'member'}
                                aria-describedby={invalid?.field === 'member' ? 'rule-feedback' : undefined}
                                value={newGroupMemberApp}
                                onChange={(e) => setNewGroupMemberApp(e.target.value)}
                              />
                              <button type="submit" className="btn btn-sm" style={{ height: 32 }}>
                                <Plus size={13} />
                                加入分组
                              </button>
                              {feedback('member')}
                            </form>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}

              {!isRemoteManaged && isDragging && (
                <div
                  className="rule-new-group-drop"
                  {...dropZoneProps(
                    'new-group',
                    (t) => t.kind === 'new-group',
                    Boolean(dragState?.allProtected),
                  )}
                >
                  <Plus size={14} />
                  {dragState?.allProtected
                    ? `不能将 ${dragState.label} 加入新分组（${dragState.protectionReason}）`
                    : `松开以「${dragState?.label}」创建新应用组`}
                </div>
              )}
            </div>

            {isDragging && dragState && (
              <div className="rule-drop-banner" role="status" aria-live="polite">
                <GripVertical size={13} />
                {dragInvalid
                  ? `受保护进程无法移入此区域（${dragState.protectionReason}）`
                  : dragState.target?.kind === 'allowed'
                    ? `松开将 ${dragState.label} 设为不限时`
                    : dragState.target?.kind === 'patterns'
                      ? `松开将 ${dragState.label} 加入受限清单`
                      : dragState.target?.kind === 'detected'
                        ? `松开将 ${dragState.label} 从原分组/清单移出`
                        : dragState.target?.kind === 'new-group'
                          ? `松开用 ${dragState.label} 新建应用组`
                          : dragState.target?.kind === 'group'
                            ? `松开移入「${config.appGroups.find((g) => g.id === (dragState.target as { groupId: string }).groupId)?.label || '目标分组'}」`
                            : `正在拖动 ${dragState.label} · 移至目标分组或清单后松开`}
              </div>
            )}
            {!isDragging && dragNotice && (
              <div className="rule-drag-notice" role="alert">
                {dragNotice}
              </div>
            )}
          </section>
        )}

        {/* 3. Browser Website Control */}
        {category === 2 && (
          <section className={`card ${panelAnimClass}`} key="cat-domains" data-tour="rules-websites">
            <div className="card-header">
              <h2 className="card-title">
                <Globe size={17} />
                浏览器网页管控
              </h2>
              <span className={`chip ${runtime.extensionConnected ? 'chip-emerald' : ''}`}>
                {runtime.extensionConnected ? '扩展守护中 ✓' : '扩展未连接'}
              </span>
            </div>

            {recordingDomainTarget && (
              <div className="domain-record-banner" role="status">
                <span className="domain-record-dot" aria-hidden="true" />
                <span>
                  正在录制到「
                  {recordingDomainTarget === 'allowed'
                    ? '始终允许'
                    : recordingDomainTarget === 'assistant'
                      ? '助手联络'
                      : '专注暂缓'}
                  」· 切到浏览器访问网站即可自动添加
                  {recordedDomains.length > 0
                    ? `（已录 ${recordedDomains.length} 个，最新：${recordedDomains[recordedDomains.length - 1]}）`
                    : ''}
                </span>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    setRecordingDomainTarget(null);
                    setRecordedDomains([]);
                  }}
                >
                  停止录制
                </button>
              </div>
            )}

            <div className="domain-group">
              <div>
                <div className="domain-section-head">
                  <div className="field-label">
                    始终允许的学习与工作网站
                  </div>
                  {runtime.isDesktop && !isRemoteManaged && onSubscribeVisitedHost && (
                    <button
                      type="button"
                      className={`pill-choice sm ${recordingDomainTarget === 'allowed' ? 'active domain-record-btn-on' : ''}`}
                      onClick={() => toggleDomainRecording('allowed')}
                    >
                      {recordingDomainTarget === 'allowed' ? '● 停止录制' : '● 录制网站'}
                    </button>
                  )}
                </div>
                <div className="domain-list-wrap" style={{ marginBottom: 8 }}>
                  {config.allowedDomains.length === 0 && (
                    <span style={{ fontSize: 12, color: 'var(--ink-tertiary)' }}>暂未添加</span>
                  )}
                  {config.allowedDomains.map((d) => (
                    <span key={d} className="domain-pill allow">
                      {d}
                      {!isRemoteManaged && (
                        <button
                          type="button"
                          aria-label={`移除 ${d}`}
                          onClick={() => handleRemoveDomain('allowed', d)}
                        >
                          <X size={11} />
                        </button>
                      )}
                    </span>
                  ))}
                </div>
                {!isRemoteManaged && (
                  <form
                    style={{ display: 'flex', gap: 8 }}
                    onSubmit={(e) => {
                      e.preventDefault();
                      handleAddDomain('allowed', newAllowDomain);
                    }}
                  >
                    <input
                      className="text-input mono"
                      style={{ height: 34, fontSize: 12.5 }}
                      placeholder="添加允许网站，支持空格或逗号分隔多个，如 docs.python.org, github.com"
                      aria-invalid={invalid?.field === 'allowed'}
                      aria-describedby={invalid?.field === 'allowed' ? 'rule-feedback' : undefined}
                      value={newAllowDomain}
                      onChange={(e) => setNewAllowDomain(e.target.value)}
                    />
                    <button type="submit" className="btn btn-sm">
                      <Plus size={13} />
                      允许
                    </button>
                    {feedback('allowed')}
                  </form>
                )}
              </div>

              <div style={{ paddingTop: 12, borderTop: '1px solid var(--border)' }}>
                <div className="domain-section-head">
                  <div className="field-label">
                    助手联络域名（不限时，宵禁期间仍可访问）
                  </div>
                  {runtime.isDesktop && !isRemoteManaged && onSubscribeVisitedHost && (
                    <button
                      type="button"
                      className={`pill-choice sm ${recordingDomainTarget === 'assistant' ? 'active domain-record-btn-on' : ''}`}
                      onClick={() => toggleDomainRecording('assistant')}
                    >
                      {recordingDomainTarget === 'assistant' ? '● 停止录制' : '● 录制网站'}
                    </button>
                  )}
                </div>
                <div className="domain-list-wrap" style={{ marginBottom: 8 }}>
                  <small style={{ width: '100%' }}>签署生效后无需再加到学习网站。网页应用按当前页面域名识别，跳转到其他域名时按新域名判断。</small>
                  {assistantDomains.length === 0 && (
                    <span style={{ fontSize: 12, color: 'var(--ink-tertiary)' }}>暂未配置</span>
                  )}
                  {assistantDomains.map((d) => (
                    <span key={d} className="domain-pill assistant">
                      {d}
                      {!isRemoteManaged && (
                        <button
                          type="button"
                          aria-label={`移除 ${d}`}
                          onClick={() => handleRemoveDomain('assistant', d)}
                        >
                          <X size={11} />
                        </button>
                      )}
                    </span>
                  ))}
                </div>
                {!isRemoteManaged && (
                  <form
                    style={{ display: 'flex', gap: 8 }}
                    onSubmit={(e) => {
                      e.preventDefault();
                      handleAddDomain('assistant', newAssistantDomain);
                    }}
                  >
                    <input
                      className="text-input mono"
                      style={{ height: 34, fontSize: 12.5 }}
                      placeholder="添加助手联络域名，支持空格或逗号分隔多个"
                      aria-invalid={invalid?.field === 'assistant'}
                      aria-describedby={invalid?.field === 'assistant' ? 'rule-feedback' : undefined}
                      value={newAssistantDomain}
                      onChange={(e) => setNewAssistantDomain(e.target.value)}
                    />
                    <button type="submit" className="btn btn-sm">
                      <Plus size={13} />
                      添加
                    </button>
                    {feedback('assistant')}
                  </form>
                )}
              </div>

              <div style={{ paddingTop: 12, borderTop: '1px solid var(--border)' }}>
                <div className="domain-section-head">
                  <div className="field-label">
                    专注期间暂缓打开的网站
                  </div>
                  {runtime.isDesktop && !isRemoteManaged && onSubscribeVisitedHost && (
                    <button
                      type="button"
                      className={`pill-choice sm ${recordingDomainTarget === 'blocked' ? 'active domain-record-btn-on' : ''}`}
                      onClick={() => toggleDomainRecording('blocked')}
                    >
                      {recordingDomainTarget === 'blocked' ? '● 停止录制' : '● 录制网站'}
                    </button>
                  )}
                </div>
                <div className="domain-list-wrap" style={{ marginBottom: 8 }}>
                  {config.blockedDomains.length === 0 && (
                    <span style={{ fontSize: 12, color: 'var(--ink-tertiary)' }}>暂未添加</span>
                  )}
                  {config.blockedDomains.map((d) => (
                    <span key={d} className="domain-pill block">
                      {d}
                      {!isRemoteManaged && (
                        <button
                          type="button"
                          aria-label={`移除 ${d}`}
                          onClick={() => handleRemoveDomain('blocked', d)}
                        >
                          <X size={11} />
                        </button>
                      )}
                    </span>
                  ))}
                </div>
                {!isRemoteManaged && (
                  <form
                    style={{ display: 'flex', gap: 8 }}
                    onSubmit={(e) => {
                      e.preventDefault();
                      handleAddDomain('blocked', newBlockDomain);
                    }}
                  >
                    <input
                      className="text-input mono"
                      style={{ height: 34, fontSize: 12.5 }}
                      placeholder="添加暂缓网站，支持空格或逗号分隔多个，如 bilibili.com, youtube.com"
                      aria-invalid={invalid?.field === 'blocked'}
                      aria-describedby={invalid?.field === 'blocked' ? 'rule-feedback' : undefined}
                      value={newBlockDomain}
                      onChange={(e) => setNewBlockDomain(e.target.value)}
                    />
                    <button type="submit" className="btn btn-sm">
                      <Plus size={13} />
                      暂缓
                    </button>
                    {feedback('blocked')}
                  </form>
                )}
              </div>

              <div style={{ paddingTop: 10, borderTop: '1px solid var(--border)' }}>
                <button
                  type="button"
                  className="text-link"
                  aria-expanded={showAdvancedDomains}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
                  onClick={() => setShowAdvancedDomains((v) => !v)}
                >
                  {showAdvancedDomains ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                  {showAdvancedDomains ? '收起高级例外规则' : '高级：内嵌视频帧与窗口标题例外'}
                </button>

                <div className="rule-fold" data-open={showAdvancedDomains} inert={!showAdvancedDomains}>
                  <div className="rule-fold-inner">
                    <div
                      style={{
                        marginTop: 8,
                        fontSize: 12,
                        color: 'var(--ink-secondary)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 6,
                      }}
                    >
                      <div>
                        允许内嵌帧域名（如课程页内嵌视频）：
                        <span className="mono"> {config.allowedFrameDomains.join(', ') || '无'}</span>
                      </div>
                      <div>
                        窗口标题兜底关键词：
                        <span className="mono"> {config.allowedTitles.join(', ') || '无'}</span>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </section>
        )}
      </div>

      {/* Right-click context menu for quick rule group assignment */}
      {contextMenu && (
        <div
          ref={contextMenuRef}
          className="rule-context-menu"
          role="menu"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onContextMenu={(e) => e.preventDefault()}
        >
          <div className="rule-context-head">{contextMenu.label}</div>
          <button
            type="button"
            role="menuitem"
            className="rule-context-item"
            onClick={() => {
              performMoveApps(contextMenu.apps, contextMenu.origin, { kind: 'allowed' });
              setContextMenu(null);
            }}
          >
            <span>设为不限时（白名单）</span>
            {contextMenu.apps.length === 1 &&
              appPlacementMap.get(contextMenu.apps[0])?.kind === 'allowed' && <Check size={13} />}
          </button>
          <button
            type="button"
            role="menuitem"
            className="rule-context-item"
            disabled={contextMenu.apps.every((a) => isProtectedRestrictedApp(a).protectedApp)}
            onClick={() => {
              performMoveApps(contextMenu.apps, contextMenu.origin, { kind: 'patterns' });
              setContextMenu(null);
            }}
          >
            <span>加入受限清单（黑名单）</span>
            {contextMenu.apps.length === 1 &&
              appPlacementMap.get(contextMenu.apps[0])?.kind === 'patterns' && <Check size={13} />}
          </button>

          {config.appGroups.length > 0 && (
            <>
              <div className="rule-context-sep" />
              <div className="rule-context-label">移入应用组</div>
              {config.appGroups.map((g) => {
                const alreadyIn =
                  contextMenu.apps.length === 1 &&
                  g.apps.some((a) => normalizeProcessName(a) === contextMenu.apps[0]);
                const allProt = contextMenu.apps.every((a) => isProtectedRestrictedApp(a).protectedApp);
                return (
                  <button
                    key={g.id}
                    type="button"
                    role="menuitem"
                    className="rule-context-item"
                    disabled={allProt}
                    onClick={() => {
                      performMoveApps(contextMenu.apps, contextMenu.origin, { kind: 'group', groupId: g.id });
                      setContextMenu(null);
                    }}
                  >
                    <span className="rule-context-item-main">
                      <span className="group-swatch" style={{ background: g.color }} />
                      {g.label}
                    </span>
                    {alreadyIn && <Check size={13} />}
                  </button>
                );
              })}
            </>
          )}

          <div className="rule-context-sep" />
          <button
            type="button"
            role="menuitem"
            className="rule-context-item"
            disabled={contextMenu.apps.every((a) => isProtectedRestrictedApp(a).protectedApp)}
            onClick={() => {
              performMoveApps(contextMenu.apps, contextMenu.origin, { kind: 'new-group' });
              setContextMenu(null);
            }}
          >
            <span className="rule-context-item-main">
              <Plus size={13} />
              新建应用组并加入
            </span>
          </button>
          {(contextMenu.origin.kind !== 'detected' ||
            contextMenu.apps.some((a) => appPlacementMap.has(a))) && (
            <button
              type="button"
              role="menuitem"
              className="rule-context-item is-danger"
              onClick={() => {
                performMoveApps(contextMenu.apps, contextMenu.origin, { kind: 'detected' });
                setContextMenu(null);
              }}
            >
              <span className="rule-context-item-main">
                <X size={13} />
                从当前分组/清单移出
              </span>
            </button>
          )}
        </div>
      )}

      {/* Centered New App Group Modal (portaled to body so it is never clipped or offset) */}
      {!isRemoteManaged && showNewGroupForm && createPortal(
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="新建应用分组"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowNewGroupForm(false);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && !e.nativeEvent.isComposing) setShowNewGroupForm(false);
          }}
        >
          <form
            className="modal-card rule-new-group-modal"
            onSubmit={(e) => {
              e.preventDefault();
              handleCreateGroup();
            }}
          >
            <div className="app-change-modal-head">
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <span className="app-change-modal-icon">
                  <Plus size={18} />
                </span>
                <div>
                  <h3 style={{ margin: 0, fontSize: 16 }}>新建应用管控分组</h3>
                  <div style={{ fontSize: 12, color: 'var(--ink-secondary)', marginTop: 2 }}>
                    为一组娱乐或社交应用统一设定允许时段与每日共享额度
                  </div>
                </div>
              </div>
              <button type="button" className="icon-btn" aria-label="关闭" onClick={() => setShowNewGroupForm(false)}>
                <X size={16} />
              </button>
            </div>

            <div className="app-change-modal-body">
              <label className="rule-modal-field">
                <span>分组名称</span>
                <input
                  autoFocus
                  className="text-input"
                  aria-label="应用分组名称"
                  placeholder="例如：游戏与娱乐、视频网站"
                  maxLength={40}
                  aria-invalid={invalid?.field === 'label'}
                  aria-describedby={invalid?.field === 'label' ? 'rule-feedback' : undefined}
                  value={newGroupLabel}
                  onChange={(e) => setNewGroupLabel(e.target.value)}
                />
                {feedback('label')}
              </label>

              <label className="rule-modal-field">
                <span>包含的应用进程名（逗号分隔）</span>
                <input
                  className="text-input mono"
                  aria-label="应用分组进程名列表"
                  placeholder="例如：steam, wechat, bilibili"
                  aria-invalid={invalid?.field === 'members'}
                  aria-describedby={invalid?.field === 'members' ? 'rule-feedback' : undefined}
                  value={newGroupApps}
                  onChange={(e) => setNewGroupApps(e.target.value)}
                />
                {feedback('members')}
              </label>

              <div className="app-change-new-group-row">
                <label>
                  允许时段
                  <input
                    type="time"
                    required
                    aria-label="新应用组允许开始时间"
                    className="text-input mono"
                    style={{ height: 34, fontSize: 12.5 }}
                    value={newGroupStart}
                    onChange={(e) => setNewGroupStart(e.target.value)}
                  />
                  –
                  <input
                    type="time"
                    required
                    aria-label="新应用组允许结束时间"
                    className="text-input mono"
                    style={{ height: 34, fontSize: 12.5 }}
                    value={newGroupEnd}
                    onChange={(e) => setNewGroupEnd(e.target.value)}
                  />
                </label>
                <label>
                  每日上限
                  <input
                    type="number"
                    min={0}
                    max={1440}
                    aria-label="新应用组每日上限分钟数"
                    className="text-input mono"
                    style={{ width: 78, height: 34, fontSize: 12.5 }}
                    value={newGroupMinutes}
                    onChange={(e) => setNewGroupMinutes(Number(e.target.value))}
                  />
                  分钟
                </label>
              </div>

              <div className="app-change-new-group-row">
                <span>分组标识色</span>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  {['#2B6E5C', '#C85A32', '#4E6B8A', '#7D5A8B', '#8E7340', '#B03A3A'].map((c) => (
                    <button
                      key={c}
                      type="button"
                      aria-label={`选择颜色 ${c}`}
                      className={`app-change-color-dot${newGroupColor === c ? ' active' : ''}`}
                      style={{ background: c }}
                      onClick={() => setNewGroupColor(c)}
                    />
                  ))}
                </div>
              </div>
            </div>

            <div className="app-change-modal-foot">
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => setShowNewGroupForm(false)}>
                取消
              </button>
              <button type="submit" className="btn btn-primary btn-sm">
                保存应用组
              </button>
            </div>
          </form>
        </div>,
        document.body,
      )}

      {/* Custom 60fps floating drag ghost (portaled to body so viewport coordinates never drift or clip) */}
      {dragState && createPortal(
        <div
          ref={ghostRef}
          className="rule-drag-ghost"
          style={{ transform: 'translate3d(-9999px, -9999px, 0)' }}
          data-invalid={dragInvalid ? 'true' : undefined}
          aria-hidden="true"
        >
          <GripVertical size={13} />
          <span>{dragState.label}</span>
          {dragState.apps.length > 1 && (
            <span className="rule-ghost-count">{dragState.apps.length}</span>
          )}
        </div>,
        document.body,
      )}
    </div>
  );
}
