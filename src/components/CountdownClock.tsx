import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Pencil } from 'lucide-react';
import { useDialogBackdrop } from './dialogBackdrop';
import { closeDialog, showDialog } from './dialogLifecycle';
import { clockLabel, MAX_SESSION_SECONDS, nextDeadline, TIMER_MINUTES, TIMER_MODE_META, type TimerMode } from '../engine/focusTimer';

function TimeColumn({ label, min, max, value, onChange }: {
  label: string; min: number; max: number; value: number; onChange: (value: number) => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  const digits = useRef({ text: '', time: 0 });
  const rowHeight = () => list.current!.firstElementChild!.getBoundingClientRect().height;
  function select(next: number, smooth = false) {
    const clamped = Math.max(min, Math.min(max, next));
    const top = (clamped - min) * rowHeight();
    const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (smooth && !reduced && typeof list.current!.scrollTo === 'function') {
      list.current!.scrollTo({ top, behavior: 'smooth' });
    } else {
      list.current!.scrollTop = top;
    }
    onChange(clamped);
  }
  useEffect(() => {
    // The containing dialog enters the top layer in a layout effect. Measure after it opens.
    list.current!.scrollTop = (value - min) * rowHeight();
  }, [min, max]);

  return (
    <div ref={list} role="spinbutton" aria-label={label} tabIndex={0} className="countdown-column"
      aria-valuemin={min} aria-valuemax={max} aria-valuenow={value}
      onScroll={event => {
        const next = min + Math.round(event.currentTarget.scrollTop / rowHeight());
        if (next !== value) onChange(Math.max(min, Math.min(max, next)));
      }}
      onKeyDown={event => {
        const { key } = event;
        if (/^[0-9]$/.test(key) && !event.ctrlKey && !event.metaKey && !event.altKey) {
          const now = Date.now();
          const text = (now - digits.current.time < 1000 ? digits.current.text : '') + key;
          digits.current = { text: Number(text) > max ? key : text, time: now };
          select(Number(digits.current.text));
        } else if (key === 'ArrowDown') select(value + 1);
        else if (key === 'ArrowUp') select(value - 1);
        else if (key === 'Home') select(min);
        else if (key === 'End') select(max);
        else if (key === 'ArrowLeft' || key === 'ArrowRight') {
          const sibling = key === 'ArrowLeft' ? event.currentTarget.previousElementSibling : event.currentTarget.nextElementSibling;
          if (sibling instanceof HTMLElement) sibling.focus();
        } else return;
        event.preventDefault();
      }}>
      {Array.from({ length: max - min + 1 }, (_, index) => {
        const item = min + index;
        return <div key={item} aria-hidden="true" data-selected={value === item || undefined}
          onClick={() => select(item, true)}>{String(item).padStart(2, '0')}</div>;
      })}
    </div>
  );
}

type ClockProps = {
  mode: TimerMode;
  seconds: number;
  deadlineAt?: number;
  countUp?: boolean;
  editable: boolean;
  onSave: (minutes: number) => void;
  onSetDeadline: (at: number) => void;
};

function DurationPicker({ mode, seconds, deadlineAt, onSave, onSetDeadline, onCancel }: ClockProps & { onCancel: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const backdrop = useDialogBackdrop(onCancel);
  // The same two wheels display either mm:ss or a local 24-hour time.
  const [draft, setDraft] = useState(() => {
    if (!deadlineAt) return seconds;
    const date = new Date(deadlineAt);
    return date.getHours() * 60 + date.getMinutes();
  });
  const { min, max } = deadlineAt ? { min: 0, max: 23 } : TIMER_MINUTES[mode];
  const first = Math.floor(draft / 60);
  const secondMax = !deadlineAt && first === max ? 0 : 59;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!deadlineAt) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [deadlineAt]);
  const target = nextDeadline(first, draft % 60, now);
  const valid = !deadlineAt || target - now <= MAX_SESSION_SECONDS * 1000;
  const title = deadlineAt ? '选择结束时刻' : TIMER_MODE_META[mode].label + '倒计时';
  function save() {
    if (!valid) return;
    if (deadlineAt) onSetDeadline(target);
    else onSave(draft / 60);
    onCancel();
  }
  useLayoutEffect(() => {
    const el = dialog.current!;
    showDialog(el);
    const position = () => {
      const box = el.parentElement!.getBoundingClientRect();
      const fit = (center: number, size: number, viewport: number) =>
        Math.max(8, Math.min(center - size / 2, viewport - size - 8)) + 'px';
      el.style.left = fit(box.left + box.width / 2, el.offsetWidth, window.innerWidth);
      el.style.top = fit(box.top + box.height / 2, el.offsetHeight, window.innerHeight);
    };
    position();
    window.addEventListener('resize', position);
    return () => {
      window.removeEventListener('resize', position);
      closeDialog(el);
    };
  }, []);

  return (
    <dialog ref={dialog} className="countdown-picker" aria-label={title}
      onCancel={onCancel}
      {...backdrop}
      onKeyDown={event => {
        if (event.key === 'Escape' || (event.key === 'Enter' && event.target instanceof HTMLDivElement)) {
          event.stopPropagation();
          event.preventDefault();
          if (event.key === 'Escape') onCancel();
          else save();
        }
      }}>
      <section>
        <header><strong>{title}</strong><output>{clockLabel(draft)}</output></header>
        <div className="countdown-units" aria-hidden="true">
          <span>{deadlineAt ? '时' : '分'}</span><span>{deadlineAt ? '分' : '秒'}</span>
        </div>
        <div className="countdown-wheels">
          <TimeColumn label={deadlineAt ? '小时' : '分钟'} min={min} max={max} value={first}
            onChange={m => setDraft(prev => m * 60 + (!deadlineAt && m === max ? 0 : prev % 60))} />
          <TimeColumn label={deadlineAt ? '分钟' : '秒'} min={0} max={secondMax} value={draft % 60}
            onChange={s => setDraft(prev => prev - prev % 60 + s)} />
        </div>
        {deadlineAt && <div className="deadline-preview" role="status">
          {!valid ? '请选择未来 4 小时内的时间' :
            (new Date(target).getDate() === new Date(now).getDate() ? '今天' : '明天') +
            '结束 · 还剩 ' + clockLabel(Math.ceil((target - now) / 1000))}
        </div>}
        <footer>
          <button type="button" onClick={onCancel}>取消</button>
          <button type="button" disabled={!valid} onClick={save}>确定</button>
        </footer>
      </section>
    </dialog>
  );
}

export function CountdownClock(props: ClockProps) {
  const { mode, seconds, editable, deadlineAt, countUp } = props;
  const [open, setOpen] = useState(false);
  const clock = clockLabel(seconds);
  return (
    <div className="ag-time" data-editable={editable ? 'true' : undefined}>
      <div role="timer" aria-live="off" aria-label={`${countUp ? '已专注' : '剩余时间'} ${clock}`}>
        {clock.split('').map((ch, idx) => (
          <span key={idx} className={ch === ':' ? 'ag-colon' : ''}>{ch}</span>
        ))}
      </div>
      {editable && (
        <button type="button" className="ag-time-edit" data-tour="timer-edit" aria-haspopup="dialog"
          title={deadlineAt ? '点击数字调整结束时刻' : '点击数字调整时长'}
          aria-label={deadlineAt ? '修改结束时刻' : `修改${TIMER_MODE_META[mode].label}时长，当前 ${clock}`}
          onClick={() => setOpen(true)}>
          <Pencil size={15} />
        </button>
      )}
      {open && editable && <DurationPicker {...props} onCancel={() => setOpen(false)} />}
    </div>
  );
}
