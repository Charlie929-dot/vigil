import type { AttachmentRequest } from '../goalAttachments';
import { sha256Hex } from './crypto';
import { goalDays } from './goalDays';
import { inTour, tourId } from './tourFrame';
import { devDesktopBridge } from './devDesktopBridge';
import { useCallback, useEffect, useRef, useState, useMemo } from 'react';
import type { CompanionStatus, FocusTask, GoalAttachmentSummary } from '../types';
import { activeTasks, latest, migrateGoals, retentionMs, updateGoals, type GoalAction, type GoalState } from './goals';
import { applyGoalBatch, type AssistantRequest } from './assistantMutations';
import type { AttachmentChange } from './goalActivity';
import { buildOfflineGoalSnapshot, readGoalPage } from './assistantQuery';
import { GOAL_ATTACHMENT_SUMMARY_MAX_ITEMS } from '../../server/limits.js';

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

export async function saveGoals(action: GoalAction | 'reset', legacy: FocusTask[] = [], demoSeed = false, preview?: (previous: GoalState) => GoalState) {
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
        if (preview && (!import.meta.env.DEV || !devDesktopBridge || inTour || action !== 'reset'))
          throw Error('仅网页开发预览可注入目标');
        next = preview ? preview(read.result ?? migrateGoals(legacy, now))
          : action === 'reset' ? migrateGoals([], now) : read.result ?? migrateGoals(legacy, now);
        if (action !== 'reset') updateGoals(next, action, now, demoSeed && devDesktopBridge ? 'assistant' : 'local');
        store.put(next, 'today');
        store.put(crypto.randomUUID(), 'commitId');
      } catch (error) {
        tx.abort();
        reject(error);
      }
    };
  });
}

export type GoalDispatch = (action: GoalAction) => Promise<boolean>;

async function collectAttachmentSummaries(state: GoalState, changes?: AttachmentChange[]) {
  const api = typeof window !== 'undefined' ? (window.vigilDesktop ?? window.vigil) : undefined;
  if (!api?.goalAttachments) return undefined;
  const map = new Map<string, GoalAttachmentSummary[]>();
  const roots = state.goals.filter(g => latest(g).items.length > 0).slice(0, 100);
  for (const g of roots) {
    try {
      const res = await api.goalAttachments({
        action: 'list',
        goalId: g.id,
        includeChanges: !!changes,
      } as AttachmentRequest);
      if (changes) for (const item of res?.items ?? []) {
        if (!item.change || item.parentId) continue;
        const {at,actorId,label}=item.change;
        changes.push({at,actorId,text:latest(g).items[0].name+' · 附件（'+label+'）：'+(item.kind==='url'?'网址':item.name)});
      }
      const list = (res?.items ?? [])
        .filter(item => item && !item.removed)
        .slice(0, GOAL_ATTACHMENT_SUMMARY_MAX_ITEMS)
        .map(item => ({
          id: item.id,
          name: item.name,
          kind: item.kind,
          revision: item.revision,
          ...(item.url ? { url: item.url } : {}),
        }));
      if (list.length) map.set(g.id, list);
    } catch {
      /* Fail-soft per goal so one unreadable attachment folder never blocks listing goals. */
    }
  }
  return map;
}

export async function transactAssistant(request: AssistantRequest, authorized: () => boolean, recheck: () => Promise<boolean>) {
  const db = await openGoals();
  const check = () => {
    if (!authorized() || typeof request.expires !== 'number' || !(request.expires > Date.now()))
      throw Error('ACCESS_DENIED');
  };
  check();
  const query = request.action === 'vigil_list_goals' || request.action === 'vigil_focus_history';
  // An IPC round trip cannot hold a browser transaction open. Read a consistent
  // snapshot, validate the prepared write, then compare the token under a write lock.
  // Attachment IPC may outlive edits that are absent from this snapshot.
  const snapshotAt = Date.now();
  const {state,commitId} = await new Promise<{state:GoalState;commitId:string|undefined}>((resolve,reject)=>{
    const tx = db.transaction('goals','readonly');
    const store = tx.objectStore('goals');
    const read = store.get('today');
    const version = store.get('commitId');
    tx.oncomplete = () => resolve({state:read.result,commitId:version.result});
    tx.onabort = () => reject(tx.error ?? Error('TRANSACTION_ABORTED'));
  });
  check();
  if (!state) throw Error('DESKTOP_NOT_READY');
  if (request.action.startsWith('vigil_attachment_')) {
    const {
      action, peerId, actorName: _actor, expires, fingerprint,
      attachmentsAuthorized: _auth, offlineQueued: _off, queuedAt: _q,
      ...fields
    } = request;
    const operation = action.slice('vigil_attachment_'.length);
    const api = window.vigilDesktop ?? window.vigil;
    if (!api?.goalAttachments || !['list','read','write','commit'].includes(operation) ||
        !state.goals.some(goal => goal.id === fields.goalId && latest(goal).items.length))
      throw Error('ACCESS_DENIED');
    const response = await api.goalAttachments({...fields,actor:peerId,action:operation} as AttachmentRequest);
    check();
    if (!await recheck()) throw Error('ACCESS_DENIED');
    return {result:{...response},next:undefined};
  }
  if (query) {
    const attachmentChanges: AttachmentChange[] = [];
    const attachmentsByRoot = request.action === 'vigil_list_goals' && !request.history && request.attachmentsAuthorized === true
      ? await collectAttachmentSummaries(state, request.recentSince === undefined ? undefined : attachmentChanges)
      : undefined;
    check();
    return {result:readGoalPage(state,request,{peerId:request.peerId,scope:'all',
      accessRevision:typeof request.accessRevision==='string'?request.accessRevision:undefined,
      attachmentsByRoot,attachmentChanges},snapshotAt),next:undefined};
  }
  const previous = state.assistantReceipts?.get(JSON.stringify([request.peerId, request.id]));
  const applied = applyGoalBatch(state,request,Date.now());
  if(request.dryRun===true){
    check();
    if(!await recheck())throw Error('ACCESS_DENIED');
    check();
    return {result:applied,next:undefined};
  }
  const result = { ...applied, ...(previous ? {replayed:true, originalLease:previous.originalLease} : {}) };
  // A digest can veto a partial grant, but never supplies grant content.
  const receipt: Record<string,unknown> = result;
  if (request.action === 'vigil_update_goal') {
    const rows = (Array.isArray(request.batch) ? request.batch : [request]);
    const ids = new Set(rows.filter(row => row.patch &&
      ('expectedApps' in row.patch || 'expectedDomains' in row.patch)).map(row => row.goalId));
    if (ids.size) {
      const tasks = new Map(state.goals.flatMap(goal => latest(goal).items.map(task => [task.id, task] as const)));
      receipt.expectationDigest = await sha256Hex(JSON.stringify([...ids].map(id => {
        const task = tasks.get(id);
        return [id, task?.expectedApps ?? [], task?.expectedDomains ?? []];
      })));
    }
  }
  check();
  if (!await recheck()) throw Error('ACCESS_DENIED');
  check();
  return new Promise<{ result: Record<string,unknown>; next: GoalState }>((resolve,reject) => {
    const tx = db.transaction('goals','readwrite');
    const store = tx.objectStore('goals');
    const read = store.get('commitId');
    tx.oncomplete = () => resolve({result:receipt,next:state});
    tx.onabort = () => reject(tx.error ?? Error('TRANSACTION_ABORTED'));
    read.onsuccess = () => {
      try {
        check();
        if (read.result !== commitId) throw Error('SNAPSHOT_CHANGED');
        store.put(state,'today');
        const put = store.put(crypto.randomUUID(),'commitId');
        put.onsuccess = () => {
          try { check(); } catch (error) { tx.abort(); reject(error); }
        };
      } catch (error) {
        tx.abort();
        reject(error);
      }
    };
  });
}

export function useGoals(legacy: FocusTask[], prefsKey: string) {
  // Window-local composer state survives page navigation without persisting private text.
  const [composer] = useState(() => {
    let draft = { name: '', date: '', timed: false, from: '', until: '', busy: false, warning: '', split: undefined as boolean | undefined };
    const listeners = new Set<() => void>();
    return {
      read: () => draft,
      subscribe(listener: () => void) {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      update(change: Partial<typeof draft>) {
        draft = { ...draft, ...change };
        listeners.forEach(listener => listener());
      },
    };
  });
  const volatile = useRef<GoalState | undefined>(undefined);
  const [state, setState] = useState<GoalState>();
  const [error, setError] = useState('');
  const runAssistant = useCallback(async (request: AssistantRequest, authorized: () => boolean, recheck: () => Promise<boolean>) => {
    if (inTour || !authorized()) throw Error('ACCESS_DENIED');
    const {result,next} = await transactAssistant(request,authorized,recheck);
    if (!authorized()) throw Error('ACCESS_DENIED');
    if (next) setState(next);
    return result;
  }, []);
  useEffect(() => {
    if (!import.meta.env.DEV || !devDesktopBridge || inTour) return;
    let active = true;
    const offEdit = devDesktopBridge.bindGoalEdit(async edit => {
      const next = await saveGoals('reset', [], false, previous => {
        edit(previous);
        return previous;
      });
      if (active) { setState(next); setError(''); }
    });
    const off = devDesktopBridge.bindGoalWriter(async (tasks, append) => {
      const { buildDevGoals } = await import('./devGoalSeed');
      if (!active) throw Error('预览已关闭');
      const next = await saveGoals('reset', [], false, previous =>
        buildDevGoals(tasks, Date.now(), append ? previous : undefined));
      if (active) { setState(next); setError(''); }
      const ids = next.goals.slice(0, tasks.length).map(goal => goal.id);
      return async () => {
        if (!active) throw Error('预览已关闭');
        const restored = await saveGoals('reset', [], false, previous => {
          for (const id of ids) updateGoals(previous, { type: 'remove', id }, Date.now());
          return previous;
        });
        if (active) setState(restored);
      };
    });
    return () => { active = false; offEdit(); off(); };
  }, []);
  const dispatch = useCallback(async (action: GoalAction | 'reset', demoSeed = false) => {
    try {
      if (inTour) {
        const now = Date.now();
        const next = action === 'reset' ? migrateGoals([], now) : structuredClone(volatile.current ?? migrateGoals([], now));
        if (!volatile.current && action !== 'reset' && tourId !== 'goals' && tourId !== 'focusExpect') {
          updateGoals(next, { type: 'add', id: 'notes', name: '整理访谈笔记，提炼三个发现' }, now);
        }
        if (action !== 'reset') updateGoals(next, action, now, demoSeed ? 'assistant' : 'local');
        volatile.current = next;
        setState(next);
        setError('');
        return true;
      }
      const saved = await saveGoals(action, legacy, demoSeed);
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
  const taskTreeIds = useMemo(() => {
    const ids = new Set<string>();
    if (!state) return ids;
    for (const g of state.goals) {
      if (g.treeMode === 'task') {
        for (const t of latest(g).items) ids.add(t.id);
      }
    }
    return ids;
  }, [state]);
  const [dayTick, setDayTick] = useState(0);
  const calendar = useMemo(() => goalDays(tasks, Date.now(), taskTreeIds), [tasks, taskTreeIds, dayTick]);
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
  return { state, tasks, dispatch, error, calendar, runAssistant, composer };
}

export function useGoalSnapshotSync(
  manage: ((input: unknown) => Promise<CompanionStatus>) | undefined,
  ready: boolean,
  state: GoalState | undefined,
) {
  useEffect(() => {
    if (!ready || !manage || !state || inTour) return;
    let stopped = false;
    let timer: number | undefined;
    async function publish() {
      try {
        const attachmentsByRoot = await collectAttachmentSummaries(state!);
        if (stopped) return;
        const snapshot = buildOfflineGoalSnapshot(state!, attachmentsByRoot);
        await manage!({ action: 'goal_snapshot', snapshot });
      } catch { /* Retry on next state update; never block UI. */ }
    }
    timer = window.setTimeout(() => { void publish(); }, 400);
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [ready, manage, state]);
}

// Recheck inside the IndexedDB transaction. Two windows can wake on the same day.
export function useAutoDay(goals: ReturnType<typeof useGoals>, focusing: boolean) {
  const { dispatch, calendar: { today }, state } = goals;
  const loaded = !!state;
  const last = state?.autoDay;
  useEffect(() => {
    if (loaded && !focusing && !inTour && last !== today) void dispatch({ type: 'autoDay' });
  }, [loaded, focusing, last, today, dispatch]);
}
