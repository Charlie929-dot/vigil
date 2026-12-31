import { tourId } from './tourFrame';
import type { FocusTask, GuardianOverview } from '../types';
import { unreadGoals, type GoalState } from './goals';
import { guardianWork } from './guardianWork';
import { dueAlerts, groupDueAlerts } from './planAlerts';
import { readPlanAlerts } from './planAlertStore';
import { MAX_PLAN_THOUGHTS, matchesPlanThoughtId, type LauncherThought } from './thoughts';

// Resolve identifiers against current local data. Never accept a selector or task ID from the overlay.
export function locateThought(item: LauncherThought, tasks: FocusTask[], goals?: GoalState, data?: GuardianOverview):
  { selector: string; task?: string; record?: string } {
  const { id, action } = item;
  switch (action) {
    case 'today': {
      if (item.kind === 'timer') return { selector: '[data-tour="timer-primary-btn"]' };
      const now = Date.now();
      const groups = groupDueAlerts(tasks, dueAlerts(tasks, readPlanAlerts(), now));
      const group = id.startsWith('plan:all:') ? groups[0] : id.startsWith('plan:more:')
        ? groups[MAX_PLAN_THOUGHTS] : groups.find(g => matchesPlanThoughtId(g, id, now));
      const task = item.kind === 'goal' ? unreadGoals(goals)[0]?.id
        : tourId === 'thoughts' && id === 'tour:plan' ? 'notes' : group?.primary.task.id;
      return { task, selector: task ? '.gt-highlighted' : '[data-tour="goals-card"]' };
    }
    case 'guardian': {
      if (id.startsWith('guardian:proposals:')) return { selector: '.proposal-card:has(button:enabled)' };
      const work = guardianWork(data);
      const row = id.startsWith('guardian:missing:') ? work.missing[0] : work.pendingRows[0];
      return { record: row?.key, selector: row ? '.record-detail' : '.record-list, [role="alert"]' };
    }
    case 'rules': return { selector: '.rule-proposal-card[data-incoming="true"]' };
    case 'updates': {
      if (id.startsWith('update:error:')) return { selector: '.update-error-note' };
      if (id.startsWith('update:done:')) return { selector: '.update-completed' };
      return { selector: '.update-modal-head' };
    }
    case 'appChanges': return { selector: '.app-change-modal' };
    case 'emergency': return { selector: '.emergency-modal' };
    case 'extension': return { selector: '.extension-setup' };
    case 'companion': return { selector: id.startsWith('guardian:pairing:') ? '.companion-pending-code-box' : '.companion-connect-body' };
    case 'home': return { selector: id === 'system:signature' ? '[data-tour="orbit-status"]' : (
      id === 'system:server' ? '[data-health="server"]' :
      id === 'system:watcher' ? '[data-health="watcher"]' : '[data-health="usage"]'
    ) };
  }
}

export function highlightThought(selector: string) {
  let target: HTMLElement | undefined;
  let attempts = 0;
  let opened = false;
  const timer = window.setInterval(() => {
    if (!opened && selector.startsWith('[data-health=')) {
      const status = document.querySelector<HTMLButtonElement>('[data-tour="orbit-status"]');
      if (status) {
        opened = true;
        if (status.getAttribute('aria-expanded') === 'false') status.click();
      }
    }
    const node = Array.from(document.querySelectorAll<HTMLElement>(selector)).find(el => el.getClientRects().length);
    if (!node && ++attempts < 40) return;
    window.clearInterval(timer);
    if (!node) return;
    target = node;
    node.scrollIntoView({ block: 'center', inline: 'nearest' });
    node.classList.add('thought-destination');
  }, 75);
  const clear = () => {
    window.clearInterval(timer);
    target?.classList.remove('thought-destination');
  };
  const end = window.setTimeout(clear, 5500);
  return () => { clear(); window.clearTimeout(end); };
}
