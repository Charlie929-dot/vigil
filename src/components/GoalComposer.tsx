import { CalendarDays, Plus } from 'lucide-react';
import { useEffect, useRef, useSyncExternalStore } from 'react';
import type { useGoals } from '../engine/useGoals';
import { tourLive } from '../engine/tourLive';
import { GoalLines, useGoalLines } from './GoalLines';

type Destination = 'today' | 'waiting';

function formatHHMM(totalMinutes: number): string {
  const clamped = Math.max(0, Math.min(23 * 60 + 59, totalMinutes));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function parseHHMM(value: string): number | null {
  const m = /^(\d{2}):(\d{2})$/.exec(value);
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

function nextQuarterWindow(now = new Date()): { from: string; until: string } {
  const cur = now.getHours() * 60 + now.getMinutes();
  const start = Math.min(23 * 60 + 30, Math.ceil((cur + 1) / 15) * 15);
  const end = Math.min(23 * 60 + 59, start + 30);
  return { from: formatHHMM(start), until: formatHHMM(end) };
}

export function GoalComposer({ onAddTask, goals, onSaved, laterView, waitingView = false }: {
  laterView: boolean;
  waitingView?: boolean;
  onAddTask: (name: string, plan: 'none' | number, end?: number, plannedDay?: string) => Promise<boolean>;
  goals: ReturnType<typeof useGoals>;
  onSaved: (destination: Destination | 'later') => void;
}) {
  const { today, tomorrow } = goals.calendar;
  const { read, subscribe, update } = goals.composer;
  const { name, timed, date, from, until, busy, warning, split } = useSyncExternalStore(subscribe, read, read);
  const lines = useGoalLines(name, split, value => update({ split: value }));
  const setWarning = (warning: string) => update({ warning });
  const mounted = useRef(false);
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    mounted.current = true;
    const unsubscribe = tourLive.subscribe(next => {
      if (next === 'goals-demo') {
        if (!read().name && !read().busy) update({ timed: false, date: 'today', name: '整理本周项目复盘' });
        onSaved('today');
      }
    });
    return () => { mounted.current = false; unsubscribe(); };
  }, [onSaved, read, update]);

  useEffect(() => {
    const form = field.current?.form;
    if ((lines.multiline || timed) && form?.contains(document.activeElement)) {
      form.scrollIntoView({ block: 'nearest' });
    }
  }, [lines.multiline, timed]);

  const fallback = waitingView ? 'waiting' : laterView ? 'tomorrow' : 'today';
  const target = date || fallback;
  const day = target === 'tomorrow' ? tomorrow : target === 'today' || target === 'waiting' ? today : target;
  const defaultWaiting = target === 'waiting' && !timed;
  const previousView = useRef(fallback);
  useEffect(() => {
    if (previousView.current !== fallback && !name && !timed && !(fallback === 'tomorrow' && date > today && date.includes('-'))) {
      update({ date: '' });
    }
    previousView.current = fallback;
  }, [fallback, name, timed, date, today, update]);
  const valid = !!name.trim() && !lines.error && (!timed || (!!from && until > from));
  async function save(destination: Destination) {
    if (busy || !valid) return;
    update({ busy: true, warning: '' });
    try {
      const plan = timed ? +new Date(day + 'T' + from) : undefined;
      const planEnd = timed ? +new Date(day + 'T' + until) : undefined;
      const plannedDay = !timed && destination === 'today' ? day : undefined;
      const ok = lines.long || lines.multiple || destination === 'waiting'
        ? await goals.dispatch({ type: 'tree', op: 'import', text: name, destination, token: crypto.randomUUID(),
            single: !lines.multiple, plannedDay, plan, planEnd })
        : await onAddTask(name.trim(), plan ?? 'none', planEnd, plannedDay);
      if (!ok) {
        setWarning('未能保存，内容已保留。请检查后重试。');
        return;
      }
      update({ name: '', timed: false, date: day > today ? day : '', from: '', until: '', split: undefined });
      if (!mounted.current) return;
      onSaved(destination === 'today' && day > today ? 'later' : destination);
      field.current?.focus({ preventScroll: true });
    } catch {
      setWarning('未能保存，内容已保留。请重试。');
    } finally {
      update({ busy: false });
    }
  }

  return <div className="today-goals">
    <form className="task-add-row" data-tour="goals-input" onSubmit={event => {
      event.preventDefault();
      void save(defaultWaiting ? 'waiting' : 'today');
    }}>
      <textarea ref={field} rows={1} className="text-input" aria-label="新增今日小目标" readOnly={busy}
        placeholder="写下目标 · 回车添加，Shift+回车换行" value={name}
        onChange={event => {
          if (event.target.value.length > 64000) {
            setWarning('内容超过 64000 字，请分批输入。');
            return;
          }
          const value = event.target.value;
          update({ name: value, warning: '', date: value || timed ? target : '',
            split: value.trim().includes('\n') ? split : undefined });
        }}
        onKeyDown={event => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing && !event.shiftKey) {
            event.preventDefault();
            if (!event.repeat) event.currentTarget.form?.requestSubmit();
          }
        }} data-tool="draft"/>
      <GoalLines lines={lines} busy={busy}/>
      <div className="goal-days">
        <button type="button" disabled={busy} aria-pressed={!defaultWaiting && day === today} onClick={() => update({ date: 'today' })} data-tool="command">今天</button>
        <button type="button" disabled={busy} aria-pressed={day === tomorrow} onClick={() => update({ date: 'tomorrow' })} data-tool="command">明天</button>
        <label className="goal-day-picker" data-selected={day !== today && day !== tomorrow} title={day !== today && day !== tomorrow ? day : '选择其他日期'}>
          <CalendarDays size={14}/>{day === today || day === tomorrow ? '选日期' : day.slice(5).replace('-', '/')}
          <input type="date" aria-label="目标日期" disabled={busy} value={day}
            onChange={event => update({ date: event.target.value || fallback })} data-tool="settings" />
        </label>
        <button type="button" disabled={busy} aria-pressed={timed} onClick={() => {
          const next = !timed;
          if (next && !from && !until) {
            const win = nextQuarterWindow();
            update({ from: win.from });
            update({ until: win.until });
          }
          update({ timed: next, date: target });
        }} data-tool="command">
          {timed ? '取消时段' : '安排时间'}
        </button>
      </div>
      <div className="goal-capture-actions">
        <button type="submit" className="btn btn-primary" data-tour="goal-submit-btn" disabled={busy || !valid} data-tool="command">
          <Plus size={15}/>
          {busy ? '正在添加…' : defaultWaiting ? '加入待安排' : day === today ? '添加到今日' : day === tomorrow ? '添加到明天' : '按日期添加'}
          <kbd className="goal-kbd" aria-hidden="true">Enter</kbd>
        </button>
      </div>
      {timed && <div className="goal-time-range">
        <input type="time" aria-label="开始时间" required disabled={busy} value={from} onChange={e => {
          const nextFrom = e.target.value;
          update({ from: nextFrom });
          const startMin = parseHHMM(nextFrom);
          if (startMin !== null && (!until || nextFrom >= until)) {
            update({ until: formatHHMM(Math.min(23 * 60 + 59, startMin + 30)) });
          }
        }} data-tool="settings"/>
        <span>至</span>
        <input type="time" aria-label="结束时间" required disabled={busy} value={until} onChange={e => update({ until: e.target.value })} data-tool="settings"/>
        {from && until && until <= from && <small role="alert">结束时间须晚于开始时间</small>}
      </div>}
    </form>
    {warning && <small role="alert">{warning}</small>}
  </div>;
}
