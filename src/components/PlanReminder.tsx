import { useEffect, useState } from 'react';
import { preferences, inTour } from '../engine/tourFrame';
import type { useGoals } from '../engine/useGoals';
import { alarmLabel, dueAlert } from '../engine/planAlerts';
const key = 'vigil-alerts-v1';
type Alerts = Record<string, number>;
function read(): Alerts {
  try {
    return JSON.parse(preferences.getItem(key) || '{}') ?? {};
  } catch {
    return {};
  }
}
export function PlanReminder({
  goals,
  busy,
  start,
}: {
  goals: ReturnType<typeof useGoals>;
  busy: boolean;
  start: () => void;
}) {
  const [now, time] = useState(Date.now);
  const [delay, setDelay] = useState(5);
  const [alerts, store] = useState(read);
  const [notified, setNotified] = useState('');
  useEffect(() => {
    const timer = setInterval(() => time(Date.now()), 5000);
    return () => clearInterval(timer);
  }, []);
  const due = dueAlert(goals.tasks, alerts, now);
  const task = due?.task;
  const id = due?.id ?? '';
  useEffect(() => {
    if (!task || notified === id) return;
    setNotified(id);
    if (
      !inTour &&
      window.vigilDesktop &&
      typeof Notification !== 'undefined' &&
      Notification.permission === 'granted'
    ) {
      try {
        const n = new Notification('VIGIL · 专注提醒', { body: task.name, tag: 'vigil-plan-' + id });
        n.onclick = () => window.focus();
      } catch {
        /* The in-app actions remain available if Windows suppresses notifications. */
      }
    }
  }, [task, id, notified]);
  if (!task) return null;
  function dismiss(snooze = false) {
    const next = Object.fromEntries(
      [
        ...Object.entries(alerts).filter(([k]) => k !== id),
        [id, snooze ? Date.now() + delay * 60000 : -1],
      ].slice(-3000),
    );
    preferences.setItem(key, JSON.stringify(next));
    store(next);
    setNotified('');
  }
  return (
    <aside
      role="status"
      style={{
        position: 'fixed',
        bottom: 68,
        right: 12,
        zIndex: 10000,
        maxWidth: 'min(380px,92vw)',
        overflowWrap: 'anywhere',
        maxHeight: '55vh',
        overflowY: 'auto',
        background: 'var(--surface, Canvas)',
        color: 'var(--ink, CanvasText)',
        padding: 16,
        borderRadius: 14,
        boxShadow: '0 8px 32px #0002',
      }}
    >
      <strong>{due?.minutes ? alarmLabel(due.minutes) : '准时提醒'} · {task.name}</strong>
      <p>
        {new Date(Number(task.plan)).toLocaleString()} {task.note}
      </p>
      {busy ? (
        <small>当前计时结束后可开始</small>
      ) : (
        <button
          className="btn btn-primary btn-sm"
          onClick={async () => {
            if (await goals.dispatch({ type: 'select', id: task.id })) {
              dismiss();
              start();
            }
          }}
        >
          开始专注
        </button>
      )}
      <select value={delay} aria-label="稍后提醒间隔" onChange={(e) => setDelay(Number(e.target.value))}>
        {[5, 10, 15, 30, 45].map((n) => (
          <option key={n} value={n}>
            {n} 分钟
          </option>
        ))}
      </select>
      <button className="btn btn-sm" onClick={() => dismiss(true)}>
        稍后提醒
      </button>
      <button className="btn btn-sm" onClick={() => dismiss()}>
        忽略
      </button>
    </aside>
  );
}
