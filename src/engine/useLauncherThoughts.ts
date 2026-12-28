import { useCallback, useEffect, useMemo, useState } from 'react';
import { consumeThought, emptyThoughtQueue, restoreThoughtQueue, reconcileThoughts, THOUGHT_MAX_VISIBLE } from './thoughtQueue';
import { guardianStatus } from '../../server/status';
import type {
  AppChangeEvent,
  AppUpdateState,
  DesktopRuntimeStatus,
  FocusTask,
  VerifiedServerSnapshot,
} from '../types';
import { getEffectiveProposalStatus } from './chatHelpers';
import type { Timer } from './focusTimer';
import { latest, unreadGoals, type GoalState } from './goals';
import type { useGuardianDesk } from './guardianDesk';
import { readPlanAlerts } from './planAlertStore';
import { buildLauncherThoughts, type LauncherThought, type TimerThoughtNotice } from './thoughts';
import { inTour, tourId, preferences } from './tourFrame';
import { evaluateServerCompatibility } from './version';

const handledKey = import.meta.env.DEV && typeof window !== 'undefined' && !window.vigilDesktop
  ? 'vigil.preview.handledThoughts.v1' : 'vigil.handledThoughts.v1';

function loadQueue() {
  try { return restoreThoughtQueue(preferences.getItem(handledKey)); }
  catch { return emptyThoughtQueue; }
}

const THOUGHT_REFRESH_MS = 5_000;

const TOUR_THOUGHTS: LauncherThought[] = [
  { id: 'tour:plan', kind: 'plan', text: '计划时间到了：「整理本周学习笔记」', action: 'today' },
  { id: 'tour:update', kind: 'update', text: '发现新版本 v2.13.1', action: 'updates' },
  { id: 'tour:rule', kind: 'guardian', text: '「学习助手」提交了规则修改，待你确认', action: 'rules' },
  { id: 'tour:extension', kind: 'system', text: '浏览器扩展未连接，网站规则可能无法生效', action: 'extension' },
];

export type LauncherThoughtsInput = {
  enabled: boolean;
  runtime: DesktopRuntimeStatus;
  snapshot: VerifiedServerSnapshot | null;
  desk: ReturnType<typeof useGuardianDesk>;
  tasks: FocusTask[];
  goalState: GoalState | undefined;
  timer: Timer;
  timerNotice: TimerThoughtNotice | null;
  updateState: AppUpdateState;
  appChanges: AppChangeEvent[];
};

export function useLauncherThoughts(input: LauncherThoughtsInput) {
  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setClock(Date.now()), THOUGHT_REFRESH_MS);
    return () => window.clearInterval(id);
  }, []);

  const { enabled, runtime, snapshot, desk, tasks, goalState, timer, timerNotice, updateState, appChanges } = input;

  const goalUnread = useMemo(() => {
    if (!goalState) return [];
    return unreadGoals(goalState).map((goal) => {
      const versions = goal.versions.filter((version) => version.unread);
      const label = versions[versions.length - 1]?.label ?? '';
      const name = latest(goal).items[0]?.name ?? '目标';
      return { id: goal.id, revision: goal.revision ?? goal.versions.length, name, label };
    });
  }, [goalState]);

  const built = useMemo(() => {
    if (inTour && tourId === 'thoughts') return TOUR_THOUGHTS;
    if (!enabled || !snapshot) return [];
    const now = Math.max(clock, Date.now());
    const proposals = snapshot.messages.filter(message => message.proposal &&
      getEffectiveProposalStatus(message.proposal, message.timestamp, now) === 'pending');
    const compat = evaluateServerCompatibility(snapshot);
    const guardian = guardianStatus(snapshot.agentBrain, runtime, compat.isLegacyIncompatible);
    const localGuardian = Boolean(snapshot.agentBrain?.localGuardian);
    const needsSetup = Boolean(
      runtime.isDesktop &&
        !localGuardian &&
        !guardian.online &&
        !snapshot.messages.some((message) => message.role === 'user') &&
        !proposals.length &&
        runtime.authorityMode !== 'external_pa',
    );
    return buildLauncherThoughts({
      now,
      privacy: !!runtime.privacyMode,
      tasks,
      alerts: readPlanAlerts(),
      goalUnread,
      timer,
      timerNotice,
      update: updateState,
      emergency: snapshot.emergency,
      guardian: {
        data: desk.data,
        peers: desk.peers,
        busy: desk.busy,
        failure: desk.failure,
        pendingProposals: proposals.length,
        proposalIds: proposals.map(message => message.id),
        needsSetup,
      },
      runtime,
      appChanges,
    });
    // `now` is intentionally read on every tick so due reminders arrive on time.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    enabled, runtime, snapshot, desk.data, desk.peers, desk.busy, desk.failure,
    tasks, goalUnread, timer, timerNotice, updateState, appChanges, clock,
  ]);

  // Keep the array identity stable while content is unchanged so orb-state IPC is not spammed.
  const key = built.map((thought) => `${thought.id}\u001f${thought.kind}\u001f${thought.text}\u001f${thought.action}`).join('\u001e');
  const items = useMemo(() => built, [key]);
  const [queue, setQueue] = useState(loadQueue);
  // Startup snapshots arrive independently. Missing data is not a resolution.
  const current = useMemo(() => reconcileThoughts(queue, items, id => {
    if (!enabled || !snapshot || !runtime.isDesktop) return false;
    if (id.startsWith('goal:') || id.startsWith('plan:')) return !!goalState;
    if (id.startsWith('update:')) return !['idle', 'checking'].includes(updateState.phase);
    if (id.startsWith('guardian:pairing:')) return !!desk.peers;
    if (/^guardian:(pending|missing|rules):/.test(id) || id === 'system:usage') return !!desk.data;
    if (id === 'system:extension') return runtime.extensionConnected === true;
    if (id.startsWith('app:')) return appChanges.length > 0;
    return true;
  }), [queue, items, enabled, snapshot, goalState, updateState.phase, desk.peers, desk.data,
    runtime.isDesktop, runtime.extensionConnected, appChanges.length]);
  if (current !== queue) setQueue(current);
  const visible = useMemo(() => current.pending.slice(0, THOUGHT_MAX_VISIBLE)
    .map(id => items.find(item => item.id === id)!), [items, current]);
  const consume = useCallback((id: string) => setQueue(previous => consumeThought(previous, id)), []);
  const saved = JSON.stringify(current.handled);
  useEffect(() => {
    try {
      if (saved !== '[]' || preferences.getItem(handledKey) !== null) preferences.setItem(handledKey, saved);
    } catch { /* Storage unavailable: keep the current session's queue. */ }
  }, [saved]);
  const reset = useCallback(() => setQueue(emptyThoughtQueue), []);
  return { visible, consume, reset };
}
