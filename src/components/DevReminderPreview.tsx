import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Bell, BellRing, RotateCcw, X } from 'lucide-react';
import { PlanReminder } from './PlanReminder';
import { dueAlerts } from '../engine/planAlerts';
import type { GoalAction } from '../engine/goals';
import { preferences } from '../engine/tourFrame';
import type { FocusTask } from '../types';
import type { useGoals } from '../engine/useGoals';

export const DEV_REMINDER_ALERT_KEY = 'vigil-dev-plan-reminder-alerts-v1';

export type DevReminderScenario = 'single' | 'multi';

function planTask(
  id: string,
  name: string,
  now: number,
  plan: number,
  extra: Partial<FocusTask> = {},
): FocusTask {
  return {
    id,
    name,
    createdAt: now - 600_000,
    done: false,
    estimatedRounds: 1,
    completedRounds: 0,
    plan,
    planEnd: plan + 30 * 60_000,
    remind: [0],
    ...extra,
  };
}

export function buildDevReminderTasks(scenario: DevReminderScenario, now = Date.now()): FocusTask[] {
  if (scenario === 'single') {
    return [
      planTask('dev-reminder-single', '复习高数第三章', now, now - 5 * 60_000, {
        note: '示例任务：完成课后习题 1–6',
      }),
    ];
  }
  return [
    planTask('dev-reminder-parent', '写周报', now, now - 4 * 60_000),
    planTask('dev-reminder-child', '整理本周数据', now, now - 2 * 60_000, {
      parentId: 'dev-reminder-parent',
    }),
    planTask('dev-reminder-words', '背诵英语单词', now, now - 20 * 60_000, {
      remind: [15],
    }),
  ];
}

export function devReminderNotificationBody(tasks: FocusTask[], now = Date.now()): string {
  const due = dueAlerts(tasks, {}, now);
  if (!due.length) return '';
  return due.length === 1
    ? due[0].task.name
    : `${due[0].task.name} 等 ${due.length} 项已到计划时间`;
}

function clearPreviewAlerts() {
  try {
    preferences.setItem(DEV_REMINDER_ALERT_KEY, '{}');
  } catch {
    /* Preview storage is best-effort. */
  }
}

export function DevReminderPreview({ isNight, onClose }: { isNight: boolean; onClose: () => void }) {
  const [scenario, setScenario] = useState<DevReminderScenario>('single');
  const [tasks, setTasks] = useState<FocusTask[]>(() => buildDevReminderTasks('single'));
  const [busy, setBusy] = useState(false);
  const [nonce, setNonce] = useState(0);
  const [feedback, setFeedback] = useState('');
  const [notification, setNotification] = useState<{ id: number; body: string } | null>(() => ({
    id: 0,
    body: devReminderNotificationBody(buildDevReminderTasks('single')),
  }));
  const notificationSeq = useRef(0);
  const liveSeq = useRef(0);
  const selectedRef = useRef('');

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const pushNotification = useCallback((body?: string) => {
    const text = body ?? devReminderNotificationBody(tasks);
    if (!text) return;
    notificationSeq.current += 1;
    setNotification({ id: notificationSeq.current, body: text });
  }, [tasks]);

  function reset(nextScenario: DevReminderScenario = scenario, message = '已重置示例任务') {
    const now = Date.now();
    const next = buildDevReminderTasks(nextScenario, now);
    clearPreviewAlerts();
    setScenario(nextScenario);
    setTasks(next);
    setBusy(false);
    setFeedback(message);
    setNonce((value) => value + 1);
    liveSeq.current = 0;
    selectedRef.current = '';
    notificationSeq.current += 1;
    setNotification({ id: notificationSeq.current, body: devReminderNotificationBody(next, now) });
  }

  function simulateDue() {
    liveSeq.current += 1;
    const now = Date.now();
    const task = planTask(
      `dev-reminder-live-${now}-${liveSeq.current}`,
      `新到点任务 ${liveSeq.current}`,
      now,
      now - 1000,
    );
    setTasks((previous) => [...previous, task]);
    setFeedback(`已模拟后台到点：新增「${task.name}」`);
    pushNotification(`${task.name} 已到计划时间`);
  }

  const dispatch = useCallback(async (action: GoalAction) => {
    if (action.type === 'select') {
      selectedRef.current = action.id;
      const name = tasks.find((task) => task.id === action.id)?.name ?? action.id;
      setFeedback(`已模拟选中目标「${name}」`);
      return true;
    }
    if (action.type === 'toggle') {
      const name = tasks.find((task) => task.id === action.id)?.name ?? action.id;
      setTasks((previous) =>
        previous.map((task) => (task.id === action.id ? { ...task, done: true } : task)),
      );
      setFeedback(`已模拟标记完成「${name}」，仅影响预览示例`);
      return true;
    }
    if (action.type === 'tree' && action.op === 'edit') {
      const names = action.ids
        .map((id) => tasks.find((task) => task.id === id)?.name)
        .filter(Boolean)
        .join('、');
      setTasks((previous) =>
        previous.map((task) =>
          action.ids.includes(task.id) ? { ...task, remind: [] } : task,
        ),
      );
      setFeedback(`已模拟关闭提醒「${names || action.ids.join('、')}」，仅影响预览示例`);
      return true;
    }
    return true;
  }, [tasks]);

  const goals = useMemo(
    () =>
      ({
        tasks,
        dispatch,
        error: '',
      }) as unknown as ReturnType<typeof useGoals>,
    [tasks, dispatch],
  );

  const start = useCallback(() => {
    const name = tasks.find((task) => task.id === selectedRef.current)?.name;
    setFeedback(`已模拟开始专注「${name ?? '示例任务'}」（不会启动真实计时器）`);
  }, [tasks]);

  const addToRound = useCallback(async (task: FocusTask) => {
    setFeedback(`已模拟加入本轮「${task.name}」（不会改动真实本轮）`);
  }, []);

  const locate = useCallback((id: string) => {
    const name = tasks.find((task) => task.id === id)?.name ?? id;
    setFeedback(`已模拟定位「${name}」`);
  }, [tasks]);

  const schedule = useCallback((id: string) => {
    const name = tasks.find((task) => task.id === id)?.name ?? id;
    setFeedback(`已模拟打开时间表「${name}」`);
  }, [tasks]);

  return (
    <div className="dev-reminder-layer" data-theme={isNight ? 'night' : 'day'}>
      <section className="dev-reminder-panel" aria-label="计划提醒开发模拟">
        <header>
          <div>
            <h2><Bell size={15} /> 计划提醒 · 开发模拟</h2>
            <p>
              仅开发预览：示例任务、操作结果和稍后/忽略状态与本预览隔离，不写入真实小目标，不发后台请求，也不调用系统通知。
            </p>
          </div>
          <button type="button" className="dev-inject-close" onClick={onClose} aria-label="关闭计划提醒模拟">
            <X size={16} />
          </button>
        </header>
        <div className="dev-reminder-controls">
          <div className="dev-reminder-tabs" role="group" aria-label="示例场景">
            <button
              type="button"
              aria-pressed={scenario === 'single'}
              onClick={() => { if (scenario !== 'single') reset('single', '已切换到单条提醒示例'); }}
            >
              单条提醒
            </button>
            <button
              type="button"
              aria-pressed={scenario === 'multi'}
              onClick={() => { if (scenario !== 'multi') reset('multi', '已切换到多条 + 子任务示例'); }}
            >
              多条 + 子任务
            </button>
          </div>
          <label className="dev-reminder-check">
            <input
              type="checkbox"
              checked={busy}
              onChange={(event) => {
                setBusy(event.target.checked);
                setFeedback(event.target.checked ? '已模拟计时进行中：主按钮变为「加入本轮」' : '已模拟空闲状态：主按钮变为「开始专注」');
              }}
            />
            模拟计时中
          </label>
          <div className="dev-reminder-buttons">
            <button type="button" onClick={simulateDue}>
              <BellRing size={13} /> 模拟后台到点
            </button>
            <button type="button" onClick={() => { pushNotification(); setFeedback('已重播模拟系统通知'); }}>
              <Bell size={13} /> 重播系统通知
            </button>
            <button type="button" onClick={() => reset()}>
              <RotateCcw size={13} /> 重置示例
            </button>
          </div>
        </div>
        {feedback && (
          <div className="dev-reminder-feedback" role="status">{feedback}</div>
        )}
        <p className="dev-reminder-note">
          点击上方按钮可展开真实提醒卡片；若提醒已全部稍后或忽略，点「重置示例」重新显示。真实系统通知仍需桌面端和系统通知权限。
        </p>
      </section>

      <div className="dev-reminder-stage">
        <div className="notice-stack">
          <PlanReminder
            key={`${scenario}-${nonce}`}
            goals={goals}
            busy={busy}
            start={start}
            alertKey={DEV_REMINDER_ALERT_KEY}
            systemNotifications={false}
            onLocate={locate}
            onSchedule={schedule}
            onAddToRound={addToRound}
            canAddToRound={() => true}
          />
        </div>
      </div>

      {notification && (
        <div className="dev-reminder-notification" role="status" aria-label="模拟系统通知">
          <header>
            <span className="dev-reminder-notification-badge">模拟</span>
            <strong>VIGIL · 专注提醒</strong>
            <button
              type="button"
              onClick={() => setNotification(null)}
              aria-label="关闭模拟系统通知"
            >
              <X size={14} />
            </button>
          </header>
          <p>{notification.body}</p>
          <small>模拟系统通知 · 仅开发预览，不调用系统通知，也不会在应用外提醒。</small>
        </div>
      )}
    </div>
  );
}
