import { Readable } from 'node:stream';
import { it, expect, vi } from 'vitest';
import { syncGoalVersions, readGoals, submitGoal, readCompanionBody } from './goal-inbox.mjs';
import { legacyExpectedAppGroupIdRequested } from './goal-expectation.js';
import { validateAction } from './assistant-dispatch.mjs';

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
    expectationsComplete: true,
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

const policyStore = () => ({
  state: { policy: { appGroups: [{ id: 'study', label: '学习工具', apps: ['code'] }] } },
  save() {},
});

function ownedStore() {
  const store = policyStore();
  const peer = { id: 'p' };
  const { goalId } = submitGoal(store, peer, { action: 'add_goal', id: 'base', name: '根' });
  return { store, peer, goalId };
}

it('rejects legacy expectedAppGroupId anywhere in a goal write request', () => {
  expect(legacyExpectedAppGroupIdRequested({ action: 'vigil_update_goal', patch: { expectedAppGroupId: 'study' } })).toBe(true);
  expect(legacyExpectedAppGroupIdRequested({ action: 'vigil_create_goal', batch: [{ name: 'a', children: [{ name: 'b', expectedAppGroupId: 'x' }] }] })).toBe(true);
  expect(legacyExpectedAppGroupIdRequested({ action: 'vigil_update_goal', batch: [{ goalId: 'g', patch: { expectedAppGroupId: null } }] })).toBe(true);
  expect(legacyExpectedAppGroupIdRequested({ action: 'vigil_update_goal', patch: { expectedApps: ['code'], expectedDomains: ['mooc.example'] } })).toBe(false);
  expect(legacyExpectedAppGroupIdRequested({ action: 'vigil_create_goal', name: 'a', children: [{ name: 'b', expectedApps: ['code'] }] })).toBe(false);
  expect(legacyExpectedAppGroupIdRequested(null)).toBe(false);
  const inherited = Object.assign(Object.create({ expectedAppGroupId: 'study' }), { action: 'vigil_update_goal' });
  expect(legacyExpectedAppGroupIdRequested(inherited)).toBe(false);
});

it('queues, projects and lists normalized goal expectations for assistant goals', () => {
  const store = policyStore();
  const peer = { id: 'p' };
  const settled = submitGoal(store, peer, {
    action: 'add_goal', id: 'plan1', items: [
      { name: '复习', expectedApps: ['Code.exe', 'code'], expectedDomains: ['https://www.MOOC.example/a', 'docs.example', 'docs.example'],
        children: [
          { name: '子项', expectedDomains: ['b.example', 'a.example'] },
          { name: '普通' },
        ] },
    ],
  });
  expect(settled.goalIds).toHaveLength(1);
  const goalId = settled.goalIds[0];
  const event = store.state.goalInbox.events[0];
  expect(event.rows).toHaveLength(3);
  expect(event.rows[0]).toMatchObject({
    name: '复习', expectedApps: ['code'], expectedDomains: ['docs.example', 'mooc.example'],
  });
  expect(event.rows[0]).not.toHaveProperty('expectedAppGroupId');
  expect(event.rows[1]).toMatchObject({ name: '子项', parent: 0, expectedDomains: ['a.example', 'b.example'] });
  expect('expectedAppGroupId' in event.rows[1]).toBe(false);
  expect('expectedAppGroupId' in event.rows[2]).toBe(false);
  expect('expectedDomains' in event.rows[2]).toBe(false);

  const pendingList = submitGoal(store, peer, { action: 'list_goals' });
  expect(pendingList).toMatchObject({
    synced: false,
    expectationsComplete: true,
  });
  expect(pendingList).not.toHaveProperty('expectedAppGroups');
  expect(pendingList.pending).toEqual([{
    requestId: 'plan1', action: 'add_goal', goalId, name: '复习',
    itemExpectations: [
      { index: 0, expectedApps: ['code'], expectedDomains: ['docs.example', 'mooc.example'] },
      { index: 1, expectedDomains: ['a.example', 'b.example'] },
    ],
  }]);

  syncGoalVersions(store, [
    { goalId, rootId: goalId, revision: 1, missingTime: false, name: '复习', owner: 'p',
      expectedApps: ['code'], expectedDomains: ['mooc.example'] },
    { goalId: goalId + ':1', rootId: goalId, revision: 1, missingTime: false, name: '子项', parentId: goalId, owner: 'p',
      expectedDomains: ['a.example'] },
  ]);
  const listed = submitGoal(store, peer, { action: 'list_goals' });
  expect(listed).toMatchObject({
    synced: true,
    expectationsComplete: true,
    goals: [{
      goalId, name: '复习', revision: 1,
      items: [
        { id: goalId, name: '复习', expectedApps: ['code'], expectedDomains: ['mooc.example'] },
        { id: goalId + ':1', name: '子项', parentId: goalId, expectedDomains: ['a.example'] },
      ],
    }],
  });
  expect(listed).not.toHaveProperty('expectedAppGroups');
  expect(listed.goals[0]).not.toHaveProperty('expectedAppGroupId');
  expect(listed.goals[0]).not.toHaveProperty('expectedDomains');
  expect(listed.goals[0].items[0]).not.toHaveProperty('expectedAppGroupId');
  expect(listed.goals[0].items[1]).not.toHaveProperty('expectedAppGroupId');

  expect(submitGoal(store, peer, { action: 'goal_status', goalId })).toEqual({
    goalId, synced: true, revision: 1, missingTime: false,
    expectedApps: ['code'], expectedDomains: ['mooc.example'],
  });
});

it('ignores legacy expectedAppGroupId in synced versions while keeping expected apps and domains', () => {
  const store = policyStore();
  const peer = { id: 'p' };
  expect(submitGoal(store, peer, { action: 'add_goal', id: 'sync1', name: '复习' })).toMatchObject({ status: 'accepted' });
  const legacyGoal = 'b0000000-0000-0000-0000-000000000000';
  const row = { goalId: legacyGoal, rootId: legacyGoal, revision: 1, missingTime: false, name: '复习', owner: 'p',
    expectedAppGroupId: 'study', expectedApps: ['Code.exe'], expectedDomains: ['https://www.Docs.example/x'] };
  syncGoalVersions(store, [row]);
  const listed = submitGoal(store, peer, { action: 'list_goals' });
  expect(listed).not.toHaveProperty('expectedAppGroups');
  expect(listed.goals[0].items[0]).toEqual({
    id: legacyGoal, name: '复习', expectedApps: ['code'], expectedDomains: ['docs.example'],
  });
  expect(submitGoal(store, peer, { action: 'goal_status', goalId: legacyGoal })).toEqual({
    goalId: legacyGoal, synced: true, revision: 1, missingTime: false,
    expectedApps: ['code'], expectedDomains: ['docs.example'],
  });
});

it('validates expectation fields for add and append and rejects batches atomically', () => {
  const { store, peer, goalId } = ownedStore();
  const eventsBefore = store.state.goalInbox.events.length;
  const receiptsBefore = JSON.stringify(peer.goalReceipts);
  const bad = [
    { expectedApps: ['chrome.exe'] },
    { expectedApps: ['explorer.exe'] },
    { expectedApps: ['a/b'] },
    { expectedApps: Array(17).fill('code') },
    { expectedAppGroupId: 'study' },
    { expectedDomains: ['not a domain'] },
    { expectedDomains: ['ftp://mooc.example'] },
    { expectedDomains: 'mooc.example' },
    { expectedDomains: Array.from({ length: 17 }, (_, i) => `s${i}.example`) },
    { expectedDomains: [5] },
  ];
  for (const fields of bad) {
    expect(() => submitGoal(store, peer, {
      action: 'add_goal', id: 'bad01', items: [{ name: '正常' }, { name: '坏', ...fields }],
    })).toThrow();
    expect(() => submitGoal(store, peer, {
      action: 'append_goal', id: 'bad02', goalId, baseRevision: 1, items: [{ name: '坏', ...fields }],
    })).toThrow();
  }
  expect(store.state.goalInbox.events).toHaveLength(eventsBefore);
  expect(JSON.stringify(peer.goalReceipts)).toBe(receiptsBefore);

  const appended = submitGoal(store, peer, {
    action: 'append_goal', id: 'good1', goalId, baseRevision: 1,
    items: [
      { name: '追加', expectedApps: ['Code.exe'], expectedDomains: ['https://www.Docs.example/x'],
        children: [{ name: '细项', expectedDomains: ['a.example'] }] },
    ],
  });
  expect(appended.itemIds).toHaveLength(2);
  const event = store.state.goalInbox.events.at(-1);
  expect(event.rows[0]).toMatchObject({ name: '追加', expectedApps: ['code'], expectedDomains: ['docs.example'] });
  expect(event.rows[1]).toMatchObject({ name: '细项', expectedDomains: ['a.example'] });
  expect(submitGoal(store, peer, { action: 'list_goals' }).pending.at(-1)).toEqual({
    requestId: 'good1', action: 'append_goal', goalId, name: '追加',
    itemExpectations: [
      { index: 0, expectedApps: ['code'], expectedDomains: ['docs.example'] },
      { index: 1, expectedDomains: ['a.example'] },
    ],
  });
});

it('sets goal expectations only for the owning peer with a fresh projection and revision', () => {
  const store = policyStore();
  const peer = { id: 'p' };
  const other = { id: 'q' };
  const { goalId } = submitGoal(store, peer, { action: 'add_goal', id: 'base', name: '复习' });
  syncGoalVersions(store, [
    { goalId, rootId: goalId, revision: 1, missingTime: false, name: '复习', owner: 'p' },
    { goalId: goalId + ':1', rootId: goalId, revision: 1, missingTime: false, name: '子项目', parentId: goalId, owner: 'p' },
  ]);
  const set = {
    action: 'set_goal_expectation', id: 'exp01', goalId, baseRevision: 1,
    expectedApps: ['Code.exe'], expectedDomains: ['https://www.MOOC.example/a'],
  };
  const receipt = submitGoal(store, peer, set);
  expect(receipt).toEqual({ status: 'accepted', id: 'exp01', goalId });
  const eventsAfterSet = store.state.goalInbox.events.length;
  expect(store.state.goalInbox.events.at(-1)).toMatchObject({
    action: 'set_goal_expectation', goalId, name: '', baseRevision: 1,
    expectedApps: ['code'], expectedDomains: ['mooc.example'],
  });
  expect(store.state.goalInbox.events.at(-1)).not.toHaveProperty('expectedAppGroupId');
  expect(submitGoal(store, peer, set)).toEqual(receipt);
  expect(store.state.goalInbox.events).toHaveLength(eventsAfterSet);
  expect(() => submitGoal(store, peer, { ...set, expectedDomains: ['docs.example'] })).toThrow('编号');
  expect(() => submitGoal(store, peer, { ...set, id: 'exp02', baseRevision: 2 })).toThrow('版本');
  expect(() => submitGoal(store, other, { ...set, id: 'exp03' })).toThrow('自己');
  expect(() => submitGoal(store, peer, { ...set, id: 'exp04', goalId: goalId + ':abcdef', baseRevision: 1 })).toThrow();
  expect(() => submitGoal(store, peer, {
    ...set, id: 'exp05', goalId: 'b0000000-0000-0000-0000-000000000000', baseRevision: 1,
  })).toThrow('自己');

  for (const fields of [
    { expectedApps: ['chrome.exe'] },
    { expectedApps: Array(17).fill('code') },
    { expectedDomains: ['not a domain'] },
    { expectedDomains: Array.from({ length: 17 }, (_, i) => `s${i}.example`) },
  ]) {
    expect(() => submitGoal(store, peer, { ...set, id: 'bad99', ...fields })).toThrow();
  }
  expect(store.state.goalInbox.events).toHaveLength(eventsAfterSet);
  expect(submitGoal(store, peer, { action: 'list_goals' }).pending).toContainEqual({
    requestId: 'exp01', action: 'set_goal_expectation', goalId,
    expectedApps: ['code'], expectedDomains: ['mooc.example'],
  });

  syncGoalVersions(store, [{
    goalId, rootId: goalId, revision: 2, missingTime: false, name: '复习', owner: 'p',
    expectedApps: ['code'], expectedDomains: ['mooc.example'],
  }]);
  expect(submitGoal(store, peer, { action: 'list_goals' }).goals[0].items[0]).toEqual({
    id: goalId, name: '复习', expectedApps: ['code'], expectedDomains: ['mooc.example'],
  });
  expect(submitGoal(store, peer, { action: 'goal_status', goalId })).toEqual({
    goalId, synced: true, revision: 2, missingTime: false,
    expectedApps: ['code'], expectedDomains: ['mooc.example'],
  });

  const replace = {
    action: 'set_goal_expectation', id: 'exp10', goalId, baseRevision: 2, expectedDomains: ['docs.example'],
  };
  expect(submitGoal(store, peer, replace)).toEqual({ status: 'accepted', id: 'exp10', goalId });
  expect(store.state.goalInbox.events.at(-1)).toMatchObject({ expectedDomains: ['docs.example'] });
  expect('expectedAppGroupId' in store.state.goalInbox.events.at(-1)).toBe(false);

  syncGoalVersions(store, [{
    goalId, rootId: goalId, revision: 3, missingTime: false, name: '复习', owner: 'p',
    expectedAppGroupId: 'study', expectedDomains: ['docs.example'],
  }]);
  expect(submitGoal(store, peer, {
    action: 'set_goal_expectation', id: 'exp11', goalId, baseRevision: 3,
    expectedApps: [], expectedDomains: [],
  })).toEqual({ status: 'accepted', id: 'exp11', goalId });
  const cleared = store.state.goalInbox.events.at(-1);
  expect(cleared).toMatchObject({ action: 'set_goal_expectation', goalId, name: '', baseRevision: 3 });
  expect('expectedAppGroupId' in cleared).toBe(false);
  expect('expectedApps' in cleared).toBe(false);
  expect('expectedDomains' in cleared).toBe(false);
  syncGoalVersions(store, [{ goalId, rootId: goalId, revision: 4, missingTime: false, name: '复习', owner: 'p' }]);
  expect(submitGoal(store, peer, { action: 'list_goals' }).goals[0].items[0]).toEqual({ id: goalId, name: '复习' });
  expect(submitGoal(store, peer, { action: 'goal_status', goalId })).toEqual({
    goalId, synced: true, revision: 4, missingTime: false,
  });
});

it('allows setting expectations on an assistant-owned child entry', () => {
  const store = policyStore();
  const peer = { id: 'p' };
  const { goalId } = submitGoal(store, peer, { action: 'add_goal', id: 'base', name: '复习' });
  const childId = goalId + ':1';
  syncGoalVersions(store, [
    { goalId, rootId: goalId, revision: 1, missingTime: false, name: '复习', owner: 'p' },
    { goalId: childId, rootId: goalId, revision: 1, missingTime: false, name: '子项', parentId: goalId, owner: 'p' },
  ]);
  expect(submitGoal(store, peer, {
    action: 'set_goal_expectation', id: 'child1', goalId: childId, baseRevision: 1,
    expectedApps: ['Obsidian.exe'], expectedDomains: ['docs.example'],
  })).toEqual({ status: 'accepted', id: 'child1', goalId: childId });
  expect(store.state.goalInbox.events.at(-1)).toMatchObject({
    action: 'set_goal_expectation', goalId: childId, baseRevision: 1,
    expectedApps: ['obsidian'], expectedDomains: ['docs.example'],
  });
  expect(store.state.goalInbox.events.at(-1)).not.toHaveProperty('expectedAppGroupId');
  syncGoalVersions(store, [{
    goalId: childId, rootId: goalId, revision: 2, missingTime: false, name: '子项', parentId: goalId, owner: 'p',
    expectedApps: ['obsidian'], expectedDomains: ['docs.example'],
  }]);
  expect(submitGoal(store, peer, { action: 'goal_status', goalId: childId })).toEqual({
    goalId: childId, synced: true, revision: 2, missingTime: false,
    expectedApps: ['obsidian'], expectedDomains: ['docs.example'],
  });
});

it('requires a fresh projection for expectation updates and validates projected expectations', () => {
  const store = policyStore();
  const peer = { id: 'p' };
  const { goalId } = submitGoal(store, peer, { action: 'add_goal', id: 'base', name: '复习' });
  const now = Date.now();
  const spy = vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    syncGoalVersions(store, [{ goalId, rootId: goalId, revision: 1, missingTime: false, name: '复习', owner: 'p' }]);
    spy.mockReturnValue(now + 90001);
    expect(() => submitGoal(store, peer, {
      action: 'set_goal_expectation', id: 'expired1', goalId, baseRevision: 1,
      expectedApps: ['code'],
    })).toThrow('找不到');
  } finally {
    spy.mockRestore();
  }

  const freshStore = policyStore();
  const freshPeer = { id: 'p' };
  const { goalId: freshGoalId } = submitGoal(freshStore, freshPeer, { action: 'add_goal', id: 'base', name: '复习' });
  expect(() => submitGoal(freshStore, freshPeer, {
    action: 'set_goal_expectation', id: 'nostale', goalId: freshGoalId, baseRevision: 1,
  })).toThrow('找不到');

  for (const row of [
    { expectedApps: 'code' },
    { expectedApps: ['chrome.exe'] },
    { expectedDomains: 'mooc.example' },
    { expectedDomains: ['bad domain'] },
    { expectedDomains: Array.from({ length: 17 }, (_, i) => `s${i}.example`) },
  ]) {
    expect(() => syncGoalVersions(store, [
      { goalId, rootId: goalId, revision: 1, missingTime: false, ...row },
    ])).toThrow();
  }
});

it('rejects syncGoalVersions payloads over the shared 256 KiB limit', () => {
  const store = { state: {}, save() {} };
  expect(() => syncGoalVersions(store, [
    { goalId: 'big', rootId: 'big', revision: 1, missingTime: false, name: 'n'.repeat(260 * 1024) },
  ])).toThrow(expect.objectContaining({ statusCode: 413 }));
});

it('rejects non-boolean expectationsComplete in projection sync', () => {
  const store = { state: {}, save() {} };
  for (const bad of ['false', 0, null]) {
    expect(() => syncGoalVersions(store, [], bad)).toThrow('无效目标版本');
  }
  expect(() => syncGoalVersions(store, [], false)).not.toThrow();
  expect(() => syncGoalVersions(store, [], undefined)).not.toThrow();
});

it('reports expectationsComplete from the latest projection snapshot', () => {
  const store = policyStore();
  const peer = { id: 'p' };
  const { goalId } = submitGoal(store, peer, { action: 'add_goal', id: 'base', name: '复习' });
  expect(submitGoal(store, peer, { action: 'list_goals' }).expectationsComplete).toBe(true);
  syncGoalVersions(store, [
    { goalId, rootId: goalId, revision: 1, missingTime: false, name: '复习', owner: 'p' },
  ], false);
  expect(submitGoal(store, peer, { action: 'list_goals' }).expectationsComplete).toBe(false);
  syncGoalVersions(store, [
    { goalId, rootId: goalId, revision: 2, missingTime: false, name: '复习', owner: 'p' },
  ]);
  expect(submitGoal(store, peer, { action: 'list_goals' }).expectationsComplete).toBe(true);
});

it('no longer returns an expectedAppGroups catalog and keeps projected expectation values', () => {
  const store = policyStore();
  const peer = { id: 'p' };
  const { goalId } = submitGoal(store, peer, { action: 'add_goal', id: 'base', name: '复习' });
  store.state.policy.appGroups.push({
    id: 'reading', label: '阅读', apps: ['code', 'obsidian'], start: '00:00', end: '23:59', minutes: 90,
  });
  const listed = submitGoal(store, peer, { action: 'list_goals' });
  expect(listed).not.toHaveProperty('expectedAppGroups');

  syncGoalVersions(store, [{
    goalId, rootId: goalId, revision: 1, missingTime: false, name: '复习', owner: 'p',
    expectedAppGroupId: 'gone', expectedApps: ['Code.exe'], expectedDomains: ['mooc.example'],
  }]);
  store.state.policy.appGroups = [{ id: 'later', label: '稍后' }];
  const after = submitGoal(store, peer, { action: 'list_goals' });
  expect(after).not.toHaveProperty('expectedAppGroups');
  expect(after.goals[0].items[0]).toEqual({
    id: goalId, name: '复习', expectedApps: ['code'], expectedDomains: ['mooc.example'],
  });
});

it('keeps old receipts, fingerprints and events unchanged without expectation fields', () => {
  const store = policyStore();
  const peer = { id: 'p' };
  const add = submitGoal(store, peer, {
    action: 'add_goal', id: 'old1', items: [{ name: '旧目标' }, '追加'],
  });
  expect(add.goalIds).toHaveLength(2);
  expect(submitGoal(store, peer, {
    action: 'add_goal', id: 'old1', items: [{ name: '旧目标' }, '追加'],
  })).toEqual(add);
  expect(() => submitGoal(store, peer, {
    action: 'add_goal', id: 'old1', items: [{ name: '旧目标' }],
  })).toThrow('编号');
  const goalId = add.goalIds[0];
  const addEvent = store.state.goalInbox.events.find(event => event.requestId === 'old1');
  expect(addEvent.rows[0]).toMatchObject({ name: '旧目标' });
  expect(addEvent.rows[0]).not.toHaveProperty('expectedAppGroupId');
  expect(addEvent.rows[0]).not.toHaveProperty('expectedDomains');

  syncGoalVersions(store, [
    { goalId, rootId: goalId, revision: 1, missingTime: false, name: '旧目标', owner: 'p' },
  ]);
  const rename = submitGoal(store, peer, {
    action: 'rename_goal', id: 'ren1', goalId, baseRevision: 1, name: '新名称',
  });
  expect(rename).toEqual({ status: 'accepted', id: 'ren1', goalId });
  expect(submitGoal(store, peer, {
    action: 'rename_goal', id: 'ren1', goalId, baseRevision: 1, name: '新名称',
  })).toEqual(rename);
  expect(() => submitGoal(store, peer, {
    action: 'rename_goal', id: 'ren1', goalId, baseRevision: 1, name: '不同',
  })).toThrow('编号');
  const renameEvent = store.state.goalInbox.events.find(event => event.requestId === 'ren1');
  expect(renameEvent).toMatchObject({ action: 'rename_goal', goalId, name: '新名称', baseRevision: 1 });
  expect(renameEvent).not.toHaveProperty('expectedAppGroupId');
  expect(renameEvent).not.toHaveProperty('expectedDomains');

  const pending = submitGoal(store, peer, { action: 'list_goals' }).pending;
  expect(pending.find(event => event.requestId === 'old1')).not.toHaveProperty('itemExpectations');
  expect(pending.find(event => event.requestId === 'ren1')).not.toHaveProperty('expectedAppGroupId');
});

it('allows goal_versions bodies up to 256 KiB and preserves other body limits', async () => {
  const req = text => Readable.from([Buffer.from(text)]);
  const goalVersions = size => JSON.stringify({ action: 'goal_versions', rows: [], pad: 'x'.repeat(size) });
  expect((await readCompanionBody(req(goalVersions(9000)), 'http')).action).toBe('goal_versions');
  expect((await readCompanionBody(req(goalVersions(250 * 1024)), 'http')).action).toBe('goal_versions');
  await expect(readCompanionBody(req(goalVersions(260 * 1024)), 'http'))
    .rejects.toMatchObject({ statusCode: 413 });
  await expect(readCompanionBody(req(goalVersions(9000)), 'pair'))
    .rejects.toMatchObject({ statusCode: 413 });
  const mcpGoal = JSON.stringify({
    method: 'tools/call',
    params: { name: 'vigil_request', arguments: { action: 'goal_versions', rows: [], pad: 'x'.repeat(9000) } },
  });
  expect((await readCompanionBody(req(mcpGoal), 'mcp')).params.arguments.action).toBe('goal_versions');
  const mcpNotToolCall = JSON.stringify({
    method: 'other', params: { arguments: { action: 'goal_versions', rows: [], pad: 'x'.repeat(9000) } },
  });
  await expect(readCompanionBody(req(mcpNotToolCall), 'mcp')).rejects.toMatchObject({ statusCode: 413 });

  const smallOther = JSON.stringify({ action: 'rename_goal', pad: 'x'.repeat(9000) });
  await expect(readCompanionBody(req(smallOther), 'http')).rejects.toMatchObject({ statusCode: 413 });
  await expect(readCompanionBody(req(JSON.stringify({ action: 'rename_goal', name: 'ok' })), 'http'))
    .resolves.toMatchObject({ action: 'rename_goal' });

  const add = JSON.stringify({ action: 'add_goal', id: 'big1', items: [{ name: 'a'.repeat(9000) }] });
  await expect(readCompanionBody(req(add), 'http')).rejects.toMatchObject({statusCode:413});
  expect((await readCompanionBody(req(add.replace('add_goal','vigil_create_goal')), 'http')).action).toBe('vigil_create_goal');
  const tooBigAdd = JSON.stringify({ action: 'add_goal', id: 'big2', items: [{ name: 'a'.repeat(73 * 1024) }] });
  await expect(readCompanionBody(req(tooBigAdd), 'http')).rejects.toMatchObject({ statusCode: 413 });

  const mcpAdd = JSON.stringify({
    method: 'tools/call',
    params: { name: 'vigil_request', arguments: { action: 'add_goal', id: 'mcp1', items: [{ name: 'a'.repeat(9000) }] } },
  });
  await expect(readCompanionBody(req(mcpAdd), 'mcp')).rejects.toMatchObject({statusCode:413});
  expect((await readCompanionBody(req(mcpAdd.replace('vigil_request','vigil_create_goal')), 'mcp')).params.name).toBe('vigil_create_goal');
  const mcpOther = JSON.stringify({
    method: 'tools/call',
    params: { name: 'vigil_request', arguments: { action: 'rename_goal', id: 'mcp2', name: 'a'.repeat(9000) } },
  });
  await expect(readCompanionBody(req(mcpOther), 'mcp')).rejects.toMatchObject({ statusCode: 413 });
  await expect(readCompanionBody(req('{not json'), 'http')).rejects.toThrow();
});

it('uses current desktop ownership for roots created by full tools after narrowing scope', () => {
  const store = {state:{},save(){}};
  const peer = {id:'a'};
  const goalId = 'b0000000-0000-0000-0000-000000000000';
  const row = {goalId,rootId:goalId,owner:'a',name:'Reading',revision:1,missingTime:false};
  syncGoalVersions(store,[row]);
  const list = () => submitGoal(store,peer,{action:'list_goals'});
  expect(list().goals[0].goalId).toBe(goalId);
  const edit = {action:'rename_goal',id:'edit1',goalId,name:'New',baseRevision:1};
  expect(submitGoal(store,peer,edit).status).toBe('accepted');
  syncGoalVersions(store,[]);
  expect(list()).toMatchObject({goals:[],pending:[]});
  expect(()=>submitGoal(store,peer,edit)).toThrow();
});

it('no longer offers an unlimited-apps group or accepts expectedAppGroupId for goal expectations', () => {
  const store = policyStore();
  store.state.policy.allowed = ['notepad.exe'];
  const peer = { id: 'p' };
  const listed = submitGoal(store, peer, { action: 'list_goals' });
  expect(listed).not.toHaveProperty('expectedAppGroups');
  expect(() => submitGoal(store, peer, { action: 'add_goal', id: 'unlimited', items: [
    { name: '写作', expectedAppGroupId: '@allowed' },
  ] })).toThrow();

  const { store: owned, peer: owner, goalId } = ownedStore();
  syncGoalVersions(owned, [{ goalId, rootId: goalId, revision: 1, missingTime: false, name: '根', owner: 'p' }]);
  expect(() => submitGoal(owned, owner, {
    action: 'set_goal_expectation', id: 'legacy01', goalId, baseRevision: 1,
    expectedAppGroupId: 'study', expectedDomains: ['mooc.example'],
  })).toThrow('预期应用组已停用，请改用 expectedApps 或 expectedDomains');
  expect(owned.state.goalInbox.events.at(-1)).not.toHaveProperty('expectedAppGroupId');
  expect(() => validateAction({
    action: 'vigil_update_goal', id: 'legacy02', goalId, baseRevision: 1,
    patch: { expectedAppGroupId: 'study' },
  })).toThrow('预期应用组已停用，请改用 expectedApps 或 expectedDomains');
  expect(() => validateAction({
    action: 'vigil_create_goal', id: 'legacy03', batch: [{ name: 'a', children: [{ name: 'b', expectedAppGroupId: 'x' }] }],
  })).toThrow('预期应用组已停用，请改用 expectedApps 或 expectedDomains');
});
