import { it, expect } from 'vitest';
import { Readable } from 'node:stream';
import { syncGoalVersions, readGoals, submitGoal, readCompanionBody } from './goal-inbox.mjs';

it('rejects malformed companion JSON with a clear 400 error', async () => {
  await expect(readCompanionBody(Readable.from([Buffer.from('{bad')]))).rejects.toMatchObject({
    statusCode: 400,
    message: '请求 JSON 无法解析',
  });
});

it('validates the entire suggestion before queuing any goals', () => {
  const store = {state:{}, save() {}};
  const peer = {id:'peer'};
  const submit = items => submitGoal(store,peer,{action:'add_goal',id:'plan',items});
  for (const bad of [
    {done:true}, {ownerId:'peer'}, {repeat:'daily'}, {start:'2027-02-29T10:00'},
    {start:'2027-01-01T10:00',end:'2027-01-01T09:00'}, {start:'2027-01-01T10:00',remind:-1},
    {children:Array(300).fill('a')}, {name:'a'.repeat(501)},
  ]) expect(()=>submit(['ok',{name:'bad',...bad}])).toThrow();
  expect(store.state.goalInbox).toBeUndefined();
  const items = [{name:'a'.repeat(500),ordered:true,children:['x'],note:'hello'}];
  const receipt = submit(items);
  expect(submit(items)).toEqual(receipt);
  expect(()=>submit([{...items[0],note:'changed'}])).toThrow('编号');
  expect(store.state.goalInbox.events).toHaveLength(1);
});

it('rolls back every root and receipt if the batch cannot persist', () => {
  const store = {state:{}, save(){throw Error('disk')}};
  const peer = {id:'peer'};
  expect(()=>submitGoal(store,peer,{action:'add_goal',id:'test',items:['a','b']})).toThrow('disk');
  expect(store.state.goalInbox).toMatchObject({seq:0,events:[]});
  expect(peer.goalIds).toEqual({});
  expect(peer.goalReceipts).toEqual({});
});

it('keeps a delivery page bounded even for many large trees', () => {
  const store = {state:{}, save() {}};
  const peer = {id:'peer'};
  for (const id of ['one1','two2'])
    submitGoal(store,peer,{action:'add_goal',id,items:[{name:id,children:Array(299).fill('a')}]});
  expect(readGoals(store).events).toHaveLength(1);
  expect(store.state.goalInbox.events).toHaveLength(2);
});

it('only exposes owned version metadata and deduplicates scheduled updates', () => {
  const store = {state:{}, save(){}};
  const peer = {id:'p'};
  const send = input => submitGoal(store,peer,input);
  const {goalIds:[goalId]} = send({action:'add_goal', id:'todo', items:[{name:'目标',timeExpected:true}]});
  expect(readGoals(store).events[0].rows[0].missingTime).toBe(true);
  const query = {action:'goal_status'};
  syncGoalVersions(store,[{goalId,revision:3,missingTime:true}]);
  expect(send(query).requests).toEqual([{goalId,revision:3}]);
  expect(submitGoal(store,{id:'q'},query).requests).toEqual([]);
  expect(()=>submitGoal(store,{id:'q'},{...query,goalId})).toThrow('自己');
  const change = {action:'schedule_goal',id:'plan',goalId,start:'2027-01-01T12:00',end:'2027-01-01T12:30'};
  expect(()=>send(change)).toThrow('baseRevision');
  expect(()=>send({...change,baseRevision:2})).toThrow('版本');
  const result = send({...change,baseRevision:3});
  syncGoalVersions(store,[{goalId,revision:4,missingTime:false}]);
  expect(send({...change,baseRevision:3})).toEqual(result);
  expect(send(query).requests).toEqual([]);
  expect(readGoals(store).events).toHaveLength(2);
});

it('lists only the caller own goal structure and pending operations', () => {
  const store = {state:{}, save(){}};
  const peer = {id:'p'};
  const other = {id:'q'};
  const add = submitGoal(store, peer, {action:'add_goal', id:'feedback', name:'反馈块'});
  expect(submitGoal(store, peer, {action:'list_goals'})).toEqual({
    synced: false, goals: [],
    pending: [{requestId:'feedback', action:'add_goal', goalId:add.goalId, name:'反馈块'}],
  });
  syncGoalVersions(store, [
    {goalId:add.goalId, rootId:add.goalId, revision:2, missingTime:false, name:'反馈块'},
    {goalId:add.goalId + ':1', rootId:add.goalId, revision:2, missingTime:false, name:'看不到列表', parentId:add.goalId},
    {goalId:add.goalId + ':2', rootId:add.goalId, revision:2, missingTime:false, name:'其他助手的条目',
      parentId:add.goalId, owner:'q'},
    {goalId:'b0000000-0000-0000-0000-000000000000', rootId:'b0000000-0000-0000-0000-000000000000',
      revision:1, missingTime:false, name:'用户自己的目标'},
  ]);
  expect(submitGoal(store, peer, {action:'list_goals'})).toMatchObject({
    synced: true,
    goals: [{
      goalId: add.goalId, name: '反馈块', revision: 2,
      items: [{id:add.goalId, name:'反馈块'}, {id:add.goalId + ':1', name:'看不到列表', parentId:add.goalId}],
    }],
  });
  expect(submitGoal(store, other, {action:'list_goals'}).goals).toEqual([]);
});

it('appends, renames, moves and deletes only owned entries with revisions', () => {
  const store = {state:{}, save(){}};
  const peer = {id:'p'};
  const send = input => submitGoal(store, peer, input);
  const one = send({action:'add_goal', id:'one1', name:'反馈块'}).goalId;
  const two = send({action:'add_goal', id:'two2', name:'已确认'}).goalId;
  syncGoalVersions(store, [
    {goalId:one, rootId:one, revision:1, missingTime:false, name:'反馈块'},
    {goalId:two, rootId:two, revision:1, missingTime:false, name:'已确认'},
  ]);
  const append = {action:'append_goal', id:'app1', goalId:one, baseRevision:1, name:'看不到列表'};
  const receipt = send(append);
  expect(receipt).toMatchObject({status:'accepted', id:'app1', goalId:one, itemIds:[expect.any(String)]});
  expect(receipt.itemIds[0]).toContain(one + ':');
  expect(send(append)).toEqual(receipt);
  expect(() => send({...append, id:'app2', baseRevision:2})).toThrow('版本');
  expect(() => send({...append, id:'app3', goalId:receipt.itemIds[0]})).toThrow('顶层');
  expect(send({action:'rename_goal', id:'ren1', goalId:receipt.itemIds[0], baseRevision:1, name:'仍看不到列表'}))
    .toEqual({status:'accepted', id:'ren1', goalId:receipt.itemIds[0]});
  expect(() => send({action:'move_goal', id:'mov1', goalId:receipt.itemIds[0], baseRevision:1, targetGoalId:two}))
    .toThrow('targetRevision');
  expect(send({action:'move_goal', id:'mov2', goalId:receipt.itemIds[0], baseRevision:1, targetGoalId:two, targetRevision:1}))
    .toEqual({status:'accepted', id:'mov2', goalId:receipt.itemIds[0], targetGoalId:two});
  const remove = {action:'delete_goal', id:'del1', goalId:one, baseRevision:1};
  expect(send(remove)).toEqual({status:'accepted', id:'del1', goalId:one});
  expect(send({...remove, extra:'ignored'})).toEqual({status:'accepted', id:'del1', goalId:one});
  expect(() => submitGoal(store, {id:'other'}, remove)).toThrow('自己创建');
  expect(store.state.goalInbox.events.map(event => event.action)).toEqual([
    'add_goal', 'add_goal', 'append_goal', 'rename_goal', 'move_goal', 'delete_goal',
  ]);
});
