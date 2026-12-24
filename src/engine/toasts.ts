import type { VerdictToastItem } from '../types';

export const maxVisibleToasts = 3;

const baseDuration: Record<VerdictToastItem['tone'], number> = {
  emerald: 3800,
  amber: 5200,
  crimson: 8000,
  slate: 4200,
};

export function toastDuration(item: Pick<VerdictToastItem, 'tone' | 'undo'>): number {
  return item.undo ? 8000 : baseDuration[item.tone];
}

// Keep actionable undo feedback visible; only drop it if every visible slot is undo.
export function appendToast(queue: VerdictToastItem[], item: VerdictToastItem): VerdictToastItem[] {
  const next = [...queue, item];
  while (next.length > maxVisibleToasts) {
    const index = next.findIndex((entry) => !entry.undo);
    next.splice(index >= 0 ? index : 0, 1);
  }
  return next;
}

export function removeToast(queue: VerdictToastItem[], id: string): VerdictToastItem[] {
  return queue.filter((item) => item.id !== id);
}
