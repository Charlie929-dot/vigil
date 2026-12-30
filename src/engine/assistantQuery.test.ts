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
