import { useState } from 'react';
import { alarmLabel, maxMinutes, maxReminders, offsets, reminderMinutes } from '../engine/planAlerts';
import { GoalPopover } from './GoalPopover';

export function ReminderPicker({ value, change, busy }: {
  value: number[];
  change: (next: number[]) => void;
  busy: boolean;
}) {
  const [anchor, open] = useState<HTMLElement>();
  const [amount, setAmount] = useState('10');
  const [unit, setUnit] = useState(1);
  const custom = Number(amount) * unit;
  const valid = /^\d+$/.test(amount) && custom > 0 && custom <= maxMinutes;
  const extra = value.filter(n => !offsets.includes(n));
  const full = value.length >= maxReminders;
  const choice = (n: number, short = false) => {
    const on = value.includes(n);
    return (
      <button key={n} type="button" aria-pressed={on} disabled={busy || (!on && full)}
        aria-label={n ? '提前 ' + n + ' 分钟' : '准时提醒'}
        onClick={() => change(on ? value.filter(v => v !== n) : reminderMinutes([...value, n]))} data-tool="command">
        {short && n ? n + ' 分' : alarmLabel(n)}
      </button>
    );
  };
  return (
    <div className="sc-alarms" role="group" aria-label="提醒（可多选）">
      <small>提醒</small>
      {offsets.map(n => choice(n, true))}
      <button type="button" disabled={busy} aria-expanded={!!anchor}
        title={extra.map(alarmLabel).join('、') || '添加提醒'}
        aria-pressed={!!extra.length} onClick={e => open(anchor ? undefined : e.currentTarget)} data-tool="command">
        自定义{extra.length ? ' · ' + extra.length : ''}
      </button>
      <button type="button" disabled={busy} aria-pressed={!value.length} onClick={() => change([])} data-tool="command">不提醒</button>
      {anchor && (
        <GoalPopover anchor={anchor} title="添加提醒" subtitle="可多选" close={() => open(undefined)}>
          <div className="alarm-grid">
            {Array.from(new Set([...value, ...offsets, 5, 10, 60, 120, 1440, 2880, 10080])).sort((a,b) => a-b).map(n => choice(n))}
          </div>
          <form className="alarm-custom" onSubmit={e => {
            e.preventDefault();
            if (!valid || busy || full || value.includes(custom)) return;
            change(reminderMinutes([...value, custom]));
          }}>
            <input aria-label="提前数值" type="number" min="1" max={Math.floor(maxMinutes/unit)}
              value={amount} onChange={e => setAmount(e.target.value)} data-tool="settings" />
            <select aria-label="提前单位" value={unit} onChange={e => setUnit(Number(e.target.value))} data-tool="settings">
              <option value={1} data-tool="command">分钟前</option><option value={60} data-tool="command">小时前</option><option value={1440} data-tool="command">天前</option>
            </select>
            <button className="btn btn-primary btn-sm" disabled={busy || !valid || full || value.includes(custom)} data-tool="command">添加</button>
          </form>
          <small>{full ? '最多 12 个提醒，请先取消一项' : !valid ? '请输入正整数，最多提前 365 天' :
            value.includes(custom) ? '已选择该提醒' : '再次点击已选项可取消'}</small>
        </GoalPopover>
      )}
    </div>
  );
}
