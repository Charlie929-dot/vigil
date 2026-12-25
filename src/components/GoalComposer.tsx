import { CalendarDays, ListPlus, Plus } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { useGoals } from '../engine/useGoals';
import { tourLive } from '../engine/tourLive';
import { GoalPopover } from './GoalPopover';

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
  const [name, setName] = useState('');
  const [timed, setTimed] = useState(false);
  const [date, setDate] = useState('');
  const [from, setFrom] = useState('');
  const [until, setUntil] = useState('');
  const [batch, setBatch] = useState('');
  const [showBatch, setShowBatch] = useState(false);
  const [busy, setBusy] = useState(false);
  const [warning, setWarning] = useState('');
  const mounted = useRef(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const anchor = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    mounted.current = true;
    const unsubscribe = tourLive.subscribe(next => {
      if (next === 'goals-demo') {
        setTimed(false);
        setName(prev => prev || '整理本周项目复盘');
        onSaved('today');
      }
    });
    return () => { mounted.current = false; unsubscribe(); };
  }, [onSaved]);

  const day = date === 'today' ? today : date === 'tomorrow' ? tomorrow : date || (laterView ? tomorrow : today);
  const defaultWaiting = waitingView && !timed && !date;
  useEffect(() => {
    if (!name && !timed && !showBatch) setDate('');
  }, [laterView, waitingView]);
  const valid = !!name.trim() && name.trim().length <= 500 && (!timed || (!!from && until > from));
  const lineList = name.trim().includes('\n');
  const [batchSource, setBatchSource] = useState('');
  async function save(destination: Destination, multiple = false) {
    if (busy || (multiple ? !batch.trim() : !valid)) return;
    setBusy(true);
    setWarning('');
    try {
      const ok = multiple
        ? await goals.dispatch({ type: 'tree', op: 'import', text: batch, destination,
            plannedDay: destination === 'today' ? day : undefined })
        : destination === 'waiting'
          ? await goals.dispatch({ type: 'tree', op: 'import', text: name.trim(), destination: 'waiting' })
          : await onAddTask(name.trim(), timed ? +new Date(day + 'T' + from) : 'none',
              timed ? +new Date(day + 'T' + until) : undefined, timed ? undefined : day);
      if (!mounted.current || !ok) return;
      if (multiple) {
        if (batchSource && batchSource === name) {
          setName('');
          setDate('');
          setTimed(false);
          setFrom('');
          setUntil('');
        }
        setBatchSource('');
        setBatch('');
        setShowBatch(false);
      } else {
        setName('');
        setTimed(false);
        setDate('');
        setFrom('');
        setUntil('');
      }
      onSaved(destination === 'today' && day > today ? 'later' : destination);
      field.current?.focus({ preventScroll: true });
    } catch {
      if (mounted.current) setWarning('未能保存，内容已保留。请重试。');
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  return <div className="today-goals">
    <form className="task-add-row" data-tour="goals-input" onSubmit={event => {
      event.preventDefault();
      void save(defaultWaiting ? 'waiting' : 'today');
    }}>
      <textarea ref={field} rows={1} className="text-input" aria-label="新增今日小目标" readOnly={busy}
        placeholder="写下目标 · 回车换行，Ctrl+回车保存" value={name}
        onChange={event => {
          if (event.target.value.length > 64000) {
            setWarning('内容超过 64000 字，请分批输入。');
            return;
          }
          setWarning('');
          setName(event.target.value);
        }}
        onKeyDown={event => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }
        }}/>
      {name.trim().length > 500 && <small role="alert">单项目标最多 500 字，可批量导入多项。</small>}
      <div className="goal-days">
        <button type="button" disabled={busy} aria-pressed={day === today} onClick={() => setDate('today')}>今天</button>
        <button type="button" disabled={busy} aria-pressed={day === tomorrow} onClick={() => setDate('tomorrow')}>明天</button>
        <label className="goal-day-picker" data-selected={day !== today && day !== tomorrow}>
          <CalendarDays size={14}/>{day === today || day === tomorrow ? '选日期' : day}
          <input type="date" aria-label="目标日期" disabled={busy} value={day}
            onChange={event => setDate(event.target.value)} />
        </label>
        <button type="button" disabled={busy} aria-pressed={timed} onClick={() => {
          const next = !timed;
          if (next && !from && !until) {
            const win = nextQuarterWindow();
            setFrom(win.from);
            setUntil(win.until);
          }
          setTimed(next);
        }}>
          {timed ? '取消时段' : '安排时间'}
        </button>
      </div>
      <div className="goal-capture-actions">
        <button type="button" ref={anchor} disabled={busy} onClick={() => {
          if (!batch && lineList) {
            setBatch(name);
            setBatchSource(name);
          }
          setShowBatch(true);
        }}>
          <ListPlus size={15}/>{batch ? '继续导入' : lineList ? '按行拆分' : '批量导入'}
        </button>
        <button type="submit" className="btn btn-primary" data-tour="goal-submit-btn" disabled={busy || !valid}>
          <Plus size={15}/>
          {defaultWaiting ? '加入待安排' : day === today ? '添加到今日' : day === tomorrow ? '添加到明天' : '按日期添加'}
          <kbd className="goal-kbd" aria-hidden="true">Ctrl+↵</kbd>
        </button>
      </div>
      {timed && <div className="goal-time-range">
        <input type="time" aria-label="开始时间" required disabled={busy} value={from} onChange={e => {
          const nextFrom = e.target.value;
          setFrom(nextFrom);
          const startMin = parseHHMM(nextFrom);
          if (startMin !== null && (!until || nextFrom >= until)) {
            setUntil(formatHHMM(Math.min(23 * 60 + 59, startMin + 30)));
          }
        }}/>
        <span>至</span>
        <input type="time" aria-label="结束时间" required disabled={busy} value={until} onChange={e => setUntil(e.target.value)}/>
        {from && until && until <= from && <small role="alert">结束时间须晚于开始时间</small>}
      </div>}
    </form>
    {!showBatch && warning && <small role="alert">{warning}</small>}
    {showBatch && anchor.current && <GoalPopover anchor={anchor.current} title="批量导入"
      close={() => { if (!busy) setShowBatch(false); }}>
      <div className="gt-form">
        <textarea rows={6} readOnly={busy} aria-label="批量目标" placeholder="每行一个目标，或粘贴 Markdown 列表"
          value={batch} onChange={e => {
            if (e.target.value.length > 64000) {
              setWarning('清单超过 64000 字，请分批粘贴。');
              return;
            }
            setWarning('');
            setBatch(e.target.value);
          }}/>
        <small>{batch.split(/\r?\n/).filter(line => line.trim()).length} 项 · 缩进保留为子任务</small>
        <div className="gt-import-actions">
          <button className="btn btn-sm" disabled={busy || !batch.trim()} onClick={() => void save('waiting', true)}>加入待安排区</button>
          <button className="btn btn-primary btn-sm" disabled={busy || !batch.trim()} onClick={() => void save('today', true)}>{day === today ? '无时间加入今日' : '加入 ' + day + '（无时段）'}</button>
        </div>
        {(warning || goals.error) && <small role="alert">{warning || goals.error}</small>}
      </div>
    </GoalPopover>}
  </div>;
}
