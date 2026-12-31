import { expect, it } from 'vitest';
import { migrateGoals, updateGoals } from './goals';
import { readGoalPage } from './assistantQuery';

const access = {peerId:'peer',scope:'all' as const};
const listing = {action:'vigil_list_goals'};

function setup() {
  const s = migrateGoals([],1);
  for(const id of ['a','b']) updateGoals(s,{type:'add',id,name:id},1);
  return s;
}

it('scopes paginated cursors to the same query, principal and revision',()=>{
  const s = setup();
  const first = readGoalPage(s,{...listing,limit:1},access);
  expect(first.items).toHaveLength(1);
  expect(first.cursor).toBeTruthy();
  const next = {...listing,limit:1,cursor:first.cursor};
  expect(readGoalPage(s,next,access).items[0]).toMatchObject({goalId:'a'});
  expect(()=>readGoalPage(s,next,{...access,peerId:'another'})).toThrow();
  expect(()=>readGoalPage(s,{...next,details:true},access)).toThrow();
  updateGoals(s,{type:'toggle',id:'a'},2);
  expect(()=>readGoalPage(s,next,access)).toThrow();
  expect(()=>readGoalPage(s,listing,{...access,scope:'off'})).toThrow();
});

it('preserves per-node credit, redacts hidden metadata, excludes free rounds and reports legacy unknown',()=>{
  const s = setup();
  const q = {action:'vigil_focus_history',goalId:'a'};
  s.rounds = [{at:1,name:'old',note:'hello',ids:['a'],seconds:44}];
  updateGoals(s,{type:'tree',op:'round',name:'private',ids:['a','b'],seconds:80,credits:new Map([['a',30],['b',60]])},2);
  updateGoals(s,{type:'tree',op:'round',name:'free',ids:[],seconds:55},3);
  expect(readGoalPage(s,q,access).items).toMatchObject([{seconds:80,credits:{a:30,b:60}},{credits:null}]);
  updateGoals(s,{type:'remove',id:'b'},4);
  const result=readGoalPage(s,q,access);
  expect(result.items[0]).toMatchObject({ids:['a'],credits:{a:30}});
  expect(JSON.stringify(result)).not.toContain('private');
  expect(result.items[0]).not.toHaveProperty('note');
});

it('returns notes without a details flag and excludes future goals by default',()=>{
  const s=setup();
  const task=s.goals[0].versions.at(-1)!.items[0];
  task.note='完整备注';
  expect(readGoalPage(s,listing,access).items[0]).toMatchObject({notes:[expect.objectContaining({actor:'我',text:'完整备注'})]});
  task.plannedDay='2099-01-01';
  expect(readGoalPage(s,listing,access).items).toHaveLength(1);
  expect(readGoalPage(s,{...listing,status:'active'},access).items).toHaveLength(2);
  expect(readGoalPage(s,{...listing,from:'2099-01-01'},access).items[0]).toMatchObject({notes:[expect.objectContaining({actor:'我',text:'完整备注'})]});
});

it('supports rootId, summary, and fields server-side filtering with strict validation', () => {
  const s = migrateGoals([], 1);
  updateGoals(s, { type: 'add', id: 'r1', name: '主线 A' }, 1);
  updateGoals(s, { type: 'add', id: 'c1', name: '子步骤 1' }, 2);
  updateGoals(s, { type: 'add', id: 'c2', name: '子步骤 2' }, 2);
  updateGoals(s, { type: 'tree', op: 'move', id: 'c1', target: 'r1', place: 'inside' }, 2);
  updateGoals(s, { type: 'tree', op: 'move', id: 'c2', target: 'r1', place: 'inside' }, 2);
  updateGoals(s, { type: 'toggle', id: 'c1' }, 3);
  updateGoals(s, { type: 'tree', op: 'collabNote', id: 'r1', text: '根备注', actor: '助手', actorId: 'peer' }, 4);
  updateGoals(s, { type: 'add', id: 'r2', name: '主线 B' }, 5);
  s.goals.find(g => g.id === 'r2')!.versions.at(-1)!.items[0].plannedDay = '2099-01-01';
  const attMap = new Map([['r1', [{ id: 'att1', name: 'doc.pdf', kind: 'file' as const, revision: 'v1' }]]]);
  const richAccess = { ...access, attachmentsByRoot: attMap };

  // summary=true returns only root summaries with child/done/note/attachment counts & page counts
  const sumPage = readGoalPage(s, { ...listing, status: 'active', summary: true }, richAccess);
  expect(sumPage).toMatchObject({
    summary: true,
    counts: { roots: 2, total: 4, today: 1, future: 1, backlog: 0 },
  });
  expect(sumPage.items).toHaveLength(2);
  const r1Sum = sumPage.items.find(i => i.rootId === 'r1')!;
  expect(r1Sum).toMatchObject({
    goalId: 'r1',
    rootId: 'r1',
    name: '主线 A',
    childCount: 2,
    doneChildCount: 1,
    noteCount: 1,
    attachmentCount: 1,
  });
  expect(r1Sum).not.toHaveProperty('notes');
  expect(r1Sum).not.toHaveProperty('attachments');

  // rootId filters strictly to that tree
  const treePage = readGoalPage(s, { ...listing, status: 'active', rootId: 'r1' }, richAccess);
  expect(treePage.items.map(i => i.goalId)).toEqual(['r1', 'c1', 'c2']);

  // fields projects only requested keys
  const slimTree = readGoalPage(s, { ...listing, status: 'active', rootId: 'r1', fields: ['goalId', 'parentId', 'rootId', 'name', 'done'] }, richAccess);
  expect(slimTree.items[0]).toEqual({ goalId: 'r1', rootId: 'r1', name: '主线 A', done: false });
  expect(slimTree.items[1]).toEqual({ goalId: 'c1', parentId: 'r1', rootId: 'r1', name: '子步骤 1', done: true });

  // Negative validation cases
  expect(() => readGoalPage(s, { ...listing, summary: 'yes' }, richAccess)).toThrow('INVALID_QUERY');
  expect(() => readGoalPage(s, { ...listing, fields: [] }, richAccess)).toThrow('INVALID_QUERY');
  expect(() => readGoalPage(s, { ...listing, fields: ['nonexistent'] }, richAccess)).toThrow('INVALID_QUERY');
  expect(() => readGoalPage(s, { action: 'vigil_focus_history', rootId: 'r1' }, richAccess)).toThrow('UNKNOWN_FIELD');
});

it('reuses retained versions for history and scopes recent changes by time and author',()=>{
  const state=setup();
  const g=state.goals.find(g=>g.id==='a')!;
  const task=g.versions[0].items[0];
  const now=100000000;
  const recent={...listing,summary:true,recentSince:0};
  expect(readGoalPage(state,recent,access,now)).toMatchObject({changes:[]});
  g.versions.push({actor:'我',at:now-10,label:'改名',items:[{...task,name:'数电'}]});
  g.versions.push({actor:'我',at:now-9,label:'写备注',items:[{...task,name:'数电',note:'还有一大半'}]});
  const page=readGoalPage(state,recent,access,now);
  expect(page).toMatchObject({changes:[expect.stringContaining('数电')],seenThrough:now});
  expect(JSON.stringify(page)).toContain('还有一大半');
  expect(readGoalPage(state,{...recent,recentSince:now},access,now)).toMatchObject({changes:[]});
  g.versions.at(-1)!.actorId='peer';
  expect(JSON.stringify(readGoalPage(state,recent,access,now))).not.toContain('还有一大半');
  const query={...listing,history:true,rootId:g.id,limit:1};
  const first=readGoalPage(state,query,access,now);
  expect(first.cursor).toBeTruthy();
  expect(readGoalPage(state,{...query,cursor:first.cursor},access,now).items[0].change).toContain('改名');
  expect(()=>readGoalPage(state,{...query,summary:true},access)).toThrow('INVALID_QUERY');
  expect(()=>readGoalPage(state,query,{...access,scope:'off'})).toThrow('ACCESS_DENIED');
  expect(()=>readGoalPage(state,{...query,rootId:'missing'},access)).toThrow('NOT_FOUND');
});

it('continues a large same-time change group without consuming unseen entries',()=>{
  const attachmentChanges=Array.from({length:80},(_,i)=>({text:i+'-'+ '文'.repeat(300),at:100}));
  const state=migrateGoals([],1);
  const query={...listing,summary:true,recentSince:0};
  const first=readGoalPage(state,query,{...access,attachmentChanges},101);
  if(!('changes' in first)) throw Error('missing digest');
  expect(first.moreChanges).toBe(true);
  const second=readGoalPage(state,{...query,recentSince:first.seenThrough,recentOffset:first.seenOffset},{...access,attachmentChanges},102);
  if(!('changes' in second)) throw Error('missing continuation');
  expect(new Set([...first.changes!,...second.changes!]).size).toBe(80);
});

it('keeps independent child notes and ignores old changes, expired attachment metadata and own writes',()=>{
  const state=setup();
  const g=state.goals[0];
  const t=g.versions[0].items[0];
  const now=90000000;
  const child={...t,id:'child',parentId:t.id,name:'数电',collabNotes:[
    {id:'1',at:now-3,actor:'我',text:'第一条'},
    {id:'2',at:now-2,actor:'我',text:'第二条'}]};
  g.versions.push({at:now-1,label:'拆解',actor:'我',items:[t,child]});
  const attachmentChanges=[{at:now-86400000,text:'过期'},{at:now-1,text:'自己写的',actorId:'peer'},{at:now,text:'习题.pdf'}];
  const page=readGoalPage(state,{...listing,summary:true,recentSince:0},{...access,attachmentChanges},now);
  if(!('changes' in page)) throw Error('missing changes');
  const text=page.changes!.join(' ');
  expect(text).toContain(t.name+' / 数电');
  for(const word of ['第一条','第二条','习题.pdf']) expect(text).toContain(word);
  for(const word of ['过期','自己写的']) expect(text).not.toContain(word);
});

it('keeps changes after the snapshot unread while attachment IPC runs',()=>{
  const state=migrateGoals([],1);
  const query={...listing,summary:true,recentSince:0};
  const withFiles={...access,attachmentChanges:[{at:99,text:'before'},{at:101,text:'during'}]};
  const first=readGoalPage(state,query,withFiles,100);
  if(!('changes' in first)) throw Error('missing digest');
  expect(first.seenThrough).toBe(100);
  expect(first.changes).toEqual([expect.stringContaining('before')]);
  expect(readGoalPage(state,{...query,recentSince:first.seenThrough},withFiles,102))
    .toMatchObject({changes:[expect.stringContaining('during')]});
});
