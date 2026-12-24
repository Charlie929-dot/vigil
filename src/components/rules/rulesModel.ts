import type { Desk } from '../../engine/guardianDesk';
import {
  isValidDomainHost,
  normalizeProcessName,
  parseClockMinutes,
} from '../../engine/policy';
import { normalizeDomainInput } from '../../engine/setupGuides';
import type { ReactNode } from 'react';
import type {
  DesktopRuntimeStatus,
  DetectedAppInfo,
  DetectedAppSource,
  GroupGrant,
  PolicyConfig,
  VisibleWindowInfo,
} from '../../types';

export { isProtectedRestrictedApp } from '../../engine/appChangeRules';

export type RulesFeedbackFn = (field: string) => ReactNode;

export interface RulesViewProps {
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

export interface RulesDraft {
  digest?: string;
  base: PolicyConfig;
  steps: PolicyConfig[];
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

export const QUICK_PICK_EXCLUDED_PROCS = new Set(['vigil', 'electron']);

export type DragOrigin =
  | { kind: 'detected' }
  | { kind: 'allowed' }
  | { kind: 'patterns' }
  | { kind: 'group'; groupId: string };

export type DropTarget =
  | { kind: 'detected' }
  | { kind: 'allowed'; beforeApp?: string }
  | { kind: 'patterns'; beforeApp?: string }
  | { kind: 'group'; groupId: string; beforeApp?: string }
  | { kind: 'new-group' };

export interface ActiveDragState {
  apps: string[];
  label: string;
  origin: DragOrigin;
  protectedApp: boolean;
  allProtected: boolean;
  protectionReason: string;
  target: DropTarget | null;
}

export interface AppContextMenuState {
  x: number;
  y: number;
  apps: string[];
  label: string;
  origin: DragOrigin;
}

export interface DetectedAppEntry {
  process: string;
  label: string;
  title: string;
  path?: string;
  source: DetectedAppSource;
  sources: DetectedAppSource[];
  protectedApp: boolean;
  protectionReason: string;
}

export type AppFilterTab = 'all' | 'running' | 'installed' | 'system';

export function insertInOrder(list: string[], item: string, beforeItem?: string): string[] {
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

export function isSameTarget(a: DropTarget | null, b: DropTarget | null): boolean {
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

export function parseDropZoneElement(el: Element): DropTarget | null {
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

export function isTargetInvalidForApp(protectedApp: boolean, target: DropTarget | null): boolean {
  if (!protectedApp || !target) return false;
  return target.kind === 'patterns' || target.kind === 'group' || target.kind === 'new-group';
}

export function computeSegments(startStr: string, endStr: string): { left: number; width: number }[] {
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
