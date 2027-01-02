import { expect,it } from 'vitest';
import { activeTasks,latest,migrateGoals,updateGoals } from './goals';
import { applyGoalBatch } from './assistantMutations';
import { buildOfflineGoalSnapshot, readGoalPage } from './assistantQuery';

const cmd = {peerId:'p',action:'vigil_create_goal',id:'abc1',fingerprint:'fp',name:'学习',children:[{name:'听力'}]};
it('replays the original note and omits unknown legacy notes',()=>{
  const s=migrateGoals([],1);
  const request={...cmd,note:'original'};
  const first=applyGoalBatch(s,request,10);
  expect(first).toMatchObject({note:'original',notes:['original']});
  applyGoalBatch(s,{action:'vigil_update_goal',peerId:'p',id:'edit',fingerprint:'edit',
    goalId:first.goalIds[0],baseRevision:s.goals[0].revision,patch:{note:'later'}},11);
  expect(applyGoalBatch(s,request,12)).toEqual(first);
  const legacy = s.assistantReceipts!.get(JSON.stringify(['p',cmd.id]))!;
  delete legacy.notes;
  delete legacy.createdIds;
  expect(applyGoalBatch(s,request,13)).toEqual({goalIds:first.goalIds,notesOmitted:true});
});

it('normalizes matching dates and reports the current conflicting root revision',()=>{
  const s=migrateGoals([],1);
  const timed={...cmd,start:'2026-12-29T09:00',end:'2026-12-29T10:00'};
  expect(()=>applyGoalBatch(s,{...timed,plannedDay:'2026-12-30'},2)).toThrow('PLANNED_DAY_CONFLICT');
  const [goalId]=applyGoalBatch(s,{...timed,plannedDay:'2026-12-29'},2).goalIds;
  expect(latest(s.goals[0]).items[0].plannedDay).toBeUndefined();
  expect(()=>applyGoalBatch(s,{peerId:'p',action:'vigil_delete_goal',id:'req2',fingerprint:'fp2',goalId,baseRevision:9},3))
    .toThrow(expect.objectContaining({currentRevision:1,revisionField:'baseRevision'}));
});
it('keeps root IDs stable and returns all nested IDs in preorder on retry', () => {
  const state = migrateGoals([],1);
  const result = applyGoalBatch(state,cmd,10);
  expect(result.goalIds).toHaveLength(1);
  expect('createdIds' in result && result.createdIds).toEqual(latest(state.goals[0]).items.map(item => item.id));
  expect(applyGoalBatch(state,cmd,11)).toEqual(result);
});
it.each([true, false])('keeps create batch order for roots and appends siblings (ordered=%s)', ordered => {
  const s = migrateGoals([], 1);
  const [parentId] = applyGoalBatch(s, { ...cmd, ordered }, 10).goalIds;
  const request = { peerId: 'p', action: cmd.action, id: 'batch1', fingerprint: 'batch1',
    batch: [{ name: 'A' }, { name: 'B', parentId, baseRevision: 1 },
      { name: 'C' }, { name: 'D', parentId, baseRevision: 1 }] };
  const receipt = applyGoalBatch(s, request, 11);
  expect(applyGoalBatch(s, request, 12)).toEqual(receipt);
  expect(activeTasks(s).map(t => t.name)).toEqual(['A', 'C', '学习', '听力', 'B', 'D']);
});
it('appends a new assistant step after existing siblings and preserves order on update', () => {
  const s = migrateGoals([], 1);
  const [parentId] = applyGoalBatch(s, cmd, 10).goalIds;
  updateGoals(s, { type: 'add', id: 'other', name: '阅读' }, 11);
  applyGoalBatch(s, { ...cmd, id: 'abc2', fingerprint: 'fp2', parentId, baseRevision: 1,
    name: '预习', children: [] }, 12);
  expect(activeTasks(s).map(t => t.name)).toEqual(['阅读', '学习', '听力', '预习']);
  applyGoalBatch(s, { peerId: 'p', action: 'vigil_update_goal', id: 'abc3', fingerprint: 'fp3',
    goalId: parentId, baseRevision: 2, patch: { name: '深度学习' } }, 13);
  expect(activeTasks(s).map(t => t.name)).toEqual(['阅读', '深度学习', '听力', '预习']);
});
it('allows assistant updates to set and clear read-only goal expectations and rejects legacy groups', () => {
  const s = migrateGoals([], 1);
  const [goalId] = applyGoalBatch(s, cmd, 10).goalIds;
  const update = { action: 'vigil_update_goal', peerId: 'p', goalId };
  applyGoalBatch(s, { ...update, id: 'abc2', fingerprint: 'fp2', baseRevision: s.goals[0].revision,
    patch: { expectedApps: ['Code.exe'], expectedDomains: ['mooc.example'] } }, 11);
  expect(latest(s.goals[0]).items[0]).toMatchObject({ expectedApps: ['code'], expectedDomains: ['mooc.example'] });
  expect(latest(s.goals[0]).items[0]).not.toHaveProperty('expectedAppGroupId');
  expect(() => applyGoalBatch(s, { ...update, id: 'abc4', fingerprint: 'fp4',
    baseRevision: s.goals[0].revision, patch: { expectedAppGroupId: 'study' } }, 12)).toThrow('UNKNOWN_FIELD');
  applyGoalBatch(s, { ...update, id: 'abc3', fingerprint: 'fp3', baseRevision: s.goals[0].revision,
    patch: { expectedApps: [], expectedDomains: [] } }, 12);
  expect(latest(s.goals[0]).items[0]).not.toHaveProperty('expectedApps');
  expect(latest(s.goals[0]).items[0]).not.toHaveProperty('expectedDomains');
});
it.each(['2026-12-27', null])('honors explicit plannedDay %s when clearing an old time', plannedDay => {
  const s=migrateGoals([],1);
  const [goalId]=applyGoalBatch(s,{...cmd,start:'2026-12-26T14:00',end:'2026-12-26T15:00'},1).goalIds;
  applyGoalBatch(s,{peerId:'p',id:'abc2',fingerprint:'fp2',action:'vigil_update_goal',
    goalId,baseRevision:1,patch:{start:null,end:null,plannedDay}},2);
  expect(activeTasks(s)[0].plannedDay).toBe(plannedDay??undefined);
});
it('validates local schedules, partial patches, explicit series and progress',()=>{
  const s=migrateGoals([],1);
  const now=+new Date('2026-12-26T10:00');
  const schedule={...cmd,start:'2026-12-26T14:00',end:'2026-12-26T15:00',repeat:'daily',remind:[15],children:[]};
  expect(()=>applyGoalBatch(s,{...schedule,end:'2026-12-27T02:00'},now)).toThrow();
  const [goalId]=applyGoalBatch(s,schedule,now).goalIds;
  const q={action:'vigil_list_goals',goalId};
  const access={peerId:'p',scope:'all' as const};
  const page=readGoalPage(s,q,access,now);
  expect(page.items[0]).toMatchObject({start:schedule.start,end:schedule.end,remind:[15]});
  const edit={action:'vigil_update_goal',peerId:'p',id:'abc2',fingerprint:'fp2',goalId,
    baseRevision:page.items[0].revision,patch:{start:'2026-12-26T14:15',note:'review'}};
  expect(()=>applyGoalBatch(s,edit,now)).toThrow('SERIES_REQUIRED');
  applyGoalBatch(s,{...edit,series:true},now);
  const updated=readGoalPage(s,q,access,now).items[0];
  expect(updated).toMatchObject({start:edit.patch.start,end:schedule.end,notes:[expect.objectContaining({text:'review'})]});
  expect(()=>applyGoalBatch(s,{...edit,id:'abc3',patch:{done:true}},now)).toThrow('REVISION_CONFLICT');
});
it('rejects excess depth, invalid keys, excessive batches and cycles',()=>{
  const s=migrateGoals([],1);
  let nested:Record<string,unknown>={name:'x'};
  for(let n=0;n<32;n++)nested={name:'x',children:[nested]};
  expect(()=>applyGoalBatch(s,{...cmd,...nested},1)).toThrow('CAPACITY_EXCEEDED');
  expect(()=>applyGoalBatch(s,{...cmd,ownerId:'other'},1)).toThrow('UNKNOWN_FIELD');
  expect(()=>applyGoalBatch(s,{peerId:'p',action:cmd.action,id:'abc1',fingerprint:'fp',batch:Array(301).fill({name:'x'})},1)).toThrow('INVALID_BATCH');
  expect(s.goals).toHaveLength(0);
  applyGoalBatch(s,cmd,1);
  const [root,child]=activeTasks(s);
  expect(()=>applyGoalBatch(s,{action:'vigil_move_goal',peerId:'p',id:'abc2',fingerprint:'fp2',goalId:root.id,
    targetId:child.id,place:'inside',baseRevision:1},1)).toThrow();
  expect(activeTasks(s)).toEqual([root,child]);
});
it('creates once, annotates history, and rejects collisions and partial batches',()=>{
  const s = migrateGoals([],1);
  const saved=applyGoalBatch(s,cmd,2);
  const root=s.goals[0];
  expect(latest(root).unread).toBe(true);
  expect(activeTasks(s)).toHaveLength(2);
  expect(applyGoalBatch(s,cmd,3)).toEqual(saved);
  expect(()=>applyGoalBatch(s,{...cmd,fingerprint:'other'},4)).toThrow();
  const edit={goalId:root.id,baseRevision:1,patch:{note:'x'}};
  expect(()=>applyGoalBatch(s,{peerId:'p',id:'abc2',fingerprint:'f2',action:'vigil_update_goal',
    batch:[edit,{...edit,goalId:'missing'}]},5)).toThrow();
  expect(activeTasks(s)[0].note).toBeUndefined();
});
it('edits manual goals, checks both roots and can restore a deleted subtree',()=>{
  const s=migrateGoals([],1);
  for(const id of ['a','b']) updateGoals(s,{type:'add',id,name:id},1);
  const move={peerId:'p',id:'abc1',fingerprint:'f1',action:'vigil_move_goal',goalId:'a',targetId:'b',place:'inside',baseRevision:1};
  expect(()=>applyGoalBatch(s,move,2)).toThrow();
  applyGoalBatch(s,{...move,targetRevision:1},2);
  expect(activeTasks(s)[1].parentId).toBe('b');
  const input={peerId:'p',id:'abc2',fingerprint:'f2',action:'vigil_delete_goal',goalId:'b',baseRevision:2};
  applyGoalBatch(s,input,3);
  expect(activeTasks(s)).toHaveLength(0);
  applyGoalBatch(s,{...input,id:'abc3',fingerprint:'f3',action:'vigil_restore_goal',baseRevision:3},4);
  expect(activeTasks(s)).toHaveLength(2);
});
it('schedules tomorrow, reads it back and checks dates on partial updates',()=>{
  const now=+new Date('2026-12-26T22:00'), s=migrateGoals([],now);
  const plannedDay='2026-12-27', start=plannedDay+'T09:00', end=plannedDay+'T10:00';
  const [goalId]=applyGoalBatch(s,{...cmd,children:[],plannedDay,start,end},now).goalIds;
  const query={action:'vigil_list_goals',from:plannedDay,to:plannedDay};
  const read=()=>readGoalPage(s,query,{peerId:'p',scope:'all'},now).items[0];
  expect(read()).toMatchObject({start,end});
  expect(activeTasks(s)[0].plannedDay).toBeUndefined();
  const edit={action:'vigil_update_goal',peerId:'p',id:'edit1',fingerprint:'fp2',goalId,baseRevision:1};
  expect(()=>applyGoalBatch(s,{...edit,patch:{plannedDay:'2026-12-28'}},now)).toThrow('PLANNED_DAY_CONFLICT');
  applyGoalBatch(s,{...edit,id:'edit2',fingerprint:'fp3',patch:{plannedDay,end:plannedDay+'T11:00'}},now);
  expect(read()).toMatchObject({start,end:plannedDay+'T11:00'});
});
it.each([['2026-12-32','INVALID_PLANNED_DAY'],['2026-12-28','PLANNED_DAY_CONFLICT']])('rejects a bad child date %s atomically',(plannedDay,code)=>{
  const s=migrateGoals([],1);
  const child={name:'child',plannedDay,start:'2026-12-27T09:00',end:'2026-12-27T10:00'};
  const batch=[{name:'first'},{name:'second',children:[child]}];
  expect(()=>applyGoalBatch(s,{peerId:'p',action:cmd.action,id:'batch1',fingerprint:'fp',batch},1)).toThrow(code);
  expect(s.goals).toHaveLength(0);
});

it('validates a whole day on a private draft and reports the conflicting root',()=>{
  const s=migrateGoals([],1);
  const initial=structuredClone(s);
  const row={name:'学习',plannedDay:'2026-12-28',start:'2026-12-28T09:00',end:'2026-12-28T10:00'};
  const req={peerId:'p',action:cmd.action,id:'dry1',fingerprint:'check',batch:[row,{name:'复习'}]};
  expect(applyGoalBatch(s,{...req,dryRun:true},2)).toEqual({dryRun:true,validated:2,goalIds:[]});
  expect(s).toEqual(initial);
  for(const dryRun of [true,false]){
    expect(()=>applyGoalBatch(s,{...req,dryRun,batch:[row,{...row,plannedDay:'2026-12-29'}]},2))
      .toThrow('PLANNED_DAY_CONFLICT');
    expect(s).toEqual(initial);
  }
  expect(()=>applyGoalBatch(s,{...cmd,start:row.start},2)).toThrow('END_REQUIRED');
  const [goalId]=applyGoalBatch(s,req,2).goalIds;
  expect(activeTasks(s)[0].plannedDay).toBeUndefined();
  expect(()=>applyGoalBatch(s,{...cmd,parentId:goalId,baseRevision:99},3))
    .toThrow(expect.objectContaining({message:'REVISION_CONFLICT',rootId:goalId,currentRevision:1}));
});

it('supports unified timeline notes, edit/delete note ops, real actor attribution, attachment summaries and offline conflict preservation',()=>{
  const now=Date.UTC(2026,11,29,1,0);
  const s=migrateGoals([],now);
  const [goalId]=applyGoalBatch(s,{
    peerId:'peer-alpha',actorName:'OpenClaw',action:'vigil_create_goal',id:'c-note-1',fingerprint:'fp-c1',
    name:'写论文',note:'已按早间计划建立',
  },now).goalIds;
  expect(s.goals[0].versions.at(-1)?.actor).toBe('OpenClaw');
  expect(s.goals[0].versions.at(-1)?.actorId).toBe('peer-alpha');
  expect(activeTasks(s)[0].collabNotes).toHaveLength(1);
  expect(activeTasks(s)[0].collabNotes?.[0]).toMatchObject({actor:'OpenClaw',actorId:'peer-alpha',text:'已按早间计划建立'});

  // update with note appends without clobbering existing timeline notes
  applyGoalBatch(s,{
    peerId:'peer-alpha',actorName:'OpenClaw',action:'vigil_update_goal',id:'c-upd',fingerprint:'fp-upd',
    goalId,baseRevision:1,patch:{ordered:true},note:'同步参考文献进展',
  },now+20);
  expect(activeTasks(s)[0].collabNotes).toHaveLength(2);

  // local editCollabNote & deleteCollabNote work cleanly on individual timeline entries
  const firstNoteId = activeTasks(s)[0].collabNotes![0].id;
  updateGoals(s,{type:'tree',op:'editCollabNote',id:goalId,noteId:firstNoteId,text:'已按早间计划建立（已核对）'},now+25);
  expect(activeTasks(s)[0].collabNotes?.[0].text).toBe('已按早间计划建立（已核对）');
  const secondNoteId = activeTasks(s)[0].collabNotes![1].id;
  updateGoals(s,{type:'tree',op:'deleteCollabNote',id:goalId,noteId:secondNoteId},now+26);
  expect(activeTasks(s)[0].collabNotes).toHaveLength(1);

  // vigil_update_goal with note only requires no baseRevision and works conflict-free
  applyGoalBatch(s,{
    peerId:'peer-beta',actorName:'学习搭子',action:'vigil_update_goal',id:'c-note-only',fingerprint:'fp-no',
    goalId,note:'下午 3 点提醒我看实验数据',
  },now+30);
  expect(activeTasks(s)[0].collabNotes).toHaveLength(2);
  expect(activeTasks(s)[0].collabNotes?.[1]).toMatchObject({actor:'学习搭子',actorId:'peer-beta',text:'下午 3 点提醒我看实验数据'});

  // Offline queued mutation with stale baseRevision does NOT overwrite, records offlineConflict & preserves note
  const conflictRes = applyGoalBatch(s,{
    peerId:'peer-alpha',actorName:'OpenClaw',action:'vigil_update_goal',id:'c-off-1',fingerprint:'fp-off1',
    goalId,baseRevision:1,patch:{name:'被离线覆盖的标题'},note:'离线期间的建议备注',
    offlineQueued:true,queuedAt:now+5,
  },now+40);
  expect(conflictRes).toMatchObject({conflict:true,error:'REVISION_CONFLICT',notePreserved:true});
  expect(activeTasks(s)[0].name).toBe('写论文');
  expect(activeTasks(s)[0].collabNotes?.at(-1)?.text).toBe('离线期间的建议备注');
  expect(s.offlineConflicts).toHaveLength(1);
  expect(s.offlineConflicts?.[0]).toMatchObject({goalId,actor:'OpenClaw',collabNote:'离线期间的建议备注'});

  // readGoalPage includes unified notes and root attachments when provided, and omits attachments when unauthorized
  const attMap = new Map([[goalId, [{id:'att1',name:'thesis.pdf',kind:'file' as const,revision:'r1'}]]]);
  const withAtt = readGoalPage(s,{action:'vigil_list_goals',id:'q1'},{peerId:'peer-alpha',scope:'all',attachmentsByRoot:attMap},now+50);
  expect(withAtt.items[0]).toMatchObject({
    goalId,
    attachments:[{id:'att1',name:'thesis.pdf',kind:'file',revision:'r1'}],
  });
  expect((withAtt.items[0].notes as unknown[]).length).toBe(3);
  expect(withAtt.items[0]).not.toHaveProperty('collabNotes');
  const withoutAtt = readGoalPage(s,{action:'vigil_list_goals',id:'q2'},{peerId:'peer-alpha',scope:'all'},now+50);
  expect(withoutAtt.items[0].attachments).toBeUndefined();

  // buildOfflineGoalSnapshot includes active goals + attachments + unified notes
  const snap = buildOfflineGoalSnapshot(s, attMap, now+50);
  expect(snap.items).toHaveLength(1);
  expect(snap.items[0]).toMatchObject({goalId,attachments:[{id:'att1',name:'thesis.pdf',kind:'file',revision:'r1'}]});
  expect((snap.items[0].notes as unknown[]).length).toBe(3);

  // Offline conflict receipt includes latestSnapshot reflecting preserved note without overwriting title
  expect(conflictRes).toMatchObject({
    latestSnapshot: expect.objectContaining({
      rootId: goalId,
      name: '写论文',
      done: false,
    }),
  });
});

it('attaches bounded latestSnapshot on REVISION_CONFLICT without overwriting the goal', () => {
  const s = migrateGoals([], 1);
  const created = applyGoalBatch(s, cmd, 10);
  const [rootId, childId] = ('createdIds' in created && created.createdIds) ? created.createdIds : [];
  expect(childId).toBeTruthy();
  applyGoalBatch(s, {
    peerId: 'p', action: 'vigil_update_goal', id: 'upd-ok', fingerprint: 'fp-ok',
    goalId: childId, baseRevision: 1, patch: { name: '精听练习', done: true },
  }, 11);

  let thrown: (Error & { currentRevision?: number; rootId?: string; latestSnapshot?: Record<string, unknown> }) | undefined;
  try {
    applyGoalBatch(s, {
      peerId: 'p', action: 'vigil_update_goal', id: 'upd-stale', fingerprint: 'fp-stale',
      goalId: childId, baseRevision: 1, patch: { name: '盲覆盖标题' },
    }, 12);
  } catch (err) {
    thrown = err as typeof thrown;
  }
  expect(thrown?.message).toBe('REVISION_CONFLICT');
  expect(thrown?.currentRevision).toBe(3);
  expect(thrown?.rootId).toBe(rootId);
  expect(thrown?.latestSnapshot).toMatchObject({
    rootId,
    revision: 3,
    name: '学习',
    childCount: 1,
    target: expect.objectContaining({
      goalId: childId,
      parentId: rootId,
      name: '精听练习',
      done: true,
    }),
  });
  // Verify the goal was NOT overwritten
  expect(activeTasks(s).find(t => t.id === childId)?.name).toBe('精听练习');
});

it('rejects assistant done toggles on task trees', () => {
  const s = migrateGoals([], 1);
  updateGoals(s, { type: 'add', id: 'task-root', name: '任务树', treeMode: 'task' }, 2);
  expect(() => applyGoalBatch(s, {
    peerId: 'p', action: 'vigil_update_goal', id: 'task-done', fingerprint: 'task-done',
    goalId: 'task-root', baseRevision: 1, patch: { done: true },
  }, 3)).toThrow(/任务树/);
  expect(latest(s.goals[0]).items[0].done).toBe(false);
});
