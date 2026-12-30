import {
  GOAL_ATTACHMENT_SUMMARY_MAX_ITEMS,
  GOAL_OFFLINE_SNAPSHOT_MAX_BYTES,
} from '../../server/limits.js';
import type { FocusTask, GoalAttachmentSummary } from '../types';
import { checkDay, goalDay, localDay } from './goalDays';
import { visibleGoalIds } from './goalProjection';
import { isArchivedGoal, latest, retentionMs, type GoalState } from './goals';
import { branch } from './goalTree';

type Fields = Record<string,unknown>;
type Access = {
  peerId: string;
  scope: 'off' | 'all';
  accessRevision?: string | number;
  attachmentsByRoot?: Map<string, GoalAttachmentSummary[]>;
};
const bytes = new TextEncoder();
const maxBytes = 128 * 1024;
// Ephemeral cursors never expose the assistant identity, filters or authorization revision.
const cursors = new Map<string,{key:string;offset:number;expires:number}>();
function makeCursor(key:string,offset:number,now:number){
  while(cursors.size>=64) cursors.delete(cursors.keys().next().value!);
  const token=crypto.randomUUID();
  cursors.set(token,{key,offset,expires:now+90000});
  return token;
}
function optionalString(value:unknown) {
  if (value === undefined) return;
  if (typeof value !== 'string' || !value.length || value.length>500) throw Error('INVALID_QUERY');
  return value;
}
function localTime(value:unknown) {
  if(typeof value!=='number')return;
  const d=new Date(value);
  return localDay(value)+'T'+String(d.getHours()).padStart(2,'0')+':'+String(d.getMinutes()).padStart(2,'0');
}
function unifiedNotes(t: FocusTask) {
  const list: Array<{ id?: string; at: number; actor: string; actorId?: string; text: string }> = [];
  if (t.note?.trim()) list.push({ at: t.createdAt, actor: '我', text: t.note.trim() });
  for (const entry of t.collabNotes ?? []) {
    list.push({
      id: entry.id,
      at: entry.at,
      actor: entry.actor,
      ...(entry.actorId ? { actorId: entry.actorId } : {}),
      text: entry.text,
    });
  }
  return list;
}

export function readGoalPage(s:GoalState,q:Fields,access:Access,now=Date.now()) {
  if(access.scope!=='all'||!access.peerId) throw Error('ACCESS_DENIED');
  const history=q.action==='vigil_focus_history';
  if(!history && q.action!=='vigil_list_goals') throw Error('INVALID_ACTION');
  const fields=['action','id','peerId','actorName','fingerprint','lease','expires','accessRevision','attachmentsAuthorized','offlineQueued','queuedAt','goalId','from','to','limit','cursor'];
  if(!history)fields.push('parentId','status','keyword');
  if(Object.keys(q).some(k=>!fields.includes(k)))throw Error('UNKNOWN_FIELD');
  const limit=q.limit??100;
  if(typeof limit!=='number'||!Number.isSafeInteger(limit)||limit<1||limit>100) throw Error('INVALID_LIMIT');
  const from=optionalString(q.from),to=optionalString(q.to);
  if(from) checkDay(from);
  if(to) checkDay(to);
  if(from&&to&&from>to) throw Error('INVALID_DATE_RANGE');
  const goalId=optionalString(q.goalId),parentId=optionalString(q.parentId);
  const keyword=optionalString(q.keyword)?.toLowerCase();
  const status=optionalString(q.status)??(from||to||history?'all':'today');
  if(!['all','active','today','future','backlog','archived','trash'].includes(status)) throw Error('INVALID_QUERY');
  const today=localDay(now);
  for(const [token,entry] of cursors) if(entry.expires<=now)cursors.delete(token);
  const key=JSON.stringify([access.peerId,access.accessRevision,s.dataRevision??0,today,q.action,goalId,parentId,keyword,status,from,to,limit,
    s.goals.map(g=>[g.id,g.revision??g.versions.length])]);
  let start=0;
  if(q.cursor!==undefined){
    const page=typeof q.cursor==='string'&&cursors.get(q.cursor);
    if(!page||page.key!==key)throw Error('STALE_CURSOR');
    start=page.offset;
  }
  const inRange=(day:string)=>(!from||day>=from)&&(!to||day<=to);
  const visible=visibleGoalIds(s,access.peerId,access.scope);
  function* rows():Generator<Fields>{
    if(history){
      for(const r of s.rounds??[]){
        if(!inRange(localDay(r.at))) continue;
        const ids=r.ids.filter(id=>visible.has(id));
        if(!ids.length||(goalId&&!ids.includes(goalId))) continue;
        const credits=r.credits;
        yield {at:r.at,seconds:r.seconds,ids,credits:credits?Object.fromEntries(ids.map(id=>[id,credits.get(id)??null])):null,
          ...(ids.length===r.ids.length?{name:r.name,note:r.note}:{})};
      }
      return;
    }
    if(status==='trash'){
      const byId=new Map(s.goals.map(g=>[g.id,g]));
      for(const r of s.trash){
        const g=byId.get(r.root);
        if(!g||now-r.at>=retentionMs||!inRange(localDay(r.at))||(goalId&&r.task.id!==goalId)||
           (parentId&&r.task.parentId!==parentId)||(keyword&&!r.task.name.toLowerCase().includes(keyword)))continue;
        const notes = unifiedNotes(r.task);
        yield {goalId:r.task.id,name:r.task.name,...(notes.length ? { notes } : {}),rootId:g.id,revision:g.revision??g.versions.length,deletedAt:r.at};
      }
      return;
    }
    for(const g of s.goals){
      const items=latest(g).items;
      if(!items.length)continue;
      const archived=isArchivedGoal(g);
      const rootDay=goalDay(items[0],now)??today;
      const selected=goalId?branch(items,goalId):items;
      for(const t of selected){
        const kind=t.backlog?'backlog':archived?'archived':rootDay>today?'future':'today';
        const statusMatches = status === 'all'
          || (status === 'active' ? kind !== 'archived' : kind === status);
        if(!visible.has(t.id)||!statusMatches||(parentId&&t.parentId!==parentId)||
           !inRange(goalDay(t,now)??rootDay)||(keyword&&!t.name.toLowerCase().includes(keyword))) continue;
        const rootAttachments = t.id === g.id ? access.attachmentsByRoot?.get(g.id) : undefined;
        const notes = unifiedNotes(t);
        yield {goalId:t.id,parentId:t.parentId,rootId:g.id,revision:g.revision??g.versions.length,status:kind,
          name:t.name,done:t.done,plannedDay:t.plannedDay,start:localTime(t.plan),end:localTime(t.planEnd),
          focusSeconds:s.totals?.get(t.id)??0,
          ...(notes.length ? { notes } : {}),
          ...(rootAttachments?.length ? { attachments: rootAttachments.slice(0, GOAL_ATTACHMENT_SUMMARY_MAX_ITEMS) } : {}),
          ordered:t.ordered,repeat:t.repeat,
            repeatRule:t.repeatRule,repeatUntil:t.repeatUntil,repeatLimit:t.repeatLimit,remind:t.remind,
            expectedApps:t.expectedApps,expectedDomains:t.expectedDomains};
      }
    }
  }
  const items:Fields[]=[];
  let index=0;
  const meta=history?{historyLimited:(s.rounds?.length??0)>=2000,
    ...(goalId&&visible.has(goalId)?{focusSeconds:s.totals?.get(goalId)??0}:{})}:{date:from??to??today,from,to,dataRevision:s.dataRevision??0};
  let size=bytes.encode(JSON.stringify({items,cursor:'x'.repeat(36),...meta})).length;
  for(const row of rows()){
    if(index++<start) continue;
    size+=bytes.encode(JSON.stringify(row)).length+1;
    if(items.length===limit||size>maxBytes){
      if(!items.length)throw Error('ITEM_TOO_LARGE');
      return {items,cursor:makeCursor(key,start+items.length,now),...meta};
    }
    items.push(row);
  }
  return {items,...meta,cursor:undefined};
}

export function buildOfflineGoalSnapshot(
  s: GoalState,
  attachmentsByRoot?: Map<string, GoalAttachmentSummary[]>,
  now = Date.now(),
) {
  const today = localDay(now);
  const horizonDate = new Date(now + 7 * 86400000);
  const horizon = localDay(+horizonDate);
  const items: Fields[] = [];
  let truncated = false;
  let size = bytes.encode(JSON.stringify({ date: today, syncedAt: now, dataRevision: s.dataRevision ?? 0, items: [], truncated: true })).length;
  for (const g of s.goals) {
    const rows = latest(g).items;
    if (!rows.length || isArchivedGoal(g)) continue;
    const rootDay = goalDay(rows[0], now) ?? today;
    const inWindow = rows[0].backlog || rootDay <= horizon;
    if (!inWindow) continue;
    for (const t of rows) {
      const kind = t.backlog ? 'backlog' : rootDay > today ? 'future' : 'today';
      const rootAttachments = t.id === g.id ? attachmentsByRoot?.get(g.id) : undefined;
      const notes = unifiedNotes(t);
      const entry: Fields = {
        goalId: t.id,
        ...(t.parentId ? { parentId: t.parentId } : {}),
        rootId: g.id,
        revision: g.revision ?? g.versions.length,
        status: kind,
        name: t.name,
        done: t.done,
        ...(t.plannedDay ? { plannedDay: t.plannedDay } : {}),
        ...(typeof t.plan === 'number' ? { start: localTime(t.plan) } : {}),
        ...(typeof t.planEnd === 'number' ? { end: localTime(t.planEnd) } : {}),
        ...(notes.length ? { notes } : {}),
        ...(rootAttachments?.length ? { attachments: rootAttachments.slice(0, GOAL_ATTACHMENT_SUMMARY_MAX_ITEMS) } : {}),
        ...(t.expectedApps?.length ? { expectedApps: t.expectedApps } : {}),
        ...(t.expectedDomains?.length ? { expectedDomains: t.expectedDomains } : {}),
      };
      const entryBytes = bytes.encode(JSON.stringify(entry)).length + 1;
      if (size + entryBytes > GOAL_OFFLINE_SNAPSHOT_MAX_BYTES) {
        truncated = true;
        break;
      }
      size += entryBytes;
      items.push(entry);
    }
    if (truncated) break;
  }
  return {
    date: today,
    syncedAt: now,
    dataRevision: s.dataRevision ?? 0,
    items,
    ...(truncated ? { truncated: true } : {}),
  };
}
