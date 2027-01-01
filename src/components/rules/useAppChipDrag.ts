import { useCallback, useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { inThemeTools } from '../themeTools';
import { formatAppLabel, normalizeProcessName } from '../../engine/policy';
import type { PolicyConfig } from '../../types';
import { dropLift, markLiftInvalid, moveLift, type DragLift } from './dragLift';
import {
  isProtectedRestrictedApp,
  isSameTarget,
  isTargetInvalidForApp,
  parseDropZoneElement,
} from './rulesModel';
import type {
  ActiveDragState,
  AppContextMenuState,
  DetectedAppEntry,
  DragOrigin,
  DropTarget,
} from './rulesModel';

export interface UseAppChipDragOptions {
  disabled: boolean;
  configRef: RefObject<PolicyConfig>;
  detectedApps: DetectedAppEntry[];
  filteredAppsRef: RefObject<DetectedAppEntry[]>;
  onMoveApps: (rawApps: string[], origin: DragOrigin, target: DropTarget) => void;
  createLift: (source: HTMLElement, companions: HTMLElement[], count: number) => DragLift;
}

function hitTestDropTarget(x: number, y: number): DropTarget | null {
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
      if (parsedChipZone) return parsedChipZone;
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
}

export function useAppChipDrag(options: UseAppChipDragOptions) {
  const { disabled, configRef, detectedApps, filteredAppsRef, onMoveApps, createLift } = options;

  const [dragState, setDragState] = useState<ActiveDragState | null>(null);
  const [dragNotice, setDragNotice] = useState('');
  const [selectedApps, setSelectedApps] = useState<Set<string>>(() => new Set());
  const [brushMode, setBrushMode] = useState(false);
  const [brushingActive, setBrushingActive] = useState(false);
  const [contextMenu, setContextMenu] = useState<AppContextMenuState | null>(null);

  const liftRef = useRef<DragLift | null>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const lastSelectedRef = useRef<string | null>(null);
  const selectedAppsRef = useRef(selectedApps);
  selectedAppsRef.current = selectedApps;
  const brushModeRef = useRef(brushMode);
  brushModeRef.current = brushMode;
  const createLiftRef = useRef(createLift);
  createLiftRef.current = createLift;
  const onMoveAppsRef = useRef(onMoveApps);
  onMoveAppsRef.current = onMoveApps;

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

  useEffect(() => {
    if (!dragNotice) return;
    const timer = window.setTimeout(() => setDragNotice(''), 2800);
    return () => window.clearTimeout(timer);
  }, [dragNotice]);

  const clearSelection = useCallback(() => {
    setSelectedApps(new Set());
  }, []);

  const selectAllFiltered = useCallback(() => {
    setSelectedApps((prev) => {
      const next = new Set(prev);
      for (const e of filteredAppsRef.current) next.add(e.process);
      return next;
    });
  }, [filteredAppsRef]);

  const toggleChipSelection = useCallback(
    (app: string, shiftKey: boolean) => {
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
    },
    [filteredAppsRef],
  );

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
            onMoveAppsRef.current(p.apps, p.origin, p.target);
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
    [toggleChipSelection],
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

  const cancelActiveInteraction = useCallback((): boolean => {
    if (pendingBrushRef.current) {
      finishBrush(true);
      return true;
    }
    if (pendingDragRef.current) {
      finishDrag(true);
      return true;
    }
    return false;
  }, [finishBrush, finishDrag]);

  const dismissOverlayOrSelection = useCallback((): boolean => {
    if (contextMenuRef.current) {
      setContextMenu(null);
      return true;
    }
    if (selectedAppsRef.current.size > 0) {
      setSelectedApps(new Set());
      return true;
    }
    return false;
  }, []);

  useEffect(() => {
    const onPointerMove = (e: PointerEvent) => {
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
        const companions =
          p.apps.length > 1 && gridRef.current
            ? Array.from(gridRef.current.querySelectorAll<HTMLElement>('[data-app-chip]')).filter(
                (el) => el !== p.sourceEl && p.apps.includes(el.getAttribute('data-app-chip') ?? ''),
              )
            : [];
        liftRef.current = p.sourceEl?.isConnected
          ? createLiftRef.current(p.sourceEl, companions, p.apps.length)
          : null;
      }
      if (liftRef.current) moveLift(liftRef.current, dx, dy);

      const edge = 96;
      if (e.clientY < edge) {
        window.scrollBy({ top: -16, behavior: 'instant' as ScrollBehavior });
      } else if (e.clientY > window.innerHeight - edge) {
        window.scrollBy({ top: 16, behavior: 'instant' as ScrollBehavior });
      }

      const nextTarget = hitTestDropTarget(e.clientX, e.clientY);
      if (!isSameTarget(p.target, nextTarget)) {
        p.target = nextTarget;
        if (liftRef.current) {
          markLiftInvalid(liftRef.current, isTargetInvalidForApp(p.allProtected, nextTarget));
        }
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
        p.target = hitTestDropTarget(e.clientX, e.clientY) ?? p.target;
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

    window.addEventListener('pointermove', onPointerMove, true);
    window.addEventListener('pointerup', onPointerUp, true);
    window.addEventListener('pointercancel', onPointerCancel, true);
    return () => {
      window.removeEventListener('pointermove', onPointerMove, true);
      window.removeEventListener('pointerup', onPointerUp, true);
      window.removeEventListener('pointercancel', onPointerCancel, true);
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
    const onDismiss = (e?: Event) => {
      if (!inThemeTools(e?.target ?? null)) setContextMenu(null);
    };
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('scroll', onDismiss, true);
    window.addEventListener('resize', onDismiss);
    return () => {
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('scroll', onDismiss, true);
      window.removeEventListener('resize', onDismiss);
    };
  }, [contextMenu]);

  const startBrushSelect = useCallback(
    (e: React.PointerEvent) => {
      if (disabled || e.button !== 0) return;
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
    },
    [disabled],
  );

  const openContextMenuAt = useCallback(
    (
      clientX: number,
      clientY: number,
      app: string,
      origin: DragOrigin,
      triggerEl?: HTMLElement | null,
    ) => {
      if (disabled) return;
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
    },
    [configRef, detectedApps, disabled],
  );

  const openContextMenu = useCallback(
    (e: React.MouseEvent, app: string, origin: DragOrigin) => {
      if (disabled) return;
      e.preventDefault();
      e.stopPropagation();
      openContextMenuAt(e.clientX, e.clientY, app, origin, e.currentTarget as HTMLElement);
    },
    [disabled, openContextMenuAt],
  );

  const openContextMenuFromElement = useCallback(
    (el: HTMLElement, app: string, origin: DragOrigin) => {
      const rect = el.getBoundingClientRect();
      openContextMenuAt(rect.left + Math.min(rect.width, 40), rect.bottom + 4, app, origin, el);
    },
    [openContextMenuAt],
  );

  const startChipDrag = useCallback(
    (e: React.PointerEvent, app: string, origin: DragOrigin) => {
      if (disabled || e.button !== 0) return;
      if ((e.target as HTMLElement | null)?.closest('button')) return;
      const clean = normalizeProcessName(app);
      if (!clean) return;
      e.preventDefault();
      e.stopPropagation();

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
    },
    [detectedApps, disabled],
  );

  const isDragging = Boolean(dragState);
  const dragInvalid = Boolean(dragState && isTargetInvalidForApp(dragState.allProtected, dragState.target));
  const isOverZone = (match: (t: DropTarget) => boolean) => Boolean(dragState?.target && match(dragState.target));

  const dropZoneProps = (zoneKey: string, matcher: (t: DropTarget) => boolean, invalidZone = false) => {
    const over = isOverZone(matcher);
    return {
      'data-drop-zone': zoneKey,
      'data-drop-active': isDragging ? 'true' : undefined,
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
    dragState,
    isDragging,
    dragInvalid,
    dragNotice,
    setDragNotice,
    selectedApps,
    setSelectedApps,
    toggleChipSelection,
    selectAllFiltered,
    clearSelection,
    brushMode,
    setBrushMode,
    brushingActive,
    contextMenu,
    setContextMenu,
    contextMenuRef,
    gridRef,
    startBrushSelect,
    startChipDrag,
    openContextMenu,
    openContextMenuFromElement,
    dropZoneProps,
    isChipDragging,
    isDropBefore,
    cancelActiveInteraction,
    dismissOverlayOrSelection,
  };
}

export type AppChipDragController = ReturnType<typeof useAppChipDrag>;
