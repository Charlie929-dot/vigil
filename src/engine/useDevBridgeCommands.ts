import { useEffect, useRef } from 'react';
import type { AppChangeEvent, VerdictToastItem } from '../types';
import { createClientMessageId } from './chatHelpers';
import type { VigilClient } from './client';
import { devDesktopBridge } from './devDesktopBridge';
import type { TimerAction } from './focusTimer';
import type { useGoals } from './useGoals';

export interface UseDevBridgeCommandsOptions {
  client: VigilClient;
  dispatchGoal: ReturnType<typeof useGoals>['dispatch'];
  pushToast: (tone: VerdictToastItem['tone'], title: string, detail?: string, undo?: () => void) => void;
  actOnTimer: (action: TimerAction) => void;
  advancePreviewTimer: () => void;
  previewUpdate: (restart: boolean) => () => void;
  simulateUpdate: () => void;
  simulateUpdateCompleted: () => void;
  onOpenAssistantTools: () => void;
  onTheme: (theme: 'day' | 'night') => void;
  onEnterApp: () => void;
  onAppChanges: (events: AppChangeEvent[]) => void;
  onDemoRound: () => void;
  onResetFresh: () => Promise<void>;
}

/**
 * Handles pure dev-preview bridge commands (`devDesktopBridge`) so production
 * host subscriptions stay clean and sample data remains isolated to dev mode.
 */
export function useDevBridgeCommands(options: UseDevBridgeCommandsOptions): void {
  const optsRef = useRef(options);
  optsRef.current = options;

  useEffect(() => {
    const bridge = devDesktopBridge;
    if (!bridge) return;
    let active = true;

    const unsubAppChanges = bridge.onAppChanges((events) => {
      optsRef.current.onAppChanges(events);
    });

    const unsubDemoRound = bridge.onDemoRound(() => {
      optsRef.current.onDemoRound();
    });

    // Dev-only update simulation flags piggybacked on preview navigation.
    const unsubSimNav = bridge.onNavigate((nav) => {
      if (nav.simulateUpdate) optsRef.current.simulateUpdate();
      if (nav.simulateUpdateRestart) optsRef.current.simulateUpdateCompleted();
    });

    const unsubCommand = bridge.onCommand((command) => {
      const opts = optsRef.current;
      if (command.type === 'assistant-tools') {
        opts.onOpenAssistantTools();
        return;
      }
      if (command.type === 'preview-update') {
        command.remember(opts.previewUpdate(command.restart));
        return;
      }
      if (command.type === 'preview-timer') {
        opts.actOnTimer(command.action);
        return;
      }
      if (command.type === 'advance-timer') {
        opts.advancePreviewTimer();
        return;
      }
      if (command.type === 'emergency-decision') {
        void opts.client.simulateEmergency?.(command.decision).catch(() =>
          bridge.emitCommand({ type: 'feedback', message: '应急投递失败' }),
        );
        return;
      }
      if (command.type === 'toast') {
        opts.pushToast(command.tone, command.title, command.detail);
        return;
      }
      if (command.type === 'theme') {
        opts.onTheme(command.theme);
        return;
      }
      if (command.type === 'enter-app') {
        opts.onEnterApp();
        return;
      }
      if (command.type === 'inject-due-task' && import.meta.env.DEV) {
        void (async () => {
          const roots = new Set<string>();
          const restore = async () => {
            for (const id of roots) {
              if (!(await optsRef.current.dispatchGoal({ type: 'remove', id }))) {
                throw Error('计划已变动，请在目标列表检查');
              }
              roots.delete(id);
            }
          };
          try {
            const { buildDevReminderTasks } = await import('../components/DevReminderPreview');
            if (!active) throw Error('预览已切换');
            const now = Date.now();
            const ids = new Map<string, string>();
            for (const task of buildDevReminderTasks(command.multiple ? 'multi' : 'single', now)) {
              const id = createClientMessageId();
              ids.set(task.id, id);
              const plan = Math.max(
                new Date(now).setHours(0, 0, 0, 0),
                typeof task.plan === 'number' ? task.plan : now,
              );
              const planEnd = Math.min(new Date(now).setHours(23, 59, 59, 0), task.planEnd!);
              if (
                planEnd <= plan ||
                !(await optsRef.current.dispatchGoal({
                  type: 'add',
                  id,
                  name: task.name,
                  plan,
                  planEnd,
                  parentId: task.parentId ? ids.get(task.parentId) : undefined,
                }))
              ) {
                throw Error('写入到点目标失败');
              }
              if (!task.parentId) roots.add(id);
              if (!active) throw Error('预览已切换');
              if (
                !(await optsRef.current.dispatchGoal({
                  type: 'tree',
                  op: 'edit',
                  ids: [id],
                  patch: {
                    remind: task.remind,
                    ...(task.note ? { note: task.note } : {}),
                  },
                }))
              ) {
                throw Error('设置提醒失败');
              }
              if (!active) throw Error('预览已切换');
            }
            command.done?.(restore);
            bridge.emitCommand({ type: 'feedback', message: '已添加到期计划' });
          } catch (err) {
            if (active && roots.size) await restore().catch(() => {});
            command.fail?.(err);
            if (active) bridge.emitCommand({ type: 'feedback', message: String(err) });
          }
        })();
        return;
      }
      if (command.type === 'reset-fresh') {
        void opts.onResetFresh();
      }
    });

    return () => {
      active = false;
      unsubAppChanges();
      unsubDemoRound();
      unsubSimNav();
      unsubCommand();
    };
  }, []);
}
