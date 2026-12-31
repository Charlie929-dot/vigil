import type { FocusTask } from '../types';
import { reminderMinutes } from './planAlerts';

function sameExpectation(before: FocusTask, after: FocusTask): boolean {
  const a = [...new Set(before.expectedDomains ?? [])].sort();
  const b = [...new Set(after.expectedDomains ?? [])].sort();
  return JSON.stringify(before.expectedApps) === JSON.stringify(after.expectedApps)
    && a.length === b.length
    && a.every((domain, i) => domain === b[i]);
}

export function goalDiff(prev: FocusTask, t: FocusTask) {
  const timingChanged = prev.plan !== t.plan || prev.planEnd !== t.planEnd || prev.missingTime !== t.missingTime;
  const expectationChanged = !sameExpectation(prev, t);
  const noteChanged = (prev.note ?? '') !== (t.note ?? '');
  const prevCollabIds = new Set((prev.collabNotes ?? []).map(n => n.id));
  const addedCollabNotes = (t.collabNotes ?? []).filter(n => !prevCollabIds.has(n.id));
  const repeatChanged = (prev.repeat ?? 'none') !== (t.repeat ?? 'none');
  const remindChanged = JSON.stringify(reminderMinutes(prev.remind)) !== JSON.stringify(reminderMinutes(t.remind));
  const orderedChanged = !!prev.ordered !== !!t.ordered;
  const backlogChanged = !!prev.backlog !== !!t.backlog;
  return { timingChanged, expectationChanged, noteChanged, addedCollabNotes, repeatChanged, remindChanged, orderedChanged, backlogChanged };
}
