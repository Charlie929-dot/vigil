import { preferences } from './tourFrame';

export const PLAN_ALERTS_KEY = 'vigil-alerts-v1';
export type PlanAlerts = Record<string, number>;

const cache = new Map<string, { raw: string | null; value: PlanAlerts }>();

/** Read and sanitize the persisted plan-reminder dismissal/snooze map. */
export function readPlanAlerts(key = PLAN_ALERTS_KEY): PlanAlerts {
  let raw: string | null = null;
  try {
    raw = preferences.getItem(key);
  } catch {
    return {};
  }
  const cached = cache.get(key);
  if (cached && cached.raw === raw) return cached.value;
  let value: PlanAlerts = {};
  try {
    const parsed: unknown = JSON.parse(raw || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const next: PlanAlerts = {};
      let count = 0;
      for (const [id, stamp] of Object.entries(parsed as Record<string, unknown>)) {
        if (count >= 3000) break;
        if (typeof stamp === 'number' && Number.isFinite(stamp)) {
          next[id] = stamp;
          count += 1;
        }
      }
      value = next;
    }
  } catch {
    value = {};
  }
  if (cache.size >= 8) cache.clear();
  cache.set(key, { raw, value });
  return value;
}
