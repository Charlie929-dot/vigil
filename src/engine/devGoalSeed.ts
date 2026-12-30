import type { DevTaskInput } from './devDesktopBridge';
import { createClientMessageId } from './chatHelpers';
import { migrateGoals, updateGoals } from './goals';
import type { Patch } from './goalTree';

// Build the whole tree before replacing the browser's goal database.
export function buildDevGoals(tasks: DevTaskInput[], now = Date.now(), state = migrateGoals([], now)) {
  function add(input: DevTaskInput, parentId?: string) {
    const item = typeof input === 'string' ? { name: input } : input;
    const id = item.id ?? createClientMessageId();
    updateGoals(state, {
      type: 'add', id, name: item.name, parentId, requirePlan: item.backlog,
      plannedDay: item.plannedDay, plan: item.plannedDay ? 'none' : item.plan, planEnd: item.planEnd,
    }, now);
    const patch: Patch = {
      ...(item.expectedApps && { expectedApps: item.expectedApps }),
      ...(item.expectedDomains && { expectedDomains: item.expectedDomains }),
      ...(item.note && { note: item.note }),
      ...(item.ordered && { ordered: true }),
      ...(item.repeat && { repeat: item.repeat }),
      ...(item.remind && { remind: item.remind }),
    };
    if (Object.keys(patch).length) updateGoals(state, { type: 'tree', op: 'edit', ids: [id], patch }, now, 'assistant');
    for (const child of item.children ?? []) add(child, id);
    if (item.done) updateGoals(state, { type: 'toggle', id }, now);
  }
  for (const task of tasks) add(task);
  return state;
}
