import { goalDays } from './goalDays';
import { inTour, tourId } from './tourFrame';
import { useCallback, useEffect, useRef, useState, useMemo } from 'react';
import type { CompanionStatus, FocusTask, GoalBatch } from '../types';
import { activeTasks, latest, migrateGoals, retentionMs, updateGoals, type GoalAction, type GoalState } from './goals';

let opening: Promise<IDBDatabase> | undefined;
function openGoals() {
  if (!opening) {
    opening = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('vigil-today', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('goals');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    opening.catch(() => { opening = undefined; });
  }
  return opening;
}

export async function saveGoals(action: GoalAction | 'reset', legacy: FocusTask[] = []) {
  const db = await openGoals();
  return new Promise<GoalState>((resolve, reject) => {
    const tx = db.transaction('goals', 'readwrite');
    const store = tx.objectStore('goals');
    const read = store.get('today');
    let next: GoalState;
    tx.oncomplete = () => resolve(next);
    tx.onabort = () => reject(tx.error ?? new Error('无法保存今日小目标'));
    read.onsuccess = () => {
      try {
        const now = Date.now();
        next = action === 'reset' ? migrateGoals([], now) : read.result ?? migrateGoals(legacy, now);
        if (action !== 'reset') updateGoals(next, action, now);
        store.put(next, 'today');
      } catch (error) {
        tx.abort();
        reject(error);
      }
    };
  });
}

export type GoalDispatch = (action: GoalAction) => Promise<boolean>;

export function useGoals(legacy: FocusTask[], prefsKey: string) {
  const volatile = useRef<GoalState | undefined>(undefined);
  const [state, setState] = useState<GoalState>();
  const [error, setError] = useState('');
  const dispatch = useCallback(async (action: GoalAction | 'reset') => {
    try {
      if (inTour) {
        const now = Date.now();
        const next = action === 'reset' ? migrateGoals([], now) : structuredClone(volatile.current ?? migrateGoals([], now));
        if (!volatile.current && action !== 'reset' && tourId !== 'goals') {
          updateGoals(next, { type: 'add', id: 'notes', name: '整理访谈笔记，提炼三个发现' }, now);
        }
        if (action !== 'reset') updateGoals(next, action, now);
        volatile.current = next;
        setState(next);
        setError('');
        return true;
      }
      const saved = await saveGoals(action, legacy);
      setState(saved);
      setError('');
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : '无法保存今日小目标');
      return false;
    }
  }, [legacy]);
  useEffect(() => {
    void dispatch({ type: 'expire' }).then(ok => {
      if (!ok || inTour) return;
      try {
        const old = JSON.parse(localStorage.getItem(prefsKey) || '{}');
        if (old.tasks) localStorage.setItem(prefsKey, JSON.stringify({ theme: old.theme }));
      } catch { /* The committed database takes precedence on the next launch. */ }
    });
  }, [dispatch, prefsKey]);
  useEffect(() => {
    if (!state?.trash.length) return;
    const expires = Math.min(...state.trash.map(item => item.at)) + retentionMs;
    const timer = window.setTimeout(() => void dispatch({ type: 'expire' }),
      Math.min(2_000_000_000, Math.max(0, expires - Date.now())));
    return () => window.clearTimeout(timer);
  }, [state?.trash, dispatch]);
  const tasks = useMemo(() => state ? activeTasks({ ...state, goals: state.goals.filter(g => !latest(g).items[0]?.abandoned) }) : legacy, [state, legacy]);
  const [dayTick, setDayTick] = useState(0);
  const calendar = useMemo(() => goalDays(tasks, Date.now()), [tasks, dayTick]);
  useEffect(() => {
    let timer: number;
    let day = new Date().toDateString();
    const check = () => {
      window.clearTimeout(timer);
      const now = new Date();
      if (day !== now.toDateString()) {
        day = now.toDateString();
        setDayTick(value => value + 1);
        void dispatch({ type: 'expire' });
      }
      const midnight = new Date(now);
      midnight.setHours(24, 0, 0, 0);
      timer = window.setTimeout(check, +midnight - +now + 50);
    };
    check();
    window.addEventListener('focus', check);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('focus', check);
    };
  }, [dispatch]);
  return { state, tasks, dispatch, error, calendar };
}

export function useGoalDelivery(
  batch: GoalBatch | undefined,
  manage: ((input: unknown) => Promise<CompanionStatus>) | undefined,
  dispatch: GoalDispatch,
  ready: boolean,
  state: GoalState | undefined,
) {
  useEffect(() => {
    if (!ready || !manage || !state || inTour) return;
    const rows = state.goals.flatMap(g => latest(g).items
      .filter(t => t.ownerId || (t.id === g.id && g.owner))
      .map(t => ({
        goalId: t.id, rootId: g.id, name: t.name, ...(t.parentId && { parentId: t.parentId }),
        ...((t.ownerId ?? g.owner) && { owner: t.ownerId ?? g.owner }),
        revision: g.revision ?? g.versions.length, missingTime: !!t.missingTime,
      })));
    let stopped = false;
    let timer: number;
    async function publish() {
      try { await manage!({ action: 'goal_versions', rows }); }
      catch { /* Retry the latest committed state, never a queued edit. */ }
      if (!stopped) timer = window.setTimeout(publish, 30000);
    }
    timer = window.setTimeout(publish, 100);
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [ready, manage, state]);

  useEffect(() => {
    if (!ready || !manage || !batch?.events.length) return;
    let cancelled = false;
    void dispatch({ type: 'receive', batch }).then(async saved => {
      if (!saved || cancelled) return;
      try {
        await manage({ action: 'ack_goals', stream: batch.stream, through: batch.events[batch.events.length - 1].seq });
      } catch { /* The next refresh replays the batch. Its sequence is already saved. */ }
    });
    return () => { cancelled = true; };
  }, [ready, batch, manage, dispatch]);
}
