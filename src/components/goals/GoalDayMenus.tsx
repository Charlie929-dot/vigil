import { useState } from 'react';
import { CalendarDays, Check, Inbox, Plus, X } from 'lucide-react';
import { localDay } from '../../engine/goalDays';
import type { FocusTask as Task } from '../../types';

function dayPresets(today: string) {
  const base = +new Date(today + 'T12:00');
  const monday = 8 - (new Date(base).getDay() || 7);
  return { tomorrow: localDay(base, 1), after: localDay(base, 2), monday: localDay(base, monday) };
}

export function DayMenu({ today, current, busy, apply }: {
  today: string;
  current?: string;
  busy: boolean;
  apply: (day: string, reason?: string) => void;
}) {
  const [mode, setMode] = useState('');
  const [reason, setReason] = useState('');
  const { tomorrow, after, monday } = dayPresets(today);
  const run = (day: string, why?: string) => { if (!busy) apply(day, why); };
  return <div className="gt-dayplan">
    <div className="gt-day-grid" role="group" aria-label="快捷改期">
      <button type="button" className={current === today ? 'is-current' : ''}
        disabled={busy || current === today} onClick={() => run(today)} data-tool="command">
        {current && current < today ? '今天继续' : '今天'}
      </button>
      <button type="button" disabled={busy} onClick={() => run(tomorrow)} data-tool="command">明天</button>
      <button type="button" disabled={busy} onClick={() => run(after)} data-tool="command">后天</button>
      <button type="button" disabled={busy} onClick={() => run(monday)} data-tool="command">下周一</button>
    </div>
    <label className="gt-day-custom" data-disabled={busy || undefined}>
      <CalendarDays size={14} /><span>自定义日期</span>
      <input type="date" aria-label="自定义日期" min={today} disabled={busy}
        onChange={e => { if (e.target.value && e.target.validity.valid) run(e.target.value); }} data-tool="settings" />
    </label>
    <hr />
    <div className="gt-day-row">
      <button type="button" disabled={busy} onClick={() => run('waiting')} data-tool="command"><Inbox size={14} />暂存到待安排</button>
      <button type="button" disabled={busy} onClick={() => run('complete')} data-tool="command"><Check size={14} />标记完成</button>
      <button type="button" className="gt-danger" aria-expanded={mode === 'abandon'} disabled={busy}
        onClick={() => setMode(mode === 'abandon' ? '' : 'abandon')} data-tool="command"><X size={14} />放弃</button>
    </div>
    {mode === 'abandon' && <div className="gt-abandon">
      <input aria-label="放弃原因" placeholder="填写放弃原因" maxLength={500} value={reason} disabled={busy}
        onChange={e => setReason(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
            e.preventDefault();
            if (reason.trim()) run('abandon', reason);
          }
        }} data-tool="settings" />
      <button type="button" disabled={busy || !reason.trim()} onClick={() => run('abandon', reason)} data-tool="command">确认放弃</button>
    </div>}
  </div>;
}

export function BatchTriage({ today, count, allSelected, busy, onToggleAll, apply }: {
  today: string;
  count: number;
  allSelected: boolean;
  busy: boolean;
  onToggleAll: () => void;
  apply: (day: string, reason?: string) => void;
}) {
  const [abandon, setAbandon] = useState(false);
  const [reason, setReason] = useState('');
  const { tomorrow, after, monday } = dayPresets(today);
  const run = (day: string, why?: string) => { if (!busy && count) apply(day, why); };
  const empty = !count || busy;
  return <div className="gt-triage">
    <div className="gt-triage-top">
      <strong>{count ? `已选 ${count} 项` : '选择要整理的目标'}</strong>
      <button type="button" onClick={onToggleAll} data-tool="command">{allSelected ? '取消全选' : '全选'}</button>
    </div>
    <div className="gt-day-grid" role="group" aria-label="批量改期">
      <button type="button" disabled={empty} onClick={() => run(today)} data-tool="command">今天继续</button>
      <button type="button" disabled={empty} onClick={() => run(tomorrow)} data-tool="command">明天</button>
      <button type="button" disabled={empty} onClick={() => run(after)} data-tool="command">后天</button>
      <button type="button" disabled={empty} onClick={() => run(monday)} data-tool="command">下周一</button>
    </div>
    <div className="gt-day-row">
      <label className="gt-day-custom" data-disabled={empty || undefined}>
        <CalendarDays size={13} /><span>选日期</span>
        <input type="date" aria-label="批量自定义日期" min={tomorrow} disabled={empty}
          onChange={e => { if (e.target.value && e.target.validity.valid) run(e.target.value); }} data-tool="settings" />
      </label>
      <button type="button" disabled={empty} onClick={() => run('complete')} data-tool="command"><Check size={14} />完成</button>
      <button type="button" disabled={empty} onClick={() => run('waiting')} data-tool="command"><Inbox size={14} />暂存</button>
      <button type="button" className="gt-danger" aria-expanded={abandon} disabled={empty}
        onClick={() => setAbandon(v => !v)} data-tool="command"><X size={14} />放弃</button>
    </div>
    {abandon && <div className="gt-abandon">
      <input aria-label="放弃原因" placeholder="填写放弃原因" maxLength={500} value={reason} disabled={empty}
        onChange={e => setReason(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
            e.preventDefault();
            if (reason.trim()) run('abandon', reason);
          }
        }} data-tool="settings" />
      <button type="button" disabled={empty || !reason.trim()} onClick={() => run('abandon', reason)} data-tool="command">确认放弃</button>
    </div>}
  </div>;
}

export function RoundPicker({ tasks, disabled, add }: {
  tasks: Task[];
  disabled: boolean;
  add: (task: Task) => void;
}) {
  const [query, setQuery] = useState('');
  const needle = query.trim().toLowerCase();
  const matches = tasks.filter(task => task.name.toLowerCase().includes(needle));
  return <div className="gt-round-picker">
    <input type="search" aria-label="搜索待办" placeholder="搜索待办，加入本轮" value={query}
      onChange={event => setQuery(event.target.value)} maxLength={500} data-tool="search"/>
    {matches.slice(0, 12).map(task => <button key={task.id} disabled={disabled} onClick={() => add(task)} data-tool="command">
      <span>{task.name}</span><strong><Plus size={14}/>加入本轮</strong>
    </button>)}
    {!matches.length && <small>没有匹配的待办</small>}
    {matches.length > 12 && <small>还有 {matches.length - 12} 项，输入关键词缩小范围。</small>}
  </div>;
}
