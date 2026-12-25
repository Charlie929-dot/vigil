import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Bell, Check, ChevronDown, Clock } from 'lucide-react';
import { preferences, inTour } from '../engine/tourFrame';
import type { useGoals } from '../engine/useGoals';
import { alarmLabel, dueAlert } from '../engine/planAlerts';
import './PlanReminder.css';

const key = 'vigil-alerts-v1';
const delays = [5, 10, 15, 30, 45];
type Alerts = Record<string, number>;
function read(): Alerts {
  try {
    return JSON.parse(preferences.getItem(key) || '{}') ?? {};
  } catch {
    return {};
  }
}
function formatPlanTime(plan: number) {
  const date = new Date(plan);
  if (!Number.isFinite(+date)) return '';
  return date.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}
export function PlanReminder({
  goals,
  busy,
  start,
  suppressed = false,
}: {
  goals: ReturnType<typeof useGoals>;
  busy: boolean;
  start: () => void;
  suppressed?: boolean;
}) {
  const [now, time] = useState(Date.now);
  const [delay, setDelay] = useState(5);
  const [delayOpen, setDelayOpen] = useState(false);
  const [alerts, store] = useState(read);
  const [notified, setNotified] = useState('');
  const [completing, setCompleting] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState('');
  const delayWrap = useRef<HTMLDivElement>(null);
  const delayTrigger = useRef<HTMLButtonElement>(null);
  const delayMenu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const timer = setInterval(() => time(Date.now()), 5000);
    return () => clearInterval(timer);
  }, []);
  const due = dueAlert(goals.tasks, alerts, now);
  const task = due?.task;
  const id = due?.id ?? '';
  let extraDueCount = 0;
  if (due) {
    const seen: Alerts = { ...alerts, [due.id]: -1 };
    while (extraDueCount < 19) {
      const next = dueAlert(goals.tasks, seen, now);
      if (!next) break;
      seen[next.id] = -1;
      extraDueCount++;
    }
  }
  useEffect(() => {
    if (!task || suppressed || notified === id) return;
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
  }, [task, id, notified, suppressed]);
  useEffect(() => {
    setDelayOpen(false);
    setError('');
  }, [id]);
  useEffect(() => {
    if (!delayOpen) return;
    const outside = (event: PointerEvent) => {
      if (!(event.target instanceof Node) || !delayWrap.current?.contains(event.target)) {
        setDelayOpen(false);
      }
    };
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  }, [delayOpen]);
  useEffect(() => {
    if (!delayOpen) return;
    const selected =
      delayMenu.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]') ??
      delayMenu.current?.querySelector<HTMLButtonElement>('button');
    selected?.focus({ preventScroll: true });
  }, [delayOpen]);
  if (!task || suppressed) return null;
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
    setDelayOpen(false);
  }
  function chooseDelay(next: number) {
    setDelay(next);
    setDelayOpen(false);
    requestAnimationFrame(() => delayTrigger.current?.focus({ preventScroll: true }));
  }
  async function startFocus() {
    if (!task || starting || completing) return;
    setStarting(true);
    setError('');
    try {
      if (await goals.dispatch({ type: 'select', id: task.id })) {
        dismiss();
        start();
      } else {
        setError(goals.error || '切换专注目标失败，请重试');
      }
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : '切换专注目标失败，请重试');
    } finally {
      setStarting(false);
    }
  }
  async function complete() {
    if (!task || completing || starting) return;
    setCompleting(true);
    setError('');
    try {
      if (await goals.dispatch({ type: 'toggle', id: task.id })) dismiss();
      else setError(goals.error || '标记完成失败，请重试');
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : '标记完成失败，请重试');
    } finally {
      setCompleting(false);
    }
  }
  function onMenuKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setDelayOpen(false);
      delayTrigger.current?.focus({ preventScroll: true });
      return;
    }
    if (event.key === 'Tab') {
      setDelayOpen(false);
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const items = Array.from(delayMenu.current?.querySelectorAll<HTMLButtonElement>('button') ?? []);
    if (!items.length) return;
    event.preventDefault();
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? items.length - 1
          : (index + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
    items[next]?.focus();
  }
  const planTime = Number(task.plan);
  const planDate = new Date(planTime);
  return (
    <aside className="plan-reminder" role="status" aria-label="计划提醒">
      <header className="plan-reminder-head">
        <span className="plan-reminder-icon" aria-hidden="true">
          <Bell size={17} />
        </span>
        <div className="plan-reminder-heading">
          <div className="plan-reminder-kicker-row">
            <span className="plan-reminder-kicker">{due?.minutes ? alarmLabel(due.minutes) : '准时提醒'}</span>
            {extraDueCount > 0 && (
              <span className="plan-reminder-queue-badge" title={`还有 ${extraDueCount} 条到期提醒`}>
                +{extraDueCount}
              </span>
            )}
          </div>
          <strong>{task.name}</strong>
        </div>
      </header>
      <p className="plan-reminder-meta">
        <Clock size={13} aria-hidden="true" />
        <time dateTime={Number.isFinite(+planDate) ? planDate.toISOString() : undefined}>
          {formatPlanTime(planTime)}
        </time>
        {task.note && <span className="plan-reminder-note">{task.note}</span>}
      </p>
      <div className="plan-reminder-actions">
        {busy ? (
          <span className="plan-reminder-busy">当前计时结束后可开始</span>
        ) : (
          <button
            type="button"
            className="btn btn-primary btn-sm plan-reminder-primary"
            disabled={starting || completing}
            onClick={() => void startFocus()}
          >
            {starting ? '准备中…' : '开始专注'}
          </button>
        )}
        <button
          type="button"
          className="btn btn-sm plan-reminder-complete"
          disabled={completing || starting}
          aria-label={`标记完成 ${task.name}`}
          onClick={() => void complete()}
        >
          <Check size={13} aria-hidden="true" />
          完成
        </button>
        <div className="plan-reminder-delay" ref={delayWrap}>
          <button
            type="button"
            ref={delayTrigger}
            className="plan-reminder-delay-btn"
            aria-haspopup="listbox"
            aria-expanded={delayOpen}
            aria-label={`稍后提醒间隔：${delay} 分钟`}
            onClick={() => setDelayOpen(open => !open)}
          >
            {delay} 分钟
            <ChevronDown size={13} aria-hidden="true" />
          </button>
          {delayOpen && (
            <div
              ref={delayMenu}
              className="plan-reminder-menu"
              role="listbox"
              aria-label="稍后提醒间隔"
              onKeyDown={onMenuKeyDown}
            >
              {delays.map(n => (
                <button
                  key={n}
                  type="button"
                  role="option"
                  tabIndex={-1}
                  aria-selected={delay === n}
                  className="plan-reminder-option"
                  onClick={() => chooseDelay(n)}
                >
                  <span>{n} 分钟</span>
                  {delay === n && <Check size={13} aria-hidden="true" />}
                </button>
              ))}
            </div>
          )}
        </div>
        <button type="button" className="btn btn-sm" onClick={() => dismiss(true)}>
          稍后提醒
        </button>
        <button type="button" className="btn btn-sm plan-reminder-ignore" onClick={() => dismiss()}>
          忽略
        </button>
        {error && <span className="plan-reminder-error" role="alert">{error}</span>}
      </div>
    </aside>
  );
}
