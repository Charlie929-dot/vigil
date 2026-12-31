import {
  GOAL_COLLAB_NOTE_MAX_LENGTH,
  GOAL_COLLAB_NOTES_MAX_PER_TASK,
  GOAL_CONFLICT_SNAPSHOT_MAX_BYTES,
  GOAL_RECEIPT_LIMIT,
  GOAL_MAX_DEPTH,
  GOAL_MAX_ITEMS,
  GOAL_MAX_ITEMS_BYTES,
} from '../../server/limits.js';
import { cleanExpectedApps, cleanExpectedDomains } from '../../server/goal-expectation.js';
import type { FocusTask, GoalCollabNote, OfflineGoalConflict } from '../types';
import { checkDay, localDay } from './goalDays';
import { goalNoteLimit, normalizeTree, type Patch } from './goalTree';
import { activeTasks, checkCapacity, containingGoal, isArchivedGoal, latest, prioritizeGoals, record, updateGoals, validRange, type Goal, type GoalState } from './goals';
import { maxMinutes, maxReminders, periods, repeats } from './planAlerts';

type Fields = Record<string,unknown>;
export type AssistantRequest = Fields & {
  peerId: string;
  actorName?: string;
  action: string;
  id: string;
  fingerprint: string;
  offlineQueued?: boolean;
  queuedAt?: number;
  attachmentsAuthorized?: boolean;
};

function requireField(ok:unknown,code='INVALID_FIELD'): asserts ok {
  if(!ok) throw Error(code);
}
function object(value:unknown):Fields {
  requireField(value && typeof value==='object'&&!Array.isArray(value));
  return value as Fields;
}
function keys(row:Fields,allowed:string[]){
  requireField(Object.keys(row).every(k=>allowed.includes(k)),'UNKNOWN_FIELD');
}
function time(value:unknown) {
  requireField(typeof value==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(value),'INVALID_TIME_FORMAT');
  const d=new Date(value);
  const two=(n:number)=>String(n).padStart(2,'0');
  requireField(localDay(+d)+'T'+two(d.getHours())+':'+two(d.getMinutes())===value,'INVALID_TIME_FORMAT');
  return +d;
}
const editable=['name','ordered','note','plannedDay','start','end','repeat','remind','expectedApps','expectedDomains'];
function parseCollabNote(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  requireField(typeof value === 'string' && value.trim().length > 0 && value.trim().length <= GOAL_COLLAB_NOTE_MAX_LENGTH, 'INVALID_COLLAB_NOTE');
  return value.trim();
}
function extractRowNote(row: Fields): string | undefined {
  if (row.note !== undefined && row.collabNote !== undefined) {
    // Allow legacy callers that sent both note and collabNote by joining or keeping both?
    // Keep note first, then collabNote handled separately in create().
    return parseCollabNote(row.collabNote);
  }
  if (row.note === null) return undefined;
  return parseCollabNote(row.note !== undefined ? row.note : row.collabNote);
}
function appendCollabNoteEntry(task: FocusTask, text: string, actor: string, actorId: string, at: number): FocusTask {
  const entry: GoalCollabNote = {
    id: crypto.randomUUID(),
    at,
    actor,
    actorId,
    text,
  };
  return {
    ...task,
    collabNotes: [...(task.collabNotes ?? []), entry].slice(-GOAL_COLLAB_NOTES_MAX_PER_TASK),
  };
}
function parsePatch(input:Fields,old?:FocusTask,series=false){
  const p:Patch={};
  if('name' in input){
    requireField(typeof input.name==='string'&&input.name.trim()&&input.name.length<=500);
    p.name=input.name.trim();
  }
  if('ordered' in input){
    requireField(typeof input.ordered==='boolean');
    p.ordered=input.ordered;
  }
  if('note' in input){
    requireField(input.note===null||(typeof input.note==='string'&&input.note.length<=goalNoteLimit));
    p.note=input.note??undefined;
  }
  if('expectedApps' in input)p.expectedApps=cleanExpectedApps(input.expectedApps);
  if('expectedDomains' in input)p.expectedDomains=cleanExpectedDomains(input.expectedDomains);
  if(old&&repeats(old)&&!series)requireField(!['plannedDay','start','end','repeat','remind'].some(k=>k in input),'SERIES_REQUIRED');
  if('plannedDay' in input){
    requireField(input.plannedDay===null||typeof input.plannedDay==='string');
    if(input.plannedDay!==null){
      try { checkDay(input.plannedDay); } catch { throw Error('INVALID_PLANNED_DAY'); }
    }
    p.plannedDay=input.plannedDay??undefined;
  }
  if('start' in input||'end' in input){
    if(input.start===null&&input.end===null){
      p.plan='none';
      p.planEnd=undefined;
      p.repeat='none';
      p.remind=undefined;
      p.repeatRule=undefined;
      p.repeatLimit=undefined;
      p.repeatUntil=undefined;
    }else{
      p.plan='start' in input?time(input.start):old?.plan;
      p.planEnd='end' in input?time(input.end):old?.planEnd;
      requireField(typeof p.plan==='number','START_REQUIRED');
      requireField(p.planEnd!==undefined,'END_REQUIRED');
      requireField(validRange(p.plan,p.planEnd),'INVALID_TIME_RANGE');
      if(!('plannedDay' in input))p.plannedDay=undefined;
    }
  }
  if('repeat' in input){
    requireField(input.repeat===null||typeof input.repeat==='string'&&Object.hasOwn(periods,input.repeat));
    p.repeat=(input.repeat??'none') as FocusTask['repeat'];
    if(old?.repeat!==p.repeat){
      p.repeatRule=undefined;
      p.repeatLimit=undefined;
      p.repeatUntil=undefined;
    }
  }
  if('remind' in input){
    const r=input.remind??[];
    requireField(Array.isArray(r)&&r.length<=maxReminders&&r.every(n=>Number.isInteger(n)&&n>=0&&n<=maxMinutes));
    p.remind=[...new Set<number>(r)];
  }
  const merged={...old,...p};
  if(typeof merged.plan==='number'){
    if(merged.plannedDay){
      requireField(merged.plannedDay===localDay(merged.plan),'PLANNED_DAY_CONFLICT');
      p.plannedDay=undefined;
    }
  }
  else requireField((!merged.repeat||merged.repeat==='none')&&!(Array.isArray(merged.remind)?merged.remind.length:merged.remind!=null),'TIME_REQUIRED');
  return p;
}

const snapshotEncoder = new TextEncoder();
function formatLocalTime(value: unknown) {
  if (typeof value !== 'number') return undefined;
  const d = new Date(value);
  return localDay(value) + 'T' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}
function snapshotNotes(t: FocusTask) {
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
function buildTaskSnapshot(t: FocusTask, includeDetails = false): Fields {
  const notes = includeDetails ? snapshotNotes(t) : [];
  return {
    goalId: t.id,
    ...(t.parentId ? { parentId: t.parentId } : {}),
    name: t.name,
    done: t.done,
    ...(t.plannedDay ? { plannedDay: t.plannedDay } : {}),
    ...(typeof t.plan === 'number' ? { start: formatLocalTime(t.plan) } : {}),
    ...(typeof t.planEnd === 'number' ? { end: formatLocalTime(t.planEnd) } : {}),
    ...(includeDetails && t.ordered !== undefined ? { ordered: t.ordered } : {}),
    ...(includeDetails && t.repeat && t.repeat !== 'none' ? { repeat: t.repeat } : {}),
    ...(includeDetails && (Array.isArray(t.remind) ? t.remind.length > 0 : t.remind != null) ? { remind: t.remind } : {}),
    ...(includeDetails && t.expectedApps?.length ? { expectedApps: t.expectedApps } : {}),
    ...(includeDetails && t.expectedDomains?.length ? { expectedDomains: t.expectedDomains } : {}),
    ...(includeDetails && notes.length ? { notes: notes.slice(-8) } : {}),
  };
}
function buildConflictSnapshot(g: Goal, targetGoalId?: string): Fields {
  const rev = g.revision ?? g.versions.length;
  const items = latest(g).items;
  if (!items.length) {
    return { rootId: g.id, revision: rev, deleted: true };
  }
  const root = items[0];
  const rootNotes = snapshotNotes(root);
  const targetTask = targetGoalId && targetGoalId !== g.id
    ? items.find(t => t.id === targetGoalId)
    : undefined;
  const base: Fields = {
    rootId: g.id,
    revision: rev,
    ...(isArchivedGoal(g) ? { archived: true } : {}),
    name: root.name,
    done: root.done,
    ...(root.plannedDay ? { plannedDay: root.plannedDay } : {}),
    ...(typeof root.plan === 'number' ? { start: formatLocalTime(root.plan) } : {}),
    ...(typeof root.planEnd === 'number' ? { end: formatLocalTime(root.planEnd) } : {}),
    ...(root.ordered !== undefined ? { ordered: root.ordered } : {}),
    ...(root.repeat && root.repeat !== 'none' ? { repeat: root.repeat } : {}),
    ...((Array.isArray(root.remind) ? root.remind.length > 0 : root.remind != null) ? { remind: root.remind } : {}),
    ...(root.expectedApps?.length ? { expectedApps: root.expectedApps } : {}),
    ...(root.expectedDomains?.length ? { expectedDomains: root.expectedDomains } : {}),
    ...(rootNotes.length ? { notes: rootNotes.slice(-8) } : {}),
    childCount: Math.max(0, items.length - 1),
    ...(targetTask ? { target: buildTaskSnapshot(targetTask, true) } : {}),
  };
  const compactItems: Fields[] = [];
  let truncated = false;
  let usedBytes = snapshotEncoder.encode(JSON.stringify({ ...base, items: [], truncated: true })).length;
  for (const t of items) {
    const entry = buildTaskSnapshot(t, false);
    const entryBytes = snapshotEncoder.encode(JSON.stringify(entry)).length + 1;
    if (usedBytes + entryBytes > GOAL_CONFLICT_SNAPSHOT_MAX_BYTES) {
      truncated = true;
      break;
    }
    usedBytes += entryBytes;
    compactItems.push(entry);
  }
  return {
    ...base,
    items: compactItems,
    ...(truncated ? { truncated: true } : {}),
  };
}

function receipt(goalIds:string[], notes?: (string|null)[]){
  return notes ? {goalIds:[...goalIds],notes:[...notes],...(goalIds.length===1 && {note:notes[0]})}
    : {goalIds:[...goalIds],notesOmitted:true};
}

export function applyGoalBatch(state:GoalState,command:AssistantRequest,now:number){
  const {
    action, peerId, actorName, id, fingerprint, lease, expires, accessRevision,
    dryRun=false, offlineQueued=false, queuedAt, attachmentsAuthorized: _ignoredAuth,
    ...payload
  }=command;
  requireField(peerId&&id&&fingerprint,'ACCESS_DENIED');
  requireField(typeof dryRun==='boolean');
  const actorLabel = typeof actorName === 'string' && actorName.trim() ? actorName.trim().slice(0, 48) : '外部助手';
  const key=JSON.stringify([peerId,id]);
  const previous=state.assistantReceipts?.get(key);
  if(previous){
    requireField(previous.fingerprint===fingerprint,'REQUEST_CONFLICT');
    return {...receipt(previous.goalIds,previous.notes), ...(previous.createdIds && {createdIds:[...previous.createdIds]})};
  }
  requireField(new TextEncoder().encode(JSON.stringify(payload)).length<=GOAL_MAX_ITEMS_BYTES,'REQUEST_TOO_LARGE');
  if('batch' in payload)keys(payload,['batch']);
  const rows='batch' in payload?payload.batch:[payload];
  requireField(Array.isArray(rows)&&rows.length&&rows.length<=GOAL_MAX_ITEMS,'INVALID_BATCH');
  // The private draft prevents partial updates even outside IndexedDB (preview).
  const s=structuredClone(state);
  updateGoals(s,{type:'expire'},now);
  const before=new Map(s.goals.map(g=>[g.id,g.revision??g.versions.length]));
  const oldVersions=new Map(s.goals.map(g=>[g.id,latest(g)]));
  const goalIds:string[]=[];
  const createdIds:string[]=[];
  const createdSteps = new Set<string>();
  let rootsAdded = 0;
  let created=0;
  function checked(g:Goal|undefined,revision:unknown,revisionField='baseRevision',targetGoalId?:string){
    requireField(g,'NOT_FOUND');
    const currentRevision=before.get(g.id);
    if(typeof revision!=='number'||currentRevision!==revision)
      throw Object.assign(Error('REVISION_CONFLICT'),{
        currentRevision,
        revisionField,
        rootId:g.id,
        latestSnapshot:buildConflictSnapshot(g,targetGoalId),
      });
    return g;
  }
  function create(row:Fields,parent?:FocusTask,depth=1):FocusTask[]{
    keys(row,[...editable,'children','collabNote']);
    requireField(depth<=GOAL_MAX_DEPTH&&++created<=GOAL_MAX_ITEMS,'CAPACITY_EXCEEDED');
    const { collabNote: rawCollab, note: rawNote, ...restRow } = row;
    const noteText = rawNote === null ? undefined : parseCollabNote(rawNote);
    const collabText = parseCollabNote(rawCollab);
    const patch=parsePatch(restRow);
    requireField(patch.name,'NAME_REQUIRED');
    let item:FocusTask={id:crypto.randomUUID(),parentId:parent?.id,ownerId:peerId,createdAt:now,
      done:false,estimatedRounds:1,completedRounds:0,backlog:!!parent?.backlog,plan:'none',...patch,name:patch.name};
    if (noteText) item = appendCollabNoteEntry(item, noteText, actorLabel, peerId, now);
    if (collabText) item = appendCollabNoteEntry(item, collabText, actorLabel, peerId, now);
    const children=row.children===undefined?[]:row.children;
    requireField(Array.isArray(children));
    return [item,...children.flatMap(child=>create(object(child),item,depth+1))];
  }
  function attachCollabNoteToGoal(targetId: string, text: string | undefined) {
    if (!text) return;
    const g = containingGoal(s, targetId);
    if (!g) return;
    const items = latest(g).items;
    if (!items.some(t => t.id === targetId)) return;
    updateGoals(s, { type: 'tree', op: 'collabNote', id: targetId, text, actor: actorLabel, actorId: peerId }, now, 'assistant');
  }
  try {
    for(const value of rows){
      const row=object(value);
      if(action==='vigil_add_goal_note'){
        keys(row,['goalId','text']);
        requireField(typeof row.goalId==='string'&&row.goalId.length);
        const text = parseCollabNote(row.text);
        requireField(text, 'INVALID_COLLAB_NOTE');
        const g = containingGoal(s, row.goalId);
        requireField(g, 'NOT_FOUND');
        updateGoals(s, { type: 'tree', op: 'collabNote', id: row.goalId, text, actor: actorLabel, actorId: peerId }, now, 'assistant');
        goalIds.push(row.goalId);
        continue;
      }
      if(action==='vigil_create_goal'){
        const {parentId,baseRevision,...content}=row;
        requireField(parentId===undefined||typeof parentId==='string'&&parentId.length);
        const g=parentId?checked(containingGoal(s,parentId),baseRevision,'baseRevision',parentId):undefined;
        const existing=g?latest(g).items:[];
        const added=create(content,existing.find(t=>t.id===parentId));
        checkCapacity(s,added.length);
        const root=g??{id:added[0].id,owner:peerId,versions:[]};
        record(root,normalizeTree([...existing,...added]),now,g?'追加条目':'新增目标');
        if (!g) s.goals.splice(rootsAdded++, 0, root);
        else {
          createdSteps.add(added[0].id);
          prioritizeGoals(s, [g], createdSteps, true);
        }
        goalIds.push(added[0].id);
        createdIds.push(...added.map(task => task.id));
        continue;
      }
      const {goalId,baseRevision,note:rawNote,collabNote:rawCollab,...rest}=row;
      const collabText = extractRowNote({ note: rawNote, collabNote: rawCollab });
      requireField(typeof goalId==='string'&&goalId.length);
      goalIds.push(goalId);
      if(action==='vigil_restore_goal'){
        keys(rest,[]);
        const removed=s.trash.find(r=>r.task.id===goalId);
        requireField(removed,'NOT_FOUND');
        checked(s.goals.find(g=>g.id===removed.root),baseRevision,'baseRevision',goalId);
        updateGoals(s,{type:'restore',id:goalId},now);
        attachCollabNoteToGoal(goalId, collabText);
        continue;
      }
      if(action==='vigil_update_goal' && rest.patch === undefined){
        keys(rest,['series']);
        requireField(collabText, 'INVALID_COLLAB_NOTE');
        const gNote = containingGoal(s, goalId);
        requireField(gNote, 'NOT_FOUND');
        attachCollabNoteToGoal(goalId, collabText);
        continue;
      }
      const g=checked(containingGoal(s,goalId),baseRevision,'baseRevision',goalId);
      if(action==='vigil_delete_goal'){
        keys(rest,[]);
        if (collabText) attachCollabNoteToGoal(goalId, collabText);
        updateGoals(s,{type:'remove',id:goalId},now);
      }else if(action==='vigil_move_goal'){
        keys(rest,['targetId','targetRevision','place']);
        const {targetId,place,targetRevision}=rest;
        requireField(place==='active'||place==='backlog'||place==='inside'||place==='before'||place==='after');
        requireField(targetId===undefined||typeof targetId==='string');
        if(targetId!==undefined){
          const dest=containingGoal(s,targetId);
          if(g!==dest||targetRevision!==undefined)checked(dest,targetRevision,'targetRevision',targetId);
        }
        updateGoals(s,{type:'tree',op:'move',id:goalId,target:targetId,place},now);
        attachCollabNoteToGoal(goalId, collabText);
      }else if(action==='vigil_update_goal'){
        keys(rest,['patch','series']);
        requireField(rest.series===undefined||typeof rest.series==='boolean');
        const input=object(rest.patch);
        keys(input,[...editable,'done']);
        requireField(Object.keys(input).length);
        const item=()=>latest(g).items.find(t=>t.id===goalId)!;
        const patchNoteText = typeof input.note === 'string' && input.note.trim() ? parseCollabNote(input.note) : undefined;
        const patchInput = patchNoteText !== undefined ? Object.fromEntries(Object.entries(input).filter(([k]) => k !== 'note')) : input;
        const patch=parsePatch(patchInput,item(),rest.series===true);
        if(Object.keys(patch).length)
          updateGoals(s,{type:'tree',op:'edit',ids:[goalId],patch},now,'assistant');
        if('done' in input){
          requireField(typeof input.done==='boolean');
          if(item().done!==input.done||(!input.done&&item().abandoned)){
            updateGoals(s,{type:goalId===g.id&&!input.done&&isArchivedGoal(g)?'reopen':'toggle',id:goalId},now);
            requireField(item().done===input.done,'CANNOT_CHANGE_PROGRESS');
          }
        }
        attachCollabNoteToGoal(goalId, patchNoteText);
        attachCollabNoteToGoal(goalId, collabText);
      }else throw Error('INVALID_ACTION');
    }
  } catch (err) {
    if (offlineQueued && !dryRun && err instanceof Error && err.message === 'REVISION_CONFLICT') {
      const conflictErr = err as Error & { currentRevision?: number; revisionField?: string; rootId?: string; latestSnapshot?: Fields };
      const fresh = structuredClone(state);
      updateGoals(fresh, { type: 'expire' }, now);
      let notePreserved = false;
      const conflictEntries: OfflineGoalConflict[] = [];
      for (const value of rows) {
        const row = object(value);
        const targetId = typeof row.goalId === 'string' ? row.goalId : (typeof row.parentId === 'string' ? row.parentId : conflictErr.rootId ?? '');
        const g = targetId ? containingGoal(fresh, targetId) : undefined;
        const task = g ? latest(g).items.find(t => t.id === targetId) : undefined;
        const rawConflictNote = typeof row.note === 'string' ? row.note : row.collabNote;
        const collabText = typeof rawConflictNote === 'string' && rawConflictNote.trim() ? rawConflictNote.trim().slice(0, GOAL_COLLAB_NOTE_MAX_LENGTH) : undefined;
        if (collabText && task && g) {
          updateGoals(fresh, { type: 'tree', op: 'collabNote', id: targetId, text: collabText, actor: actorLabel, actorId: peerId }, now, 'assistant');
          const v = latest(g);
          v.actor = actorLabel;
          v.actorId = peerId;
          v.unread = true;
          v.submittedAt = now;
          notePreserved = true;
        }
        const actionLabels: Record<string, string> = {
          vigil_update_goal: '修改目标',
          vigil_move_goal: '移动目标',
          vigil_delete_goal: '删除目标',
          vigil_restore_goal: '恢复目标',
          vigil_create_goal: '追加子步骤',
        };
        conflictEntries.push({
          id: crypto.randomUUID(),
          requestId: id,
          action,
          goalId: targetId || id,
          goalName: task?.name,
          actor: actorLabel,
          actorId: peerId,
          at: now,
          ...(typeof queuedAt === 'number' ? { queuedAt } : {}),
          ...(typeof row.baseRevision === 'number' ? { baseRevision: row.baseRevision } : {}),
          ...(typeof conflictErr.currentRevision === 'number' ? { currentRevision: conflictErr.currentRevision } : {}),
          summary: `离线提交的「${actionLabels[action] ?? action}」因目标版本已变化未覆盖`,
          ...(collabText ? { collabNote: collabText } : {}),
        });
      }
      fresh.offlineConflicts = [...conflictEntries, ...(fresh.offlineConflicts ?? [])].slice(0, 100);
      Object.assign(state, fresh);
      const conflictRoot = conflictErr.rootId ? fresh.goals.find(item => item.id === conflictErr.rootId) : undefined;
      const latestSnapshot = conflictRoot
        ? buildConflictSnapshot(conflictRoot, conflictEntries[0]?.goalId)
        : conflictErr.latestSnapshot;
      return {
        conflict: true,
        error: 'REVISION_CONFLICT',
        rootId: conflictErr.rootId,
        currentRevision: conflictRoot ? (conflictRoot.revision ?? conflictRoot.versions.length) : conflictErr.currentRevision,
        revisionField: conflictErr.revisionField,
        ...(latestSnapshot ? { latestSnapshot } : {}),
        notePreserved,
        goalIds: [],
      };
    }
    throw err;
  }
  for(const g of s.goals){
    for(let i=g.versions.length-1;i>=0;i--){
      const v=g.versions[i];
      if(v===oldVersions.get(g.id))break;
      v.actor=actorLabel;
      v.actorId=peerId;
      v.unread=true;
      v.submittedAt=now;
    }
  }
  if(dryRun)return {dryRun:true,validated:rows.length,goalIds:[]};
  const receipts=s.assistantReceipts??=new Map();
  const tasks = new Map(activeTasks(s).map(t=>[t.id,t]));
  for (const {task} of s.trash) if (!tasks.has(task.id)) tasks.set(task.id,task);
  const notes = goalIds.map(goalId => {
    const task = tasks.get(goalId);
    return task?.collabNotes?.at(-1)?.text ?? task?.note ?? null;
  });
  const snapshot = new TextEncoder().encode(JSON.stringify({goalIds,notes})).length <= 96*1024
    ? notes : undefined;
  receipts.set(key,{fingerprint,goalIds,notes:snapshot,
    ...(typeof lease === 'string' && lease.length <= 64 && {originalLease:lease}),...(createdIds.length > goalIds.length && {createdIds})});
  while(receipts.size>GOAL_RECEIPT_LIMIT)receipts.delete(receipts.keys().next().value!);
  Object.assign(state,s);
  return {...receipt(goalIds,snapshot), ...(createdIds.length > goalIds.length && {createdIds:[...createdIds]})};
}
