import { GoalPopover } from './GoalPopover';
import { ReminderPicker } from './ReminderPicker';
import { completedAt, occurrence, periods, reminderMinutes } from '../engine/planAlerts';
import { useImperativeHandle, useLayoutEffect, useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import type { FocusTask as Task } from '../types';
import './goalSchedule.css';

const pad = (x: number) => String(x).padStart(2, '0');
const dateKey = (d: Date) => [d.getFullYear(), pad(d.getMonth() + 1), pad(d.getDate())].join('-');
const minutes = (d: Date) => d.getHours() * 60 + d.getMinutes();
const clock = (n: number) => pad(Math.floor(n / 60)) + ':' + pad(n % 60);
const label = ['日', '一', '二', '三', '四', '五', '六'];
const shift = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, 12);
const dayAt = (d: Date, m: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, m).getTime();
const height = 60;
export function chooseSpan(day: Date, anchor: number, current: number): Range {
  const a = Math.max(0, Math.min(1439, anchor)),
    b = Math.max(0, Math.min(1440, current));
  return { day, start: Math.min(a, b), end: Math.max(a, b) };
}
type Range = { day: Date; start: number; end: number };
function eventRange(task: Task): Range | undefined {
  if (typeof task.plan !== 'number') return;
  const day = new Date(task.plan),
    start = minutes(day);
  const end =
    task.planEnd !== undefined && task.planEnd >= task.plan
      ? dateKey(new Date(task.planEnd)) === dateKey(day)
        ? minutes(new Date(task.planEnd))
        : 1440
      : Math.min(1440, start + 30);
  return { day, start, end };
}
export function dropRange(day: Date, offset: number, duration: number): Range {
  const start = Math.min(1440 - duration, Math.max(0, Math.round((offset * 60) / height)));
  return { day, start, end: start + duration };
}
export function resizeRange(base: Range, edge: 'start' | 'end', minute: number): Range {
  return edge === 'start'
    ? { ...base, start: Math.max(0, Math.min(base.end - 1, minute)) }
    : { ...base, end: Math.min(1440, Math.max(base.start + 1, minute)) };
}
// Intersecting events share the day column. Reuse a lane once its event ends.
function lanes(entries: Range[]) {
  const positions: { left: string; width: string }[] = [];
  let ends: number[] = [],
    group: number[] = [];
  function finish() {
    for (const i of group) positions[i].width = 100 / ends.length + '%';
    for (const i of group) positions[i].left = (Number(positions[i].left) * 100) / ends.length + '%';
    ends = [];
    group = [];
  }
  for (const { start, end, i } of entries
    .map((entry, i) => ({ ...entry, i }))
    .sort((a, b) => a.start - b.start)) {
    if (ends.every((e) => e <= start)) finish();
    let lane = ends.findIndex((e) => e <= start);
    if (lane < 0) lane = ends.length;
    ends[lane] = Math.max(end, start + 16);
    group.push(i);
    positions[i] = { left: String(lane), width: '' };
  }
  finish();
  return positions;
}
type Alarm = NonNullable<Task['remind']>;
type Plan = { plan: number; planEnd: number; remind: Alarm; repeat?: Task['repeat']; repeatRule?: Task['repeatRule']; repeatUntil?: number; repeatLimit?: Task['repeatLimit'] };
export function scheduleEditorKey(selection: string[], selected: Task[]): string {
  const first = selected[0];
  return JSON.stringify([
    selection,
    first
      ? [
          first.id,
          first.plan,
          first.planEnd,
          first.remind,
          first.repeat,
          first.repeatRule,
          first.repeatUntil,
          first.repeatLimit,
          first.plannedDay,
        ]
      : null,
  ]);
}
export type ScheduleHandle = {
  project: (id: string, x: number, y: number, drop: boolean) => string | undefined;
  clear: () => void;
  bind: (t: Task) => boolean;
};
function planFor(range: Range, remind: Alarm): Plan {
  return { plan: dayAt(range.day, range.start), planEnd: dayAt(range.day, range.end), remind };
}
export function GoalSchedule({
  ref,
  assign,
  tasks,
  visible,
  selection,
  selected,
  select,
  close,
  save,
  endSeries,
}: {
  visible: boolean;
  ref?: React.Ref<ScheduleHandle>;
  assign: (id: string, patch: Plan) => Promise<boolean>;
  tasks: Task[];
  selection: string[];
  selected: Task[];
  select: (id: string) => void;
  close: () => void;
  endSeries: (id: string) => Promise<boolean>;
  save: (patch: { plan: number | 'none'; planEnd?: number; remind: Alarm; repeat?: Task['repeat']; repeatRule?: Task['repeatRule']; repeatUntil?: number; repeatLimit?: Task['repeatLimit'] }) => Promise<boolean>;
}) {
  const first = selected[0],
    existing = first && eventRange(first);
  const editorKey = scheduleEditorKey(selection, selected);
  const [day, setDay] = useState(() => existing?.day ??
    (first?.plannedDay ? new Date(first.plannedDay + 'T12:00') : new Date()));
  const [view, setView] = useState<'week' | 'day' | 'month' | 'year'>('week');
  const userPickedView = useRef(false);
  const asideRef = useRef<HTMLElement>(null);
  const [slot, setSlot] = useState<Range | undefined>(existing);
  const [remind, setRemind] = useState(() => reminderMinutes(first?.remind));
  const [limit, setLimit] = useState(first?.repeatLimit);
  const [rule, setRule] = useState(first?.repeatRule);
  const [options, setOptions] = useState<HTMLElement>();
  const [confirmEnd, setConfirmEnd] = useState(false);
  const [repeat, setRepeat] = useState(first?.repeat ?? 'none');
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => new Date());
  const scroll = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointer: number; start: number; previous?: Range } | undefined>(undefined);
  const [picker, setPicker] = useState<HTMLElement>();
  const [preview, setPreview] = useState<Range & { id: string }>();
  const [resizing, setResizing] = useState<Range & { id: string }>();
  const [dragPill, setDragPill] = useState<{ dayKey: string; range: Range }>();
  const edgeDrag = useRef<{
    pointer: number;
    edge: 'start' | 'end';
    base: Range;
    task?: Task;
    initialY: number;
  } | null>(null);
  const moveDrag = useRef<{
    pointer: number;
    base: Range;
    task: Task;
    initialY: number;
    offsetMin: number;
    moved: boolean;
  } | null>(null);
  const suppressSelectClick = useRef(false);
  // Reset the editor when the target or its saved schedule changes, preserving
  // the calendar and scroll position. A deletion clears the selection upstream.
  const [editing, setEditing] = useState(editorKey);
  if (editing !== editorKey) {
    setEditing(editorKey);
    setLimit(first?.repeatLimit);
    setRule(first?.repeatRule);
    setOptions(undefined);
    setConfirmEnd(false);
    setRepeat(first?.repeat ?? 'none');
    setSlot(existing);
    setRemind(reminderMinutes(first?.remind));
    setBusy(false);
    setPicker(undefined);
    if (existing) setDay(existing.day);
    else if (first?.plannedDay) setDay(new Date(first.plannedDay + 'T12:00'));
    if (first && (view === 'month' || view === 'year')) setView('day');
  }
  const activeSelection = useRef<string[] | null>(null);
  useLayoutEffect(() => {
    activeSelection.current = selection;
    return () => { activeSelection.current = null; };
  }, [selection]);
  const pending = tasks.filter((t) => t.plan === 'pending' || t.plan === 'unscheduled');
  const start = view === 'month' ? new Date(day.getFullYear(), day.getMonth(), 1) : day;
  const days = Array.from({ length: view === 'month' ? 42 : view === 'day' ? 1 : 7 }, (_, i) =>
    shift(start, i - (view === 'day' ? 0 : start.getDay())),
  );
  const name = selected.length > 1 ? '批量安排 ' + selected.length + ' 项' : first?.name;
  const overview = view === 'month' || view === 'year';
  const byDate = new Map<string, Task[]>();
  const dates = view === 'year'
    ? Array.from({ length: 366 }, (_, i) => new Date(day.getFullYear(), 0, i + 1, 12))
        .filter(d => d.getFullYear() === day.getFullYear())
    : days;
  if (visible) for (const t of tasks) {
    if (typeof t.plan !== 'number') continue;
    const anchor = new Date(t.plan);
    for (const d of t.repeat && t.repeat !== 'none' ? dates : [anchor]) {
      const at = occurrence(anchor, d, t.repeat, t);
      if (at === undefined) continue;
      const key = dateKey(d);
      const list = byDate.get(key) ?? [];
      list.push(t);
      byDate.set(key, list);
    }
  }
  for (const list of byDate.values()) list.sort((a, b) => Number(a.plan) - Number(b.plan));
  const visibleKey = view === 'year' ? String(day.getFullYear()) + '-' : dateKey(day).slice(0, 7) + '-';
  const counts = Array.from(byDate).filter(([key]) =>
    overview ? key.startsWith(visibleKey) : days.some((d) => dateKey(d) === key),
  );
  const total = counts.reduce((n, [, list]) => n + list.length, 0);
  function finished(t: Task, d: Date) {
    return !!t.repeat && t.repeat !== 'none' && typeof t.plan === 'number' &&
      completedAt(t, dayAt(d, minutes(new Date(t.plan))));
  }
  const events = overview ? [] : days.flatMap(d => (byDate.get(dateKey(d)) ?? []).flatMap(t => {
    const r = resizing?.id === t.id ? resizing : eventRange(t);
    return r && !selected.includes(t) ? [{ ...r, day: d, t }] : [];
  }));
  useEffect(() => {
    if (!visible) return;
    setNow(new Date());
    const timer = window.setInterval(() => setNow(new Date()), 30000);
    return () => clearInterval(timer);
  }, [visible]);
  useEffect(() => {
    if (!visible || !asideRef.current || typeof ResizeObserver === 'undefined') return;
    const el = asideRef.current;
    const check = () => {
      if (!userPickedView.current && el.clientWidth > 0 && el.clientWidth < 540) {
        setView((prev) => (prev === 'week' ? 'day' : prev));
      }
    };
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [visible]);
  const dayItems = byDate.get(dateKey(day)) ?? [];
  const visibleDay = view === 'day' ? dateKey(day) : dateKey(days[0]);
  function jump(m: number) {
    if (scroll.current) scroll.current.scrollTop = Math.max(0, m - 60);
  }
  useEffect(() => {
    if (!visible || !scroll.current) return;
    const focus =
      slot && days.some((d) => dateKey(d) === dateKey(slot.day))
        ? slot.start
        : view === 'day' && dayItems.length
          ? minutes(new Date(Number(dayItems[0].plan)))
          : minutes(now) - 60;
    jump(focus);
  }, [visible, view, visibleDay, first?.id, editorKey]);
  function step(n: number) {
    setDay(
      view === 'year'
        ? new Date(day.getFullYear() + n, day.getMonth(), 1)
        : view === 'month'
          ? new Date(day.getFullYear(), day.getMonth() + n, 1)
          : shift(day, n * (view === 'day' ? 1 : 7)),
    );
  }
  function point(e: React.PointerEvent<HTMLElement>, snap = !e.altKey) {
    const raw = Math.min(
      1440,
      Math.max(0, Math.round(((e.clientY - e.currentTarget.getBoundingClientRect().top) * 60) / height)),
    );
    return snap ? Math.min(1440, Math.max(0, Math.round(raw / 15) * 15)) : raw;
  }
  function update(e: React.PointerEvent<HTMLElement>, d: Date) {
    const state = drag.current;
    if (!state || state.pointer !== e.pointerId) return;
    const next = chooseSpan(d, state.start, point(e));
    setSlot(next);
    setDragPill({ dayKey: dateKey(d), range: next });
  }
  async function commit(none = false) {
    if (!first || busy || (!none && !slot)) return;
    setBusy(true);
    if (
      !(await save(
        none
          ? { plan: 'none', planEnd: undefined, remind: -1, repeat: 'none', repeatRule: undefined, repeatUntil: undefined, repeatLimit: undefined }
          : { plan: dayAt(slot!.day, slot!.start), planEnd: dayAt(slot!.day, slot!.end), remind, repeat, repeatRule: rule, repeatUntil: undefined, repeatLimit: limit },
      )) && activeSelection.current === selection
    )
      setBusy(false);
  }
  const shown = slot && days.some((d) => dateKey(d) === dateKey(slot.day)) && !overview;
  const validLimit = limit === undefined || (typeof limit === 'number'
    ? Number.isInteger(limit) && limit >= 1 && limit <= 366
    : !!slot && limit >= dateKey(slot.day));
  const valid = shown && slot.end >= slot.start && validLimit;
  async function assignRange(t: Task, r: Range, alarm: Alarm, period = t.repeat, pattern = t.repeatRule, until = t.repeatLimit) {
    if (busy) return;
    setBusy(true);
    const ok = await assign(t.id, { ...planFor(r, alarm), repeat: period, repeatRule: pattern, repeatLimit: until });
    if (activeSelection.current !== selection) return;
    if (ok) {
      if (t.id === first?.id) setSlot(r);
      else if (!first) {
        setSlot(undefined);
        setRemind([]);
        setLimit(undefined);
        setRule(undefined);
        setRepeat('none');
      }
      setPicker(undefined);
    }
    setBusy(false);
  }
  function bind(t: Task) {
    if (!shown || first || !slot) return false;
    if (valid) void assignRange(t, slot, remind, repeat, rule, limit);
    return true;
  }
  useImperativeHandle(ref, () => ({
    bind,
    clear: () => setPreview(undefined),
    project(id, x, y, drop) {
      const column = document.elementFromPoint(x, y)?.closest<HTMLElement>('.sc-column');
      const task = tasks.find((t) => t.id === id);
      if (!column || !scroll.current?.contains(column) || !task) {
        setPreview(undefined);
        return;
      }
      const existing = eventRange(task);
      const duration = existing ? existing.end - existing.start : 30;
      const range = dropRange(
        new Date(Number(column.dataset.day)),
        y - column.getBoundingClientRect().top,
        duration,
      );
      if (drop) void assignRange(task, range, task.remind ?? -1);
      else setPreview({ ...range, id });
      return clock(range.start) + ' – ' + clock(range.end);
    },
  }));
  function handles(base: Range, task?: Task) {
    return (['start', 'end'] as const).map((edge) => (
      <span
        key={edge}
        className={'sc-handle sc-' + edge}
        title={edge === 'start' ? '拖动调整开始时间' : '拖动调整结束时间'}
        onClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => {
          e.stopPropagation();
          if (!e.isPrimary || e.button !== 0 || busy) return;
          e.preventDefault();
          edgeDrag.current = { pointer: e.pointerId, edge, base, task, initialY: e.clientY };
          e.currentTarget.closest('.sc-column')!.setPointerCapture(e.pointerId);
        }}
      />
    ));
  }
  function resize(e: React.PointerEvent<HTMLElement>, finish = false) {
    const mDrag = moveDrag.current;
    if (mDrag && mDrag.pointer === e.pointerId) {
      if (finish) moveDrag.current = null;
      const moved = mDrag.moved || Math.abs(e.clientY - mDrag.initialY) >= 4;
      if (mDrag) mDrag.moved = moved;
      const dur = mDrag.base.end - mDrag.base.start;
      const curMin = point(e, false) - mDrag.offsetMin;
      const snappedStart = e.altKey ? curMin : Math.round(curMin / 15) * 15;
      const clampedStart = Math.max(0, Math.min(1440 - dur, snappedStart));
      const r: Range = moved ? { day: mDrag.base.day, start: clampedStart, end: clampedStart + dur } : mDrag.base;
      if (finish) {
        setResizing(undefined);
        setDragPill(undefined);
        if (moved) {
          suppressSelectClick.current = true;
          if (r.start !== mDrag.base.start || r.end !== mDrag.base.end) {
            void assignRange(mDrag.task, r, mDrag.task.remind ?? -1);
          }
        }
      } else if (moved) {
        setResizing({ ...r, id: mDrag.task.id });
        setDragPill({ dayKey: dateKey(r.day), range: r });
      }
      return true;
    }
    const drag = edgeDrag.current;
    if (!drag || drag.pointer !== e.pointerId) return false;
    if (finish) edgeDrag.current = null;
    const r =
      Math.abs(e.clientY - drag.initialY) < 3 ? drag.base : resizeRange(drag.base, drag.edge, point(e));
    if (drag.task) {
      if (finish) {
        setResizing(undefined);
        setDragPill(undefined);
        if (r.start !== drag.base.start || r.end !== drag.base.end)
          void assignRange(drag.task, r, drag.task.remind ?? -1);
      } else {
        setResizing({ ...r, id: drag.task.id });
        setDragPill({ dayKey: dateKey(r.day), range: r });
      }
    } else {
      setSlot(r);
      if (finish) {
        setDragPill(undefined);
      } else {
        setDragPill({ dayKey: dateKey(r.day), range: r });
      }
      if (
        finish &&
        first &&
        existing &&
        selected.length === 1 &&
        (r.start !== drag.base.start || r.end !== drag.base.end)
      )
        void assignRange(first, r, remind, repeat, rule, limit);
    }
    return true;
  }
  const weekly = repeat === 'weekly';
  const configurable = weekly || repeat === 'monthly';
  const choices = rule?.days ?? (slot ? [weekly ? slot.day.getDay() : slot.day.getDate()] : []);
  const interval = rule?.weeks ?? 1;
  const ended = first?.repeatUntil !== undefined;
  const canEnd = first && selected.length === 1 && first.repeat && first.repeat !== 'none' && !ended;
  const hasOverlap =
    !!shown &&
    slot.end > slot.start &&
    events.some((ev) => dateKey(ev.day) === dateKey(slot.day) && ev.start < slot.end && ev.end > slot.start);
  if (!visible) return null;
  return (
    <aside
      ref={asideRef}
      className="schedule card gt-board"
      aria-label="时间表"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          if (picker) setPicker(undefined);
          else if (edgeDrag.current || moveDrag.current) {
            if (edgeDrag.current && !edgeDrag.current.task) setSlot(edgeDrag.current.base);
            edgeDrag.current = null;
            moveDrag.current = null;
            setResizing(undefined);
            setDragPill(undefined);
          } else if (!first && slot) setSlot(undefined);
          else if (first) select('');
          else close();
        }
      }}
    >
      <header>
        <button
          onClick={() => {
            setDay(new Date());
            jump(minutes(new Date()));
          }}
        >
          今天
        </button>
        <button aria-label="上一页" onClick={() => step(-1)}>
          <ChevronLeft size={16} />
        </button>
        <button aria-label="下一页" onClick={() => step(1)}>
          <ChevronRight size={16} />
        </button>
        <button
          className="sc-title"
          onClick={() => setView(view === 'year' ? 'month' : view === 'month' ? 'year' : 'month')}
        >
          {day.getFullYear()}年{view !== 'year' && day.getMonth() + 1 + '月'}
          {view === 'day' && day.getDate() + '日'}
        </button>
        <div className="sc-views" role="group" aria-label="时间表视图">
          {(['year', 'month', 'week', 'day'] as const).map((v, i) => (
            <button key={v} aria-pressed={view === v} onClick={() => { userPickedView.current = true; setView(v); }}>
              {'年月周日'[i]}
            </button>
          ))}
        </div>
      </header>
      {!overview && (
        <div className="sc-target">
          {selected.length > 1 ? (
            <strong>{name}</strong>
          ) : (
            <select
              aria-label="排期目标"
              value={first?.id ?? ''}
              onChange={(e) => {
                const t = tasks.find((t) => t.id === e.target.value);
                if (t && !bind(t)) select(t.id);
              }}
            >
              <option value="" disabled>
                选择要安排的目标
              </option>
              {tasks.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.plan === 'unscheduled' ? '待排期 · ' : ''}
                  {t.name}
                </option>
              ))}
            </select>
          )}
          {first && (
            <>
              <button onClick={() => select('')}>先选时间</button>
              <button onClick={() => commit(true)}>不设时间</button>
            </>
          )}
        </div>
      )}
      {view === 'year' ? (
        <div className="sc-year">
          {Array.from({ length: 12 }, (_, month) => {
            const date = new Date(day.getFullYear(), month, 1);
            const length = new Date(day.getFullYear(), month + 1, 0).getDate();
            const values = Array.from({ length }, (_, i) => byDate.get(dateKey(shift(date, i)))?.length ?? 0);
            const count = values.reduce((a, b) => a + b, 0);
            return (
              <button
                key={month}
                aria-label={month + 1 + '月，' + count + '项计划'}
                onClick={() => {
                  setDay(date);
                  setView('month');
                }}
              >
                <strong>
                  {month + 1}月 <small>{count ? count + ' 项' : ''}</small>
                </strong>
                <span>
                  {values.map((n, i) => (
                    <i
                      key={i}
                      style={{ gridColumn: i === 0 ? date.getDay() + 1 : undefined }}
                      data-level={Math.min(3, n)}
                      title={month + 1 + '月' + (i + 1) + '日 · ' + n + ' 项'}
                    />
                  ))}
                </span>
              </button>
            );
          })}
        </div>
      ) : view === 'month' ? (
        <div className="sc-month">
          {label.map((l) => (
            <small key={l}>周{l}</small>
          ))}
          {days.map((d) => {
            const list = byDate.get(dateKey(d)) ?? [];
            return (
              <button
                key={+d}
                data-muted={d.getMonth() !== day.getMonth()}
                aria-pressed={dateKey(d) === dateKey(now)}
                title={list.map((t) => clock(minutes(new Date(Number(t.plan)))) + ' ' + t.name).join('\n')}
                onClick={() => {
                  setDay(d);
                  setView('day');
                }}
              >
                <b>
                  {d.getDate()}
                  {list.length > 1 && <small> +{list.length - 1}</small>}
                </b>
                {list[0] && <span>{list[0].name}</span>}
              </button>
            );
          })}
        </div>
      ) : (
        <>
          <div className="sc-head">
            <small>本地</small>
            {days.map((d) => (
              <button
                key={+d}
                aria-pressed={dateKey(d) === dateKey(now)}
                onClick={() => {
                  setDay(d);
                  setView(view === 'day' ? 'week' : 'day');
                }}
              >
                周{label[d.getDay()]}
                <b>{d.getDate()}</b>
                <small>{byDate.get(dateKey(d))?.length ? byDate.get(dateKey(d))!.length + ' 项' : ' '}</small>
              </button>
            ))}
          </div>
          {view === 'day' && dayItems.length > 0 && (
            <div className="sc-agenda" aria-label="当天计划">
              {dayItems.map((t) => (
                <button key={t.id} onClick={() => jump(minutes(new Date(Number(t.plan))))}>
                  <time>{clock(minutes(new Date(Number(t.plan))))}</time>
                  <span>{finished(t, day) && '✓ '}{t.name}</span>
                </button>
              ))}
            </div>
          )}
          <div className="sc-scroll" ref={scroll}>
            <div className="sc-grid" style={{ height: 24 * height }}>
              <div className="sc-ruler">
                {Array.from({ length: 24 }, (_, i) => (
                  <span key={i} style={{ height }}>
                    {pad(i)}:00
                  </span>
                ))}
              </div>
              {days.map((d) => {
                const key = dateKey(d),
                  current = key === dateKey(now);
                const list = events.filter((ev) => dateKey(ev.day) === key);
                const picked = slot && key === dateKey(slot.day);
                const positions = lanes(picked ? [...list, slot] : list);
                return (
                  <div
                    className="sc-column"
                    key={key}
                    data-day={+d}
                    data-today={current}
                    aria-label={key}
                    onPointerDown={(e) => {
                      if (busy || !e.isPrimary || e.button !== 0) return;
                      e.currentTarget.setPointerCapture(e.pointerId);
                      const m = Math.min(1439, point(e));
                      drag.current = { pointer: e.pointerId, start: m, previous: slot };
                      setDay(d);
                      setSlot({ day: d, start: m, end: m });
                    }}
                    onPointerMove={(e) => {
                      if (!resize(e)) update(e, d);
                    }}
                    onPointerUp={(e) => {
                      if (resize(e, true)) return;
                      if (drag.current?.pointer === e.pointerId) {
                        update(e, d);
                        drag.current = undefined;
                        setDragPill(undefined);
                      }
                    }}
                    onLostPointerCapture={() => {
                      if (edgeDrag.current || moveDrag.current) {
                        if (edgeDrag.current && !edgeDrag.current.task) setSlot(edgeDrag.current.base);
                        edgeDrag.current = null;
                        moveDrag.current = null;
                        setResizing(undefined);
                        setDragPill(undefined);
                      }
                      if (drag.current) setSlot(drag.current.previous);
                      drag.current = undefined;
                      setDragPill(undefined);
                    }}
                  >
                    {list.map((ev, i) => {
                      const canDragMove = dateKey(new Date(Number(ev.t.plan))) === key;
                      return (
                      <button
                        className={'sc-event' + (ev.start === ev.end ? ' sc-point' : '') + (resizing?.id === ev.t.id ? ' is-dragging' : '')}
                        key={ev.t.id}
                        data-completed={finished(ev.t, ev.day) || undefined}
                        title={
                          ev.t.name + ' ' + clock(ev.start) + (ev.start === ev.end ? '' : '–' + clock(ev.end))
                        }
                        style={{
                          ...positions[i],
                          top: (ev.start * height) / 60,
                          height: Math.max(17, ((ev.end - ev.start) * height) / 60),
                        }}
                        onPointerDown={(e) => {
                          e.stopPropagation();
                          if (!canDragMove || busy || !e.isPrimary || e.button !== 0) return;
                          const col = e.currentTarget.closest<HTMLElement>('.sc-column');
                          if (!col) return;
                          const rawMin = Math.round(((e.clientY - col.getBoundingClientRect().top) * 60) / height);
                          moveDrag.current = {
                            pointer: e.pointerId,
                            base: ev,
                            task: ev.t,
                            initialY: e.clientY,
                            offsetMin: rawMin - ev.start,
                            moved: false,
                          };
                          col.setPointerCapture(e.pointerId);
                        }}
                        onClick={() => {
                          if (suppressSelectClick.current) {
                            suppressSelectClick.current = false;
                            return;
                          }
                          select(ev.t.id);
                        }}
                      >
                        {canDragMove && handles(ev, ev.t)}
                        {finished(ev.t, ev.day) ? '✓ ' : ev.t.repeat && ev.t.repeat !== 'none' && '↻ '}
                        {ev.start === ev.end ? (
                          clock(ev.start) + ' ' + ev.t.name
                        ) : (
                          <>
                            {ev.t.name}
                            <br />
                            {clock(ev.start)}–{clock(ev.end)}
                          </>
                        )}
                      </button>
                      );
                    })}
                    {slot && key === dateKey(slot.day) && (
                      <div
                        className={
                          'sc-event sc-picked' +
                          (!first ? ' sc-unbound' : '') +
                          (slot.start === slot.end ? ' sc-point' : '')
                        }
                        role="button"
                        tabIndex={0}
                        onPointerDown={(e) => e.stopPropagation()}
                        onClick={(e) => {
                          if (!first) setPicker(e.currentTarget);
                        }}
                        onKeyDown={(e) => {
                          if (!first && e.key === 'Enter') setPicker(e.currentTarget);
                        }}
                        style={{
                          ...positions[list.length],
                          top: (slot.start * height) / 60,
                          height: Math.max(16, ((slot.end - slot.start) * height) / 60),
                        }}
                      >
                        {handles(slot)}
                        {slot.start === slot.end ? (
                          clock(slot.start)
                        ) : (
                          <>
                            {name ?? '选择目标'}
                            <br />
                            {clock(slot.start)}–{clock(slot.end)}
                          </>
                        )}
                      </div>
                    )}
                    {preview && dateKey(preview.day) === key && (
                      <div
                        className="sc-event sc-preview"
                        style={{
                          top: (preview.start * height) / 60,
                          height: ((preview.end - preview.start) * height) / 60,
                        }}
                      >
                        {tasks.find((t) => t.id === preview.id)?.name}
                      </div>
                    )}
                    {dragPill && dragPill.dayKey === key && (
                      <div
                        className="sc-drag-pill"
                        aria-hidden="true"
                        style={{ top: Math.max(4, (dragPill.range.start * height) / 60 - 26) }}
                      >
                        {clock(dragPill.range.start)}
                        {dragPill.range.end > dragPill.range.start
                          ? `–${clock(dragPill.range.end)} · ${dragPill.range.end - dragPill.range.start}分`
                          : ''}
                      </div>
                    )}
                    {current && <i className="sc-now" style={{ top: (minutes(now) * height) / 60 }} />}
                  </div>
                );
              })}
            </div>
          </div>
        </>
      )}
      {visible && picker && shown && !first && (
        <GoalPopover anchor={picker} title="选择未定目标" close={() => setPicker(undefined)}>
          <div className="sc-options">
            {pending.length === 0 && <small>没有未定或待排期目标，可从上方列表选择其他目标。</small>}
            {pending.map((t) => (
              <button key={t.id} disabled={busy} onClick={() => bind(t)}>
                {t.name}
              </button>
            ))}
          </div>
        </GoalPopover>
      )}
      <footer>
        {shown ? (
          <>
            <span>
              {slot.day.getMonth() + 1}/{slot.day.getDate()}
            </span>
            <input
              aria-label="开始时间"
              type="time"
              value={clock(slot.start)}
              onChange={(e) => {
                if (e.target.value) {
                  const start = e.target.valueAsNumber / 60000;
                  setSlot({ ...slot, start, end: slot.start === slot.end ? start : slot.end });
                }
              }}
            />
            {slot.end === slot.start ? (
              <button type="button" onClick={() => setSlot({ ...slot, end: Math.min(1440, slot.start + 30) })}>＋ 结束时间</button>
            ) : (
              <>
                –
                <input
                  aria-label="结束时间"
                  type="time"
                  value={clock(slot.end % 1440)}
                  onChange={(e) => {
                    if (e.target.value)
                      setSlot({
                        ...slot,
                        end: e.target.valueAsNumber / 60000 || (slot.start === 0 ? 0 : 1440),
                      });
                  }}
                />
              </>
            )}
            <div className="sc-dur-chips" role="group" aria-label="快捷时长">
              {([30, 45, 60] as const).map((mins) => (
                <button
                  key={mins}
                  type="button"
                  aria-pressed={slot.end - slot.start === mins}
                  onClick={() => setSlot({ ...slot, end: Math.min(1440, slot.start + mins) })}
                >
                  {mins === 60 ? '1h' : `${mins}m`}
                </button>
              ))}
            </div>
            {hasOverlap && <span className="sc-overlap-badge" role="status">与已有日程重叠</span>}
            {!valid && <small>{validLimit ? '结束须晚于开始' : '请检查有效日期或次数'}</small>}
            <select className="sc-repeat" aria-label="重复" value={repeat} disabled={busy}
              onChange={e => {
                setRepeat(e.target.value as NonNullable<Task['repeat']>);
                setLimit(undefined);
                setRule(undefined);
              }}>
              {Object.entries(periods).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
            {(repeat !== 'none' || canEnd) && (
              <button type="button" className="sc-pattern" aria-expanded={!!options}
                onClick={e => { setOptions(options ? undefined : e.currentTarget); setConfirmEnd(repeat === 'none'); }}>
                {configurable ? (weekly ? '选星期' : '选日期') + ' · ' + choices.length : repeat === 'none' ? '结束重复' : '重复设置'}
              </button>
            )}
            {options && (
              <GoalPopover anchor={options} title={confirmEnd ? '结束整个重复日程？' : '重复设置'}
                close={() => setOptions(undefined)}>
                {confirmEnd ? (
                  <>
                    <p>停止「{first?.name}」从现在起的日程和提醒，保留过去的日程及完成记录。</p>
                    <button className="btn btn-sm" onClick={() => setOptions(undefined)}>取消</button>
                    <button className="btn btn-primary btn-sm" disabled={busy} onClick={async () => {
                      if (!canEnd || busy) return;
                      setBusy(true);
                      await endSeries(first.id);
                      if (activeSelection.current === selection) setBusy(false);
                    }}>确认结束</button>
                  </>
                ) : (
                  <>
                    {configurable && <>
                      {weekly && <label>每隔 <select aria-label="周间隔" value={interval}
                        onChange={e => setRule({ days: choices, weeks: Number(e.target.value) })}>
                        {Array.from({length:52}, (_,i) => <option key={i} value={i+1}>{i+1}</option>)}
                      </select> 周重复</label>}
                      <div className="sc-days">
                        {(weekly ? [1,2,3,4,5,6,0] : Array.from({length:31},(_,i)=>i+1)).map(n => {
                          const on = choices.includes(n);
                          return <button key={n} type="button" aria-pressed={on} disabled={on && choices.length === 1}
                            aria-label={weekly ? '星期'+label[n] : n+'号'}
                            onClick={() => setRule({weeks:interval, days:on ? choices.filter(v=>v!==n) : [...choices,n]})}>
                            {weekly ? label[n] : n}
                          </button>;
                        })}
                      </div>
                      <small>{weekly ? '按周一开始计算，可多选' : '可多选，当月没有的日期会跳过'}</small>
                    </>}
                    <div className="sc-validity">
                      <label>有效日期 <select aria-label="有效日期"
                        value={limit === undefined ? 'always' : typeof limit === 'number' ? 'count' : 'date'}
                        onChange={e => setLimit(e.target.value === 'count' ? 10 : e.target.value === 'date' ? dateKey(slot.day) : undefined)}>
                        <option value="always">一直</option><option value="date">截止到</option><option value="count">限定次数</option>
                      </select></label>
                      {typeof limit === 'string' && <input aria-label="截止日期" type="date" min={dateKey(slot.day)} value={limit} onChange={e => setLimit(e.target.value)} />}
                      {typeof limit === 'number' && <label>共 <input aria-label="重复次数" type="number" min={1} max={366} value={limit || ''} onChange={e => setLimit(Number(e.target.value))} /> 次</label>}
                    </div>
                    {!validLimit && <small role="alert">截止日不能早于开始日，次数为 1–366</small>}
                    <div className="sc-pattern-actions">
                      {canEnd && <button className="btn btn-sm" onClick={() => setConfirmEnd(true)}>结束重复</button>}
                      <button className="btn btn-sm" disabled={!validLimit} onClick={() => setOptions(undefined)}>选好了</button>
                    </div>
                  </>
                )}
              </GoalPopover>
            )}
            <ReminderPicker key={selection.join(':')} value={remind} change={setRemind} busy={busy} />
            {first ? (
              <button className="btn btn-primary btn-sm" disabled={!valid || busy} onClick={() => commit()}>
                {ended ? '重新启用' : '保存'}
              </button>
            ) : (
              <button
                className="btn btn-primary btn-sm"
                disabled={!valid || busy}
                onClick={(e) => setPicker(e.currentTarget)}
              >
                绑定目标
              </button>
            )}
          </>
        ) : (
          <small>
            {total} 项计划 · {counts.length} 天有安排 ·{' '}
            {view === 'year'
              ? '颜色越深，计划越多'
              : view === 'month'
                ? '点日期查看当天'
                : '单击选时刻，拖动选时段'}
          </small>
        )}
      </footer>
    </aside>
  );
}
