import { useEffect, useMemo, useState } from 'react';
import { guardianStatus } from '../../server/status';
import type {
  AppChangeEvent,
  AppUpdateState,
  DesktopRuntimeStatus,
  FocusTask,
  VerifiedServerSnapshot,
} from '../types';
import { countActivePendingProposals } from './chatHelpers';
import type { Timer } from './focusTimer';
import { latest, unreadGoals, type GoalState } from './goals';
import type { useGuardianDesk } from './guardianDesk';
import { readPlanAlerts } from './planAlertStore';
import { buildLauncherThoughts, type LauncherThought, type TimerThoughtNotice } from './thoughts';
import { inTour, tourId } from './tourFrame';
import { evaluateServerCompatibility } from './version';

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

export function useLauncherThoughts(input: LauncherThoughtsInput): LauncherThought[] {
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
      return { id: goal.id, name, label };
    });
  }, [goalState]);

  const built = useMemo(() => {
    if (inTour && tourId === 'thoughts') return TOUR_THOUGHTS;
    if (!enabled || !snapshot) return [];
    const now = Math.max(clock, Date.now());
    const proposals = countActivePendingProposals(snapshot.messages, now);
    const compat = evaluateServerCompatibility(snapshot);
    const guardian = guardianStatus(snapshot.agentBrain, runtime, compat.isLegacyIncompatible);
    const localGuardian = Boolean(snapshot.agentBrain?.localGuardian);
    const needsSetup = Boolean(
      runtime.isDesktop &&
        !localGuardian &&
        !guardian.online &&
        !snapshot.messages.some((message) => message.role === 'user') &&
        !proposals &&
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
        pendingProposals: proposals,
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
  return useMemo(() => built, [key]);
}
