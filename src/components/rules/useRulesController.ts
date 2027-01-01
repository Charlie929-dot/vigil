import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Clock, Globe, Layers } from 'lucide-react';
import { ruleChanges } from '../../engine/ruleChanges';
import {
  formatAppLabel,
  isValidDomainHost,
  normalizeProcessName,
  parseClockMinutes,
  PROTECTED_SYSTEM_PROCS,
  RECOGNIZED_BROWSERS,
} from '../../engine/policy';
import { normalizeDomainInput } from '../../engine/setupGuides';
import type { AppGroup, PolicyConfig } from '../../types';
import { liftChip } from './dragLift';
import {
  addAppToPolicyTarget,
  addDomainsToPolicy,
  createAppGroupInPolicy,
  deleteAppGroupFromPolicy,
  GROUP_COLOR_PALETTE,
  isProtectedRestrictedApp,
  moveAppsToAllowed,
  moveAppsToGroup,
  moveAppsToPatterns,
  normalizeMinutesInput,
  removeAppsFromOrigin,
  splitProtectedApps,
} from './rulesModel';
import type { AppRecordTarget, DomainTarget, DragOrigin, DropTarget, RulesViewProps } from './rulesModel';
import { useAppChipDrag } from './useAppChipDrag';
import { useDetectedApps } from './useDetectedApps';
import { usePolicyDraft } from './usePolicyDraft';

export interface CreateGroupInput {
  label: string;
  appsRaw: string;
  start: string;
  end: string;
  minutesRaw: string;
  color: string;
}

const CATEGORIES = [
  ['时间安排', Clock],
  ['应用分组', Layers],
  ['网站访问', Globe],
] as const;

export function useRulesController(props: RulesViewProps) {
  const {
    config: live,
    remoteReadOnly,
    localGuardian,
    runtime,
    activeGrant,
    policyDigest,
    revision,
    nowMs,
    onListWindows,
    onListInstalledApps,
    onUpdateConfig,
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
    onModalOpenChange,
    recentVisitedHosts,
    recentHostsSimulated,
  } = props;

  const nowDate = new Date(nowMs ?? Date.now());
  const isRemoteManaged = runtime.authorityMode === 'external_pa' || remoteReadOnly === true;
  const isRemoteRef = useRef(isRemoteManaged);
  isRemoteRef.current = isRemoteManaged;

  const pageRoot = useRef<HTMLDivElement>(null);
  const [category, setCategory] = useState(0);
  const [panelDir, setPanelDir] = useState<1 | -1>(1);
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [editSession, setEditSession] = useState<{ groupId: string; prevConfig: PolicyConfig } | null>(null);
  const [showNewGroupForm, setShowNewGroupForm] = useState(false);
  const [newGroupSeedApps, setNewGroupSeedApps] = useState<string[]>([]);
  const [justCreatedGroupId, setJustCreatedGroupId] = useState<string | null>(null);

  const newGroupModalOpen = !isRemoteManaged && showNewGroupForm;
  useEffect(() => {
    onModalOpenChange?.(newGroupModalOpen);
  }, [newGroupModalOpen, onModalOpenChange]);
  useEffect(() => () => onModalOpenChange?.(false), [onModalOpenChange]);

  const clearEditSession = useCallback(() => {
    setEditSession(null);
  }, []);

  const clearEditingGroup = useCallback(() => {
    setEditingGroupId(null);
  }, []);

  const draft = usePolicyDraft({
    live,
    policyDigest,
    isRemoteManaged,
    localGuardian,
    runtime,
    ruleDesk,
    onUpdateConfig,
    onCopyText,
    pageRoot,
    onCommitted: clearEditingGroup,
    onReset: clearEditSession,
  });

  const detected = useDetectedApps({
    active: category === 1,
    appChangesVersion,
    onListWindows,
    onListInstalledApps,
  });

  const dragBridgeRef = useRef<{
    setDragNotice: (msg: string) => void;
    clearSelection: () => void;
  }>({
    setDragNotice: () => undefined,
    clearSelection: () => undefined,
  });

  const notifySkippedProtected = useCallback((skipped: string[], destLabel: string) => {
    if (!skipped.length) return;
    const firstReason = isProtectedRestrictedApp(skipped[0]).reason;
    dragBridgeRef.current.setDragNotice(
      skipped.length === 1
        ? `${formatAppLabel(skipped[0])}（${firstReason}），不能加入${destLabel}`
        : `已跳过 ${skipped.length} 个受保护进程（浏览器/系统），不能加入${destLabel}`,
    );
  }, []);

  const performMoveApps = useCallback(
    (rawApps: string[], origin: DragOrigin, target: DropTarget) => {
      if (isRemoteRef.current) return;
      const cur = draft.configRef.current;

      if (target.kind === 'detected') {
        if (origin.kind === 'detected' && rawApps.length <= 1) return;
        const { policy, changed } = removeAppsFromOrigin(cur, rawApps, origin);
        if (changed) draft.stageRef.current(policy);
        dragBridgeRef.current.clearSelection();
        return;
      }

      if (target.kind === 'new-group') {
        const { valid, skipped } = splitProtectedApps(rawApps);
        notifySkippedProtected(skipped, '受限应用组');
        if (!valid.length) return;
        setShowNewGroupForm(true);
        setNewGroupSeedApps((prev) => Array.from(new Set([...prev, ...valid])));
        dragBridgeRef.current.clearSelection();
        return;
      }

      if (target.kind === 'allowed') {
        const { policy, changed } = moveAppsToAllowed(cur, rawApps, target.beforeApp);
        if (changed) draft.stageRef.current(policy);
        dragBridgeRef.current.clearSelection();
        return;
      }

      if (target.kind === 'patterns') {
        const { policy, valid, skipped, changed } = moveAppsToPatterns(cur, rawApps, target.beforeApp);
        notifySkippedProtected(skipped, '受限清单');
        if (!valid.length) return;
        if (changed) draft.stageRef.current(policy);
        dragBridgeRef.current.clearSelection();
        return;
      }

      if (target.kind === 'group') {
        const { policy, valid, skipped, changed } = moveAppsToGroup(
          cur,
          target.groupId,
          rawApps,
          target.beforeApp,
        );
        notifySkippedProtected(skipped, '受限应用组');
        if (!valid.length) return;
        if (changed) draft.stageRef.current(policy);
        dragBridgeRef.current.clearSelection();
      }
    },
    [draft.configRef, draft.stageRef, notifySkippedProtected],
  );

  const drag = useAppChipDrag({
    disabled: isRemoteManaged || draft.saving || draft.stale,
    configRef: draft.configRef,
    detectedApps: detected.items,
    filteredAppsRef: detected.filteredRef,
    onMoveApps: performMoveApps,
    createLift: (source, companions, count) => liftChip(source, companions, count),
  });
  dragBridgeRef.current.setDragNotice = drag.setDragNotice;
  dragBridgeRef.current.clearSelection = drag.clearSelection;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || document.querySelector('dialog[open], [aria-modal=true]')) {
        return;
      }
      if (drag.cancelActiveInteraction()) {
        e.preventDefault();
      } else {
        drag.dismissOverlayOrSelection();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [drag.cancelActiveInteraction, drag.dismissOverlayOrSelection]);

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
    draft.applyExternalDraft(externalDraft.nextPolicy);
    if (onListWindows || onListInstalledApps) {
      void detected.refresh(true);
    }
    onExternalDraftConsumed?.();
  }, [
    detected.refresh,
    draft.applyExternalDraft,
    externalDraft,
    onExternalDraftConsumed,
    onListInstalledApps,
    onListWindows,
  ]);

  const config = draft.config;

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

  const switchCategory = useCallback(
    (next: number) => {
      if (next === category) return;
      setPanelDir(next > category ? 1 : -1);
      setCategory(next);
      draft.setInvalid(undefined);
    },
    [category, draft.setInvalid],
  );

  const handleGroupMinutesSet = (group: AppGroup, minutes: number) => {
    const nextMins = Math.max(0, Math.min(1440, Math.round(minutes)));
    if (nextMins === group.minutes) return;
    draft.stage({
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
    draft.stage({
      ...config,
      appGroups: config.appGroups.map((g) =>
        g.id === group.id ? { ...g, label: nextLabel, color: nextColor } : g,
      ),
    });
  };

  const handleGroupWindowChange = (group: AppGroup, field: 'start' | 'end', value: string) => {
    if (parseClockMinutes(value) < 0) return;
    const nextStart = field === 'start' ? value : group.start;
    const nextEnd = field === 'end' ? value : group.end;
    draft.stage({
      ...config,
      appGroups: config.appGroups.map((g) =>
        g.id === group.id ? { ...g, start: nextStart, end: nextEnd } : g,
      ),
    });
  };

  const openNewGroupModal = () => setShowNewGroupForm(true);
  const toggleNewGroupModal = () => setShowNewGroupForm((v) => !v);
  const closeNewGroupModal = () => {
    setShowNewGroupForm(false);
    draft.setInvalid(undefined);
  };

  const handleCreateGroup = (input: CreateGroupInput): boolean => {
    const label = input.label.trim();
    const apps = Array.from(
      new Set(
        input.appsRaw
          .split(/[,，;；\r\n]+/)
          .map((s) => normalizeProcessName(s))
          .filter(Boolean),
      ),
    );
    if (!label) {
      draft.reject('label', '请填写应用组名称');
      return false;
    }
    if (!apps.length) {
      draft.reject('members', '请至少输入一个应用进程名，例如 steam');
      return false;
    }
    const protectedApp = apps.find((p) => RECOGNIZED_BROWSERS.has(p) || PROTECTED_SYSTEM_PROCS.has(p));
    if (protectedApp) {
      draft.reject('members', `请移除 ${protectedApp}，浏览器和系统进程不能加入受限组`);
      return false;
    }
    const id = `grp-${Date.now().toString(36)}`;
    const nextGroup: AppGroup = {
      id,
      label,
      apps,
      start: input.start,
      end: input.end,
      minutes: normalizeMinutesInput(input.minutesRaw, 30),
      usedMinutes: 0,
      color: input.color || GROUP_COLOR_PALETTE[config.appGroups.length % GROUP_COLOR_PALETTE.length],
    };
    draft.stage(createAppGroupInPolicy(config, nextGroup));
    setNewGroupSeedApps([]);
    setShowNewGroupForm(false);
    setJustCreatedGroupId(id);
    window.setTimeout(() => {
      document.querySelector(`[data-group-card-id="${id}"]`)?.scrollIntoView({
        behavior: 'instant',
        block: 'center',
      });
    }, 60);
    window.setTimeout(() => {
      setJustCreatedGroupId((curr) => (curr === id ? null : curr));
    }, 2200);
    return true;
  };

  const handleDeleteGroup = (group: AppGroup) => {
    if (editingGroupId === group.id) {
      setEditingGroupId(null);
      setEditSession(null);
    }
    draft.stage(deleteAppGroupFromPolicy(config, group.id));
  };

  const handleStartEditGroup = (group: AppGroup) => {
    setEditSession({ groupId: group.id, prevConfig: structuredClone(config) });
    setEditingGroupId(group.id);
    draft.setInvalid(undefined);
  };

  const handleFinishEditGroup = () => {
    setEditingGroupId(null);
    setEditSession(null);
    draft.setInvalid(undefined);
  };

  const handleCancelEditGroup = (group: AppGroup) => {
    if (editSession && editSession.groupId === group.id) {
      if (ruleChanges(editSession.prevConfig, config).length > 0) {
        draft.restoreConfig(editSession.prevConfig);
      }
    }
    setEditingGroupId(null);
    setEditSession(null);
    draft.setInvalid(undefined);
  };

  const handleAddAllowedApp = (raw: string): boolean => {
    const clean = normalizeProcessName(raw);
    if (!clean) {
      draft.reject('allowApp', '请输入进程名，例如 obsidian');
      return false;
    }
    const { policy, changed } = moveAppsToAllowed(config, [clean]);
    if (!changed) {
      draft.reject('allowApp', '该应用已在不限时清单中');
      return false;
    }
    draft.stage(policy);
    return true;
  };

  const handleRemoveAllowedApp = (app: string) => {
    const { policy, changed } = removeAppsFromOrigin(config, [app], { kind: 'allowed' });
    if (changed) draft.stage(policy);
  };

  const handleAddPatternApp = (raw: string): boolean => {
    const clean = normalizeProcessName(raw);
    if (!clean) {
      draft.reject('pattern', '请输入进程名，例如 steam');
      return false;
    }
    if (RECOGNIZED_BROWSERS.has(clean) || PROTECTED_SYSTEM_PROCS.has(clean)) {
      draft.reject('pattern', '浏览器和系统进程不能加入受限清单');
      return false;
    }
    if (config.patterns.some((p) => normalizeProcessName(p) === clean)) {
      draft.reject('pattern', '该应用已在清单中');
      return false;
    }
    const { policy, changed } = moveAppsToPatterns(config, [clean]);
    if (changed) draft.stage(policy);
    return true;
  };

  const handleRemovePatternApp = (app: string) => {
    const { policy, changed } = removeAppsFromOrigin(config, [app], { kind: 'patterns' });
    if (changed) draft.stage(policy);
  };

  const handleAddGroupApp = (group: AppGroup, raw: string): boolean => {
    const clean = normalizeProcessName(raw);
    if (!clean) {
      draft.reject('member', '请输入进程名，例如 steam');
      return false;
    }
    if (RECOGNIZED_BROWSERS.has(clean) || PROTECTED_SYSTEM_PROCS.has(clean)) {
      draft.reject('member', '浏览器和系统进程不能加入受限清单');
      return false;
    }
    if (group.apps.some((p) => normalizeProcessName(p) === clean)) {
      draft.reject('member', '该应用已在清单中');
      return false;
    }
    const { policy, changed } = moveAppsToGroup(config, group.id, [clean]);
    if (changed) draft.stage(policy);
    return true;
  };

  const handleRemoveGroupApp = (group: AppGroup, app: string) => {
    const { policy, changed } = removeAppsFromOrigin(config, [app], {
      kind: 'group',
      groupId: group.id,
    });
    if (changed) draft.stage(policy);
  };

  const applyAppToRecordedTarget = useCallback(
    (target: AppRecordTarget, proc: string): boolean => {
      const { policy, added } = addAppToPolicyTarget(draft.configRef.current, target, proc);
      if (!added) return false;
      draft.stageRef.current(policy);
      return true;
    },
    [draft.configRef, draft.stageRef],
  );

  const jumpToGroup = (groupId: string) => {
    const grp = config.appGroups.find((g) => g.id === groupId);
    if (!grp) return;
    switchCategory(1);
    if (!isRemoteManaged) handleStartEditGroup(grp);
    window.setTimeout(() => {
      document.querySelector(`[data-group-card-id="${groupId}"]`)?.scrollIntoView({
        behavior: 'instant',
        block: 'center',
      });
    }, 80);
  };

  const assistantDomains = config.assistantDomains ?? [];

  const applyDomainsToTarget = useCallback(
    (target: DomainTarget, domains: string[]): string[] => {
      const { policy, added } = addDomainsToPolicy(draft.configRef.current, target, domains);
      if (!added.length) return [];
      draft.stageRef.current(policy);
      return added;
    },
    [draft.configRef, draft.stageRef],
  );

  const adoptCandidateDomain = useCallback(
    (target: DomainTarget, rawDomain: string) => {
      draft.setInvalid(undefined);
      const clean = normalizeDomainInput(rawDomain);
      if (!clean || !clean.includes('.') || !isValidDomainHost(clean)) {
        draft.reject(target, '候选站点格式无效，无法加入规则');
        return;
      }
      const added = applyDomainsToTarget(target, [clean]);
      if (added.length === 0) {
        draft.reject(
          target,
          target === 'allowed'
            ? '该站点已在「始终允许」清单中'
            : target === 'assistant'
              ? '该站点已在「助手联络域名」清单中'
              : '该站点已在「专注期间暂缓」清单中',
        );
      }
    },
    [applyDomainsToTarget, draft.reject, draft.setInvalid],
  );

  const handleRemoveDomain = (target: DomainTarget, domain: string) => {
    if (target === 'allowed') {
      draft.stage({ ...config, allowedDomains: config.allowedDomains.filter((d) => d !== domain) });
    } else if (target === 'assistant') {
      draft.stage({ ...config, assistantDomains: assistantDomains.filter((d) => d !== domain) });
    } else {
      draft.stage({ ...config, blockedDomains: config.blockedDomains.filter((d) => d !== domain) });
    }
  };

  const panelAnimClass = panelDir === 1 ? 'rule-panel-next' : 'rule-panel-prev';

  return {
    // Top-level fields consumed directly by RulesView.tsx
    pageRoot,
    categories: CATEGORIES,
    category,
    switchCategory,
    panelAnimClass,
    invalid: draft.invalid,
    setInvalid: draft.setInvalid,
    saving: draft.saving,
    stale: draft.stale,
    dirtyCategories: draft.dirtyCategories,
    isRemoteManaged,
    nowDate,

    // Pass-through environment & callbacks
    env: {
      runtime,
      activeGrant,
      policyDigest,
      revision,
      localGuardian,
      ruleDesk,
      onAskGuardian,
      onCopyText,
      onOpenCompanions,
      onListWindows,
      onListInstalledApps,
      onSubscribeVisitedHost,
      onSubscribeVisitedApp,
      recentVisitedHosts,
      recentHostsSimulated,
    },

    // Focused sub-controllers
    draft,
    detected,
    drag,

    // App-group & membership actions
    apps: {
      appPlacementMap,
      editingGroupId,
      justCreatedGroupId,
      showNewGroupForm,
      newGroupSeedApps,
      openNewGroupModal,
      toggleNewGroupModal,
      closeNewGroupModal,
      performMoveApps,
      handleCreateGroup,
      handleDeleteGroup,
      handleStartEditGroup,
      handleFinishEditGroup,
      handleCancelEditGroup,
      handleGroupMinutesChange,
      handleGroupMinutesSet,
      handleGroupMetaChange,
      handleGroupWindowChange,
      handleAddAllowedApp,
      handleRemoveAllowedApp,
      handleAddPatternApp,
      handleRemovePatternApp,
      handleAddGroupApp,
      handleRemoveGroupApp,
      applyAppToRecordedTarget,
      jumpToGroup,
    },

    // Domain actions
    domains: {
      assistantDomains,
      applyDomainsToTarget,
      adoptCandidateDomain,
      handleRemoveDomain,
    },
  };
}

export type RulesController = ReturnType<typeof useRulesController>;
