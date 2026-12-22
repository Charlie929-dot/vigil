import { it, expect } from 'vitest';
import { syncGoalVersions, readGoals, submitGoal } from './goal-inbox.mjs';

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
