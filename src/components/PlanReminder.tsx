import { inThemeTools } from './themeTools';
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { Bell, BellOff, CalendarClock, Check, ChevronDown, Clock, Crosshair, MoreHorizontal, Plus } from 'lucide-react';
import { preferences, inTour } from '../engine/tourFrame';
import type { useGoals } from '../engine/useGoals';
import { alarmLabel, dueAlerts, groupDueAlerts, planAlertPhase, type DueAlert, type DueAlertGroup } from '../engine/planAlerts';
import { PLAN_ALERTS_KEY, readPlanAlerts } from '../engine/planAlertStore';
import type { FocusTask } from '../types';
import './PlanReminder.css';

const key = PLAN_ALERTS_KEY;
const delays = [5, 10, 15, 30, 45];
const read = readPlanAlerts;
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
function formatShortTime(plan: number) {
  const date = new Date(plan);
  if (!Number.isFinite(+date)) return '';
  return date.toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}
const preserveReminderSelector =
  '[data-action="emergency"], .emergency-modal-backdrop, [data-tour="orbit-quota-btn"], [data-tour="quota-open"], .quota-dialog, [data-tour="orbit-settings-btn"], .drawer-backdrop';

export function PlanReminder({
  goals,
  busy,
  start,
  suppressed = false,
  onLocate,
  onSchedule,
  onAddToRound,
  onComplete,
  canAddToRound,
  alertKey = key,
  systemNotifications = true,
}: {
  goals: ReturnType<typeof useGoals>;
  busy: boolean;
  start: () => void;
  suppressed?: boolean;
  onLocate?: (id: string) => void;
  onSchedule?: (id: string) => void;
  onComplete?: (task: FocusTask) => Promise<boolean>;
  onAddToRound?: (task: FocusTask) => Promise<void>;
  canAddToRound?: (id: string) => boolean;
  /** Isolated storage key for the dev preview so demos never touch real reminders. */
  alertKey?: string;
  /** The dev preview renders its own mock notification instead of calling the OS. */
  systemNotifications?: boolean | 'defer';
}) {
  const [now, time] = useState(Date.now);
  const [isExpanded, setExpanded] = useState(false);
  const [delay, setDelay] = useState(5);
  const [delayOpen, setDelayOpen] = useState(false);
  const [moreMenuId, setMoreMenuId] = useState('');
  const [alerts, store] = useState(() => read(alertKey));
  const [busyId, setBusyId] = useState('');
  const [error, setError] = useState('');
  const notifiedRef = useRef<Set<string>>(new Set());
  const triggerRef = useRef<HTMLButtonElement>(null);
  const cardRef = useRef<HTMLElement>(null);
  const delayWrap = useRef<HTMLDivElement>(null);
  const delayTrigger = useRef<HTMLButtonElement>(null);
  const delayMenu = useRef<HTMLDivElement>(null);
  const panelId = useId();
  const moreWrap = useRef<HTMLDivElement>(null);
  const moreTrigger = useRef<HTMLButtonElement>(null);
  const moreMenu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const timer = setInterval(() => time(Date.now()), 5000);
    return () => clearInterval(timer);
  }, []);

  const dueList = dueAlerts(goals.tasks, alerts, now);
  const groups = groupDueAlerts(goals.tasks, dueList);
  const allDismissIds = Array.from(new Set(groups.flatMap((g) => g.dismissIds)));
  const batchSignature = groups.map((g) => g.primary.id).join('|');

  useEffect(() => {
    // Keep arrivals eligible for one notification after preferences close.
    if (!groups.length || suppressed || systemNotifications === 'defer') return;
    const freshIds = groups.map((g) => g.primary.id).filter((id) => !notifiedRef.current.has(id));
    if (!freshIds.length) return;
    for (const id of freshIds) notifiedRef.current.add(id);
    if (notifiedRef.current.size > 500) {
      const activeIds = new Set(groups.map((g) => g.primary.id));
      notifiedRef.current = activeIds;
    }
    if (
      systemNotifications &&
      !inTour &&
      window.vigilDesktop &&
      typeof Notification !== 'undefined' &&
      Notification.permission === 'granted'
    ) {
      try {
        const first = groups[0].primary.task;
        const body =
          dueList.length === 1
            ? first.name
            : `${first.name} 等 ${dueList.length} 项已到计划时间`;
        const n = new Notification('VIGIL · 专注提醒', { body, tag: 'vigil-plan-batch' });
        n.onclick = () => window.focus();
      } catch {
        /* The in-app actions remain available if Windows suppresses notifications. */
      }
    }
  }, [batchSignature, suppressed, dueList.length, systemNotifications]);

  useEffect(() => {
    if (!batchSignature) setExpanded(false);
    setDelayOpen(false);
    setMoreMenuId('');
    setError('');
  }, [batchSignature]);

  useEffect(() => {
    store(read(alertKey));
  }, [alertKey]);

  // A completed row may disappear or be replaced by the single reminder layout.
  useEffect(() => {
    if (isExpanded && document.activeElement === document.body) {
      cardRef.current?.querySelector<HTMLButtonElement>('.reminder-collapse')?.focus({ preventScroll: true });
    }
  }, [alerts, isExpanded]);

  useEffect(() => {
    if (!isExpanded) return;
    const outside = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Element && target.closest(preserveReminderSelector)) return;
      if (!(target instanceof Node) || inThemeTools(target)) return;
      if (cardRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      setExpanded(false);
      setDelayOpen(false);
    };
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  }, [isExpanded]);

  useEffect(() => {
    if (!isExpanded) return;
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || delayOpen || moreMenuId || document.querySelector('.emergency-modal-backdrop, .quota-dialog[open], .drawer-backdrop')) return;
      event.preventDefault();
      setExpanded(false);
      requestAnimationFrame(() => triggerRef.current?.focus({ preventScroll: true }));
    };
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [isExpanded, delayOpen, moreMenuId]);

  useEffect(() => {
    if (!delayOpen && !moreMenuId) return;
    const outside = (event: PointerEvent) => {
      const target = event.target;
      if ((target instanceof Element && target.closest(preserveReminderSelector)) || inThemeTools(target)) return;
      if (delayOpen && (!(target instanceof Node) || !delayWrap.current?.contains(target))) {
        setDelayOpen(false);
      }
      if (moreMenuId && (!(target instanceof Node) || !moreWrap.current?.contains(target))) {
        setMoreMenuId('');
      }
    };
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  }, [delayOpen, moreMenuId]);

  useEffect(() => {
    if (!delayOpen) return;
    const selected =
      delayMenu.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]') ??
      delayMenu.current?.querySelector<HTMLButtonElement>('button');
    selected?.focus({ preventScroll: true });
  }, [delayOpen]);

  useEffect(() => {
    if (!moreMenuId) return;
    moreMenu.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
  }, [moreMenuId]);

  if (!groups.length || suppressed) return null;

  const trigger = (
    <button
      ref={triggerRef}
      type="button"
      className="btn reminder-expand"
      aria-expanded={isExpanded}
      aria-controls={panelId}
      onClick={() => isExpanded ? closeExpanded() : setExpanded(true)} data-tool="command"
    >
      <Bell size={15} aria-hidden="true" />
      {isExpanded ? '收起计划提醒' : '展开计划提醒'}（{groups.length}）
    </button>
  );
  function closeExpanded() {
    setMoreMenuId('');
    setDelayOpen(false);
    setExpanded(false);
    requestAnimationFrame(() => triggerRef.current?.focus({ preventScroll: true }));
  }
  const collapseButton = (
    <button type="button" className="plan-reminder-dismiss reminder-collapse" onClick={closeExpanded} data-tool="command">
      收起提醒
    </button>
  );

  function dismissIds(ids: string[], snooze = false) {
    if (!ids.length) return;
    const targetSet = new Set(ids);
    const stamp = snooze ? Date.now() + delay * 60000 : -1;
    const next = Object.fromEntries(
      [
        ...Object.entries(alerts).filter(([k]) => !targetSet.has(k)),
        ...ids.map((id): [string, number] => [id, stamp]),
      ].slice(-3000),
    );
    preferences.setItem(alertKey, JSON.stringify(next));
    store(next);
    for (const id of ids) notifiedRef.current.delete(id);
    setDelayOpen(false);
    setMoreMenuId('');
  }

  function chooseDelay(next: number) {
    setDelay(next);
    setDelayOpen(false);
    requestAnimationFrame(() => delayTrigger.current?.focus({ preventScroll: true }));
  }

  async function startFocus(item: DueAlert, clearIds: string[]) {
    if (busyId) return;
    setBusyId(item.id);
    setError('');
    try {
      if (await goals.dispatch({ type: 'select', id: item.task.id })) {
        dismissIds(clearIds);
        start();
      } else {
        setError(goals.error || '切换专注目标失败，请重试');
      }
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : '切换专注目标失败，请重试');
    } finally {
      setBusyId('');
    }
  }

  async function addToRound(item: DueAlert, clearIds: string[]) {
    if (busyId || !onAddToRound) return;
    setBusyId(item.id);
    setError('');
    try {
      await onAddToRound(item.task);
      dismissIds(clearIds);
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : '加入本轮失败，请重试');
    } finally {
      setBusyId('');
    }
  }

  async function complete(item: DueAlert, clearIds: string[]) {
    if (busyId) return;
    setBusyId(item.id);
    setError('');
    try {
      const saved = onComplete
        ? await onComplete(item.task)
        : await goals.dispatch({ type: 'toggle', id: item.task.id });
      if (saved) dismissIds(clearIds);
      else setError(goals.error || '标记完成失败，请重试');
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : '标记完成失败，请重试');
    } finally {
      setBusyId('');
    }
  }

  async function muteTask(item: DueAlert, clearIds: string[]) {
    if (busyId) return;
    setBusyId(item.id);
    setError('');
    try {
      if (await goals.dispatch({ type: 'tree', op: 'edit', ids: [item.task.id], patch: { remind: [] } })) {
        dismissIds(clearIds);
      } else {
        setError(goals.error || '关闭提醒失败，请重试');
      }
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : '关闭提醒失败，请重试');
    } finally {
      setBusyId('');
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

  function onMoreKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setMoreMenuId('');
      moreTrigger.current?.focus({ preventScroll: true });
      return;
    }
    if (event.key === 'Tab') {
      setMoreMenuId('');
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const items = Array.from(moreMenu.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []);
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

  function renderSnoozeSplit(label: string, onSnooze: () => void) {
    const shortLabel = label === '全部稍后' ? `全部稍后 ${delay}分` : `稍后 ${delay}分`;
    return (
      <div className="plan-reminder-snooze" ref={delayWrap}>
        <button
          type="button"
          className="plan-reminder-snooze-main"
          aria-label={label}
          onClick={onSnooze} data-tool="command"
        >
          {shortLabel}
        </button>
        <button
          type="button"
          ref={delayTrigger}
          className="plan-reminder-snooze-caret"
          aria-haspopup="listbox"
          aria-expanded={delayOpen}
          aria-label={`稍后提醒间隔：${delay} 分钟`}
          onClick={() => {
            setMoreMenuId('');
            setDelayOpen((open) => !open);
          }} data-tool="command"
        >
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
            {delays.map((n) => (
              <button
                key={n}
                type="button"
                role="option"
                tabIndex={-1}
                aria-selected={delay === n}
                className="plan-reminder-option"
                onClick={() => chooseDelay(n)} data-tool="command"
              >
                <span>{n} 分钟</span>
                {delay === n && <Check size={13} aria-hidden="true" />}
              </button>
            ))}
          </div>
        )}
      </div>
    );
  }

  function renderMoreMenu(
    menuId: string,
    item: DueAlert,
    groupDismissIds: string[],
    opts: { includeIgnore?: boolean; compact?: boolean } = {},
  ) {
    const open = moreMenuId === menuId;
    const task = item.task;
    return (
      <div className="plan-reminder-more" ref={open ? moreWrap : undefined}>
        <button
          type="button"
          ref={open ? moreTrigger : undefined}
          className={`plan-reminder-more-btn${opts.compact ? ' is-compact' : ''}`}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={`更多操作 ${task.name}`}
          title="更多操作（定位、改时间、关提醒）"
          onClick={() => {
            setDelayOpen(false);
            setMoreMenuId(open ? '' : menuId);
          }} data-tool="command"
        >
          <MoreHorizontal size={15} aria-hidden="true" />
        </button>
        {open && (
          <div
            ref={moreMenu}
            className="plan-reminder-menu is-right"
            role="menu"
            aria-label={`更多操作 ${task.name}`}
            onKeyDown={onMoreKeyDown}
          >
            {onLocate && (
              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                className="plan-reminder-option"
                onClick={() => {
                  setMoreMenuId('');
                  onLocate(task.id);
                }} data-tool="command"
              >
                <span className="plan-reminder-option-label">
                  <Crosshair size={13} aria-hidden="true" />
                  定位
                </span>
              </button>
            )}
            {onSchedule && (
              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                className="plan-reminder-option"
                onClick={() => {
                  setMoreMenuId('');
                  onSchedule(task.id);
                }} data-tool="command"
              >
                <span className="plan-reminder-option-label">
                  <CalendarClock size={13} aria-hidden="true" />
                  改时间
                </span>
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              disabled={!!busyId}
              className="plan-reminder-option"
              onClick={() => {
                setMoreMenuId('');
                void muteTask(item, item.dismissIds);
              }} data-tool="command"
            >
              <span className="plan-reminder-option-label">
                <BellOff size={13} aria-hidden="true" />
                关提醒
              </span>
            </button>
            {opts.includeIgnore && (
              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                className="plan-reminder-option"
                onClick={() => dismissIds(groupDismissIds)} data-tool="command"
              >
                <span className="plan-reminder-option-label">忽略</span>
              </button>
            )}
          </div>
        )}
      </div>
    );
  }

  function renderChildren(group: DueAlertGroup) {
    if (!group.children.length) return null;
    return (
      <div className="plan-reminder-group-children" aria-label="同时到期的子任务">
        {group.children.map((child) => {
          const childPhase = planAlertPhase(child.task, now);
          return (
            <div key={child.id} className="plan-reminder-child">
              <span className="plan-reminder-child-time" data-phase={childPhase}>
                {formatShortTime(Number(child.task.plan))}
                {childPhase === 'overdue' ? ' · 已过期' : ''}
              </span>
              <span className="plan-reminder-child-name">{child.task.name}</span>
              <button
                type="button"
                className="plan-reminder-mini"
                disabled={!!busyId}
                aria-label={`标记完成 ${child.task.name}`}
                onClick={() => void complete(child, child.dismissIds)} data-tool="command"
              >
                <Check size={12} aria-hidden="true" />
                完成
              </button>
              {onLocate && (
                <button
                  type="button"
                  className="plan-reminder-mini"
                  aria-label={`定位 ${child.task.name}`}
                  onClick={() => onLocate(child.task.id)} data-tool="command"
                >
                  定位
                </button>
              )}
            </div>
          );
        })}
      </div>
    );
  }

  function renderPrimaryAction(item: DueAlert, clearIds: string[], compact = false) {
    const canJoin = busy && !!onAddToRound && (!canAddToRound || canAddToRound(item.task.id));
    if (!busy) {
      return (
        <button
          type="button"
          className={`btn btn-primary btn-sm${compact ? '' : ' plan-reminder-primary'}`}
          disabled={!!busyId}
          onClick={() => void startFocus(item, clearIds)} data-tool="command"
        >
          {busyId === item.id ? '准备中…' : '开始专注'}
        </button>
      );
    }
    if (canJoin) {
      return (
        <button
          type="button"
          className={`btn btn-primary btn-sm${compact ? '' : ' plan-reminder-primary'}`}
          disabled={!!busyId}
          onClick={() => void addToRound(item, clearIds)} data-tool="command"
        >
          <Plus size={13} aria-hidden="true" />
          加入本轮
        </button>
      );
    }
    return compact ? null : <span className="plan-reminder-busy">当前计时结束后可开始</span>;
  }

  if (groups.length === 1) {
    const group = groups[0];
    const item = group.primary;
    const task = item.task;
    const phase = planAlertPhase(task, now);
    const planTime = Number(task.plan);
    const planDate = new Date(planTime);
    const extraCount = group.children.length;

    return (
      <>
        {trigger}
        <aside
          ref={cardRef}
          id={panelId}
          className="plan-reminder"
          role="status"
          aria-label="计划提醒"
          hidden={!isExpanded}
        >
          <header className="plan-reminder-head">
          <span className="plan-reminder-icon" aria-hidden="true">
            <Bell size={17} />
          </span>
          <div className="plan-reminder-heading">
            <div className="plan-reminder-kicker-row">
              <span className="plan-reminder-kicker" data-phase={phase}>
                {phase === 'overdue'
                  ? '计划已过期'
                  : phase === 'upcoming' && item.minutes
                    ? alarmLabel(item.minutes)
                    : '准时提醒'}
              </span>
              {extraCount > 0 && (
                <span className="plan-reminder-queue-badge" title={`包含 ${extraCount} 个子任务提醒`}>
                  +{extraCount} 子项
                </span>
              )}
            </div>
            {group.ancestorNames.length > 0 && (
              <span className="plan-reminder-crumb">{group.ancestorNames.join(' › ')}</span>
            )}
            <strong>{task.name}</strong>
          </div>
          <div className="plan-reminder-head-ops">
            {collapseButton}
            <button
              type="button"
              className="plan-reminder-dismiss"
              onClick={() => dismissIds(group.dismissIds)} data-tool="command"
            >
              忽略
            </button>
          </div>
        </header>
        <p className="plan-reminder-meta">
          <Clock size={13} aria-hidden="true" />
          <time dateTime={Number.isFinite(+planDate) ? planDate.toISOString() : undefined}>
            {formatPlanTime(planTime)}
          </time>
          {task.note && <span className="plan-reminder-note">{task.note}</span>}
        </p>
        {renderChildren(group)}
        <div className="plan-reminder-actions">
          {renderPrimaryAction(item, group.dismissIds)}
          <button
            type="button"
            className="btn btn-sm plan-reminder-complete"
            disabled={!!busyId}
            aria-label={`标记完成 ${task.name}`}
            onClick={() => void complete(item, group.dismissIds)} data-tool="command"
          >
            <Check size={13} aria-hidden="true" />
            完成
          </button>
          {renderSnoozeSplit('稍后提醒', () => dismissIds(group.dismissIds, true))}
          {renderMoreMenu('single', item, group.dismissIds)}
          {error && (
            <span className="plan-reminder-error" role="alert">
              {error}
            </span>
          )}
        </div>
        </aside>
      </>
    );
  }

  return (
    <>
      {trigger}
      <aside
        ref={cardRef}
        id={panelId}
        className="plan-reminder is-multi"
        role="status"
        aria-label="计划提醒"
        hidden={!isExpanded}
      >
        <header className="plan-reminder-head">
        <span className="plan-reminder-icon" aria-hidden="true">
          <Bell size={17} />
        </span>
        <div className="plan-reminder-heading">
          <div className="plan-reminder-kicker-row">
            <span className="plan-reminder-kicker">
              {groups.every((g) => planAlertPhase(g.primary.task, now) === 'overdue')
                ? '多项计划提醒已过期'
                : '多项计划提醒已到期'}
            </span>
            <span className="plan-reminder-queue-badge" title={`共 ${groups.length} 组提醒到期`}>
              +{groups.length - 1}
            </span>
          </div>
          <strong>{groups[0].primary.task.name} 等 {groups.length} 项</strong>
        </div>
        {collapseButton}
      </header>
      <div className="plan-reminder-batch-bar">
        {renderSnoozeSplit('全部稍后', () => dismissIds(allDismissIds, true))}
        <button
          type="button"
          className="btn btn-sm plan-reminder-ignore"
          onClick={() => dismissIds(allDismissIds)} data-tool="command"
        >
          全部忽略
        </button>
      </div>
      <div className="plan-reminder-list">
        {groups.map((group) => {
          const item = group.primary;
          const task = item.task;
          const phase = planAlertPhase(task, now);
          return (
            <div key={group.rootId} className="plan-reminder-row">
              <div className="plan-reminder-row-head">
                <div className="plan-reminder-row-title">
                  {group.ancestorNames.length > 0 && (
                    <span className="plan-reminder-crumb">{group.ancestorNames.join(' › ')}</span>
                  )}
                  <strong>{task.name}</strong>
                </div>
                <span className="plan-reminder-row-time" data-phase={phase}>
                  {formatShortTime(Number(task.plan))}
                  {phase === 'overdue'
                    ? ' · 已过期'
                    : phase === 'upcoming' && item.minutes
                      ? ` · ${alarmLabel(item.minutes)}`
                      : ''}
                </span>
              </div>
              {renderChildren(group)}
              <div className="plan-reminder-row-actions">
                {renderPrimaryAction(item, group.dismissIds, true)}
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={!!busyId}
                  aria-label={`标记完成 ${task.name}`}
                  onClick={() => void complete(item, group.dismissIds)} data-tool="command"
                >
                  <Check size={12} aria-hidden="true" />
                  完成
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => dismissIds(group.dismissIds, true)} data-tool="command"
                >
                  稍后
                </button>
                {renderMoreMenu(group.rootId, item, group.dismissIds, { includeIgnore: true, compact: true })}
              </div>
            </div>
          );
        })}
      </div>
      {error && (
        <span className="plan-reminder-error" role="alert">
          {error}
        </span>
      )}
      </aside>
    </>
  );
}
