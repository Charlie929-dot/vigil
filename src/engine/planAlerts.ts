import type { FocusTask } from '../types';
import { GOAL_MAX_REMINDER_MINUTES } from '../../server/limits.js';

export const offsets = [0, 15, 30, 45];
export const maxReminders = 12;
export const maxMinutes = GOAL_MAX_REMINDER_MINUTES;
export const PLAN_OVERDUE_GRACE_MS = 15 * 60_000;

export type PlanAlertPhase = 'upcoming' | 'due' | 'overdue';

export function planAlertPhase(task: Pick<FocusTask, 'plan' | 'planEnd'>, now: number): PlanAlertPhase {
  const plan = typeof task.plan === 'number' && Number.isFinite(task.plan) ? task.plan : NaN;
  if (!Number.isFinite(plan)) return 'due';
  if (now < plan) return 'upcoming';
  const expireAt =
    typeof task.planEnd === 'number' && Number.isFinite(task.planEnd) && task.planEnd > plan
      ? task.planEnd
      : plan + PLAN_OVERDUE_GRACE_MS;
  return now < expireAt ? 'due' : 'overdue';
}

export function reminderMinutes(value: FocusTask['remind']) {
  const list = Array.isArray(value) ? value : [value];
  const result = new Set<number>();
  for (const n of list.slice(0, 64)) {
    if (typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= maxMinutes) result.add(n);
    if (result.size === maxReminders) break;
  }
  return [...result].sort((a,b) => b-a);
}

export function alarmLabel(n: number) {
  if (!n) return '准时';
  if (n % 1440 === 0) return n / 1440 + ' 天前';
  if (n % 60 === 0) return n / 60 + ' 小时前';
  return n + ' 分钟前';
}

export const periods = {none:'不重复', daily:'每天', weekly:'每周', monthly:'每月', yearly:'每年', lunar:'农历每年'};
let lunar: Intl.DateTimeFormat | undefined;
const lunarDates = new Map<number,string>();
function lunarKey(day: Date) {
  const key = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 12).getTime();
  let value = lunarDates.get(key);
  if (!value) {
    lunar ??= new Intl.DateTimeFormat('zh-CN-u-ca-chinese',{month:'long', day:'numeric'});
    value = lunar.format(key);
    if (lunarDates.size >= 2048) lunarDates.clear();
    lunarDates.set(key,value);
  }
  return value;
}

// Match local calendar dates, skipping missing days (e.g. February 30).
type Rule = Pick<FocusTask, 'repeatRule' | 'repeatUntil' | 'repeatLimit' | 'completedOccurrences'>;
const limits = new Map<string, number>();
export function limitAt(start: Date, repeat: FocusTask['repeat'], rule: Rule, through = Infinity): number {
  const count = rule.repeatLimit;
  if (count === undefined || !repeat || repeat === 'none') return Infinity;
  if (typeof count === 'string') {
    const end = new Date(count + 'T23:59:59.999').getTime();
    return Number.isFinite(end) ? end : -Infinity;
  }
  if (!Number.isInteger(count) || count < 1 || count > 366) return -Infinity;
  const key = JSON.stringify([+start, repeat, rule.repeatRule, count]);
  const cached = limits.get(key);
  if (cached !== undefined) return cached;
  // A query only needs to know whether the final occurrence precedes its horizon.
  // Never cache a partial traversal as the actual end of the series.
  let remaining = count, end = -Infinity;
  const d = new Date(start);
  const step = repeat === 'weekly' && !rule.repeatRule ? 7 : 1;
  for (let i = 0; i < 150000; i += step) {
    if (+d > through) return Infinity;
    const at = occurrence(start, d, repeat, {repeatRule:rule.repeatRule});
    if (at !== undefined && --remaining === 0) { end = at; break; }
    if (repeat === 'lunar') {
      // Jump between matching lunar day numbers instead of formatting every day.
      const number = (date: Date) => Number(lunarKey(date).match(/(\d+)日$/)?.[1]);
      const delta = number(start) - number(d);
      const jump = delta > 0 ? delta : Math.max(1, 29 + delta);
      d.setDate(d.getDate() + jump);
    }
    else if (repeat === 'yearly') d.setFullYear(d.getFullYear()+1,start.getMonth(),start.getDate());
    else d.setDate(d.getDate()+step);
  }
  if (limits.size >= 512) limits.clear();
  limits.set(key, end);
  return end;
}

export function occurrence(start: Date, day: Date, repeat: FocusTask['repeat'], rule: Rule = {}) {
  const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), start.getHours(), start.getMinutes(),
    start.getSeconds(), start.getMilliseconds()).getTime();
  if (!Number.isFinite(at) || at < +start) return;
  if (rule.repeatLimit !== undefined && at > limitAt(start, repeat, rule, at)) return;
  if (rule.repeatUntil !== undefined && !(at <= rule.repeatUntil) &&
      !rule.completedOccurrences?.includes(at)) return;
  if (rule.repeatRule && (repeat === 'weekly' || repeat === 'monthly')) {
    const { days, weeks } = rule.repeatRule;
    if (!Array.isArray(days) || days.length > 31) return;
    if (repeat === 'monthly') return days.includes(day.getDate()) ? at : undefined;
    if (!days.includes(day.getDay()) || !Number.isInteger(weeks) || weeks < 1 || weeks > 52) return;
    const monday = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate() - (d.getDay()+6)%7);
    return (monday(day) - monday(start)) % (weeks * 604800000) === 0 ? at : undefined;
  }
  if (at === +start || repeat === 'daily') return at;
  if (repeat === 'weekly' && day.getDay() === start.getDay()) return at;
  if (repeat === 'lunar' && lunarKey(day) === lunarKey(start)) return at;
  if (day.getDate() === start.getDate() &&
      (repeat === 'monthly' || (repeat === 'yearly' && day.getMonth() === start.getMonth()))) return at;
}

function latest(start: number, repeat: FocusTask['repeat'], until: number, rule: Rule) {
  if (until < start) return;
  if (!repeat || repeat === 'none' || !Object.hasOwn(periods,repeat)) return start;
  const anchor = new Date(start), day = new Date(until);
  const limit = {daily:1, weekly:rule.repeatRule ? 364 : 7, monthly:62, yearly:1461, lunar:390}[repeat];
  for (let i=0; i<=limit; i++) {
    const at = occurrence(anchor,day,repeat,rule);
    if (at !== undefined && at <= until) return at;
    day.setDate(day.getDate()-1);
  }
}

export function repeats(task: FocusTask): task is FocusTask & { plan: number } {
  return typeof task.plan === 'number' && Number.isFinite(task.plan) &&
    !!task.repeat && task.repeat !== 'none' && Object.hasOwn(periods, task.repeat);
}

// Today's checkbox refers to today's occurrence, even before its start time.
// Between occurrences keep the most recent one available for late completion or undo.
export function currentOccurrence(task: FocusTask, now: number) {
  if (!repeats(task)) return;
  const end = new Date(now);
  end.setHours(23, 59, 59, 999);
  const last = latest(task.plan, task.repeat, Math.min(+end, task.repeatUntil ?? Infinity, limitAt(new Date(task.plan), task.repeat, task, +end)), task);
  if (task.repeatUntil !== undefined && task.completedOccurrences?.length) {
    const completed = task.completedOccurrences.filter(at => at > task.repeatUntil!);
    if (completed.length) return Math.max(...completed);
  }
  if (last !== undefined || !task.repeatRule || task.repeatUntil !== undefined) return last ?? task.plan;
  const start = new Date(task.plan), day = new Date(start);
  for (let i = 0; i <= 364; i++) {
    const next = occurrence(start, day, task.repeat, task);
    if (next !== undefined) return next;
    day.setDate(day.getDate()+1);
  }
}

export function completedAt(task: FocusTask, at: number) {
  return repeats(task) && Array.isArray(task.completedOccurrences)
    ? task.completedOccurrences.includes(at)
    : task.done;
}

export type DueAlert = {
  task: FocusTask;
  id: string;
  minutes: number;
  at: number;
  dismissIds: string[];
};

export type DueAlertGroup = {
  rootId: string;
  primary: DueAlert;
  children: DueAlert[];
  ancestorNames: string[];
  dismissIds: string[];
};

export function dueAlerts(tasks: FocusTask[], alerts: Record<string, number>, now: number): DueAlert[] {
  const result: DueAlert[] = [];
  for (const task of tasks) {
    if (task.remindersPaused || task.repeatUntil !== undefined || task.backlog || typeof task.plan !== 'number' || !Number.isFinite(task.plan)) continue;
    const byPlan = new Map<number, { best: { id: string; minutes: number; at: number }; dismissIds: string[] }>();
    for (const minutes of reminderMinutes(task.remind)) {
      const plan = latest(task.plan, task.repeat, Math.min(now + minutes * 60000, limitAt(new Date(task.plan), task.repeat, task, now + minutes * 60000)), task);
      if (plan === undefined || completedAt(task, plan)) continue;
      const id = [task.id, plan, minutes].join(':');
      const at = alerts[id] ?? plan - minutes * 60000;
      if (at === -1 || at > now) continue;
      const entry = byPlan.get(plan);
      if (!entry) {
        byPlan.set(plan, { best: { id, minutes, at }, dismissIds: [id] });
      } else {
        entry.dismissIds.push(id);
        if (at > entry.best.at || (at === entry.best.at && minutes < entry.best.minutes)) {
          entry.best = { id, minutes, at };
        }
      }
    }
    const duration =
      typeof task.planEnd === 'number' && Number.isFinite(task.planEnd) && task.planEnd > task.plan
        ? task.planEnd - task.plan
        : undefined;
    for (const [plan, { best, dismissIds }] of byPlan) {
      const shifted = duration !== undefined ? { ...task, plan, planEnd: plan + duration } : { ...task, plan };
      result.push({ task: shifted, ...best, dismissIds });
    }
  }
  return result.sort((a, b) => a.at - b.at || a.minutes - b.minutes);
}

export function groupDueAlerts(tasks: FocusTask[], list: DueAlert[]): DueAlertGroup[] {
  const byId = new Map(tasks.map(t => [t.id, t]));
  const dueByTaskId = new Map<string, DueAlert>();
  for (const item of list) {
    if (!dueByTaskId.has(item.task.id)) dueByTaskId.set(item.task.id, item);
  }
  const groups = new Map<string, DueAlertGroup>();
  const order: string[] = [];

  function ancestorInfo(taskId: string) {
    const names: string[] = [];
    let topDueAncestor: string | undefined;
    const seen = new Set<string>([taskId]);
    let cur = byId.get(taskId)?.parentId;
    for (let depth = 0; cur && depth < 32 && !seen.has(cur); depth++) {
      seen.add(cur);
      const node = byId.get(cur);
      if (!node) break;
      names.unshift(node.name);
      if (dueByTaskId.has(cur)) topDueAncestor = cur;
      cur = node.parentId;
    }
    return { names, topDueAncestor };
  }

  for (const item of list) {
    const { names, topDueAncestor } = ancestorInfo(item.task.id);
    if (topDueAncestor) {
      let group = groups.get(topDueAncestor);
      if (!group) {
        const primary = dueByTaskId.get(topDueAncestor)!;
        group = {
          rootId: topDueAncestor,
          primary,
          children: [],
          ancestorNames: ancestorInfo(topDueAncestor).names,
          dismissIds: [...primary.dismissIds],
        };
        groups.set(topDueAncestor, group);
        order.push(topDueAncestor);
      }
      group.children.push(item);
      for (const id of item.dismissIds) {
        if (!group.dismissIds.includes(id)) group.dismissIds.push(id);
      }
    } else {
      const existing = groups.get(item.task.id);
      if (!existing) {
        groups.set(item.task.id, {
          rootId: item.task.id,
          primary: item,
          children: [],
          ancestorNames: names,
          dismissIds: [...item.dismissIds],
        });
        order.push(item.task.id);
      } else if (existing.primary !== item) {
        existing.children.push(item);
        for (const id of item.dismissIds) {
          if (!existing.dismissIds.includes(id)) existing.dismissIds.push(id);
        }
      }
    }
  }
  return order.map(id => groups.get(id)!);
}
