import type { DevTaskInput } from './devDesktopBridge';
import { createClientMessageId } from './chatHelpers';
import { migrateGoals, updateGoals } from './goals';
import type { Patch } from './goalTree';

// Build the whole tree before replacing the browser's goal database.
export function buildDevGoals(tasks: DevTaskInput[], now = Date.now(), state = migrateGoals([], now)) {
  function add(input: DevTaskInput, parentId?: string, inTaskTree = false) {
    const item = typeof input === 'string' ? { name: input } : input;
    const id = item.id ?? createClientMessageId();
    const isTaskTree = !parentId ? item.treeMode === 'task' : inTaskTree;
    updateGoals(state, {
      type: 'add',
      id,
      name: item.name,
      parentId,
      ...(isTaskTree && !parentId ? { treeMode: 'task' as const, deadline: item.deadline } : {}),
      ...(isTaskTree && item.targetUnits !== undefined ? { targetUnits: item.targetUnits } : {}),
      ...(isTaskTree && parentId ? { append: true } : {}),
      requirePlan: isTaskTree ? undefined : item.backlog,
      plannedDay: isTaskTree ? undefined : item.plannedDay,
      plan: isTaskTree ? undefined : (item.plannedDay ? 'none' : item.plan),
      planEnd: isTaskTree ? undefined : item.planEnd,
    }, now);
    const patch: Patch = {
      ...(item.expectedApps && { expectedApps: item.expectedApps }),
      ...(item.expectedDomains && { expectedDomains: item.expectedDomains }),
      ...(item.note && { note: item.note }),
      ...(item.ordered && { ordered: true }),
      ...(!isTaskTree && item.repeat && { repeat: item.repeat }),
      ...(!isTaskTree && item.remind && { remind: item.remind }),
    };
    if (Object.keys(patch).length) updateGoals(state, { type: 'tree', op: 'edit', ids: [id], patch }, now, 'assistant');
    for (const child of item.children ?? []) add(child, id, isTaskTree);
    if (isTaskTree && item.progress?.length) {
      for (const p of item.progress) {
        const at = p.daysAgo ? now - p.daysAgo * 86400000 : now;
        updateGoals(state, { type: 'recordProgress', id, units: p.units, note: p.note }, at);
      }
    }
    if (item.done) {
      if (isTaskTree) updateGoals(state, { type: 'completeTaskNode', id, confirmEarly: true }, now);
      else updateGoals(state, { type: 'toggle', id }, now);
    }
  }
  for (const task of tasks) add(task);
  return state;
}
