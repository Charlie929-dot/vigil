import type { FocusTask } from '../types';
import { currentOccurrence, repeats } from './planAlerts';

export function localDay(now: number, offset = 0) {
  const day = new Date(now);
  day.setDate(day.getDate() + offset);
  return [day.getFullYear(), String(day.getMonth() + 1).padStart(2, '0'),
    String(day.getDate()).padStart(2, '0')].join('-');
}

export function checkDay(day: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || localDay(+new Date(day + 'T12:00')) !== day)
    throw Error('请选择有效日期');
}

export function goalDay(task: FocusTask, now: number) {
  return typeof task.plan === 'number'
    ? localDay(currentOccurrence(task, now) ?? task.plan)
    : task.plannedDay;
}

export function overdueLabel(day: string, today: string) {
  const diff = Math.round((+new Date(today + 'T12:00') - +new Date(day + 'T12:00')) / 86400000);
  if (diff === 1) return '昨天';
  if (diff === 2) return '前天';
  return diff > 0 ? `${diff} 天前` : day;
}

// The board moves whole projects. A dated step retains its own schedule inside the tree.
// Unfinished work from earlier days stays available in today automatically; the original
// day is kept so the row can show how long it has been carried and offer a quick reschedule.
export function goalDays(tasks: FocusTask[], now: number, taskTreeIds?: ReadonlySet<string>) {
  const today = localDay(now);
  const days = new Map<string, string>();
  const overdue = new Set<string>();
  const eligible = new Set<string>();
  const later = new Set<string>();
  const abandoned = new Set(tasks.filter(t => t.abandoned).map(t => t.id));
  for (const task of tasks) {
    if (task.abandoned || (task.parentId && abandoned.has(task.parentId))) continue;
    const inTaskTree = !!task.remindersPaused || !!taskTreeIds?.has(task.id);
    if (inTaskTree) {
      if (!task.done && !task.backlog) eligible.add(task.id);
      continue;
    }
    const day = goalDay(task, now);
    if (day) days.set(task.id, day);
    if (!task.parentId && !task.done && !task.backlog && day && day < today && !repeats(task))
      overdue.add(task.id);
    if (!task.done && !task.backlog &&
        (!task.parentId || eligible.has(task.parentId)) &&
        (!day || day <= today))
      eligible.add(task.id);
    if (task.parentId ? later.has(task.parentId) : day && day > today) later.add(task.id);
  }
  const pending = tasks.filter(t => !t.parentId && !t.abandoned && !t.done && !t.backlog && !later.has(t.id));
  return { today, yesterday: localDay(now, -1), tomorrow: localDay(now, 1), days, later, overdue, eligible, pending };
}
