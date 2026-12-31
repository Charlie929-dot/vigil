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
