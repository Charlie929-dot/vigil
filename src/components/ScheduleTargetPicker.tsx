import { useMemo, useState } from 'react';
import { ChevronDown, Search } from 'lucide-react';
import { GoalPopover } from './GoalPopover';
import type { FocusTask as Task } from '../types';

export interface TargetRow {
  task: Task;
  depth: number;
  path: string;
}

export function targetRows(tasks: Task[], query: string): TargetRow[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const q = query.trim().toLowerCase();
  const rows: TargetRow[] = [];
  for (const task of tasks) {
    const chain: string[] = [];
    const seen = new Set([task.id]);
    let parent = task.parentId ? byId.get(task.parentId) : undefined;
    while (parent && !seen.has(parent.id)) {
      seen.add(parent.id);
      chain.unshift(parent.name);
      parent = parent.parentId ? byId.get(parent.parentId) : undefined;
    }
    if (q && !task.name.toLowerCase().includes(q) && !chain.some((n) => n.toLowerCase().includes(q))) continue;
    rows.push({ task, depth: chain.length, path: chain.join(' › ') });
  }
  return rows;
}

function planLabel(t: Task) {
  if (t.plan === 'unscheduled') return '待排期';
  if (typeof t.plan !== 'number') return '';
  const d = new Date(t.plan);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function ScheduleTargetPicker({ tasks, value, onPick }: {
  tasks: Task[];
  value?: Task;
  onPick: (t: Task) => void;
}) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [query, setQuery] = useState('');
  const rows = useMemo(() => (anchor ? targetRows(tasks, query) : []), [anchor, tasks, query]);
  const close = () => {
    setAnchor(null);
    setQuery('');
  };
  const pick = (t: Task) => {
    close();
    onPick(t);
  };
  return (
    <>
      <button
        type="button"
        className="sc-target-trigger"
        aria-label="排期目标"
        aria-haspopup="dialog"
        aria-expanded={!!anchor}
        data-popover-align="left"
        data-empty={!value || undefined}
        title={value?.name}
        onClick={(e) => (anchor ? close() : setAnchor(e.currentTarget))} data-tool="command"
      >
        <span>{value?.name ?? '选择要安排的目标（或直接拖动时间轴）'}</span>
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      {anchor && (
        <GoalPopover anchor={anchor} title="选择排期目标" close={close} menu>
          <div className="sc-target-menu">
            <label className="sc-target-search">
              <Search size={13} aria-hidden="true" />
              <input
                type="text"
                placeholder="搜索目标或上级目标"
                aria-label="搜索排期目标"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing && rows[0]) {
                    e.preventDefault();
                    pick(rows[0].task);
                  }
                }} data-tool="settings"
              />
            </label>
            <div className="sc-target-list" role="listbox" aria-label="排期目标列表">
              {rows.map(({ task, depth, path }) => {
                const plan = planLabel(task);
                return (
                  <button
                    key={task.id}
                    type="button"
                    role="option"
                    aria-selected={task.id === value?.id}
                    className="sc-target-option"
                    style={{ paddingLeft: 10 + (query.trim() ? 0 : Math.min(depth, 4) * 14) }}
                    title={path ? `${path} › ${task.name}` : task.name}
                    onClick={() => pick(task)} data-tool="command"
                  >
                    <span className="sc-target-name">
                      {task.name}
                      {query.trim() && path && <small>{path}</small>}
                    </span>
                    {plan && <small className="sc-target-plan" data-kind={task.plan === 'unscheduled' ? 'pending' : 'planned'}>{plan}</small>}
                  </button>
                );
              })}
              {rows.length === 0 && <p className="sc-target-empty">{tasks.length ? '没有匹配的目标' : '还没有可安排的目标'}</p>}
            </div>
          </div>
        </GoalPopover>
      )}
    </>
  );
}
